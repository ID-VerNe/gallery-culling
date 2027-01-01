//! 批量导出：暂存 -> 提交 -> 清单落盘。
//!
//! 策略 3：先全部拷进临时目录，全部成功才改名进目标目录；用户中途取消则
//! 删除临时目录，目标目录**零新增文件**。
//!
//! 契约：`ExportOutcome` 的字段名（尤其 `cancelled`）是与前端约定死的，
//! 改名会静默破坏前端读数。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;

use tauri::{Emitter, State};

use crate::lumen;
use crate::models::{ExifData, ExportItem};

use super::{blocking, now_epoch_secs, AppState, ProgressThrottle};

/// `export-progress` 事件负载。
#[derive(Clone, serde::Serialize)]
pub struct ExportProgress {
    pub processed: usize,
    pub total: usize,
    /// 当前项名称（`ExportItem.base_name`），供 UI 显示"正在导出 xxx"
    pub current: String,
}


/// 请求取消正在进行的导出（幂等）。取消后目标目录不会残留半成品。
#[tauri::command]
pub fn cancel_export_cmd(state: State<'_, AppState>) -> Result<(), String> {
    state.export_cancel.store(true, Ordering::SeqCst);
    Ok(())
}

/// 单个文件复制失败的明细（替代原来 `.is_ok()` 静默吞掉的错误）。
#[derive(Debug, serde::Serialize, Default)]
pub struct ExportFailure {
    pub path: String,
    pub reason: String,
}

/// 批量导出结果。**这是与前端约定好的固定契约，字段名不要改。**
#[derive(Debug, serde::Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExportOutcome {
    /// 本次真正复制成功的文件数
    pub exported: usize,
    /// 因目标已存在同名文件而跳过的文件数
    pub skipped: usize,
    /// 失败明细（原来被 `.is_ok()` 静默吞掉的错误）
    pub failed: Vec<ExportFailure>,
    /// 是否因用户取消而提前结束（字段名固定为 `cancelled`，勿改成 `canceled`）。
    /// 策略 3 下取消 = 目标目录零新增文件（临时目录被整体删除）。
    pub cancelled: bool,
    /// 原片移动模式中实际已被删除的源文件路径列表（不含被跳过或删除失败的源文件）。
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub moved_paths: Vec<String>,
}

/// 导出清单里的一项（记录每个源文件的最终处置）。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportManifestItem {
    pub src: String,
    pub dst: String,
    /// "copied" | "rendered" | "skipped" | "failed" | "cancelled"
    ///
    /// 说明：方案文档把取值限定为 `copied|overwritten|skipped|failed`。本项目
    /// 默认**不覆盖**目标同名文件（一律 skipped），覆盖由用户显式勾选
    /// `overwrite` 开启；即便开启，条目级也只记 `copied`/`rendered` ——
    /// 「这批有没有可能覆盖」是批次级事实，记在清单顶层的 `overwrite` 上。
    /// 取消会把已暂存但未搬迁的项如实标为 `cancelled`（否则清单会谎称它们
    /// 被复制了）。故实际出现的是这五种。
    pub result: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// 本次是否给这张成片加了边框水印。
    ///
    /// `None` = 这批导出**没要求**加水印（复制模式、或用户在成片模式里关掉了），
    /// 这时清单里整个键都省掉。`Some(false)` = 要求了但没加上，原因见 `warning`。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub watermark: Option<bool>,
    /// 成片**已生成**、但水印没加上时的原因。
    ///
    /// 刻意不复用 `error`：那个字段意味着「这项导出失败」，而水印只是装饰 ——
    /// 没有水印的照片照样要导出去，只是用户得知道少了什么。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    /// 这条宿主文件随导出一并带上了同名 `.acr` 编辑旁车（issue #206）。
    ///
    /// `false`（默认）时整个键省掉，保持旧清单形状不变；只有非 RAW 宿主的 `.acr`
    /// 真的被暂存时才记 `true`。`.acr` 自身另有一条 `copied` 账目行。
    #[serde(skip_serializing_if = "is_false")]
    pub copied_acr: bool,
}

/// 目标目录 == 源文件父目录时的拒绝文案。
///
/// 与前端 `exportMessages.buildValidationMessage` **逐字一致**：两处都拦，
/// 用户无论从哪一层被挡下都看到同一句话，不会以为是两个不同的问题。
pub const TARGET_IS_SOURCE_MSG: &str = "导出目标不能是源照片所在目录，请另选一个目标文件夹";

/// 水印这一次的结局（清单留档）。
#[derive(Debug, Clone, PartialEq)]
pub struct WatermarkOutcome {
    /// 真的加上边框了吗（`false` = 没加，原因看 `warning`）。
    pub applied: bool,
    /// 没加上的具体原因。已加成功时为 `None`。
    ///
    /// 用 `String` 而不是 `&'static str`：原因里带着失败的文件路径，
    /// 而把它烧成 `&'static` 意味着每次失败漏一块内存。
    pub warning: Option<String>,
}

impl WatermarkOutcome {
    fn applied() -> Self {
        Self {
            applied: true,
            warning: None,
        }
    }
    fn skipped(reason: impl Into<String>) -> Self {
        Self {
            applied: false,
            warning: Some(reason.into()),
        }
    }
}

/// 成片模式的水印方案：`None` 表示本次不加。
///
/// 与 `batch_render_export_cmd` 的入参一一对应，但已经过校验与缺省补齐 ——
/// 命令层负责把前端可能给错的值挡下，这里只认「确定能画」的设置。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WatermarkPlan {
    pub settings: crate::watermark::WatermarkSettings,
    /// 导出用的 JPEG 质量。水印要重编码一次，沿用同一质量 ——
    /// **不偷偷提质量**：用户选 92 就是 92，否则质量选择落空。
    pub quality: u8,
}

/// 成片模式的渲染参数（清单留档 + 传给渲染器）。
#[derive(Debug, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderManifest<'a> {
    pub format: &'a str,
    pub quality: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub long_edge: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub watermark: Option<WatermarkManifest<'a>>,
}

/// 清单里的水印设置（只说「用了什么配色、多宽」——字段清单固定在内侧）。
#[derive(Debug, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatermarkManifest<'a> {
    pub preset: &'a str,
    pub size: f32,
}

/// 写在 `target/.gallery-export.json` 的导出清单（key 为 camelCase，照 §2 形状）。
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportManifest<'a> {
    version: u32,
    started_at: u64,
    finished_at: u64,
    /// "completed" | "cancelled" | "failed"
    status: &'a str,
    /// "copy" | "render" —— 同一份清单要能区分这批文件是拷来的还是渲出来的。
    mode: &'a str,
    include_jpg: bool,
    include_raw: bool,
    /// 本批是否在「覆盖同名文件」模式下运行。
    ///
    /// 只记批次级意图，不逐项记「这一项是否真的替换了旧文件」：条目级的
    /// `result` 仍是 `copied`/`rendered`，用户关心的是「这批有没有可能覆盖」。
    /// `false` 时**不序列化**，保持旧清单形状不变（老版本读得懂新文件）。
    #[serde(skip_serializing_if = "is_false")]
    overwrite: bool,
    /// 仅成片模式出现；复制模式为 `None` 且不序列化（保持旧清单形状不变）。
    #[serde(skip_serializing_if = "Option::is_none")]
    render: Option<RenderManifest<'a>>,
    items: &'a [ExportManifestItem],
}

/// 清单文件名（与临时目录前缀同为点开头，避免被当作正常照片）。
pub const EXPORT_MANIFEST_NAME: &str = ".gallery-export.json";
/// 临时目录前缀：`target/.gallery-export-tmp-<uuid>/`。
pub const EXPORT_TMP_PREFIX: &str = ".gallery-export-tmp-";

/// 导出命名与子目录模板选项（可选，缺省保持原文件名与源子目录）。
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportNamingOptions {
    #[serde(default)]
    pub filename_template: String,
    #[serde(default)]
    pub subfolder_template: String,
    #[serde(default = "default_seq_start")]
    pub seq_start: u32,
    #[serde(default = "default_seq_padding")]
    pub seq_padding: u32,
}

fn default_seq_start() -> u32 {
    1
}

fn default_seq_padding() -> u32 {
    4
}

fn has_windows_drive_prefix(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn has_invalid_path_char(s: &str) -> bool {
    s.chars()
        .any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') || c < '\x20')
}

/// 校验相对子目录路径（`relative_dir` 或解析后的子目录模板），防路径穿越（CWE-22）。
///
/// 仅接受干净的相对 `Component::Normal` 段：拒绝空段、NUL 字节、前后斜杠、
/// 盘符前缀、`.`、`..` 及非法路径字符。空串返回空 `PathBuf`（表示目标根目录）。
pub fn validate_relative_dir(rel_dir: &str) -> Result<PathBuf, String> {
    if rel_dir.is_empty() {
        return Ok(PathBuf::new());
    }
    if rel_dir.contains('\0') {
        return Err("无效的子目录路径：不能包含空字符".to_string());
    }
    if rel_dir.starts_with('/')
        || rel_dir.starts_with('\\')
        || rel_dir.ends_with('/')
        || rel_dir.ends_with('\\')
    {
        return Err(format!(
            "无效的子目录路径「{}」：必须为相对路径且不能以路径分隔符开头或结尾",
            rel_dir
        ));
    }

    let mut clean = PathBuf::new();
    for seg in rel_dir.split(['/', '\\']) {
        if seg.is_empty() {
            return Err(format!("无效的子目录路径「{}」：包含空的路径段", rel_dir));
        }
        if matches!(seg, "." | "..") || has_windows_drive_prefix(seg) {
            return Err(format!(
                "无效的子目录路径「{}」：不能包含盘符或目录引用（. / ..）",
                rel_dir
            ));
        }
        if has_invalid_path_char(seg) {
            return Err(format!("无效的子目录路径「{}」：包含非法路径字符", rel_dir));
        }
        let mut components = Path::new(seg).components();
        match (components.next(), components.next()) {
            (Some(Component::Normal(_)), None) => clean.push(seg),
            _ => {
                return Err(format!(
                    "无效的子目录路径「{}」：仅允许普通相对目录名",
                    rel_dir
                ));
            }
        }
    }
    Ok(clean)
}

/// 在暂存开始前校验用户输入的命名模板与子目录模板（CWE-22 防线）。
pub fn validate_template_inputs(naming: &ExportNamingOptions) -> Result<(), String> {
    let fname = naming.filename_template.trim();
    if !fname.is_empty()
        && (fname.contains('\0')
            || fname.contains('/')
            || fname.contains('\\')
            || fname.contains("..")
            || has_windows_drive_prefix(fname)
            || has_invalid_path_char(fname)
            || matches!(fname, "." | ".."))
    {
        return Err(
            "文件名模板包含非法路径字符或目录引用（如 ..、/、\\、:），请修改后重试".to_string(),
        );
    }

    let sub = naming.subfolder_template.trim();
    if !sub.is_empty() {
        validate_relative_dir(sub).map_err(|e| format!("子目录模板无效：{}，请修改后重试", e))?;
    }
    Ok(())
}

fn sanitize_token_value(raw: &str, fallback: &str) -> String {
    let sanitized: String = raw
        .trim()
        .chars()
        .map(|c| {
            if matches!(
                c,
                '/' | '\\' | '\0' | '<' | '>' | ':' | '"' | '|' | '?' | '*'
            ) || c < '\x20'
            {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = sanitized.trim_matches(|c| c == '.' || c == ' ');
    if trimmed.is_empty() || matches!(trimmed, "." | "..") {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

fn format_date_str(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.len() < 10 {
        return None;
    }
    let prefix = &trimmed[..10];
    let bytes = prefix.as_bytes();
    if bytes[0..4].iter().all(|b| b.is_ascii_digit())
        && matches!(bytes[4], b':' | b'-' | b'/')
        && bytes[5..7].iter().all(|b| b.is_ascii_digit())
        && matches!(bytes[7], b':' | b'-' | b'/')
        && bytes[8..10].iter().all(|b| b.is_ascii_digit())
    {
        return Some(format!(
            "{}-{}-{}",
            &prefix[0..4],
            &prefix[5..7],
            &prefix[8..10]
        ));
    }
    None
}

#[cfg(test)]
std::thread_local! {
    static TEST_EXIF_DISK_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn read_exif_for_export(item: &ExportItem) -> Option<ExifData> {
    #[cfg(test)]
    TEST_EXIF_DISK_READS.with(|c| c.set(c.get() + 1));
    crate::scanner::read_exif_preferring_jpg(
        item.jpg_path.as_deref().map(Path::new),
        item.raw_path.as_deref().map(Path::new),
    )
}

fn get_or_read_exif<'a>(
    item: &ExportItem,
    exif_cache: &'a mut Option<Option<ExifData>>,
) -> Option<&'a ExifData> {
    exif_cache
        .get_or_insert_with(|| read_exif_for_export(item))
        .as_ref()
}

fn resolve_date_token(item: &ExportItem, exif_cache: &mut Option<Option<ExifData>>) -> String {
    if let Some(dt) = item.date_time.as_deref().and_then(format_date_str) {
        return dt;
    }
    if let Some(exif) = get_or_read_exif(item, exif_cache) {
        if let Some(dt) = exif.date_time.as_deref().and_then(format_date_str) {
            return dt;
        }
    }
    "unknown-date".to_string()
}

fn resolve_camera_token(item: &ExportItem, exif_cache: &mut Option<Option<ExifData>>) -> String {
    if let Some(cam) = item
        .camera_model
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        return sanitize_token_value(cam, "Unknown");
    }
    if let Some(exif) = get_or_read_exif(item, exif_cache) {
        if let Some(cam) = exif
            .camera_model
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            return sanitize_token_value(cam, "Unknown");
        }
    }
    "Unknown".to_string()
}

fn apply_template_tokens(
    template: &str,
    item: &ExportItem,
    idx: usize,
    seq_start: u32,
    seq_padding: u32,
    exif_cache: &mut Option<Option<ExifData>>,
) -> String {
    let mut out = template.to_string();
    if out.contains("{date}") {
        out = out.replace("{date}", &resolve_date_token(item, exif_cache));
    }
    if out.contains("{seq}") {
        let num = u64::from(seq_start) + idx as u64;
        let width = seq_padding.clamp(1, 8) as usize;
        out = out.replace("{seq}", &format!("{:0width$}", num, width = width));
    }
    if out.contains("{camera}") {
        out = out.replace("{camera}", &resolve_camera_token(item, exif_cache));
    }
    if out.contains("{original}") {
        let orig = sanitize_token_value(&item.base_name, "photo");
        out = out.replace("{original}", &orig);
    }
    if out.contains("{rating}") {
        out = out.replace("{rating}", &format!("{}s", item.rating.unwrap_or(0)));
    }
    if out.contains("{label}") {
        let label = item
            .label
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(|s| sanitize_token_value(s, "None"))
            .unwrap_or_else(|| "None".to_string());
        out = out.replace("{label}", &label);
    }
    out
}

fn resolve_item_sub_dir(
    item: &ExportItem,
    idx: usize,
    naming: Option<&ExportNamingOptions>,
    exif_cache: &mut Option<Option<ExifData>>,
) -> Result<PathBuf, String> {
    if let Some(opts) = naming {
        let sub_tpl = opts.subfolder_template.trim();
        if !sub_tpl.is_empty() {
            let resolved = apply_template_tokens(
                sub_tpl,
                item,
                idx,
                opts.seq_start,
                opts.seq_padding,
                exif_cache,
            );
            return validate_relative_dir(&resolved);
        }
    }
    match item.relative_dir.as_deref() {
        Some(rel) => validate_relative_dir(rel),
        None => Ok(PathBuf::new()),
    }
}

fn resolve_item_stem(
    item: &ExportItem,
    idx: usize,
    sub_dir: &Path,
    naming: Option<&ExportNamingOptions>,
    claimed_stems: &mut HashSet<(PathBuf, String)>,
    exif_cache: &mut Option<Option<ExifData>>,
) -> Result<Option<String>, String> {
    let Some(opts) = naming else {
        return Ok(None);
    };
    let tpl = opts.filename_template.trim();
    if tpl.is_empty() {
        return Ok(None);
    }
    let resolved =
        apply_template_tokens(tpl, item, idx, opts.seq_start, opts.seq_padding, exif_cache)
            .trim()
            .to_string();
    validate_export_base_name(&resolved)?;
    if has_invalid_path_char(&resolved) {
        return Err(format!(
            "无效的导出文件名「{}」：包含非法路径字符，请检查命名模板后重试",
            resolved
        ));
    }
    let mut candidate = resolved.clone();
    let mut suffix = 2usize;
    while !claimed_stems.insert((sub_dir.to_path_buf(), candidate.to_lowercase())) {
        candidate = format!("{}_{}", resolved, suffix);
        suffix += 1;
    }
    Ok(Some(candidate))
}

/// 暂存到临时目录、等待原子搬迁的一个文件。
struct StagedFile {
    src: PathBuf,
    tmp: PathBuf,
    dst: PathBuf,
    /// 对应 `manifest` 中那一项的下标，搬迁失败/取消时回写结果。
    manifest_idx: usize,
}

/// 导出累积器：把"写临时目录"与"原子搬迁"两个阶段的账分开记。
struct ExportStaging {
    outcome: ExportOutcome,
    manifest: Vec<ExportManifestItem>,
    staged: Vec<StagedFile>,
    /// 批次内已占用的目标路径集合（纵深防御：即使出现重复输入也绝不覆盖同一 tmp 路径）。
    claimed_dsts: HashSet<PathBuf>,
    /// 清单里「成功」那一项的 `result` 取值。
    ///
    /// 复制用 `copied`、移动用 `moved`、渲染用 `rendered` —— 刻意不复用同一个词：
    /// 用户在清单里要能一眼看出这批文件是原样拷来、移动来，还是按 `.lumen` 重新渲出来的。
    success_result: &'static str,
}

impl Default for ExportStaging {
    fn default() -> Self {
        Self {
            outcome: ExportOutcome::default(),
            manifest: Vec::new(),
            staged: Vec::new(),
            claimed_dsts: HashSet::new(),
            success_result: "copied",
        }
    }
}

impl ExportStaging {
    /// 把一个源文件预备进临时目录（**不碰目标名**，且绝不在 `target_dir` 创建子目录）。
    ///
    /// - 源不存在 → 跳过（沿用既有"只复制存在文件"语义）；
    /// - 批次内目标路径冲突 → 计入 `failed`（防纵深覆盖）；
    /// - 目标已存在同名文件且 `overwrite == false` → 计入 `skipped`，**不覆盖**
    ///   （保护用户已有文件）；`overwrite == true` 时照常暂存，替换发生在提交阶段；
    /// - `fs::copy` 失败 → 计入 `failed`。
    ///
    /// 注意：`overwrite` 只影响「要不要暂存」，**不影响取消语义** —— 暂存阶段
    /// 从不碰目标目录里的既有文件或子目录，所以取消依然是零污染。
    /// 返回被推入清单的条目下标（`Some`）；源不存在 / 无文件名时没推条目，返回 `None`。
    #[allow(clippy::too_many_arguments)]
    fn stage(
        &mut self,
        src: &Path,
        rel_dir: &Path,
        custom_stem: Option<&str>,
        tmp_dir: &Path,
        target_dir: &Path,
        overwrite: bool,
    ) -> Option<usize> {
        if !src.exists() {
            return None;
        }
        let file_name: std::ffi::OsString = match custom_stem {
            Some(stem) => match src.extension() {
                Some(ext) => {
                    let mut os = std::ffi::OsString::from(stem);
                    os.push(".");
                    os.push(ext);
                    os
                }
                None => std::ffi::OsString::from(stem),
            },
            None => src.file_name()?.to_os_string(),
        };
        let dst = if rel_dir.as_os_str().is_empty() {
            target_dir.join(&file_name)
        } else {
            target_dir.join(rel_dir).join(&file_name)
        };
        let src_str = src.to_string_lossy().to_string();
        let dst_str = dst.to_string_lossy().to_string();

        if !self.claimed_dsts.insert(dst.clone()) {
            let reason = "目标路径与本批次其他文件冲突，已跳过以防覆盖".to_string();
            self.outcome.failed.push(ExportFailure {
                path: src_str.clone(),
                reason: reason.clone(),
            });
            let idx = self.manifest.len();
            self.manifest.push(ExportManifestItem {
                src: src_str,
                dst: dst_str,
                result: "failed".to_string(),
                error: Some(reason),
                watermark: None,
                warning: None,
                copied_acr: false,
            });
            return Some(idx);
        }

        if dst.exists() && !overwrite {
            self.outcome.skipped += 1;
            let idx = self.manifest.len();
            self.manifest.push(ExportManifestItem {
                src: src_str,
                dst: dst_str,
                result: "skipped".to_string(),
                error: None,
                watermark: None,
                warning: None,
                copied_acr: false,
            });
            return Some(idx);
        }

        let tmp = if rel_dir.as_os_str().is_empty() {
            tmp_dir.join(&file_name)
        } else {
            tmp_dir.join(rel_dir).join(&file_name)
        };
        if let Some(parent) = tmp.parent() {
            if let Err(e) = fs::create_dir_all(parent) {
                self.outcome.failed.push(ExportFailure {
                    path: src_str.clone(),
                    reason: e.to_string(),
                });
                let idx = self.manifest.len();
                self.manifest.push(ExportManifestItem {
                    src: src_str,
                    dst: dst_str,
                    result: "failed".to_string(),
                    error: Some(e.to_string()),
                    watermark: None,
                    warning: None,
                    copied_acr: false,
                });
                return Some(idx);
            }
        }

        match fs::copy(src, &tmp) {
            Ok(_) => {
                let manifest_idx = self.manifest.len();
                self.staged.push(StagedFile {
                    src: src.to_path_buf(),
                    tmp,
                    dst,
                    manifest_idx,
                });
                self.manifest.push(ExportManifestItem {
                    src: src_str,
                    dst: dst_str,
                    result: self.success_result.to_string(),
                    error: None,
                    watermark: None,
                    warning: None,
                    copied_acr: false,
                });
                Some(manifest_idx)
            }
            Err(e) => {
                self.outcome.failed.push(ExportFailure {
                    path: src_str.clone(),
                    reason: e.to_string(),
                });
                let idx = self.manifest.len();
                self.manifest.push(ExportManifestItem {
                    src: src_str,
                    dst: dst_str,
                    result: "failed".to_string(),
                    error: Some(e.to_string()),
                    watermark: None,
                    warning: None,
                    copied_acr: false,
                });
                Some(idx)
            }
        }
    }

    /// 登记一个**已由外部渲染器写好**的临时文件（成片模式）。
    ///
    /// 与 `stage` 的差别：不复制，文件已在 `tmp`。调用方必须先确认 `tmp.is_file()`
    /// —— 渲染器返回 Ok 却没写盘是真实存在的情况（磁盘满、输出路径被拒），
    /// 那种情况绝不能算作已导出。
    ///
    /// `watermark` 描述水印这一趟的结局：`None` = 这批没要加水印；
    /// `Some` = 加了（`applied`）或没加上（原因在 `warning`）。
    fn stage_rendered(
        &mut self,
        src: &Path,
        tmp: &Path,
        dst: &Path,
        watermark: Option<WatermarkOutcome>,
    ) {
        let manifest_idx = self.manifest.len();
        self.staged.push(StagedFile {
            src: src.to_path_buf(),
            tmp: tmp.to_path_buf(),
            dst: dst.to_path_buf(),
            manifest_idx,
        });
        let (applied, warning) = watermark
            .map(|w| (Some(w.applied), w.warning))
            .unwrap_or((None, None));
        self.manifest.push(ExportManifestItem {
            src: src.to_string_lossy().to_string(),
            dst: dst.to_string_lossy().to_string(),
            result: self.success_result.to_string(),
            error: None,
            watermark: applied,
            warning,
            copied_acr: false,
        });
    }

    /// 记一条失败（同时写 outcome 与 manifest，避免两处口径不一致）。
    fn record_failure(&mut self, src: &Path, dst: &Path, reason: String) {
        let src_str = src.to_string_lossy().to_string();
        self.outcome.failed.push(ExportFailure {
            path: src_str.clone(),
            reason: reason.clone(),
        });
        self.manifest.push(ExportManifestItem {
            src: src_str,
            dst: dst.to_string_lossy().to_string(),
            result: "failed".to_string(),
            error: Some(reason),
            watermark: None,
            warning: None,
            copied_acr: false,
        });
    }

    /// 提交阶段：把临时目录里暂存的文件**逐个原子搬迁**到目标名（同卷 rename）。
    ///
    /// 覆盖模式下这里会替换目标目录里的同名文件：`fs::rename` 在 Unix 是
    /// `rename(2)`、在 Windows 是带 `MOVEFILE_REPLACE_EXISTING` 的 `MoveFileEx`，
    /// 两者都原子地替换已存在的目标，不会出现「删了旧的、新的还没到」的空窗。
    ///
    /// 目标子目录仅在此处创建，保证取消时目标目录零新增子目录。
    /// 若 `move_files == true`，仅在对应文件成功提交到目标路径后才删除原文件（commit-before-delete）。
    fn commit(&mut self, move_files: bool) {
        let staged = std::mem::take(&mut self.staged);
        let mut committed_sources: Vec<(PathBuf, usize)> = Vec::new();
        for f in staged {
            if let Some(parent) = f.dst.parent() {
                if let Err(e) = fs::create_dir_all(parent) {
                    self.outcome.failed.push(ExportFailure {
                        path: f.dst.to_string_lossy().to_string(),
                        reason: e.to_string(),
                    });
                    self.manifest[f.manifest_idx].result = "failed".to_string();
                    self.manifest[f.manifest_idx].error = Some(e.to_string());
                    continue;
                }
            }
            match fs::rename(&f.tmp, &f.dst) {
                Ok(_) => {
                    self.outcome.exported += 1;
                    if move_files {
                        committed_sources.push((f.src, f.manifest_idx));
                    }
                }
                Err(e) => {
                    self.outcome.failed.push(ExportFailure {
                        path: f.dst.to_string_lossy().to_string(),
                        reason: e.to_string(),
                    });
                    self.manifest[f.manifest_idx].result = "failed".to_string();
                    self.manifest[f.manifest_idx].error = Some(e.to_string());
                }
            }
        }

        if move_files {
            for (src, manifest_idx) in committed_sources {
                match fs::remove_file(&src) {
                    Ok(_) => {
                        self.outcome
                            .moved_paths
                            .push(src.to_string_lossy().to_string());
                    }
                    Err(e) => {
                        let msg = format!("文件已移动到目标目录，但删除源文件失败: {}", e);
                        self.outcome.failed.push(ExportFailure {
                            path: src.to_string_lossy().to_string(),
                            reason: msg.clone(),
                        });
                        self.manifest[manifest_idx].warning = Some(msg);
                    }
                }
            }
        }
    }

    /// 取消收尾：把已暂存但未搬迁的项如实标为 `cancelled`。
    /// 文件本体随临时目录一起删除，**绝不逐个删除目标目录里的文件**
    /// （那会毁掉目标目录里本来就有、被同名覆盖过的用户文件）。
    fn mark_cancelled(&mut self) {
        let staged = std::mem::take(&mut self.staged);
        for f in staged {
            self.manifest[f.manifest_idx].result = "cancelled".to_string();
            self.manifest[f.manifest_idx].error = Some("导出已取消，未搬迁到目标目录".to_string());
        }
    }
}

/// `skip_serializing_if` 需要 `fn(&bool) -> bool`；`std::ops::Not::not` 收的是
/// 值而不是引用，直接用会类型不匹配。
fn is_false(b: &bool) -> bool {
    !*b
}

/// `too_many_arguments` 豁免：这些参数就是清单文件的逐字段契约 —— 把「这批
/// 导出到底怎么发生的」一次写全。收紧成结构体只会把「哪几项真的会变」藏起来，
/// 而清单字段的增删本来就是显式的、需要逐篇 review 的事件。
#[allow(clippy::too_many_arguments)]
/// 写导出清单（best-effort：清单写失败不影响导出结果，只打日志）。
fn write_export_manifest(
    target_dir: &Path,
    started_at: u64,
    status: &str,
    mode: &str,
    render: Option<RenderManifest<'_>>,
    include_jpg: bool,
    include_raw: bool,
    overwrite: bool,
    items: &[ExportManifestItem],
) {
    let manifest = ExportManifest {
        version: 1,
        started_at,
        finished_at: now_epoch_secs(),
        status,
        mode,
        include_jpg,
        include_raw,
        overwrite,
        render,
        items,
    };
    match serde_json::to_vec_pretty(&manifest) {
        Ok(bytes) => {
            if let Err(e) = fs::write(target_dir.join(EXPORT_MANIFEST_NAME), bytes) {
                eprintln!("写入导出清单失败（已忽略）: {}", e);
            }
        }
        Err(e) => eprintln!("序列化导出清单失败（已忽略）: {}", e),
    }
}

/// 自检时每个条目的源文件检查顺序。
///
/// 复制与成片的顺序**刻意不同**：复制先看 JPG（`jpg_path` 在前），成片先看
/// RAW（与前端 `groupPath()` = `raw.path || jpg.path` 一致）。抽成枚举是为了
/// 让 `prepare_export_target` 单源实现守卫 while 仍保持各自的检查顺序 ——
/// 顺序只影响「哪个源先命中即拒绝」，不影响拒绝文案。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SrcOrder {
    JpgFirst,
    RawFirst,
}

/// `prepare_export_target` 的产物：清单起始时间、已建好的临时目录、预解析子目录与逐项 EXIF 缓存槽。
struct PreparedExport {
    started_at: u64,
    tmp_dir: PathBuf,
    resolved_sub_dirs: Vec<Result<PathBuf, String>>,
    exif_caches: Vec<Option<Option<ExifData>>>,
}

/// 导出外壳的准备阶段（issue #137）：建目标目录 + canonical 自检 + 建临时目录。
///
/// 自检：canonicalize 归一化大小写 / 短名 / `..` / 尾斜杠后逐项比较，不自己写
/// 字符串比较（Windows 下路径规范化必须交给 OS）。目标目录 == 任一源文件父
/// 目录时整体拒绝、不产出任何文件 —— 否则后续同名搬迁可能覆盖原片。
fn prepare_export_target(
    target_folder: &Path,
    items: &[ExportItem],
    src_order: SrcOrder,
    naming: Option<&ExportNamingOptions>,
) -> Result<PreparedExport, String> {
    if let Some(opts) = naming {
        validate_template_inputs(opts)?;
    }

    fs::create_dir_all(target_folder).map_err(|e| format!("创建目标导出目录失败: {}", e))?;

    let target_canon =
        fs::canonicalize(target_folder).map_err(|e| format!("无法解析目标导出目录: {}", e))?;
    let mut canon_cache: HashMap<PathBuf, Option<PathBuf>> = HashMap::new();
    let mut exif_caches: Vec<Option<Option<ExifData>>> = items
        .iter()
        .map(|item| item.exif.clone().map(Some))
        .collect();
    let mut resolved_sub_dirs: Vec<Result<PathBuf, String>> = Vec::with_capacity(items.len());

    for (idx, item) in items.iter().enumerate() {
        let sub_dir_res = resolve_item_sub_dir(item, idx, naming, &mut exif_caches[idx]);
        if let Ok(ref sub_dir) = sub_dir_res {
            let resolved_dst_dir = if sub_dir.as_os_str().is_empty() {
                target_canon.clone()
            } else {
                target_canon.join(sub_dir)
            };
            let paths: [&Option<String>; 2] = match src_order {
                SrcOrder::JpgFirst => [&item.jpg_path, &item.raw_path],
                SrcOrder::RawFirst => [&item.raw_path, &item.jpg_path],
            };
            for src_str in paths.into_iter().flatten() {
                let src = Path::new(src_str);
                if let Some(parent) = src.parent() {
                    let parent_canon = canon_cache
                        .entry(parent.to_path_buf())
                        .or_insert_with(|| fs::canonicalize(parent).ok());
                    if let Some(parent_canon) = parent_canon {
                        if *parent_canon == resolved_dst_dir {
                            return Err(TARGET_IS_SOURCE_MSG.to_string());
                        }
                    }
                }
            }
        }
        // 单项非法 relative_dir 保留 Err，交由主循环按原顺序逐项记失败，不在此处阻断整批
        resolved_sub_dirs.push(sub_dir_res);
    }

    let started_at = now_epoch_secs();

    // 临时目录建在目标目录**内部** → 保证与最终目标同卷，`rename` 才是原子的
    // （跨卷 rename 会退化为 copy，失去原子性）。
    let tmp_dir = target_folder.join(format!("{}{}", EXPORT_TMP_PREFIX, uuid::Uuid::new_v4()));
    fs::create_dir_all(&tmp_dir).map_err(|e| format!("创建导出临时目录失败: {}", e))?;

    Ok(PreparedExport {
        started_at,
        tmp_dir,
        resolved_sub_dirs,
        exif_caches,
    })
}

/// 导出外壳的收尾阶段（issue #137）：取消零污染 / 提交搬迁 + 写清单 + 终态进度。
///
/// `cancelled` 分支删临时目录、标 cancelled、写 `cancelled` 清单；正常分支逐个
/// 原子搬迁、删临时目录、按失败与否写 `completed/failed` 清单。调用点须在
/// 循环结束后调用 —— 循环内的协作式取消检查点不在这里。
#[allow(clippy::too_many_arguments)]
fn finalize_export(
    mut staging: ExportStaging,
    cancelled: bool,
    move_files: bool,
    target_folder: &Path,
    tmp_dir: &Path,
    started_at: u64,
    mode: &str,
    render: Option<RenderManifest<'_>>,
    include_jpg: bool,
    include_raw: bool,
    overwrite: bool,
    total: usize,
    on_progress: &mut impl FnMut(usize, usize, &str),
) -> ExportOutcome {
    if cancelled {
        // 取消：删临时目录，目标目录保持原样（零污染），移动模式下源文件也全部保留
        let _ = fs::remove_dir_all(tmp_dir);
        staging.mark_cancelled();
        staging.outcome.cancelled = true;
        write_export_manifest(
            target_folder,
            started_at,
            "cancelled",
            mode,
            render,
            include_jpg,
            include_raw,
            overwrite,
            &staging.manifest,
        );
        on_progress(total, total, "");
        return staging.outcome;
    }

    // 提交阶段：逐个原子搬迁。到这里视为已提交，不再响应取消 —— rename 是极快的
    // 元数据操作，中途停下反而制造半成品；要么全搬，要么（取消时）一个不搬。
    staging.commit(move_files);
    let _ = fs::remove_dir_all(tmp_dir);

    let status = if staging.outcome.failed.is_empty() {
        "completed"
    } else {
        "failed"
    };
    write_export_manifest(
        target_folder,
        started_at,
        status,
        mode,
        render,
        include_jpg,
        include_raw,
        overwrite,
        &staging.manifest,
    );
    on_progress(total, total, "");
    staging.outcome
}

/// 双 batch 命令共享的进度节流 emit 闭包构造器（issue #137）。
fn make_export_progress_emitter(app: tauri::AppHandle) -> impl FnMut(usize, usize, &str) {
    let mut throttle = ProgressThrottle::new();
    move |processed, total, current| {
        if throttle.should_emit("export", processed, total) {
            let _ = app.emit(
                "export-progress",
                ExportProgress {
                    processed,
                    total,
                    current: current.to_string(),
                },
            );
        }
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn batch_export_cmd(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    items: Vec<ExportItem>,
    target_folder: String,
    include_raw: bool,
    include_jpg: bool,
    overwrite: Option<bool>,
    move_files: Option<bool>,
    naming: Option<ExportNamingOptions>,
) -> Result<ExportOutcome, String> {
    // FR-09：导出与渲染共用 `export_cancel`，并发会互相抹掉取消请求。
    let _guard = state
        .tasks
        .try_begin(crate::taskgate::Activity::Export)
        .map_err(|e| e.to_string())?;
    let cancel = state.export_cancel.clone();
    cancel.store(false, Ordering::SeqCst); // 复位上一轮遗留的取消标志
    let app_for_progress = app.clone();
    // 缺省 false：老前端不传这个键时必须保持「从不覆盖」「复制不删源」的旧行为。
    let overwrite = overwrite.unwrap_or(false);
    let move_files = move_files.unwrap_or(false);

    blocking("批量导出任务异常", move || {
        export_items_with_options(
            items,
            Path::new(&target_folder),
            include_raw,
            include_jpg,
            overwrite,
            move_files,
            naming.as_ref(),
            &cancel,
            make_export_progress_emitter(app_for_progress),
        )
    })
    .await
}

pub fn export_items(
    items: Vec<ExportItem>,
    target_folder: &Path,
    include_raw: bool,
    include_jpg: bool,
    overwrite: bool,
    cancel: &AtomicBool,
    on_progress: impl FnMut(usize, usize, &str),
) -> Result<ExportOutcome, String> {
    export_items_with_options(
        items,
        target_folder,
        include_raw,
        include_jpg,
        overwrite,
        false,
        None,
        cancel,
        on_progress,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn export_items_with_options(
    items: Vec<ExportItem>,
    target_folder: &Path,
    include_raw: bool,
    include_jpg: bool,
    overwrite: bool,
    move_files: bool,
    naming: Option<&ExportNamingOptions>,
    cancel: &AtomicBool,
    mut on_progress: impl FnMut(usize, usize, &str),
) -> Result<ExportOutcome, String> {
    let PreparedExport {
        started_at,
        tmp_dir,
        resolved_sub_dirs,
        mut exif_caches,
    } = prepare_export_target(target_folder, &items, SrcOrder::JpgFirst, naming)?;

    let total = items.len();
    let success_result = if move_files { "moved" } else { "copied" };
    let manifest_mode = if move_files { "moved" } else { "copy" };
    let mut staging = ExportStaging {
        success_result,
        ..Default::default()
    };
    let mut claimed_stems: HashSet<(PathBuf, String)> = HashSet::new();
    let mut cancelled = false;

    'outer: for (idx, (item, sub_dir_res)) in items.iter().zip(resolved_sub_dirs).enumerate() {
        // 检查点①：每项迭代开头
        if cancel.load(Ordering::SeqCst) {
            cancelled = true;
            break;
        }
        on_progress(idx, total, item.base_name.as_str());

        let sub_dir = match sub_dir_res {
            Ok(dir) => dir,
            Err(reason) => {
                let src_label = item
                    .jpg_path
                    .as_deref()
                    .or(item.raw_path.as_deref())
                    .unwrap_or(&item.base_name);
                staging.record_failure(Path::new(src_label), Path::new(""), reason);
                continue;
            }
        };

        let custom_stem = match resolve_item_stem(
            item,
            idx,
            &sub_dir,
            naming,
            &mut claimed_stems,
            &mut exif_caches[idx],
        ) {
            Ok(stem) => stem,
            Err(reason) => {
                let src_label = item
                    .jpg_path
                    .as_deref()
                    .or(item.raw_path.as_deref())
                    .unwrap_or(&item.base_name);
                staging.record_failure(Path::new(src_label), Path::new(""), reason);
                continue;
            }
        };

        if include_jpg {
            if let Some(jpg_path_str) = &item.jpg_path {
                let jpg_src = Path::new(jpg_path_str);
                let jpg_idx = staging.stage(
                    jpg_src,
                    &sub_dir,
                    custom_stem.as_deref(),
                    &tmp_dir,
                    target_folder,
                    overwrite,
                );
                // issue #206：`.acr` 是非 RAW 宿主（JPG）的编辑旁车 —— 宿主被导出且
                // 同名 `.acr` 在盘上时一并复制/移动，命名随宿主；宿主被跳过 / 缺失时不带旁车。
                // RAW 不认 `.acr`，旁车不挂在 RAW 分支上。
                let acr_src = jpg_src.with_extension(crate::xmp::ACR_SIDECAR_EXTENSION);
                if acr_src.exists() {
                    let host_exported =
                        jpg_idx.is_some_and(|i| staging.manifest[i].result == success_result);
                    if host_exported {
                        staging.manifest[jpg_idx.unwrap()].copied_acr = true;
                        staging.stage(
                            &acr_src,
                            &sub_dir,
                            custom_stem.as_deref(),
                            &tmp_dir,
                            target_folder,
                            overwrite,
                        );
                    }
                    // 检查点②：JPG 旁车复制后
                    if cancel.load(Ordering::SeqCst) {
                        cancelled = true;
                        break 'outer;
                    }
                }
                // 检查点②：JPG 复制后
                if cancel.load(Ordering::SeqCst) {
                    cancelled = true;
                    break 'outer;
                }
            }
        }

        if include_raw {
            if let Some(raw_path_str) = &item.raw_path {
                let src = Path::new(raw_path_str);
                if src.exists() {
                    let raw_idx = staging.stage(
                        src,
                        &sub_dir,
                        custom_stem.as_deref(),
                        &tmp_dir,
                        target_folder,
                        overwrite,
                    );
                    // 检查点③：RAW 复制后
                    if cancel.load(Ordering::SeqCst) {
                        cancelled = true;
                        break 'outer;
                    }
                    // Also copy/move matching .xmp if exists（RAW 的旁车只有 .xmp；
                    // `.acr` 不属于 RAW，旁车在 JPG 分支处理，issue #206）。
                    let xmp_src = src.with_extension("xmp");
                    if xmp_src.exists() {
                        let raw_exported =
                            raw_idx.is_some_and(|i| staging.manifest[i].result == success_result);
                        if raw_exported {
                            staging.stage(
                                &xmp_src,
                                &sub_dir,
                                custom_stem.as_deref(),
                                &tmp_dir,
                                target_folder,
                                overwrite,
                            );
                        }
                        // 检查点④：XMP 复制后
                        if cancel.load(Ordering::SeqCst) {
                            cancelled = true;
                            break 'outer;
                        }
                    }
                }
            }
        }
    }

    Ok(finalize_export(
        staging,
        cancelled,
        move_files,
        target_folder,
        &tmp_dir,
        started_at,
        manifest_mode,
        None,
        include_jpg,
        include_raw,
        overwrite,
        total,
        &mut on_progress,
    ))
}

/// 成片渲染导出的**纯实现**（不含 tauri 命令属性，可直接被单测调用）。
///
/// `render` 是**注入的渲染器**：生产环境是 `lumen::export_photo`，单测是写固定
/// 字节的假实现。这样 R1–R9 全部能在没有 LUMEN 的机器上验证 —— 调色管线本身
/// 的正确性由 LUMEN 负责，宿主只对「文件有没有正确落地」负责。
///
/// 与 `export_items` 共享同一套收尾策略（临时目录 + 原子搬迁 + 取消零污染），
/// 差异只在「怎么产出临时文件」：复制是 `fs::copy`，成片是调渲染器。
/// 给一张**已渲染好**的临时成片加水印。
///
/// 只在 JPEG 上做：TIFF/DNG 要么是 16-bit 线性格式、要么走无损/封装，
/// 而我们的实现是「读出来 → 扩画布 → 重编码」，对它们要么根本不支持
/// （读不出 RGB8）、要么白白多压一次。
///
/// 失败**不连坐**：水印是装饰，成片本身已经渲染出来了。没加上就记一条
/// `warning`，这张照样导出去 —— 为了一条边框丢掉整张渲染结果才是真损失。
/// 返回 `None` 表示本批没要加水印（调用方据此把清单里那两个键整个省掉）。
fn apply_watermark(
    format: &str,
    plan: Option<&WatermarkPlan>,
    item: &ExportItem,
    cached_exif: &Option<Option<ExifData>>,
    tmp: &Path,
    quality: u8,
) -> Option<WatermarkOutcome> {
    let plan = plan.filter(|_| format == "jpg")?;
    // 优先复用已扫描/预解析阶段缓存的 EXIF；仅缓存槽为空时才回落单次读盘
    // （配对 JPG 优先 0.14 ms/张，RAW 兜底 11.1 ms/张）。
    let fetched_exif;
    let exif: Option<&ExifData> = match cached_exif {
        Some(cached) => cached.as_ref(),
        None => {
            fetched_exif = read_exif_for_export(item);
            fetched_exif.as_ref()
        }
    };
    match crate::watermark::apply_to_file(tmp, &plan.settings, quality, exif) {
        Ok(true) => Some(WatermarkOutcome::applied()),
        Ok(false) => Some(WatermarkOutcome::skipped("没有可写的拍摄参数")),
        Err(e) => {
            // 后台记全，清单里给人看的那份不带路径以外的噪音。
            eprintln!("[watermark] {} → {}", tmp.display(), e);
            Some(WatermarkOutcome::skipped(e))
        }
    }
}

/// 校验成片导出项的 `base_name` 必须是严格的单段普通文件名（防路径穿越 CWE-22）。
///
/// 拒绝空串、NUL 字节、任意平台路径分隔符（`/` 与 `\`）、Windows 盘符前缀（如 `C:foo`）、
/// `.` / `..`，以及 `Path::components()` 不恰好为单个 `Component::Normal` 的输入。
fn validate_export_base_name(base_name: &str) -> Result<(), String> {
    if base_name.is_empty() {
        return Err("无效的导出文件名：文件名不能为空，请检查源文件名后重试".to_string());
    }
    if base_name.contains('\0') || base_name.contains('/') || base_name.contains('\\') {
        return Err(format!(
            "无效的导出文件名「{}」：仅允许单个文件名，不能包含路径分隔符或空字符，请检查源文件名后重试",
            base_name
        ));
    }
    let bytes = base_name.as_bytes();
    let has_windows_drive_prefix =
        bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    if has_windows_drive_prefix || matches!(base_name, "." | "..") {
        return Err(format!(
            "无效的导出文件名「{}」：仅允许单个文件名，不能包含盘符或目录引用，请检查源文件名后重试",
            base_name
        ));
    }
    let mut components = Path::new(base_name).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => Ok(()),
        _ => Err(format!(
            "无效的导出文件名「{}」：仅允许单个普通文件名，请检查源文件名后重试",
            base_name
        )),
    }
}

/// 根据输出分辨率计算成片渲染的默认并发上限：
/// - 1:1 全分辨率（`long_edge.is_none()`）单张峰值约 761MB，上限 2 路以防 OOM；
/// - 缩边导出（`long_edge.is_some()`）内存占用显著更低，上限 4 路。
fn default_render_workers(long_edge: Option<u32>) -> usize {
    let cap = if long_edge.is_none() { 2 } else { 4 };
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(2)
        .clamp(1, cap)
}

struct RenderJob {
    idx: usize,
    src: PathBuf,
    dst: PathBuf,
    tmp: PathBuf,
    exif_cache: Option<Option<ExifData>>,
}

enum RenderSlotOutcome {
    Rendered {
        src: PathBuf,
        tmp: PathBuf,
        dst: PathBuf,
        watermark: Option<WatermarkOutcome>,
    },
    Skipped {
        src: PathBuf,
        dst: PathBuf,
    },
    Failed {
        src: PathBuf,
        dst: PathBuf,
        reason: String,
    },
}

/// `too_many_arguments` 豁免：十个参数依次是输出形态（format/quality/long_edge）、
/// 策略（overwrite）、取消（cancel）、水印方案，以及两个注入（render/on_progress）。
/// 收成 `Options` 结构体会让测试里每次调用多包一层，而这里最珍视的正是
/// 「九条契约测试直接调它」的形态。新增参数继续往后排，别插队。
#[allow(clippy::too_many_arguments)]
pub fn render_export_items(
    items: Vec<ExportItem>,
    target_folder: &Path,
    format: &str,
    quality: u8,
    long_edge: Option<u32>,
    overwrite: bool,
    cancel: &AtomicBool,
    // 水印方案参数**排在后面**：既有调用点只要多加一个 `None`，
    // 不必重排前八个实参（重排是静默错位，编译器看不出来）。
    watermark: Option<WatermarkPlan>,
    render: impl Fn(&Path, &Path) -> Result<(), String> + Sync,
    on_progress: impl FnMut(usize, usize, &str),
) -> Result<ExportOutcome, String> {
    render_export_items_with_options(
        items,
        target_folder,
        format,
        quality,
        long_edge,
        overwrite,
        None,
        cancel,
        watermark,
        render,
        on_progress,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn render_export_items_with_options(
    items: Vec<ExportItem>,
    target_folder: &Path,
    format: &str,
    quality: u8,
    long_edge: Option<u32>,
    overwrite: bool,
    naming: Option<&ExportNamingOptions>,
    cancel: &AtomicBool,
    watermark: Option<WatermarkPlan>,
    render: impl Fn(&Path, &Path) -> Result<(), String> + Sync,
    on_progress: impl FnMut(usize, usize, &str),
) -> Result<ExportOutcome, String> {
    render_export_items_with_workers(
        items,
        target_folder,
        format,
        quality,
        long_edge,
        overwrite,
        naming,
        cancel,
        watermark,
        default_render_workers(long_edge),
        render,
        on_progress,
    )
}

/// 内部可配置并发数的成片渲染导出入口（供确定性单测覆写 worker 数量）。
#[allow(clippy::too_many_arguments)]
pub(crate) fn render_export_items_with_workers(
    items: Vec<ExportItem>,
    target_folder: &Path,
    format: &str,
    quality: u8,
    long_edge: Option<u32>,
    overwrite: bool,
    naming: Option<&ExportNamingOptions>,
    cancel: &AtomicBool,
    watermark: Option<WatermarkPlan>,
    workers: usize,
    render: impl Fn(&Path, &Path) -> Result<(), String> + Sync,
    on_progress: impl FnMut(usize, usize, &str),
) -> Result<ExportOutcome, String> {
    let render_ref = &render;
    render_export_items_with_worker_sessions(
        items,
        target_folder,
        format,
        quality,
        long_edge,
        overwrite,
        naming,
        cancel,
        watermark,
        workers,
        || move |src: &Path, out: &Path| render_ref(src, out),
        on_progress,
    )
}

/// 内部可配置并发数与每线程会话状态的成片渲染导出入口。
///
/// 每条工作线程在 `std::thread::scope` 内调用一次 `make_worker()` 构造专属会话
/// （例如 `lumen::ExportWorkerSession`），跨该线程领取的全部照片复用并在线程退出前 `Drop`。
#[allow(clippy::too_many_arguments)]
pub(crate) fn render_export_items_with_worker_sessions<W>(
    items: Vec<ExportItem>,
    target_folder: &Path,
    format: &str,
    quality: u8,
    long_edge: Option<u32>,
    overwrite: bool,
    naming: Option<&ExportNamingOptions>,
    cancel: &AtomicBool,
    watermark: Option<WatermarkPlan>,
    workers: usize,
    make_worker: impl Fn() -> W + Sync,
    mut on_progress: impl FnMut(usize, usize, &str),
) -> Result<ExportOutcome, String>
where
    W: FnMut(&Path, &Path) -> Result<(), String>,
{
    // 与复制同款自检（源优先取 RAW，见 `SrcOrder::RawFirst`）：目标 == 源目录
    // 时 output 会落回源目录，同名就可能覆盖原片。命中即整体拒绝 —— 一张都不渲。
    let PreparedExport {
        started_at,
        tmp_dir,
        resolved_sub_dirs,
        mut exif_caches,
    } = prepare_export_target(target_folder, &items, SrcOrder::RawFirst, naming)?;

    let total = items.len();
    let mut staging = ExportStaging {
        success_result: "rendered",
        ..Default::default()
    };
    let mut claimed_stems: HashSet<(PathBuf, String)> = HashSet::new();
    let mut slots: Vec<Option<RenderSlotOutcome>> = (0..total).map(|_| None).collect();
    let mut render_jobs: Vec<RenderJob> = Vec::new();
    let mut processed = 0usize;
    let mut cancelled = false;

    // 阶段 1：串行预筛（文件名/子目录校验、源存在性、重复目标冲突、已存在跳过）。
    // 非法项与跳过项直接落位，不派给工作线程，同时保证重名编号顺序与输入一致。
    for (idx, (item, sub_dir_res)) in items.iter().zip(resolved_sub_dirs).enumerate() {
        if cancel.load(Ordering::SeqCst) {
            cancelled = true;
            break;
        }

        let src_label = item
            .raw_path
            .as_deref()
            .or(item.jpg_path.as_deref())
            .unwrap_or(&item.base_name);

        let sub_dir = match sub_dir_res {
            Ok(dir) => dir,
            Err(reason) => {
                slots[idx] = Some(RenderSlotOutcome::Failed {
                    src: PathBuf::from(src_label),
                    dst: PathBuf::new(),
                    reason,
                });
                processed += 1;
                on_progress(processed, total, item.base_name.as_str());
                continue;
            }
        };

        let custom_stem = match resolve_item_stem(
            item,
            idx,
            &sub_dir,
            naming,
            &mut claimed_stems,
            &mut exif_caches[idx],
        ) {
            Ok(stem) => stem,
            Err(reason) => {
                slots[idx] = Some(RenderSlotOutcome::Failed {
                    src: PathBuf::from(src_label),
                    dst: PathBuf::new(),
                    reason,
                });
                processed += 1;
                on_progress(processed, total, item.base_name.as_str());
                continue;
            }
        };

        let stem = match custom_stem {
            Some(s) => s,
            None => {
                if let Err(reason) = validate_export_base_name(&item.base_name) {
                    slots[idx] = Some(RenderSlotOutcome::Failed {
                        src: PathBuf::from(src_label),
                        dst: PathBuf::new(),
                        reason,
                    });
                    processed += 1;
                    on_progress(processed, total, item.base_name.as_str());
                    continue;
                }
                item.base_name.clone()
            }
        };

        let file_name = format!("{}.{}", stem, format);
        let dst = if sub_dir.as_os_str().is_empty() {
            target_folder.join(&file_name)
        } else {
            target_folder.join(&sub_dir).join(&file_name)
        };

        // 源：优先 RAW，其次 JPG。两者都没有 → 如实记失败。
        // 不静默跳过：用户勾了这张却什么都没得到，必须能看见原因。
        let Some(src) = item
            .raw_path
            .as_deref()
            .or(item.jpg_path.as_deref())
            .map(Path::new)
        else {
            slots[idx] = Some(RenderSlotOutcome::Failed {
                src: PathBuf::from(&item.base_name),
                dst,
                reason: "该项没有可用的源文件路径".to_string(),
            });
            processed += 1;
            on_progress(processed, total, item.base_name.as_str());
            continue;
        };
        if !src.exists() {
            slots[idx] = Some(RenderSlotOutcome::Failed {
                src: src.to_path_buf(),
                dst,
                reason: "源文件不存在".to_string(),
            });
            processed += 1;
            on_progress(processed, total, item.base_name.as_str());
            continue;
        }
        if !staging.claimed_dsts.insert(dst.clone()) {
            slots[idx] = Some(RenderSlotOutcome::Failed {
                src: src.to_path_buf(),
                dst,
                reason: "目标路径与本批次其他文件冲突，已跳过以防覆盖".to_string(),
            });
            processed += 1;
            on_progress(processed, total, item.base_name.as_str());
            continue;
        }
        // 目标同名且**不覆盖**：计入 skipped 且不调用渲染器 —— 渲染一张注定被
        // 丢弃的图在大图上是几秒到几十秒的纯浪费。覆盖模式下必须照常渲染，
        // 否则「调色 → 再导出」永远拿不到新版本。
        if dst.exists() && !overwrite {
            slots[idx] = Some(RenderSlotOutcome::Skipped {
                src: src.to_path_buf(),
                dst,
            });
            processed += 1;
            on_progress(processed, total, item.base_name.as_str());
            continue;
        }

        // 临时文件用 `<idx>_<stem>.<format>` 落在 `tmp_dir` 根下，彻底消除同名冲突，
        // 最终搬迁目标仍保持 `dst`（含子目录）不变。
        let tmp = tmp_dir.join(format!("{}_{}.{}", idx, stem, format));
        render_jobs.push(RenderJob {
            idx,
            src: src.to_path_buf(),
            dst,
            tmp,
            exif_cache: exif_caches[idx].take(),
        });
    }

    // 阶段 2：有界工作线程池并发执行渲染与水印，结果通过 mpsc 回传给协调线程单调汇报进度。
    if !cancelled && !render_jobs.is_empty() {
        let worker_count = workers.max(1).min(render_jobs.len());
        let cursor = AtomicUsize::new(0);
        let (tx, rx) = mpsc::channel::<(usize, RenderSlotOutcome)>();
        let items_ref = &items;
        let jobs_ref = &render_jobs;
        let watermark_ref = watermark.as_ref();
        let make_worker_ref = &make_worker;

        std::thread::scope(|s| {
            for _ in 0..worker_count {
                let tx_worker = tx.clone();
                let cursor_ref = &cursor;
                s.spawn(move || {
                    let mut render_one = make_worker_ref();
                    loop {
                        if cancel.load(Ordering::SeqCst) {
                            break;
                        }
                        let job_idx = cursor_ref.fetch_add(1, Ordering::SeqCst);
                        if job_idx >= jobs_ref.len() {
                            break;
                        }
                        let job = &jobs_ref[job_idx];
                        let outcome = match render_one(&job.src, &job.tmp) {
                            Ok(()) => {
                                // 渲染器说成功但没写盘（磁盘满 / 输出被拒）：绝不能算已导出。
                                if job.tmp.is_file() {
                                    let note = if cancel.load(Ordering::SeqCst) {
                                        None
                                    } else {
                                        apply_watermark(
                                            format,
                                            watermark_ref,
                                            &items_ref[job.idx],
                                            &job.exif_cache,
                                            &job.tmp,
                                            quality,
                                        )
                                    };
                                    RenderSlotOutcome::Rendered {
                                        src: job.src.clone(),
                                        tmp: job.tmp.clone(),
                                        dst: job.dst.clone(),
                                        watermark: note,
                                    }
                                } else {
                                    RenderSlotOutcome::Failed {
                                        src: job.src.clone(),
                                        dst: job.dst.clone(),
                                        reason: "渲染器返回成功但未写出文件".to_string(),
                                    }
                                }
                            }
                            Err(e) => RenderSlotOutcome::Failed {
                                src: job.src.clone(),
                                dst: job.dst.clone(),
                                reason: e,
                            },
                        };
                        if tx_worker.send((job.idx, outcome)).is_err() {
                            break;
                        }
                    }
                    // render_one 在作用域末尾 Drop，关闭该 worker 的 stdin 并干净结束子进程。
                });
            }
            drop(tx);

            for (idx, outcome) in rx {
                slots[idx] = Some(outcome);
                processed += 1;
                on_progress(processed, total, items_ref[idx].base_name.as_str());
            }
        });

        if cancel.load(Ordering::SeqCst) {
            cancelled = true;
        }
    }

    // 阶段 3：严格按输入下标 `0..items.len()` 归并结果进 `ExportStaging`，确保清单与失败顺序稳定。
    for slot in slots.into_iter().flatten() {
        match slot {
            RenderSlotOutcome::Rendered {
                src,
                tmp,
                dst,
                watermark,
            } => staging.stage_rendered(&src, &tmp, &dst, watermark),
            RenderSlotOutcome::Skipped { src, dst } => {
                staging.outcome.skipped += 1;
                staging.manifest.push(ExportManifestItem {
                    src: src.to_string_lossy().to_string(),
                    dst: dst.to_string_lossy().to_string(),
                    result: "skipped".to_string(),
                    error: None,
                    watermark: None,
                    warning: None,
                    copied_acr: false,
                });
            }
            RenderSlotOutcome::Failed { src, dst, reason } => {
                staging.record_failure(&src, &dst, reason);
            }
        }
    }

    let render_meta = RenderManifest {
        format,
        quality,
        long_edge,
        // 水印配置也留档：日后拿到这张清单要能回答「这批图的边框是什么配色、
        // 多宽」。没有加水印时整个键省掉，清单不撒谎也没有多余噪音。
        watermark: watermark.as_ref().map(|p| WatermarkManifest {
            preset: p.settings.preset.as_str(),
            size: p.settings.size,
        }),
    };

    Ok(finalize_export(
        staging,
        cancelled,
        false,
        target_folder,
        &tmp_dir,
        started_at,
        "render",
        Some(render_meta),
        false,
        false,
        overwrite,
        total,
        &mut on_progress,
    ))
}

/// 前端传来的水印选项（`batch_render_export_cmd` 的第九个参数）。
///
/// 每个键都有缺省，所以老前端一个都不传也不会坏 —— 整键缺席等于
/// 「没要水印」，部分缺席等于「按缺省补全」。
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatermarkOptions {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_watermark_preset")]
    pub preset: String,
    #[serde(default = "default_watermark_size")]
    pub size: f32,
}

fn default_watermark_preset() -> String {
    crate::watermark::PRESET_NAMES[0].to_string()
}

fn default_watermark_size() -> f32 {
    14.0
}

/// 把前端选项翻成可执行的方案；翻不动就**整批拒绝**。
///
/// 为什么在这里早失败，而不是循环里逐张降级：拿不到字体会让 200 条同义
/// warning 各说一遍「找不到字体」，而一次说清「系统没有中文字体，可关闭
/// 水印后导出」才有用。预设名拼错同理 —— 用户要看见「没生效」，
/// 而不是悄悄拿到另一种配色。
///
/// 格式不匹配（TIFF/DNG）**不算错误**：返回 `None`，UI 侧本就不在非 JPEG
/// 时展示水印区，这里是给绕过 UI 的直接调用留的兜底。
fn resolve_watermark(
    format: &str,
    requested: Option<&WatermarkOptions>,
    quality: u8,
) -> Result<Option<WatermarkPlan>, String> {
    let Some(req) = requested else {
        return Ok(None);
    };
    if !req.enabled || format != "jpg" {
        return Ok(None);
    }
    let Some(preset) = crate::watermark::WatermarkPreset::parse(&req.preset) else {
        return Err(format!(
            "未知的水印配色「{}」，可选：{}",
            req.preset,
            crate::watermark::PRESET_NAMES.join(" / ")
        ));
    };
    let size = crate::watermark::validate_size(req.size)?;
    // 前置字体检查：宁可整批不开工，也不要 200 张图各自悄悄少个水印。
    // 放在 preset/size 校验之后 —— 配置本身不对时先报配置的错。
    crate::watermark::require_font()?;
    Ok(Some(WatermarkPlan {
        settings: crate::watermark::WatermarkSettings { preset, size },
        quality,
    }))
}

/// 成片渲染导出命令（薄封装：读设置 → 定位引擎 → 阻塞线程跑纯实现）。
///
/// `too_many_arguments` 豁免：这九个参数是**前端 IPC 的契约**（Tauri 按名取键，
/// `src/services/api.ts` 逐个透传）。拆成结构体会同时改前端的调用形状，收益只是
/// 让 lint 闭嘴；真正的参数收敛发生在下方纯实现 `render_export_items` 里。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn batch_render_export_cmd(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    items: Vec<ExportItem>,
    target_folder: String,
    format: String,
    quality: Option<u8>,
    long_edge: Option<u32>,
    overwrite: Option<bool>,
    // 边框水印：整个键缺席 = 不加，`enabled=false` = 不加。
    watermark: Option<WatermarkOptions>,
    naming: Option<ExportNamingOptions>,
) -> Result<ExportOutcome, String> {
    // 白名单：UI 只暴露这三种。放行任意扩展名会让渲染器收到它不支持的目标格式，
    // 报错发生在渲染中途而不是调用前。
    if !matches!(format.as_str(), "jpg" | "tif" | "dng") {
        return Err(format!("不支持的成片格式: {}", format));
    }

    // FR-09：渲染与 AI 共用 LUMEN 常驻进程的编辑态，必须串行。
    let _guard = state
        .tasks
        .try_begin(crate::taskgate::Activity::Render)
        .map_err(|e| e.to_string())?;

    let db = state.db.clone();
    let quality = quality.unwrap_or(92);
    // 缺省 false：老前端不传这个键时必须保持「从不覆盖」的旧行为。
    let overwrite = overwrite.unwrap_or(false);
    let cancel = state.export_cancel.clone();
    cancel.store(false, Ordering::SeqCst); // 复位上一轮遗留的取消标志
    let app_for_progress = app.clone();

    blocking("渲染导出任务异常", move || {
        let settings = db.load_settings()?;
        // 引擎不可用 → 立即失败，**绝不静默回退到复制**。
        // 用户要的是调色成片，悄悄给他一堆未调色的原片是最糟的结果。
        let exe = super::require_lumen(&settings)?;
        let plan = resolve_watermark(&format, watermark.as_ref(), quality)?;
        render_export_items_with_worker_sessions(
            items,
            Path::new(&target_folder),
            &format,
            quality,
            long_edge,
            overwrite,
            naming.as_ref(),
            &cancel,
            plan,
            default_render_workers(long_edge),
            || {
                let mut session = lumen::ExportWorkerSession::new(exe.clone());
                move |src: &Path, out: &Path| {
                    session
                        .export_photo(
                            &src.to_string_lossy(),
                            &out.to_string_lossy(),
                            quality,
                            long_edge,
                        )
                        .map(|_| ())
                        .map_err(|e| e.to_string())
                }
            },
            make_export_progress_emitter(app_for_progress),
        )
    })
    .await
}

/// 导出逻辑的单测（FE-07 从 commands.rs 的 `mod tests` 归位到此）。
///
/// 与被测物同模块：`export_items` 与清单常量都在本文件。断言口径
/// （拒绝同目录 / 跳过同名 / 失败记账 / 取消零污染 / 预置文件不动）
/// 与迁移前逐字一致。
#[cfg(test)]
mod tests {
    use super::*;


    /// 造一个唯一临时子目录（进程 id + 纳秒时间戳，避免并发/重复运行撞名）。
    fn unique_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "gallery_export_test_{}_{}_{}",
            tag,
            std::process::id(),
            nanos
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn item_with_jpg(path: &Path) -> ExportItem {
        ExportItem {
            base_name: path
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default(),
            jpg_path: Some(path.to_string_lossy().to_string()),
            raw_path: None,
            ..Default::default()
        }
    }

    /// 只给 RAW 的项（成片模式的典型输入：从 RAW 渲染）。
    fn item_with_raw(base_name: &str, raw: &Path) -> ExportItem {
        ExportItem {
            base_name: base_name.to_string(),
            jpg_path: None,
            raw_path: Some(raw.to_string_lossy().to_string()),
            ..Default::default()
        }
    }

    /// 读回清单 JSON。
    fn read_manifest(dir: &Path) -> serde_json::Value {
        serde_json::from_slice(&fs::read(dir.join(EXPORT_MANIFEST_NAME)).unwrap()).unwrap()
    }

    /// 列出目录里的文件名（排序，便于断言）。
    fn dir_entries(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        v.sort();
        v
    }

    /// 目标目录 == 源目录时必须整体拒绝，且**源文件字节数/内容不变**。
    /// 修复前：`fs::copy(src, src)` 会把源文件截断（清空）。
    #[test]
    fn export_rejects_target_equal_to_source_dir() {
        let dir = unique_dir("reject_same");
        let jpg = dir.join("IMG_0001.jpg");
        let payload = vec![0x41u8; 64]; // 几十字节的假 JPG
        fs::write(&jpg, &payload).unwrap();
        let before = fs::metadata(&jpg).unwrap().len();

        let items = vec![item_with_jpg(&jpg)];
        let no_cancel = AtomicBool::new(false);
        let res = export_items(items, &dir, false, true, false, &no_cancel, |_, _, _| {});

        assert!(res.is_err(), "目标==源目录时必须整体拒绝");
        assert_eq!(
            res.unwrap_err(),
            "导出目标不能是源照片所在目录，请另选一个目标文件夹"
        );
        assert_eq!(
            fs::metadata(&jpg).unwrap().len(),
            before,
            "源文件字节数不得改变"
        );
        assert_eq!(fs::read(&jpg).unwrap(), payload, "源文件内容不得改变");

        let _ = fs::remove_dir_all(&dir);
    }

    /// 目标目录已存在同名（但内容不同）文件时：跳过、不覆盖、计入 skipped。
    #[test]
    fn export_skips_existing_same_name_file() {
        let src_dir = unique_dir("skip_src");
        let dst_dir = unique_dir("skip_dst");

        let src_jpg = src_dir.join("IMG_0002.jpg");
        fs::write(&src_jpg, b"SRC-CONTENT").unwrap();

        let dst_jpg = dst_dir.join("IMG_0002.jpg");
        fs::write(&dst_jpg, b"EXISTING-DIFFERENT").unwrap();

        let items = vec![item_with_jpg(&src_jpg)];
        let no_cancel = AtomicBool::new(false);
        let outcome =
            export_items(items, &dst_dir, false, true, false, &no_cancel, |_, _, _| {}).expect("不应报错");

        assert_eq!(outcome.exported, 0, "不应复制");
        assert_eq!(outcome.skipped, 1, "同名文件应计入 skipped");
        assert!(outcome.failed.is_empty(), "不应有失败");
        assert!(!outcome.cancelled, "未取消");
        assert_eq!(
            fs::read(&dst_jpg).unwrap(),
            b"EXISTING-DIFFERENT",
            "已存在的同名文件不得被覆盖"
        );
        // 临时目录必须已被清理
        assert!(
            !dir_entries(&dst_dir)
                .iter()
                .any(|n| n.starts_with(EXPORT_TMP_PREFIX)),
            "提交后不得残留临时目录"
        );

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    /// 覆盖模式：同名文件被**替换**（而非 skipped），且清单记下 `overwrite: true`。
    ///
    /// 这条守的是「调色 → 导出 → 再调 → 再导出」—— 没有它，第二次导出全部
    /// skipped，用户拿到的仍是上一版。
    #[test]
    fn export_overwrite_replaces_existing_same_name_file() {
        let src_dir = unique_dir("ow_src");
        let dst_dir = unique_dir("ow_dst");

        let src_jpg = src_dir.join("IMG_0002.jpg");
        fs::write(&src_jpg, b"SRC-NEW-VERSION").unwrap();

        let dst_jpg = dst_dir.join("IMG_0002.jpg");
        fs::write(&dst_jpg, b"EXISTING-OLD").unwrap();

        let items = vec![item_with_jpg(&src_jpg)];
        let no_cancel = AtomicBool::new(false);
        let outcome = export_items(items, &dst_dir, false, true, true, &no_cancel, |_, _, _| {})
            .expect("不应报错");

        assert_eq!(outcome.exported, 1, "覆盖模式下应计入已导出");
        assert_eq!(outcome.skipped, 0, "覆盖模式下不该再记 skipped");
        assert!(outcome.failed.is_empty(), "不应有失败");
        assert_eq!(
            fs::read(&dst_jpg).unwrap(),
            b"SRC-NEW-VERSION",
            "同名文件必须被新内容替换"
        );
        assert!(
            !dir_entries(&dst_dir)
                .iter()
                .any(|n| n.starts_with(EXPORT_TMP_PREFIX)),
            "提交后不得残留临时目录"
        );
        // 清单是事后追责的唯一凭据：必须能看出这批是覆盖模式跑的
        assert_eq!(read_manifest(&dst_dir)["overwrite"], true);

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    /// 复制失败（源是同名的目录 → `fs::copy` 报错）应计入 failed，不再静默吞掉。
    #[test]
    fn export_reports_copy_failure() {
        let src_dir = unique_dir("fail_src");
        let dst_dir = unique_dir("fail_dst");

        // 名为 IMG_0003.jpg 的目录：exists() 为真、file_name 有值，但 fs::copy 必失败。
        let bogus = src_dir.join("IMG_0003.jpg");
        fs::create_dir_all(&bogus).unwrap();

        let items = vec![item_with_jpg(&bogus)];
        let no_cancel = AtomicBool::new(false);
        let outcome = export_items(items, &dst_dir, false, true, false, &no_cancel, |_, _, _| {})
            .expect("整体不应报错");

        assert_eq!(outcome.exported, 0);
        assert!(!outcome.failed.is_empty(), "复制失败应计入 failed");
        assert_eq!(outcome.failed[0].path, bogus.to_string_lossy().to_string());

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    /// 成功导出：清单文件内容正确（version/status/includeJpg/items）。
    #[test]
    fn export_writes_manifest_on_success() {
        let src_dir = unique_dir("manifest_src");
        let dst_dir = unique_dir("manifest_dst");
        let jpg = src_dir.join("IMG_0007.jpg");
        fs::write(&jpg, b"CONTENT-7").unwrap();

        let items = vec![item_with_jpg(&jpg)];
        let no_cancel = AtomicBool::new(false);
        let outcome =
            export_items(items, &dst_dir, false, true, false, &no_cancel, |_, _, _| {}).expect("不应报错");

        assert_eq!(outcome.exported, 1);
        assert!(!outcome.cancelled);

        let manifest_path = dst_dir.join(EXPORT_MANIFEST_NAME);
        assert!(manifest_path.is_file(), "清单文件必须存在");
        let json: serde_json::Value =
            serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
        assert_eq!(json["version"], 1);
        assert_eq!(json["status"], "completed");
        assert_eq!(json["includeJpg"], true);
        assert_eq!(json["includeRaw"], false);
        assert!(json["startedAt"].is_number());
        assert!(json["finishedAt"].is_number());
        let items_json = json["items"].as_array().unwrap();
        assert_eq!(items_json.len(), 1);
        assert_eq!(items_json[0]["result"], "copied");
        assert_eq!(items_json[0]["src"], jpg.to_string_lossy().to_string());

        // 真正的目标文件也落地了
        assert_eq!(
            fs::read(dst_dir.join("IMG_0007.jpg")).unwrap(),
            b"CONTENT-7"
        );

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    /// #132：RAW 旁存在 `.xmp` 时跟 RAW 一起复制进目标目录。
    ///
    /// 前端 `useExportForm.ts:270-278` 的 `expectedFileCount` 把第三个文件
    ///（RAW + XMP + JPG）算进了 footer「共 N 个文件」；后端这边要在真盘上
    /// 把它钉住，删掉 XMP 段 `stage`（`export_items` 544-548）必须变红。
    #[test]
    fn export_copies_xmp_sidecar_alongside_raw() {
        let src_dir = unique_dir("xmp_src");
        let dst_dir = unique_dir("xmp_dst");

        let raw = src_dir.join("IMG_0009.NEF");
        fs::write(&raw, b"RAW-9").unwrap();
        let xmp = src_dir.join("IMG_0009.xmp");
        fs::write(&xmp, b"XMP-9").unwrap();
        let jpg = src_dir.join("IMG_0009.jpg");
        fs::write(&jpg, b"JPG-9").unwrap();

        let items = vec![ExportItem {
            base_name: "IMG_0009".to_string(),
            jpg_path: Some(jpg.to_string_lossy().to_string()),
            raw_path: Some(raw.to_string_lossy().to_string()),
            ..Default::default()
        }];
        let no_cancel = AtomicBool::new(false);
        let outcome = export_items(items, &dst_dir, true, true, false, &no_cancel, |_, _, _| {})
            .expect("不应报错");

        assert_eq!(outcome.exported, 3, "RAW + XMP + JPG 应各计一次");
        assert!(outcome.failed.is_empty(), "不应有失败");
        assert_eq!(fs::read(dst_dir.join("IMG_0009.NEF")).unwrap(), b"RAW-9");
        assert_eq!(
            fs::read(dst_dir.join("IMG_0009.xmp")).unwrap(),
            b"XMP-9",
            "侧车内容必须原样落地"
        );
        assert_eq!(fs::read(dst_dir.join("IMG_0009.jpg")).unwrap(), b"JPG-9");

        // 清单里应有三条 `copied`，XMP 不是附赠品而是正式账目
        let json = read_manifest(&dst_dir);
        assert_eq!(json["items"].as_array().unwrap().len(), 3);

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    /// #132：RAW 旁无 `.xmp` 时不凭空产生第三个文件。
    ///
    /// 与上条同夹具只删 `.xmp`：`exported` 应从 3 降到 2，目标目录不得出现
    /// `.xmp`。两条合起来锁死「有则 +1、无则 +0」，变异删 `stage` 分支时
    /// 第一条必红、第二条不受影响（仍绿），不会误报。
    #[test]
    fn export_without_xmp_copies_only_raw_and_jpg() {
        let src_dir = unique_dir("xmp_none_src");
        let dst_dir = unique_dir("xmp_none_dst");

        let raw = src_dir.join("IMG_0010.NEF");
        fs::write(&raw, b"RAW-10").unwrap();
        let jpg = src_dir.join("IMG_0010.jpg");
        fs::write(&jpg, b"JPG-10").unwrap();

        let items = vec![ExportItem {
            base_name: "IMG_0010".to_string(),
            jpg_path: Some(jpg.to_string_lossy().to_string()),
            raw_path: Some(raw.to_string_lossy().to_string()),
            ..Default::default()
        }];
        let no_cancel = AtomicBool::new(false);
        let outcome = export_items(items, &dst_dir, true, true, false, &no_cancel, |_, _, _| {})
            .expect("不应报错");

        assert_eq!(outcome.exported, 2, "无 XMP 时只剩 RAW + JPG");
        assert!(
            !dst_dir.join("IMG_0010.xmp").exists(),
            "目标目录不得出现 .xmp"
        );

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    /// #132 跨语言契约（后端侧）：前端 `expectedFileCount` == 本端 `exported`。
    ///
    /// 同一张输入表在 `useExportForm.test.ts` 的 `expectedFileCount 跨语言契约`
    /// 里各写一份（不做代码生成，只对同一组数字各自断言）。 steady 状态下
    /// 扫描快照 `hasXmp` == 落盘 `exists()` 时两端数字必须相等。
    ///
    /// 分叉裁决：`hasXmp=false` 但盘上有 `.xmp`（扫描后新增侧车）时，
    /// **以后端 `exists()` 为准**——前端 footer 会少算一张直到下次扫描，
    /// 这是两套实现的已知可观察分叉，不是 bug。本表最后一行 pin 住该裁决。
    #[test]
    fn export_expected_file_count_contract_table() {
        // (有 JPG, 有 RAW, 盘上有 RAW 同名 .xmp, 盘上有宿主同名 .acr, 勾 RAW, 勾 JPG, 期望 exported)
        // 期望数 = 前端 useExportForm.ts 规则：raw=勾RAW&&有RAW?1:0,
        // xmp=勾RAW&&有RAW&&有XMP?1:0, jpg=勾JPG&&有JPG?1:0,
        // acr=勾JPG&&有JPG&&有Acr?1:0，四者相加。
        // issue #206：`.acr` 只跟非 RAW 宿主（JPG）；RAW 旁误放的 `.acr` 不复制。
        let cases: &[(bool, bool, bool, bool, bool, bool, usize)] = &[
            (true, true, true, false, true, true, 3), // RAW+XMP+JPG 全在、全勾
            (true, true, false, false, true, true, 2), // 无 XMP
            (true, true, true, false, false, true, 1), // 不勾 RAW 时 XMP 跟 RAW 一起消失
            (true, false, false, false, true, true, 1), // 无 RAW 的组：只剩 JPG（XMP 只跟 RAW 走）
            (false, true, true, false, true, false, 2), // 无 JPG：RAW + XMP
            (true, true, true, false, true, false, 2), // 不勾 JPG：RAW + XMP
            (true, true, false, true, true, true, 3), // RAW + JPG + JPG 旁 .acr
            (true, false, false, true, false, true, 2), // JPG + JPG 旁 .acr
            (false, true, false, true, true, false, 1), // RAW 旁 .acr 是异常旁车，不复制
            (true, false, false, false, false, true, 1), // JPG 无 .acr
        ];
        for (
            i,
            &(_has_jpg, has_raw, xmp_on_disk, acr_on_disk, include_raw, include_jpg, expected),
        ) in cases.iter().enumerate()
        {
            let tag = format!("contract_{}", i);
            let src_dir = unique_dir(&format!("{}_src", tag));
            let dst_dir = unique_dir(&format!("{}_dst", tag));
            let base = format!("IMG_C{}", i);
            let jpg_path = if _has_jpg {
                let p = src_dir.join(format!("{}.jpg", base));
                fs::write(&p, b"JPG").unwrap();
                Some(p.to_string_lossy().to_string())
            } else {
                None
            };
            let raw_path = if has_raw {
                let p = src_dir.join(format!("{}.NEF", base));
                fs::write(&p, b"RAW").unwrap();
                if xmp_on_disk {
                    fs::write(src_dir.join(format!("{}.xmp", base)), b"XMP").unwrap();
                }
                Some(p.to_string_lossy().to_string())
            } else {
                None
            };
            // `.acr` 跟宿主：有 JPG 就落 JPG 旁；无 JPG（RAW-only）落 RAW 旁，
            // 用于钉死「RAW 不认 .acr」这条异常分支。
            if acr_on_disk {
                let acr_host = jpg_path
                    .as_deref()
                    .map(Path::new)
                    .or(raw_path.as_deref().map(Path::new));
                if let Some(host) = acr_host {
                    fs::write(host.with_extension("acr"), b"ACR").unwrap();
                }
            }
            let items = vec![ExportItem {
                base_name: base,
                jpg_path,
                raw_path,
                ..Default::default()
            }];
            let no_cancel = AtomicBool::new(false);
            let outcome = export_items(
                items,
                &dst_dir,
                include_raw,
                include_jpg,
                false,
                &no_cancel,
                |_, _, _| {},
            )
            .expect("不应报错");
            assert_eq!(
                outcome.exported, expected,
                "表行 {} 前端预测应与后端 exported 相等",
                i
            );
            assert!(outcome.failed.is_empty(), "表行 {} 不应有失败", i);
            let _ = fs::remove_dir_all(&src_dir);
            let _ = fs::remove_dir_all(&dst_dir);
        }
    }

    /// #132 分叉裁决 pin：快照 `hasXmp=false` 但 `.xmp` 在可用例。
    ///
    /// 场景：扫描时组内无 XMP（前端 `hasXmp=false` 预测 2），随后用户用
    /// 其他工具补了 `.xmp` 未重扫。后端以落盘 `exists()` 为准导出 3 个，
    /// 与前端预测分叉——**以后端为准**，footer 的少算等重扫后自然收敛。
    /// 前端侧对应行在 `useExportForm.test.ts` 跨语言契约里 pin 住「预测是 2」，
    /// 两行合起来证明分叉已知且已裁决，而非任一侧计数写错。
    #[test]
    fn export_xmp_divergence_prefers_disk_exists() {
        let src_dir = unique_dir("diverge_src");
        let dst_dir = unique_dir("diverge_dst");

        let raw = src_dir.join("IMG_0011.NEF");
        fs::write(&raw, b"RAW-11").unwrap();
        fs::write(src_dir.join("IMG_0011.xmp"), b"XMP-11").unwrap();
        let jpg = src_dir.join("IMG_0011.jpg");
        fs::write(&jpg, b"JPG-11").unwrap();

        let items = vec![ExportItem {
            base_name: "IMG_0011".to_string(),
            jpg_path: Some(jpg.to_string_lossy().to_string()),
            raw_path: Some(raw.to_string_lossy().to_string()),
            ..Default::default()
        }];
        let no_cancel = AtomicBool::new(false);
        let outcome = export_items(items, &dst_dir, true, true, false, &no_cancel, |_, _, _| {})
            .expect("不应报错");

        assert_eq!(
            outcome.exported, 3,
            "以盘为准：快照 hasXmp=false 但 .xmp 在盘上，仍导出 3 个"
        );
        assert!(dst_dir.join("IMG_0011.xmp").exists(), "分叉时 XMP 必须落地");

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    /// issue #206（口径半壁）：`.acr` 是非 RAW 宿主（JPG）的编辑旁车。
    /// 宿主 JPG 被导出、同名 `.acr` 在盘上时一并复制，命名随宿主，`exported` +1。
    #[test]
    fn export_jpg_acr_copied_alongside_host() {
        let src_dir = unique_dir("acr_jpg_src");
        let dst_dir = unique_dir("acr_jpg_dst");
        let jpg = src_dir.join("IMG_2001.jpg");
        let acr = src_dir.join("IMG_2001.acr");
        fs::write(&jpg, b"JPG-BYTES").unwrap();
        fs::write(&acr, b"ACR-BYTES").unwrap();

        let items = vec![item_with_jpg(&jpg)];
        let no_cancel = AtomicBool::new(false);
        let outcome = export_items(
            items,
            &dst_dir,
            false,
            true,
            false,
            &no_cancel,
            |_, _, _| {},
        )
        .expect("不应报错");

        assert_eq!(outcome.exported, 2, "宿主 JPG + 同名 .acr 各计一个文件");
        assert!(outcome.failed.is_empty(), "不应有失败");
        let mut entries = dir_entries(&dst_dir);
        entries.retain(|n| n != EXPORT_MANIFEST_NAME);
        assert_eq!(
            entries,
            vec!["IMG_2001.acr".to_string(), "IMG_2001.jpg".to_string()]
        );
        assert_eq!(
            fs::read(dst_dir.join("IMG_2001.acr")).unwrap(),
            b"ACR-BYTES",
            ".acr 内容必须原样落地"
        );

        let manifest = read_manifest(&dst_dir);
        let rows = manifest["items"].as_array().unwrap();
        let jpg_row = rows
            .iter()
            .find(|it| it["dst"].as_str().unwrap().ends_with(".jpg"))
            .expect("JPG 宿主账目行");
        assert_eq!(jpg_row["copiedAcr"], serde_json::Value::Bool(true));

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    /// issue #206：JPG 宿主旁没有 `.acr` 时只导出 JPG，清单不出现 `copiedAcr` 键。
    #[test]
    fn export_jpg_without_acr_copies_only_jpg() {
        let src_dir = unique_dir("acr_none_src");
        let dst_dir = unique_dir("acr_none_dst");
        let jpg = src_dir.join("IMG_2002.jpg");
        fs::write(&jpg, b"JPG-BYTES").unwrap();

        let items = vec![item_with_jpg(&jpg)];
        let no_cancel = AtomicBool::new(false);
        let outcome = export_items(
            items,
            &dst_dir,
            false,
            true,
            false,
            &no_cancel,
            |_, _, _| {},
        )
        .expect("不应报错");

        assert_eq!(outcome.exported, 1, "无 .acr 时只计 JPG 本体");
        assert!(outcome.failed.is_empty());
        let mut entries = dir_entries(&dst_dir);
        entries.retain(|n| n != EXPORT_MANIFEST_NAME);
        assert_eq!(entries, vec!["IMG_2002.jpg".to_string()]);

        let manifest = read_manifest(&dst_dir);
        let rows = manifest["items"].as_array().unwrap();
        assert!(
            rows.iter().all(|it| it.get("copiedAcr").is_none()),
            "本批未涉及 .acr，清单不得出现 copiedAcr 键"
        );

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    /// issue #206：RAW 不认 `.acr`。人为在 RAW 旁放同名 `.acr`（异常场景），
    /// 导出时不得把它当成 RAW 旁车复制出去。
    #[test]
    fn export_raw_side_acr_is_not_copied() {
        let src_dir = unique_dir("acr_raw_src");
        let dst_dir = unique_dir("acr_raw_dst");
        let raw = src_dir.join("IMG_2003.NEF");
        let raw_acr = src_dir.join("IMG_2003.acr");
        fs::write(&raw, b"RAW-BYTES").unwrap();
        fs::write(&raw_acr, b"ACR-BYTES").unwrap();

        let items = vec![item_with_raw("IMG_2003", &raw)];
        let no_cancel = AtomicBool::new(false);
        let outcome = export_items(
            items,
            &dst_dir,
            true,
            false,
            false,
            &no_cancel,
            |_, _, _| {},
        )
        .expect("不应报错");

        assert_eq!(outcome.exported, 1, "RAW 旁的 .acr 不复制，只计 RAW 本体");
        assert!(outcome.failed.is_empty());
        let mut entries = dir_entries(&dst_dir);
        entries.retain(|n| n != EXPORT_MANIFEST_NAME);
        assert_eq!(entries, vec!["IMG_2003.NEF".to_string()]);
        assert!(
            !dst_dir.join("IMG_2003.acr").exists(),
            "RAW 旁 .acr 不得落地"
        );

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    /// issue #206：`.acr` 在盘上但宿主文件不存在（孤儿旁车）→ 不导出、不报错。
    #[test]
    fn export_orphan_acr_without_host_is_skipped() {
        let src_dir = unique_dir("acr_orphan_src");
        let dst_dir = unique_dir("acr_orphan_dst");
        let orphan_acr = src_dir.join("IMG_2004.acr");
        fs::write(&orphan_acr, b"ACR-BYTES").unwrap();
        let missing_jpg = src_dir.join("IMG_2004.jpg");

        let items = vec![ExportItem {
            base_name: "IMG_2004".to_string(),
            jpg_path: Some(missing_jpg.to_string_lossy().to_string()),
            raw_path: None,
            ..Default::default()
        }];
        let no_cancel = AtomicBool::new(false);
        let outcome = export_items(
            items,
            &dst_dir,
            false,
            true,
            false,
            &no_cancel,
            |_, _, _| {},
        )
        .expect("宿主缺失不是错误");

        assert_eq!(outcome.exported, 0);
        assert!(outcome.failed.is_empty(), "孤儿 .acr 不得计入失败");
        let mut entries = dir_entries(&dst_dir);
        entries.retain(|n| n != EXPORT_MANIFEST_NAME);
        assert!(entries.is_empty());

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    /// 策略 3 核心用例①：取消后**目标目录不产生任何新增文件**（临时目录被整体删除）。
    #[test]
    fn export_cancel_leaves_target_clean() {
        let src_dir = unique_dir("cancel_clean_src");
        let dst_dir = unique_dir("cancel_clean_dst");
        let jpg = src_dir.join("IMG_0008.jpg");
        fs::write(&jpg, b"CONTENT-8").unwrap();

        let items = vec![item_with_jpg(&jpg)];
        // 在第 0 项迭代开头之后立刻置位取消（通过进度回调实现）
        let cancel = AtomicBool::new(false);
        let cancel_ref = &cancel;
        let outcome = export_items(items, &dst_dir, false, true, false, &cancel, |idx, _, _| {
            if idx == 0 {
                cancel_ref.store(true, Ordering::SeqCst);
            }
        })
        .expect("取消不是错误，应 Ok");

        assert!(outcome.cancelled, "应标记为已取消");
        assert_eq!(outcome.exported, 0, "取消时不得搬迁任何文件");
        // 目标目录里除清单外不得有导出产物，且不得残留临时目录
        assert!(
            !dst_dir.join("IMG_0008.jpg").exists(),
            "取消后目标目录不得出现导出文件"
        );
        let entries = dir_entries(&dst_dir);
        assert!(
            !entries.iter().any(|n| n.starts_with(EXPORT_TMP_PREFIX)),
            "取消后必须删除临时目录，实际残留: {:?}",
            entries
        );
        assert!(
            !entries.iter().any(|n| n == "IMG_0008.jpg"),
            "目标目录不得新增源文件，实际: {:?}",
            entries
        );
        // 清单应记录 cancelled
        let json: serde_json::Value =
            serde_json::from_slice(&fs::read(dst_dir.join(EXPORT_MANIFEST_NAME)).unwrap()).unwrap();
        assert_eq!(json["status"], "cancelled");

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    /// 策略 3 核心用例②（§2 点名）：目标目录预置一个与源同名但内容不同的文件，
    /// 取消后该文件**必须原封不动**（这正是"删除已复制文件"方案的致命失败点）。
    #[test]
    fn export_cancel_preserves_preexisting_named_file() {
        let src_dir = unique_dir("cancel_preserve_src");
        let dst_dir = unique_dir("cancel_preserve_dst");

        let first = src_dir.join("IMG_0100.jpg");
        fs::write(&first, b"NEW-A").unwrap();
        let second = src_dir.join("IMG_0101.jpg");
        fs::write(&second, b"NEW-B").unwrap();

        // 目标目录里预先就有一个与第二张同名的、内容不同的文件
        let preexisting = dst_dir.join("IMG_0101.jpg");
        fs::write(&preexisting, b"USER-ORIGINAL").unwrap();

        let items = vec![item_with_jpg(&first), item_with_jpg(&second)];
        // 处理完第 0 项后取消（此时 IMG_0100 已暂存到临时目录、等待被丢弃）
        let cancel = AtomicBool::new(false);
        let cancel_ref = &cancel;
        let outcome = export_items(items, &dst_dir, false, true, false, &cancel, |idx, _, _| {
            if idx == 0 {
                cancel_ref.store(true, Ordering::SeqCst);
            }
        })
        .expect("取消不是错误");

        assert!(outcome.cancelled);
        assert_eq!(outcome.exported, 0);
        // 关键断言：目标目录里原有的同名文件必须还在，内容不变
        assert!(preexisting.exists(), "取消不得删除目标目录已有的同名文件");
        assert_eq!(
            fs::read(&preexisting).unwrap(),
            b"USER-ORIGINAL",
            "取消不得覆盖/删除目标目录已有的同名文件"
        );
        // 第一个文件（已暂存）不得出现在目标目录
        assert!(
            !dst_dir.join("IMG_0100.jpg").exists(),
            "暂存文件应随临时目录一起丢弃"
        );
        assert!(
            !dir_entries(&dst_dir)
                .iter()
                .any(|n| n.starts_with(EXPORT_TMP_PREFIX)),
            "取消后不得残留临时目录"
        );

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    // ---- 成片渲染导出（R1–R9）----
    //
    // 全部用注入的假渲染器：调色管线的正确性由 LUMEN 负责，宿主只对
    // 「文件有没有正确落地、账有没有记对」负责。这样这些用例不需要真引擎。

    /// 造一套「源目录 + 目标目录 + N 个 RAW」。
    fn render_fixture(tag: &str, names: &[&str]) -> (PathBuf, PathBuf, Vec<ExportItem>) {
        let src = unique_dir(&format!("{}_src", tag));
        let dst = unique_dir(&format!("{}_dst", tag));
        let items = names
            .iter()
            .map(|n| {
                let p = src.join(format!("{}.CR2", n));
                fs::write(&p, format!("RAW-{}", n)).unwrap();
                item_with_raw(n, &p)
            })
            .collect();
        (src, dst, items)
    }

    /// 写一个固定字节的「渲染结果」，模拟真渲染器。
    fn fake_render(_src: &Path, out: &Path) -> Result<(), String> {
        fs::write(out, b"RENDERED").map_err(|e| e.to_string())
    }

    /// R1：两项渲染成功 → exported=2、目标字节 = 渲染器写入值、清单 mode/result 正确、无 tmp。
    #[test]
    fn render_exports_items_and_writes_manifest() {
        let (src, dst, items) = render_fixture("r1", &["IMG_A", "IMG_B"]);
        let no_cancel = AtomicBool::new(false);

        let outcome = render_export_items(
            items,
            &dst,
            "jpg",
            92,
            None,
            false,
            &no_cancel,
            None,
            fake_render,
            |_, _, _| {},
        )
        .expect("不应报错");

        assert_eq!(outcome.exported, 2);
        assert_eq!(outcome.skipped, 0);
        assert!(outcome.failed.is_empty());
        assert!(!outcome.cancelled);

        assert_eq!(fs::read(dst.join("IMG_A.jpg")).unwrap(), b"RENDERED");
        assert_eq!(fs::read(dst.join("IMG_B.jpg")).unwrap(), b"RENDERED");

        let json = read_manifest(&dst);
        assert_eq!(json["mode"], "render");
        assert_eq!(json["status"], "completed");
        assert_eq!(json["render"]["format"], "jpg");
        assert_eq!(json["render"]["quality"], 92);
        assert!(
            json["render"].get("longEdge").is_none(),
            "longEdge 为 None 时清单不应出现该键"
        );
        let items_json = json["items"].as_array().unwrap();
        assert_eq!(items_json.len(), 2);
        assert_eq!(items_json[0]["result"], "rendered", "不得复用 copied");
        assert!(
            !dir_entries(&dst)
                .iter()
                .any(|n| n.starts_with(EXPORT_TMP_PREFIX)),
            "提交后不得残留临时目录"
        );

        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&dst);
    }

    /// R2：单张失败不影响其余 → 成功的照常提交，失败进 failed 明细。
    #[test]
    fn render_reports_failure_and_continues() {
        let (src, dst, items) = render_fixture("r2", &["IMG_A", "IMG_B", "IMG_C"]);
        let no_cancel = AtomicBool::new(false);

        let outcome = render_export_items(
            items,
            &dst,
            "jpg",
            92,
            None,
            false,
            &no_cancel,
            None,
            |_src, out| {
                if out.to_string_lossy().contains("IMG_B") {
                    return Err("渲染器崩了".to_string());
                }
                fs::write(out, b"RENDERED").map_err(|e| e.to_string())
            },
            |_, _, _| {},
        )
        .expect("整体不应报错");

        assert_eq!(outcome.exported, 2, "另外两张必须照常导出");
        assert_eq!(outcome.failed.len(), 1);
        assert!(outcome.failed[0].reason.contains("渲染器崩了"));
        assert!(dst.join("IMG_A.jpg").exists());
        assert!(dst.join("IMG_C.jpg").exists());
        assert!(!dst.join("IMG_B.jpg").exists());

        let json = read_manifest(&dst);
        assert_eq!(json["status"], "failed");
        let failed_item = json["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["result"] == "failed")
            .expect("清单里应有 failed 项");
        assert_eq!(failed_item["error"], "渲染器崩了");

        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&dst);
    }

    /// R3：渲染器返回 Ok 但没写文件 → 必须记 failed，绝不算 exported。
    #[test]
    fn render_counts_ok_without_file_as_failure() {
        let (src, dst, items) = render_fixture("r3", &["IMG_A"]);
        let no_cancel = AtomicBool::new(false);

        let outcome = render_export_items(
            items,
            &dst,
            "jpg",
            92,
            None,
            false,
            &no_cancel,
            None,
            |_src, _out| Ok(()), // 谎报成功，什么都不写
            |_, _, _| {},
        )
        .expect("整体不应报错");

        assert_eq!(outcome.exported, 0, "没写盘就不能算已导出");
        assert_eq!(outcome.failed.len(), 1);
        assert!(outcome.failed[0].reason.contains("未写出文件"));
        assert!(!dst.join("IMG_A.jpg").exists());

        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&dst);
    }

    /// R4：首张渲完置位取消 → cancelled=true、目标零成片、无 tmp、清单记 cancelled。
    #[test]
    fn render_cancel_leaves_target_clean() {
        let (src, dst, items) = render_fixture("r4", &["IMG_A", "IMG_B"]);
        let cancel = AtomicBool::new(false);
        let cancel_ref = &cancel;

        let outcome = render_export_items(
            items,
            &dst,
            "jpg",
            92,
            None,
            false,
            &cancel,
            None,
            |_src, out| {
                fs::write(out, b"RENDERED").map_err(|e| e.to_string())?;
                cancel_ref.store(true, Ordering::SeqCst);
                Ok(())
            },
            |_, _, _| {},
        )
        .expect("取消不是错误");

        assert!(outcome.cancelled);
        assert_eq!(outcome.exported, 0, "取消时不得搬迁任何文件");
        assert!(!dst.join("IMG_A.jpg").exists(), "取消后目标目录不得出现成片");
        assert!(!dst.join("IMG_B.jpg").exists());
        let entries = dir_entries(&dst);
        assert!(
            !entries.iter().any(|n| n.starts_with(EXPORT_TMP_PREFIX)),
            "取消后必须删除临时目录，实际残留: {:?}",
            entries
        );
        assert_eq!(read_manifest(&dst)["status"], "cancelled");

        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&dst);
    }

    /// R5：目标已存在同名 → skipped=1、渲染器**不被调用**、原文件字节不变。
    #[test]
    fn render_skips_existing_without_calling_renderer() {
        let (src, dst, items) = render_fixture("r5", &["IMG_A"]);
        fs::write(dst.join("IMG_A.jpg"), b"USER-ORIGINAL").unwrap();

        let called = AtomicBool::new(false);
        let no_cancel = AtomicBool::new(false);
        let outcome = render_export_items(
            items,
            &dst,
            "jpg",
            92,
            None,
            false,
            &no_cancel,
            None,
            |_src, out| {
                called.store(true, Ordering::SeqCst);
                fs::write(out, b"RENDERED").map_err(|e| e.to_string())
            },
            |_, _, _| {},
        )
        .expect("不应报错");

        assert_eq!(outcome.exported, 0);
        assert_eq!(outcome.skipped, 1);
        assert!(!called.load(Ordering::SeqCst), "同名已存在时不应浪费时间去渲染");
        assert_eq!(
            fs::read(dst.join("IMG_A.jpg")).unwrap(),
            b"USER-ORIGINAL",
            "用户已有文件不得被覆盖"
        );

        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&dst);
    }

    /// 覆盖模式：同名目标**照常渲染并替换**（否则「再导出」永远拿不到新版）。
    #[test]
    fn render_overwrite_rerenders_and_replaces_existing() {
        let (src, dst, items) = render_fixture("r5b", &["IMG_A"]);
        fs::write(dst.join("IMG_A.jpg"), b"USER-OLD-RENDER").unwrap();

        let called = AtomicBool::new(false);
        let no_cancel = AtomicBool::new(false);
        let outcome = render_export_items(
            items,
            &dst,
            "jpg",
            92,
            None,
            true,
            &no_cancel,
            None,
            |_src, out| {
                called.store(true, Ordering::SeqCst);
                fs::write(out, b"RENDERED-NEW").map_err(|e| e.to_string())
            },
            |_, _, _| {},
        )
        .expect("不应报错");

        assert_eq!(outcome.exported, 1);
        assert_eq!(outcome.skipped, 0);
        assert!(called.load(Ordering::SeqCst), "覆盖模式必须真的重新渲染，不能跳过");
        assert_eq!(
            fs::read(dst.join("IMG_A.jpg")).unwrap(),
            b"RENDERED-NEW",
            "旧成片必须被新渲染结果替换"
        );
        assert_eq!(read_manifest(&dst)["overwrite"], true);

        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&dst);
    }

    /// R6：目标 == 源目录 → 整体拒绝，文案精确，渲染器一次都没被调用。
    #[test]
    fn render_rejects_target_equal_to_source_dir() {
        let (src, _dst, items) = render_fixture("r6", &["IMG_A"]);
        let called = AtomicBool::new(false);
        let no_cancel = AtomicBool::new(false);

        let res = render_export_items(
            items,
            &src, // 目标就是源目录
            "jpg",
            92,
            None,
            false,
            &no_cancel,
            None,
            |_s, _o| {
                called.store(true, Ordering::SeqCst);
                Ok(())
            },
            |_, _, _| {},
        );

        assert!(res.is_err(), "目标==源目录时必须整体拒绝");
        assert_eq!(res.unwrap_err(), TARGET_IS_SOURCE_MSG);
        assert!(!called.load(Ordering::SeqCst), "拒绝发生在渲染之前");

        let _ = fs::remove_dir_all(&src);
    }

    /// R7：空 items 不 panic 且账目全零；源缺失如实记失败。
    #[test]
    fn render_handles_empty_and_missing_source() {
        let src = unique_dir("r7_src");
        let dst = unique_dir("r7_dst");
        let no_cancel = AtomicBool::new(false);

        // 空批次
        let empty = render_export_items(
            Vec::new(),
            &dst,
            "jpg",
            92,
            None,
            false,
            &no_cancel,
            None,
            fake_render,
            |_, _, _| {},
        )
        .expect("空批次不应报错");
        assert_eq!(empty.exported, 0);
        assert!(empty.failed.is_empty());
        assert!(!empty.cancelled);

        // 源文件不存在
        let missing = src.join("NOPE.CR2");
        let outcome = render_export_items(
            vec![item_with_raw("NOPE", &missing)],
            &dst,
            "jpg",
            92,
            None,
            false,
            &no_cancel,
            None,
            fake_render,
            |_, _, _| {},
        )
        .expect("整体不应报错");
        assert_eq!(outcome.exported, 0);
        assert_eq!(outcome.failed.len(), 1);
        assert!(outcome.failed[0].reason.contains("源文件不存在"));

        // 连源路径都没有的项
        let no_path = ExportItem {
            base_name: "NO_PATH".to_string(),
            jpg_path: None,
            raw_path: None,
            ..Default::default()
        };
        let outcome = render_export_items(
            vec![no_path],
            &dst,
            "jpg",
            92,
            None,
            false,
            &no_cancel,
            None,
            fake_render,
            |_, _, _| {},
        )
        .expect("整体不应报错");
        assert_eq!(outcome.failed.len(), 1);
        assert!(outcome.failed[0].reason.contains("没有可用的源文件路径"));

        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&dst);
    }

    /// R9：原子性 —— 渲染器收到的 output 必须在临时目录内，且提交前目标不存在。
    #[test]
    fn render_writes_into_tmp_before_commit() {
        let (src, dst, items) = render_fixture("r9", &["IMG_A"]);
        let final_dst = dst.join("IMG_A.jpg");
        let seen_outputs = std::sync::Mutex::new(Vec::<PathBuf>::new());
        let target_existed_during_render = AtomicBool::new(true);
        let no_cancel = AtomicBool::new(false);

        let outcome = render_export_items(
            items,
            &dst,
            "jpg",
            92,
            None,
            false,
            &no_cancel,
            None,
            |_s, out| {
                seen_outputs.lock().unwrap().push(out.to_path_buf());
                target_existed_during_render.store(final_dst.exists(), Ordering::SeqCst);
                fs::write(out, b"RENDERED").map_err(|e| e.to_string())
            },
            |_, _, _| {},
        )
        .expect("不应报错");

        assert_eq!(outcome.exported, 1);
        let seen_outputs = seen_outputs.into_inner().unwrap();
        assert_eq!(seen_outputs.len(), 1);
        let parent = seen_outputs[0].parent().unwrap();
        assert!(
            parent
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(EXPORT_TMP_PREFIX),
            "渲染输出必须落在临时目录内，实际: {:?}",
            seen_outputs[0]
        );
        assert!(
            !target_existed_during_render.load(Ordering::SeqCst),
            "提交前目标文件不得存在（否则就是边渲边覆盖）"
        );
        assert!(final_dst.exists(), "提交后目标文件必须存在");

        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&dst);
    }
    // ---- FR-12 边框水印的接线 ----

    /// 一个「水印开着」的请求。
    fn wm_on(preset: &str, size: f32) -> WatermarkOptions {
        WatermarkOptions {
            enabled: true,
            preset: preset.to_string(),
            size,
        }
    }

    #[test]
    fn no_request_means_no_plan() {
        assert_eq!(resolve_watermark("jpg", None, 92).unwrap(), None);
        assert_eq!(
            resolve_watermark("jpg", Some(&wm_on("gallery", 14.0).clone_disabled()), 92).unwrap(),
            None
        );
    }

    impl WatermarkOptions {
        /// enabled=false 的副本 —— 老前端 / 用户关掉开关时就是这个形状。
        fn clone_disabled(&self) -> Self {
            Self {
                enabled: false,
                ..self.clone()
            }
        }
    }

    #[test]
    fn non_jpeg_gets_no_plan_without_an_error() {
        // TIFF/DNG 不支持水印。这不是错误 —— UI 本就不在非 JPEG 时展示水印区，
        // 这里只是给绕过 UI 的直接调用兜底：不加，且不拦着导出。
        for fmt in ["tif", "dng", "png"] {
            assert_eq!(
                resolve_watermark(fmt, Some(&wm_on("gallery", 14.0)), 92).unwrap(),
                None,
                "{} 不该要水印",
                fmt
            );
        }
    }

    #[test]
    fn unknown_preset_is_rejected_before_any_file_is_touched() {
        // 拼错必须看得见，而不是悄悄换成画廊白 —— 用户会以为水印生效了。
        let err = resolve_watermark("jpg", Some(&wm_on("GALLERY", 14.0)), 92)
            .expect_err("未知预设应被拒绝");
        assert!(err.contains("GALLERY"), "错误里要说出用户写的名字: {}", err);
        assert!(err.contains("gallery"), "错误里要列出可选项: {}", err);
    }

    #[test]
    fn watermark_size_is_clamped_and_carries_the_export_quality() {
        // 质量必须跟着导出走：水印要重编码一次，偷偷提质量会让用户的质量选择落空。
        let plan = resolve_watermark("jpg", Some(&wm_on("sage", 100.0)), 85)
            .unwrap()
            .expect("应产出方案");
        assert_eq!(plan.settings.size, 35.0);
        assert_eq!(
            plan.settings.preset,
            crate::watermark::WatermarkPreset::Sage
        );
        assert_eq!(plan.quality, 85);
    }

    #[test]
    fn render_records_the_watermark_warning_and_still_exports() {
        let (_src, dst, items) = render_fixture("wm_warn", &["IMG_A"]);
        let plan = WatermarkPlan {
            settings: crate::watermark::WatermarkSettings {
                preset: crate::watermark::WatermarkPreset::Gallery,
                size: 14.0,
            },
            quality: 92,
        };
        let outcome = render_export_items(
            items,
            &dst,
            "jpg",
            92,
            None,
            false,
            &AtomicBool::new(false),
            Some(plan),
            fake_render,
            |_, _, _| {},
        )
        .expect("水印出问题不该让整批失败");

        // 成片照样导出去 —— 边框是装饰，不能为它丢掉渲染结果。
        assert_eq!(outcome.exported, 1);
        assert!(dst.join("IMG_A.jpg").is_file());
        assert!(outcome.failed.is_empty());

        let json = read_manifest(&dst);
        assert_eq!(json["items"][0]["result"], "rendered");
        assert_eq!(
            json["items"][0]["watermark"], false,
            "缺 EXIF 的水印结果要如实记 false，而不是省掉这个键"
        );
        assert!(
            json["items"][0]["warning"]
                .as_str()
                .is_some_and(|w| !w.is_empty()),
            "没加上要说清原因: {:?}",
            json["items"][0]
        );
        // 批次级的配置也留档，日后要能回答「这批边框是什么配色、多宽」。
        assert_eq!(json["render"]["watermark"]["preset"], "gallery");
        assert_eq!(json["render"]["watermark"]["size"], 14.0);
    }

    #[test]
    fn render_gives_a_real_jpeg_a_measured_border() {
        let (src, dst, mut items) = render_fixture("wm_ok", &["IMG_A"]);
        // 配对 JPG 里真有 ISO —— 这样文案非空，水印才会真画。
        let jpg = src.join("paired.jpg");
        fs::write(&jpg, crate::watermark::testdata::jpeg_with_iso(800)).unwrap();
        items[0].jpg_path = Some(jpg.to_string_lossy().to_string());

        let plan = WatermarkPlan {
            settings: crate::watermark::WatermarkSettings {
                preset: crate::watermark::WatermarkPreset::Noir,
                size: 20.0,
            },
            quality: 92,
        };
        // 假渲染器写一张真 JPEG：802×1200，给水印一个能加工的输入。
        let render_real = |_src: &Path, out: &Path| -> Result<(), String> {
            let img = image::RgbImage::from_pixel(802, 1200, image::Rgb([70, 70, 70]));
            img.save(out).map_err(|e| e.to_string())
        };
        let outcome = render_export_items(
            items,
            &dst,
            "jpg",
            92,
            None,
            false,
            &AtomicBool::new(false),
            Some(plan),
            render_real,
            |_, _, _| {},
        )
        .expect("带 EXIF 的水印不该失败");

        assert_eq!(outcome.exported, 1, "{:?}", outcome.failed);
        let after = image::open(dst.join("IMG_A.jpg")).unwrap().into_rgb8();
        // round(802 × 20%) = 160 像素底边（取短边，与 LUMEN watermark.dimensions 同口径）。
        assert_eq!(after.dimensions(), (802, 1360));
        // 底边真的刷上了 noir 的底色 —— 只验尺寸的话，「记了 true 但什么都没画」
        // 这类接线错误会漏过去。
        let band = after.get_pixel(0, 1280);
        let want = image::Rgb([20u8, 23, 23]);
        assert!(
            want.0
                .iter()
                .zip(band.0.iter())
                .all(|(w, g)| (*w as i16 - *g as i16).abs() <= 6),
            "底边应是 noir 底色: {:?}",
            band
        );

        let json = read_manifest(&dst);
        assert_eq!(json["items"][0]["watermark"], true);
        assert!(
            json["items"][0]["warning"].is_null(),
            "加成功了就不该有 warning: {:?}",
            json["items"][0]
        );
    }

    #[test]
    fn render_skips_watermark_for_other_formats_even_with_a_plan() {
        // resolve_watermark 是第一道防线，这里是 apply_watermark 里的第二道：
        // 万一上层漏了一个方案进来，PNG 也不该被画上 JPEG 条带、更不该在清单里
        // 吹自己画过。没有这条用例，删掉那个 format 过滤也照样全绿。
        let (_src, dst, items) = render_fixture("wm_png", &["IMG_A"]);
        let plan = WatermarkPlan {
            settings: crate::watermark::WatermarkSettings {
                preset: crate::watermark::WatermarkPreset::Gallery,
                size: 14.0,
            },
            quality: 92,
        };
        let outcome = render_export_items(
            items,
            &dst,
            "png",
            92,
            None,
            false,
            &AtomicBool::new(false),
            Some(plan),
            fake_render,
            |_, _, _| {},
        )
        .expect("非 JPEG 带方案也不该失败");
        assert_eq!(outcome.exported, 1);

        let json = read_manifest(&dst);
        // 没画就没画，两个键都不该出现。
        assert!(json["items"][0]["watermark"].is_null());
        assert!(json["items"][0]["warning"].is_null());
    }

    #[test]
    fn render_omits_the_watermark_keys_when_not_requested() {
        let (_src, dst, items) = render_fixture("wm_off", &["IMG_A"]);
        let outcome = render_export_items(
            items,
            &dst,
            "jpg",
            92,
            None,
            false,
            &AtomicBool::new(false),
            None,
            fake_render,
            |_, _, _| {},
        )
        .expect("没要水印也不该失败");
        assert_eq!(outcome.exported, 1);

        let json = read_manifest(&dst);
        // 没要水印时这两个键整个省掉 —— 清单不为不存在的事情编字段。
        assert!(json["items"][0]["watermark"].is_null());
        assert!(json["items"][0]["warning"].is_null());
        assert!(json["render"]["watermark"].is_null());
    }

    // ---- item.base_name 单段文件名校验（CWE-22 防护）----

    #[test]
    fn validate_export_base_name_accepts_single_component_and_rejects_traversal() {
        for valid in ["DSC04339", "a.b", "IMG (1)", "风景_001", "a..b"] {
            assert!(
                validate_export_base_name(valid).is_ok(),
                "正常文件名应放行: {}",
                valid
            );
        }
        for invalid in [
            "",
            ".",
            "..",
            "../escaped",
            "..\\escaped",
            "sub/escaped",
            r"sub\escaped",
            "/etc/passwd",
            "C:foo",
            "c:",
            r"C:\foo",
            r"\\server\share",
            "bad\0name",
        ] {
            assert!(
                validate_export_base_name(invalid).is_err(),
                "非法文件名应被拒绝: {:?}",
                invalid
            );
        }
    }

    #[test]
    fn render_rejects_traversal_absolute_and_source_overwrite_base_names() {
        let work = unique_dir("base_name_sec");
        let src_dir = work.join("src");
        let dst_dir = work.join("out");
        fs::create_dir_all(&src_dir).unwrap();
        fs::create_dir_all(&dst_dir).unwrap();

        let src_photo = src_dir.join("photo.jpg");
        fs::write(&src_photo, b"ORIGINAL_SOURCE_CONTENT").unwrap();
        let src_photo_str = src_photo.to_string_lossy().to_string();

        let canary_escaped = work.join("canary-escaped.jpg");
        let canary_abs = work.join("canary-abs.jpg");

        let items = vec![
            // Case 1: relative traversal
            ExportItem {
                base_name: "../canary-escaped".to_string(),
                jpg_path: Some(src_photo_str.clone()),
                raw_path: None,
                ..Default::default()
            },
            // Case 2: absolute path override
            ExportItem {
                base_name: work.join("canary-abs").to_string_lossy().to_string(),
                jpg_path: Some(src_photo_str.clone()),
                raw_path: None,
                ..Default::default()
            },
            // Case 3: source-directory guard bypass
            ExportItem {
                base_name: src_dir.join("photo").to_string_lossy().to_string(),
                jpg_path: Some(src_photo_str.clone()),
                raw_path: None,
                ..Default::default()
            },
            // Subdirectory with `/`
            ExportItem {
                base_name: "sub/escaped".to_string(),
                jpg_path: Some(src_photo_str.clone()),
                raw_path: None,
                ..Default::default()
            },
            // Subdirectory with `\` (rejected on all platforms)
            ExportItem {
                base_name: r"sub\escaped".to_string(),
                jpg_path: Some(src_photo_str.clone()),
                raw_path: None,
                ..Default::default()
            },
            // Windows drive prefix (rejected on all platforms)
            ExportItem {
                base_name: "C:escaped".to_string(),
                jpg_path: Some(src_photo_str.clone()),
                raw_path: None,
                ..Default::default()
            },
            // UNC path (rejected on all platforms)
            ExportItem {
                base_name: r"\\server\share".to_string(),
                jpg_path: Some(src_photo_str.clone()),
                raw_path: None,
                ..Default::default()
            },
            // Special dot components & empty & NUL
            ExportItem {
                base_name: ".".to_string(),
                jpg_path: Some(src_photo_str.clone()),
                raw_path: None,
                ..Default::default()
            },
            ExportItem {
                base_name: "..".to_string(),
                jpg_path: Some(src_photo_str.clone()),
                raw_path: None,
                ..Default::default()
            },
            ExportItem {
                base_name: String::new(),
                jpg_path: Some(src_photo_str.clone()),
                raw_path: None,
                ..Default::default()
            },
            ExportItem {
                base_name: "bad\0name".to_string(),
                jpg_path: Some(src_photo_str.clone()),
                raw_path: None,
                ..Default::default()
            },
            // Invalid base_name with no source path must also fail without joining onto target_folder
            ExportItem {
                base_name: "../no-source-escape".to_string(),
                jpg_path: None,
                raw_path: None,
                ..Default::default()
            },
        ];

        let render_calls = AtomicUsize::new(0);
        let no_cancel = AtomicBool::new(false);
        let outcome = render_export_items(
            items,
            &dst_dir,
            "jpg",
            92,
            None,
            true,
            &no_cancel,
            None,
            |_src, out| {
                render_calls.fetch_add(1, Ordering::SeqCst);
                fs::write(out, b"OVERWRITTEN").map_err(|e| e.to_string())
            },
            |_, _, _| {},
        )
        .expect("单条非法 base_name 应记为失败而非整批 panic");

        assert_eq!(
            render_calls.load(Ordering::SeqCst),
            0,
            "非法 base_name 不得调用渲染器"
        );
        assert_eq!(outcome.exported, 0, "非法 base_name 不得计入已导出");
        assert_eq!(
            outcome.failed.len(),
            12,
            "每条非法 base_name 都应记入 failed"
        );
        assert!(!canary_escaped.exists(), "不得通过 ../ 逃逸到目标目录外");
        assert!(!canary_abs.exists(), "不得通过绝对路径写到目标目录外");
        assert_eq!(
            fs::read(&src_photo).unwrap(),
            b"ORIGINAL_SOURCE_CONTENT",
            "源文件不得被覆盖"
        );
        let mut entries = dir_entries(&dst_dir);
        entries.retain(|n| n != EXPORT_MANIFEST_NAME);
        assert!(
            entries.is_empty(),
            "目标目录不得残留导出文件或临时目录，实际: {:?}",
            entries
        );

        let manifest = read_manifest(&dst_dir);
        assert_eq!(manifest["status"], "failed");
        let manifest_items = manifest["items"].as_array().unwrap();
        assert_eq!(manifest_items.len(), 12);
        for row in manifest_items {
            assert_eq!(row["result"], "failed");
            assert_eq!(row["dst"], "", "非法 base_name 不得拼接进目标路径");
        }

        let _ = fs::remove_dir_all(&work);
    }

    #[test]
    fn render_allows_normal_and_unicode_base_names() {
        let src_dir = unique_dir("base_name_ok_src");
        let dst_dir = unique_dir("base_name_ok_dst");

        let names = ["DSC04339", "a.b", "风景_001"];
        let items: Vec<ExportItem> = names
            .iter()
            .map(|name| {
                let raw = src_dir.join(format!("{}.CR2", name));
                fs::write(&raw, b"RAW").unwrap();
                item_with_raw(name, &raw)
            })
            .collect();

        let no_cancel = AtomicBool::new(false);
        let outcome = render_export_items(
            items,
            &dst_dir,
            "jpg",
            92,
            None,
            false,
            &no_cancel,
            None,
            fake_render,
            |_, _, _| {},
        )
        .expect("正常文件名不应报错");

        assert_eq!(outcome.exported, names.len());
        assert!(outcome.failed.is_empty());
        for name in names {
            assert_eq!(
                fs::read(dst_dir.join(format!("{}.jpg", name))).unwrap(),
                b"RENDERED"
            );
        }

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    #[test]
    fn copy_preserves_nested_relative_dir_without_collisions() {
        let src_dir = unique_dir("nested_copy_src");
        let dst_dir = unique_dir("nested_copy_dst");

        let sub1 = src_dir.join("Day1").join("CardA");
        let sub2 = src_dir.join("Day2").join("CardB");
        fs::create_dir_all(&sub1).unwrap();
        fs::create_dir_all(&sub2).unwrap();

        let jpg1 = sub1.join("IMG_0001.jpg");
        let acr1 = sub1.join("IMG_0001.acr");
        let raw1 = sub1.join("IMG_0001.NEF");
        let xmp1 = sub1.join("IMG_0001.xmp");
        fs::write(&jpg1, b"JPG-DAY1").unwrap();
        fs::write(&acr1, b"ACR-DAY1").unwrap();
        fs::write(&raw1, b"RAW-DAY1").unwrap();
        fs::write(&xmp1, b"XMP-DAY1").unwrap();

        let jpg2 = sub2.join("IMG_0001.jpg");
        let raw2 = sub2.join("IMG_0001.NEF");
        let xmp2 = sub2.join("IMG_0001.xmp");
        fs::write(&jpg2, b"JPG-DAY2").unwrap();
        fs::write(&raw2, b"RAW-DAY2").unwrap();
        fs::write(&xmp2, b"XMP-DAY2").unwrap();

        let items = vec![
            ExportItem {
                base_name: "IMG_0001".to_string(),
                jpg_path: Some(jpg1.to_string_lossy().to_string()),
                raw_path: Some(raw1.to_string_lossy().to_string()),
                relative_dir: Some("Day1/CardA".to_string()),
                ..Default::default()
            },
            ExportItem {
                base_name: "IMG_0001".to_string(),
                jpg_path: Some(jpg2.to_string_lossy().to_string()),
                raw_path: Some(raw2.to_string_lossy().to_string()),
                relative_dir: Some("Day2/CardB".to_string()),
                ..Default::default()
            },
        ];

        let no_cancel = AtomicBool::new(false);
        let outcome = export_items(items, &dst_dir, true, true, false, &no_cancel, |_, _, _| {})
            .expect("嵌套子目录复制不应报错");

        assert_eq!(outcome.exported, 7);
        assert!(outcome.failed.is_empty());
        assert_eq!(
            fs::read(dst_dir.join("Day1/CardA/IMG_0001.jpg")).unwrap(),
            b"JPG-DAY1"
        );
        assert_eq!(
            fs::read(dst_dir.join("Day1/CardA/IMG_0001.acr")).unwrap(),
            b"ACR-DAY1"
        );
        assert_eq!(
            fs::read(dst_dir.join("Day1/CardA/IMG_0001.NEF")).unwrap(),
            b"RAW-DAY1"
        );
        assert_eq!(
            fs::read(dst_dir.join("Day1/CardA/IMG_0001.xmp")).unwrap(),
            b"XMP-DAY1"
        );
        assert_eq!(
            fs::read(dst_dir.join("Day2/CardB/IMG_0001.jpg")).unwrap(),
            b"JPG-DAY2"
        );
        assert_eq!(
            fs::read(dst_dir.join("Day2/CardB/IMG_0001.NEF")).unwrap(),
            b"RAW-DAY2"
        );
        assert_eq!(
            fs::read(dst_dir.join("Day2/CardB/IMG_0001.xmp")).unwrap(),
            b"XMP-DAY2"
        );

        let manifest = read_manifest(&dst_dir);
        let manifest_items = manifest["items"].as_array().unwrap();
        assert_eq!(manifest_items.len(), 7);
        assert!(manifest_items
            .iter()
            .any(|it| it["dst"].as_str().unwrap().contains("CardA")));
        assert!(manifest_items
            .iter()
            .any(|it| it["dst"].as_str().unwrap().contains("CardB")));

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    #[test]
    fn render_preserves_nested_relative_dir_without_collisions() {
        let src_dir = unique_dir("nested_render_src");
        let dst_dir = unique_dir("nested_render_dst");

        let sub1 = src_dir.join("Day1/CardA");
        let sub2 = src_dir.join("Day2/CardB");
        fs::create_dir_all(&sub1).unwrap();
        fs::create_dir_all(&sub2).unwrap();

        let raw1 = sub1.join("IMG_0001.NEF");
        let raw2 = sub2.join("IMG_0001.NEF");
        fs::write(&raw1, b"RAW-1").unwrap();
        fs::write(&raw2, b"RAW-2").unwrap();

        let items = vec![
            ExportItem {
                base_name: "IMG_0001".to_string(),
                raw_path: Some(raw1.to_string_lossy().to_string()),
                relative_dir: Some("Day1/CardA".to_string()),
                ..Default::default()
            },
            ExportItem {
                base_name: "IMG_0001".to_string(),
                raw_path: Some(raw2.to_string_lossy().to_string()),
                relative_dir: Some("Day2/CardB".to_string()),
                ..Default::default()
            },
        ];

        let no_cancel = AtomicBool::new(false);
        let outcome = render_export_items(
            items,
            &dst_dir,
            "jpg",
            92,
            None,
            false,
            &no_cancel,
            None,
            |src, out| {
                let data = fs::read(src).map_err(|e| e.to_string())?;
                fs::write(out, data).map_err(|e| e.to_string())
            },
            |_, _, _| {},
        )
        .expect("嵌套子目录渲染不应报错");

        assert_eq!(outcome.exported, 2);
        assert!(outcome.failed.is_empty());
        assert_eq!(
            fs::read(dst_dir.join("Day1/CardA/IMG_0001.jpg")).unwrap(),
            b"RAW-1"
        );
        assert_eq!(
            fs::read(dst_dir.join("Day2/CardB/IMG_0001.jpg")).unwrap(),
            b"RAW-2"
        );

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    #[test]
    fn cancelling_nested_export_leaves_no_subdirectories_in_target() {
        let src_dir = unique_dir("nested_cancel_src");
        let dst_dir = unique_dir("nested_cancel_dst");

        let sub1 = src_dir.join("Day1/CardA");
        fs::create_dir_all(&sub1).unwrap();
        let jpg1 = sub1.join("IMG_0001.jpg");
        let jpg2 = sub1.join("IMG_0002.jpg");
        fs::write(&jpg1, b"JPG-1").unwrap();
        fs::write(&jpg2, b"JPG-2").unwrap();

        let items = vec![
            ExportItem {
                base_name: "IMG_0001".to_string(),
                jpg_path: Some(jpg1.to_string_lossy().to_string()),
                relative_dir: Some("Day1/CardA".to_string()),
                ..Default::default()
            },
            ExportItem {
                base_name: "IMG_0002".to_string(),
                jpg_path: Some(jpg2.to_string_lossy().to_string()),
                relative_dir: Some("Day1/CardA".to_string()),
                ..Default::default()
            },
        ];

        let cancel = AtomicBool::new(false);
        let outcome = export_items(items, &dst_dir, false, true, false, &cancel, |idx, _, _| {
            if idx == 1 {
                cancel.store(true, Ordering::SeqCst);
            }
        })
        .expect("取消不应返回 Err");

        assert!(outcome.cancelled);
        assert_eq!(outcome.exported, 0);
        // 目标目录里除了清单文件，不得残留 Day1 子目录或临时目录
        assert_eq!(
            dir_entries(&dst_dir),
            vec![EXPORT_MANIFEST_NAME.to_string()]
        );
        assert!(!dst_dir.join("Day1").exists());

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    #[test]
    fn malicious_relative_dir_fails_per_item_without_escaping() {
        let work = unique_dir("rel_dir_traversal");
        let src_dir = work.join("src");
        let dst_dir = work.join("dst");
        fs::create_dir_all(&src_dir).unwrap();
        fs::create_dir_all(&dst_dir).unwrap();

        let jpg = src_dir.join("IMG_0001.jpg");
        fs::write(&jpg, b"JPG").unwrap();
        let jpg_str = jpg.to_string_lossy().to_string();

        let bad_dirs = [
            "../escaped",
            "Day1/../../escaped",
            "/absolute/path",
            r"\unc\path",
            "C:drive",
            "Day1//CardA",
            "Day1/./CardA",
            "bad\0dir",
            "bad:dir",
        ];
        let mut items: Vec<ExportItem> = bad_dirs
            .iter()
            .map(|rel| ExportItem {
                base_name: "IMG_0001".to_string(),
                jpg_path: Some(jpg_str.clone()),
                relative_dir: Some((*rel).to_string()),
                ..Default::default()
            })
            .collect();
        // 加一个合法项，确认逐项失败不连坐合法项
        items.push(ExportItem {
            base_name: "IMG_0001".to_string(),
            jpg_path: Some(jpg_str),
            relative_dir: Some("Safe/Sub".to_string()),
            ..Default::default()
        });

        let no_cancel = AtomicBool::new(false);
        let outcome = export_items(
            items,
            &dst_dir,
            false,
            true,
            false,
            &no_cancel,
            |_, _, _| {},
        )
        .expect("单项非法 relative_dir 应记入 failed");

        assert_eq!(outcome.failed.len(), bad_dirs.len());
        assert_eq!(outcome.exported, 1);
        assert!(dst_dir.join("Safe/Sub/IMG_0001.jpg").exists());
        assert!(!work.join("escaped").exists());

        let _ = fs::remove_dir_all(&work);
    }

    #[test]
    fn prepare_rejects_when_resolved_relative_dir_matches_source_parent() {
        let root = unique_dir("rel_same_parent");
        let sub = root.join("Day1");
        fs::create_dir_all(&sub).unwrap();
        let jpg = sub.join("IMG_0001.jpg");
        fs::write(&jpg, b"ORIGINAL").unwrap();

        let items = vec![ExportItem {
            base_name: "IMG_0001".to_string(),
            jpg_path: Some(jpg.to_string_lossy().to_string()),
            relative_dir: Some("Day1".to_string()),
            ..Default::default()
        }];
        let no_cancel = AtomicBool::new(false);
        let err = export_items(items, &root, false, true, true, &no_cancel, |_, _, _| {})
            .expect_err("target/Day1 == 源文件父目录时必须整体拒绝");

        assert_eq!(err, TARGET_IS_SOURCE_MSG);
        assert_eq!(fs::read(&jpg).unwrap(), b"ORIGINAL");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn move_mode_commits_before_deleting_sources_and_supports_sidecars() {
        let src_dir = unique_dir("move_ok_src");
        let dst_dir = unique_dir("move_ok_dst");

        let jpg = src_dir.join("IMG_0100.jpg");
        let acr = src_dir.join("IMG_0100.acr");
        let raw = src_dir.join("IMG_0100.NEF");
        let xmp = src_dir.join("IMG_0100.xmp");
        fs::write(&jpg, b"JPG-100").unwrap();
        fs::write(&acr, b"ACR-100").unwrap();
        fs::write(&raw, b"RAW-100").unwrap();
        fs::write(&xmp, b"XMP-100").unwrap();

        let items = vec![ExportItem {
            base_name: "IMG_0100".to_string(),
            jpg_path: Some(jpg.to_string_lossy().to_string()),
            raw_path: Some(raw.to_string_lossy().to_string()),
            relative_dir: Some("Archive".to_string()),
            ..Default::default()
        }];

        let no_cancel = AtomicBool::new(false);
        let outcome = export_items_with_options(
            items,
            &dst_dir,
            true,
            true,
            false,
            true,
            None,
            &no_cancel,
            |_, _, _| {},
        )
        .expect("移动模式不应报错");

        assert_eq!(outcome.exported, 4);
        assert!(outcome.failed.is_empty());
        assert_eq!(
            fs::read(dst_dir.join("Archive/IMG_0100.jpg")).unwrap(),
            b"JPG-100"
        );
        assert_eq!(
            fs::read(dst_dir.join("Archive/IMG_0100.acr")).unwrap(),
            b"ACR-100"
        );
        assert_eq!(
            fs::read(dst_dir.join("Archive/IMG_0100.NEF")).unwrap(),
            b"RAW-100"
        );
        assert_eq!(
            fs::read(dst_dir.join("Archive/IMG_0100.xmp")).unwrap(),
            b"XMP-100"
        );

        // 提交成功后源文件全部移除
        assert!(!jpg.exists());
        assert!(!acr.exists());
        assert!(!raw.exists());
        assert!(!xmp.exists());

        let manifest = read_manifest(&dst_dir);
        assert_eq!(manifest["mode"], "moved");
        assert!(manifest["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|it| it["result"] == "moved"));

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    #[test]
    fn move_mode_cancel_leaves_all_sources_intact_and_target_clean() {
        let src_dir = unique_dir("move_cancel_src");
        let dst_dir = unique_dir("move_cancel_dst");

        let jpg1 = src_dir.join("IMG_0201.jpg");
        let raw1 = src_dir.join("IMG_0201.NEF");
        let xmp1 = src_dir.join("IMG_0201.xmp");
        let jpg2 = src_dir.join("IMG_0202.jpg");
        fs::write(&jpg1, b"JPG-201").unwrap();
        fs::write(&raw1, b"RAW-201").unwrap();
        fs::write(&xmp1, b"XMP-201").unwrap();
        fs::write(&jpg2, b"JPG-202").unwrap();

        let items = vec![
            ExportItem {
                base_name: "IMG_0201".to_string(),
                jpg_path: Some(jpg1.to_string_lossy().to_string()),
                raw_path: Some(raw1.to_string_lossy().to_string()),
                ..Default::default()
            },
            ExportItem {
                base_name: "IMG_0202".to_string(),
                jpg_path: Some(jpg2.to_string_lossy().to_string()),
                ..Default::default()
            },
        ];

        let cancel = AtomicBool::new(false);
        let outcome = export_items_with_options(
            items,
            &dst_dir,
            true,
            true,
            false,
            true,
            None,
            &cancel,
            |idx, _, _| {
                if idx == 1 {
                    cancel.store(true, Ordering::SeqCst);
                }
            },
        )
        .expect("取消不应报错");

        assert!(outcome.cancelled);
        assert_eq!(outcome.exported, 0);
        // 所有源文件必须原样保留
        assert_eq!(fs::read(&jpg1).unwrap(), b"JPG-201");
        assert_eq!(fs::read(&raw1).unwrap(), b"RAW-201");
        assert_eq!(fs::read(&xmp1).unwrap(), b"XMP-201");
        assert_eq!(fs::read(&jpg2).unwrap(), b"JPG-202");
        // 目标目录无残留临时目录或文件
        assert_eq!(
            dir_entries(&dst_dir),
            vec![EXPORT_MANIFEST_NAME.to_string()]
        );

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    #[test]
    fn token_templates_resolve_subfolders_filenames_and_collisions() {
        let src_dir = unique_dir("tpl_copy_src");
        let dst_dir = unique_dir("tpl_copy_dst");

        let jpg1 = src_dir.join("DSC_0001.jpg");
        let raw1 = src_dir.join("DSC_0001.NEF");
        let xmp1 = src_dir.join("DSC_0001.xmp");
        let jpg2 = src_dir.join("DSC_0002.jpg");
        fs::write(&jpg1, b"J1").unwrap();
        fs::write(&raw1, b"R1").unwrap();
        fs::write(&xmp1, b"X1").unwrap();
        fs::write(&jpg2, b"J2").unwrap();

        let items = vec![
            ExportItem {
                base_name: "DSC_0001".to_string(),
                jpg_path: Some(jpg1.to_string_lossy().to_string()),
                raw_path: Some(raw1.to_string_lossy().to_string()),
                date_time: Some("2026:05:10 14:20:00".to_string()),
                camera_model: Some("Nikon Z8 / Body".to_string()),
                rating: Some(5),
                label: Some("Red".to_string()),
                ..Default::default()
            },
            ExportItem {
                base_name: "DSC_0002".to_string(),
                jpg_path: Some(jpg2.to_string_lossy().to_string()),
                date_time: Some("2026:05:10 14:25:00".to_string()),
                camera_model: Some("Nikon Z8 / Body".to_string()),
                rating: Some(4),
                label: Some("Blue".to_string()),
                ..Default::default()
            },
        ];

        let naming = ExportNamingOptions {
            filename_template: "{date}_{seq}_{rating}_{label}".to_string(),
            subfolder_template: "{date}/{camera}".to_string(),
            seq_start: 10,
            seq_padding: 3,
        };
        let no_cancel = AtomicBool::new(false);
        let outcome = export_items_with_options(
            items.clone(),
            &dst_dir,
            true,
            true,
            false,
            false,
            Some(&naming),
            &no_cancel,
            |_, _, _| {},
        )
        .expect("模板导出不应报错");

        assert_eq!(outcome.exported, 4);
        assert!(outcome.failed.is_empty());
        // camera 中的 `/` 被清洗为 `_`
        let expected_dir = dst_dir.join("2026-05-10").join("Nikon Z8 _ Body");
        assert_eq!(
            fs::read(expected_dir.join("2026-05-10_010_5s_Red.jpg")).unwrap(),
            b"J1"
        );
        assert_eq!(
            fs::read(expected_dir.join("2026-05-10_010_5s_Red.NEF")).unwrap(),
            b"R1"
        );
        assert_eq!(
            fs::read(expected_dir.join("2026-05-10_010_5s_Red.xmp")).unwrap(),
            b"X1"
        );
        assert_eq!(
            fs::read(expected_dir.join("2026-05-10_011_4s_Blue.jpg")).unwrap(),
            b"J2"
        );

        // 同名模板碰撞自动去重（_2）+ 渲染模式同样生效
        let render_dst = unique_dir("tpl_render_dst");
        let colliding_naming = ExportNamingOptions {
            filename_template: "{date}".to_string(),
            subfolder_template: "{date}/{camera}".to_string(),
            seq_start: 1,
            seq_padding: 4,
        };
        let render_outcome = render_export_items_with_options(
            items,
            &render_dst,
            "jpg",
            92,
            None,
            false,
            Some(&colliding_naming),
            &no_cancel,
            None,
            fake_render,
            |_, _, _| {},
        )
        .expect("渲染模板导出不应报错");

        assert_eq!(render_outcome.exported, 2);
        let rdir = render_dst.join("2026-05-10").join("Nikon Z8 _ Body");
        assert!(rdir.join("2026-05-10.jpg").exists());
        assert!(rdir.join("2026-05-10_2.jpg").exists());

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
        let _ = fs::remove_dir_all(&render_dst);
    }

    #[test]
    fn malicious_templates_fail_upfront_and_write_no_files() {
        let src_dir = unique_dir("tpl_bad_src");
        let dst_dir = unique_dir("tpl_bad_dst");

        let jpg = src_dir.join("IMG_0001.jpg");
        fs::write(&jpg, b"JPG").unwrap();
        let items = vec![item_with_jpg(&jpg)];
        let no_cancel = AtomicBool::new(false);

        let bad_cases = [
            ExportNamingOptions {
                filename_template: "../evil".to_string(),
                ..Default::default()
            },
            ExportNamingOptions {
                filename_template: "a/b".to_string(),
                ..Default::default()
            },
            ExportNamingOptions {
                subfolder_template: "../escape".to_string(),
                ..Default::default()
            },
            ExportNamingOptions {
                subfolder_template: "C:evil".to_string(),
                ..Default::default()
            },
        ];

        for bad in &bad_cases {
            let err = export_items_with_options(
                items.clone(),
                &dst_dir,
                false,
                true,
                false,
                false,
                Some(bad),
                &no_cancel,
                |_, _, _| {},
            )
            .expect_err("非法模板必须前置拒绝");
            assert!(!err.is_empty());
        }
        assert!(dir_entries(&dst_dir).is_empty(), "非法模板不得写出任何文件");

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    #[test]
    fn move_mode_records_only_deleted_moved_paths_and_excludes_skipped_files() {
        let src_dir = unique_dir("move_skip_src");
        let dst_dir = unique_dir("move_skip_dst");

        let jpg_keep = src_dir.join("IMG_0301.jpg");
        let jpg_move = src_dir.join("IMG_0302.jpg");
        fs::write(&jpg_keep, b"SRC-KEEP").unwrap();
        fs::write(&jpg_move, b"SRC-MOVE").unwrap();
        // 目标目录已有同名 IMG_0301.jpg，overwrite=false 时应跳过且不删源文件
        fs::write(dst_dir.join("IMG_0301.jpg"), b"EXISTING-DST").unwrap();

        let items = vec![
            ExportItem {
                base_name: "IMG_0301".to_string(),
                jpg_path: Some(jpg_keep.to_string_lossy().to_string()),
                ..Default::default()
            },
            ExportItem {
                base_name: "IMG_0302".to_string(),
                jpg_path: Some(jpg_move.to_string_lossy().to_string()),
                ..Default::default()
            },
        ];

        let no_cancel = AtomicBool::new(false);
        let outcome = export_items_with_options(
            items,
            &dst_dir,
            false,
            true,
            false,
            true,
            None,
            &no_cancel,
            |_, _, _| {},
        )
        .expect("含跳过的移动不应报错");

        assert_eq!(outcome.exported, 1);
        assert_eq!(outcome.skipped, 1);
        assert!(outcome.failed.is_empty());
        assert_eq!(
            outcome.moved_paths,
            vec![jpg_move.to_string_lossy().to_string()]
        );
        // 被跳过的源文件仍在磁盘上，已移动的源文件已被删除
        assert!(jpg_keep.exists());
        assert!(!jpg_move.exists());
        assert_eq!(
            fs::read(dst_dir.join("IMG_0301.jpg")).unwrap(),
            b"EXISTING-DST"
        );
        assert_eq!(fs::read(dst_dir.join("IMG_0302.jpg")).unwrap(), b"SRC-MOVE");

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    #[test]
    fn token_templates_fallback_values_match_frontend_preview() {
        let src_dir = unique_dir("tpl_fallback_src");
        let dst_dir = unique_dir("tpl_fallback_dst");

        let jpg = src_dir.join("IMG_0401.jpg");
        fs::write(&jpg, b"J").unwrap();
        let items = vec![ExportItem {
            base_name: "IMG_0401".to_string(),
            jpg_path: Some(jpg.to_string_lossy().to_string()),
            ..Default::default()
        }];

        let naming = ExportNamingOptions {
            filename_template: "{original}_{rating}_{label}".to_string(),
            subfolder_template: "{date}/{camera}".to_string(),
            seq_start: 1,
            seq_padding: 4,
        };
        let no_cancel = AtomicBool::new(false);
        let outcome = export_items_with_options(
            items,
            &dst_dir,
            false,
            true,
            false,
            false,
            Some(&naming),
            &no_cancel,
            |_, _, _| {},
        )
        .expect("缺省元数据模板导出不应报错");

        assert_eq!(outcome.exported, 1);
        assert!(outcome.moved_paths.is_empty());
        assert!(dst_dir
            .join("unknown-date")
            .join("Unknown")
            .join("IMG_0401_0s_None.jpg")
            .exists());

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    #[test]
    fn render_parallel_preserves_input_order_when_later_items_finish_faster() {
        let src_dir = unique_dir("par_order_src");
        let dst_dir = unique_dir("par_order_dst");

        let mut items = Vec::new();
        for i in 0..4 {
            let p = src_dir.join(format!("IMG_{i:04}.ARW"));
            fs::write(&p, format!("RAW-{i}")).unwrap();
            items.push(item_with_raw(&format!("IMG_{i:04}"), &p));
        }

        let no_cancel = AtomicBool::new(false);
        let outcome = render_export_items_with_workers(
            items.clone(),
            &dst_dir,
            "jpg",
            92,
            Some(2048),
            false,
            None,
            &no_cancel,
            None,
            4,
            |src, out| {
                let name = src.file_stem().unwrap().to_string_lossy();
                match name.as_ref() {
                    "IMG_0000" => {
                        std::thread::sleep(std::time::Duration::from_millis(80));
                        Err("fail-0".to_string())
                    }
                    "IMG_0001" => {
                        std::thread::sleep(std::time::Duration::from_millis(60));
                        fs::write(out, b"JPG-1").unwrap();
                        Ok(())
                    }
                    "IMG_0002" => {
                        std::thread::sleep(std::time::Duration::from_millis(20));
                        Err("fail-2".to_string())
                    }
                    _ => {
                        fs::write(out, b"JPG-3").unwrap();
                        Ok(())
                    }
                }
            },
            |_, _, _| {},
        )
        .expect("并行渲染不应整体报错");

        assert_eq!(outcome.exported, 2);
        assert_eq!(outcome.failed.len(), 2);
        assert_eq!(
            outcome.failed[0].path,
            items[0].raw_path.as_deref().unwrap()
        );
        assert_eq!(outcome.failed[0].reason, "fail-0");
        assert_eq!(
            outcome.failed[1].path,
            items[2].raw_path.as_deref().unwrap()
        );
        assert_eq!(outcome.failed[1].reason, "fail-2");

        let manifest = read_manifest(&dst_dir);
        let manifest_items = manifest["items"].as_array().unwrap();
        assert_eq!(manifest_items.len(), 4);
        for (i, entry) in manifest_items.iter().enumerate() {
            assert_eq!(
                entry["src"].as_str().unwrap(),
                items[i].raw_path.as_deref().unwrap(),
                "清单项顺序必须与输入下标一致"
            );
        }

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    #[test]
    fn render_parallel_cancel_while_active_stops_remaining_and_cleans_target() {
        let src_dir = unique_dir("par_cancel_src");
        let dst_dir = unique_dir("par_cancel_dst");

        let mut items = Vec::new();
        for i in 0..8 {
            let p = src_dir.join(format!("IMG_{i:04}.ARW"));
            fs::write(&p, format!("RAW-{i}")).unwrap();
            items.push(item_with_raw(&format!("IMG_{i:04}"), &p));
        }

        let cancel = AtomicBool::new(false);
        let started = AtomicUsize::new(0);
        let outcome = render_export_items_with_workers(
            items,
            &dst_dir,
            "jpg",
            92,
            Some(2048),
            false,
            None,
            &cancel,
            None,
            2,
            |_src, out| {
                let n = started.fetch_add(1, Ordering::SeqCst) + 1;
                if n >= 2 {
                    cancel.store(true, Ordering::SeqCst);
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
                fs::write(out, b"JPG").unwrap();
                Ok(())
            },
            |_, _, _| {},
        )
        .expect("取消不应返回 Err");

        assert!(outcome.cancelled);
        assert_eq!(outcome.exported, 0);
        assert!(
            started.load(Ordering::SeqCst) < 8,
            "取消后不应继续派发剩余所有任务"
        );
        let entries = dir_entries(&dst_dir);
        assert!(
            !entries.iter().any(|n| n.starts_with(EXPORT_TMP_PREFIX)),
            "取消后临时目录必须彻底清理"
        );
        assert!(
            !entries.iter().any(|n| n.ends_with(".jpg")),
            "取消后目标目录不得残留导出成片"
        );

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    #[test]
    fn render_parallel_progress_is_monotonic_and_ends_at_total() {
        let src_dir = unique_dir("par_prog_src");
        let dst_dir = unique_dir("par_prog_dst");

        let mut items = Vec::new();
        for i in 0..8 {
            let p = src_dir.join(format!("IMG_{i:04}.ARW"));
            fs::write(&p, format!("RAW-{i}")).unwrap();
            items.push(item_with_raw(&format!("IMG_{i:04}"), &p));
        }

        let no_cancel = AtomicBool::new(false);
        let mut progress = Vec::new();
        let outcome = render_export_items_with_workers(
            items,
            &dst_dir,
            "jpg",
            92,
            Some(2048),
            false,
            None,
            &no_cancel,
            None,
            4,
            |src, out| {
                let name = src.file_stem().unwrap().to_string_lossy();
                let ms = if name.ends_with('0') || name.ends_with('2') {
                    30
                } else {
                    5
                };
                std::thread::sleep(std::time::Duration::from_millis(ms));
                fs::write(out, b"JPG").unwrap();
                Ok(())
            },
            |done, total, _| progress.push((done, total)),
        )
        .expect("并行渲染应成功");

        assert_eq!(outcome.exported, 8);
        assert!(!progress.is_empty());
        let mut prev = 0usize;
        for &(done, total) in &progress {
            assert_eq!(total, 8);
            assert!(done >= prev, "进度必须单调不减: {:?}", progress);
            assert!(done <= total);
            prev = done;
        }
        assert_eq!(progress.last(), Some(&(8, 8)));

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    #[test]
    fn render_parallel_12_items_achieves_speedup_and_respects_worker_cap() {
        let src_dir = unique_dir("par_bench_src");
        let dst_seq = unique_dir("par_bench_seq");
        let dst_par = unique_dir("par_bench_par");

        let mut items = Vec::new();
        for i in 0..12 {
            let p = src_dir.join(format!("IMG_{i:04}.ARW"));
            fs::write(&p, format!("RAW-{i}")).unwrap();
            items.push(item_with_raw(&format!("IMG_{i:04}"), &p));
        }

        let no_cancel = AtomicBool::new(false);
        let t_seq0 = std::time::Instant::now();
        let out_seq = render_export_items_with_workers(
            items.clone(),
            &dst_seq,
            "jpg",
            92,
            Some(2048),
            false,
            None,
            &no_cancel,
            None,
            1,
            |_src, out| {
                std::thread::sleep(std::time::Duration::from_millis(50));
                fs::write(out, b"JPG").unwrap();
                Ok(())
            },
            |_, _, _| {},
        )
        .expect("串行基线应成功");
        let t_seq = t_seq0.elapsed();
        assert_eq!(out_seq.exported, 12);

        let active = AtomicUsize::new(0);
        let max_active = AtomicUsize::new(0);
        let t_par0 = std::time::Instant::now();
        let out_par = render_export_items_with_workers(
            items,
            &dst_par,
            "jpg",
            92,
            Some(2048),
            false,
            None,
            &no_cancel,
            None,
            3,
            |_src, out| {
                let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
                max_active.fetch_max(cur, Ordering::SeqCst);
                std::thread::sleep(std::time::Duration::from_millis(50));
                fs::write(out, b"JPG").unwrap();
                active.fetch_sub(1, Ordering::SeqCst);
                Ok(())
            },
            |_, _, _| {},
        )
        .expect("并行渲染应成功");
        let t_par = t_par0.elapsed();
        assert_eq!(out_par.exported, 12);

        let peak = max_active.load(Ordering::SeqCst);
        let speedup = t_seq.as_secs_f64() / t_par.as_secs_f64();
        println!(
            "[bench] render_export 12x50ms: seq={}ms, par(w=3)={}ms, speedup={:.2}x, max_concurrent={}",
            t_seq.as_millis(),
            t_par.as_millis(),
            speedup,
            peak
        );
        assert!(
            peak > 1 && peak <= 3,
            "峰值并发必须在 (1, 3]，实际 {}",
            peak
        );
        assert!(
            speedup >= 2.0,
            "3 worker 并行应达到 >=2.0x 加速，实际 {:.2}x",
            speedup
        );

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_seq);
        let _ = fs::remove_dir_all(&dst_par);
    }

    #[test]
    fn move_mode_skipped_raw_retains_xmp_sidecar_when_overwrite_false() {
        let src_dir = unique_dir("move_skip_xmp_src");
        let dst_dir = unique_dir("move_skip_xmp_dst");

        let src_raw = src_dir.join("IMG_0001.NEF");
        let src_xmp = src_dir.join("IMG_0001.xmp");
        let dst_raw = dst_dir.join("IMG_0001.NEF");
        fs::write(&src_raw, b"SRC-RAW").unwrap();
        fs::write(&src_xmp, b"<x:xmpmeta>EDITS</x:xmpmeta>").unwrap();
        fs::write(&dst_raw, b"EXISTING-DST-RAW").unwrap();

        let items = vec![item_with_raw("IMG_0001", &src_raw)];
        let no_cancel = AtomicBool::new(false);
        let outcome = export_items_with_options(
            items,
            &dst_dir,
            true,
            false,
            false,
            true,
            None,
            &no_cancel,
            |_, _, _| {},
        )
        .expect("移动模式跳过已有文件不应报错");

        assert_eq!(outcome.exported, 0);
        assert_eq!(outcome.skipped, 1);
        assert!(outcome.failed.is_empty());
        assert!(src_raw.exists(), "被跳过的 RAW 源文件必须留在源目录");
        assert!(src_xmp.exists(), "被跳过的 RAW 的 .xmp 旁车必须留在源目录");
        assert_eq!(fs::read(&dst_raw).unwrap(), b"EXISTING-DST-RAW");
        assert!(
            !dst_dir.join("IMG_0001.xmp").exists(),
            "宿主 RAW 被跳过时不应把 .xmp 搬进目标目录"
        );

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    #[test]
    fn prepare_export_target_memoizes_parent_canonicalization_and_rejects_both_src_orders() {
        let src_a = unique_dir("prep_canon_a");
        let src_b = unique_dir("prep_canon_b");
        let dst_ok = unique_dir("prep_canon_ok");

        let jpg1 = src_a.join("IMG_1.JPG");
        let raw1 = src_b.join("IMG_1.NEF");
        let jpg2 = src_a.join("IMG_2.JPG");
        let raw2 = src_b.join("IMG_2.NEF");
        for p in [&jpg1, &raw1, &jpg2, &raw2] {
            fs::write(p, b"data").unwrap();
        }

        let items = vec![
            ExportItem {
                base_name: "IMG_1".to_string(),
                jpg_path: Some(jpg1.to_string_lossy().to_string()),
                raw_path: Some(raw1.to_string_lossy().to_string()),
                ..Default::default()
            },
            ExportItem {
                base_name: "IMG_2".to_string(),
                jpg_path: Some(jpg2.to_string_lossy().to_string()),
                raw_path: Some(raw2.to_string_lossy().to_string()),
                ..Default::default()
            },
        ];

        let prepared = prepare_export_target(&dst_ok, &items, SrcOrder::JpgFirst, None)
            .expect("不同目录应通过预检");
        assert_eq!(prepared.resolved_sub_dirs.len(), 2);
        assert_eq!(prepared.exif_caches.len(), 2);
        let _ = fs::remove_dir_all(&prepared.tmp_dir);

        let err_jpg = prepare_export_target(&src_a, &items, SrcOrder::JpgFirst, None)
            .err()
            .expect("JpgFirst 命中源目录应拒绝");
        assert_eq!(err_jpg, TARGET_IS_SOURCE_MSG);

        let err_raw = prepare_export_target(&src_b, &items, SrcOrder::RawFirst, None)
            .err()
            .expect("RawFirst 命中源目录应拒绝");
        assert_eq!(err_raw, TARGET_IS_SOURCE_MSG);

        let _ = fs::remove_dir_all(&src_a);
        let _ = fs::remove_dir_all(&src_b);
        let _ = fs::remove_dir_all(&dst_ok);
    }

    #[test]
    fn export_preserves_invalid_relative_dir_failure_order_and_reuses_cached_exif() {
        let src_dir = unique_dir("exif_cache_src");
        let dst_dir = unique_dir("exif_cache_dst");

        let jpg_ok = src_dir.join("IMG_01.JPG");
        let jpg_bad = src_dir.join("IMG_02.JPG");
        let jpg_fallback = src_dir.join("IMG_03.JPG");
        fs::write(&jpg_ok, b"not-a-real-jpg-no-exif").unwrap();
        fs::write(&jpg_bad, b"bad-rel").unwrap();
        fs::write(&jpg_fallback, b"no-exif-bytes").unwrap();

        let naming = ExportNamingOptions {
            filename_template: "{date}_{camera}_{original}".to_string(),
            subfolder_template: "{date}/{camera}".to_string(),
            seq_start: 1,
            seq_padding: 4,
        };

        // 1) item.exif 存在时零磁盘 EXIF 读取，且显式 item.date_time 优先于 item.exif.date_time
        let item_with_exif = ExportItem {
            base_name: "IMG_01".to_string(),
            jpg_path: Some(jpg_ok.to_string_lossy().to_string()),
            date_time: Some("2026:08:09 12:00:00".to_string()),
            exif: Some(ExifData {
                date_time: Some("2020:01:01 00:00:00".to_string()),
                camera_model: Some("Nikon Z8".to_string()),
                ..Default::default()
            }),
            ..Default::default()
        };

        TEST_EXIF_DISK_READS.with(|c| c.set(0));
        let no_cancel = AtomicBool::new(false);
        let out_cached = export_items_with_options(
            vec![item_with_exif],
            &dst_dir,
            false,
            true,
            false,
            false,
            Some(&naming),
            &no_cancel,
            |_, _, _| {},
        )
        .expect("带 item.exif 的模板导出应成功");
        assert_eq!(out_cached.exported, 1);
        assert_eq!(
            TEST_EXIF_DISK_READS.with(|c| c.get()),
            0,
            "提供 item.exif 时模板解析不应触发任何磁盘 EXIF 读取"
        );
        assert!(dst_dir
            .join("2026-08-09")
            .join("Nikon Z8")
            .join("2026-08-09_Nikon Z8_IMG_01.JPG")
            .exists());

        // 2) item.exif 为 None 且无显式字段时，{date}/{camera} 子目录+文件名总共只读盘 1 次
        let item_no_exif = ExportItem {
            base_name: "IMG_03".to_string(),
            jpg_path: Some(jpg_fallback.to_string_lossy().to_string()),
            ..Default::default()
        };
        TEST_EXIF_DISK_READS.with(|c| c.set(0));
        let out_fallback = export_items_with_options(
            vec![item_no_exif],
            &dst_dir,
            false,
            true,
            false,
            false,
            Some(&naming),
            &no_cancel,
            |_, _, _| {},
        )
        .expect("无 item.exif 的回退导出应成功");
        assert_eq!(out_fallback.exported, 1);
        assert_eq!(
            TEST_EXIF_DISK_READS.with(|c| c.get()),
            1,
            "同一项跨子目录和文件名模板的多个 EXIF 令牌最多只应读盘 1 次"
        );

        // 3) 非法 relative_dir 在 resolved_sub_dirs 中保留 Err，不阻塞合法项且按原顺序记失败
        let dst_rel = unique_dir("exif_cache_rel_dst");
        let rel_items = vec![
            ExportItem {
                base_name: "IMG_02".to_string(),
                jpg_path: Some(jpg_bad.to_string_lossy().to_string()),
                relative_dir: Some("../escape".to_string()),
                ..Default::default()
            },
            ExportItem {
                base_name: "IMG_01".to_string(),
                jpg_path: Some(jpg_ok.to_string_lossy().to_string()),
                ..Default::default()
            },
        ];
        let out_rel = export_items_with_options(
            rel_items,
            &dst_rel,
            false,
            true,
            false,
            false,
            None,
            &no_cancel,
            |_, _, _| {},
        )
        .expect("单项非法 relative_dir 不应阻断整批");
        assert_eq!(out_rel.exported, 1);
        assert_eq!(out_rel.failed.len(), 1);
        assert!(dst_rel.join("IMG_01.JPG").exists());

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
        let _ = fs::remove_dir_all(&dst_rel);
    }

    #[test]
    fn apply_watermark_reuses_cached_exif_without_disk_reads() {
        let dir = unique_dir("wm_cached_exif");
        let tmp_jpg = dir.join("tmp.jpg");
        fs::write(&tmp_jpg, b"not-a-valid-jpeg").unwrap();

        let plan = WatermarkPlan {
            settings: crate::watermark::WatermarkSettings {
                preset: crate::watermark::WatermarkPreset::Gallery,
                size: 14.0,
            },
            quality: 92,
        };
        let item = ExportItem {
            base_name: "IMG_WM".to_string(),
            jpg_path: Some(dir.join("missing.jpg").to_string_lossy().to_string()),
            ..Default::default()
        };
        let cached = Some(Some(ExifData {
            camera_model: Some("Nikon Z8".to_string()),
            ..Default::default()
        }));

        TEST_EXIF_DISK_READS.with(|c| c.set(0));
        let _ = apply_watermark("jpg", Some(&plan), &item, &cached, &tmp_jpg, 92);
        assert_eq!(
            TEST_EXIF_DISK_READS.with(|c| c.get()),
            0,
            "缓存槽已命中时 apply_watermark 不应读盘"
        );

        let uncached: Option<Option<ExifData>> = None;
        TEST_EXIF_DISK_READS.with(|c| c.set(0));
        let _ = apply_watermark("jpg", Some(&plan), &item, &uncached, &tmp_jpg, 92);
        assert_eq!(
            TEST_EXIF_DISK_READS.with(|c| c.get()),
            1,
            "缓存槽为空时 apply_watermark 应回退读盘恰好 1 次"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn warm_export_worker_pool_reuses_sessions_across_12_items_and_2_workers() {
        use crate::lumen::test_support::{create_mock_lumen_fixture, MockLumenConfig};

        let fixture = create_mock_lumen_fixture("export_pool_reuse", MockLumenConfig::default());
        let src_dir = unique_dir("warm_reuse_src");
        let dst_dir = unique_dir("warm_reuse_dst");
        let mut items = Vec::new();
        for i in 0..12 {
            let raw = src_dir.join(format!("IMG_{:04}.CR3", i));
            fs::write(&raw, b"raw-bytes").unwrap();
            items.push(item_with_raw(&format!("IMG_{:04}", i), &raw));
        }

        let cancel = AtomicBool::new(false);
        let outcome = render_export_items_with_worker_sessions(
            items,
            &dst_dir,
            "jpg",
            92,
            None,
            false,
            None,
            &cancel,
            None,
            2,
            || {
                let mut session = lumen::ExportWorkerSession::new(fixture.exe.clone());
                move |src: &Path, out: &Path| {
                    session
                        .export_photo(&src.to_string_lossy(), &out.to_string_lossy(), 92, None)
                        .map(|_| ())
                        .map_err(|e| e.to_string())
                }
            },
            |_, _, _| {},
        )
        .expect("12 张渲染导出应全部成功");

        assert_eq!(outcome.exported, 12);
        assert!(outcome.failed.is_empty());
        assert_eq!(
            fixture.spawns().len(),
            2,
            "12 张照片 2 个 worker 只能 spawn 2 次，实际: {:?}",
            fixture.spawns()
        );
        assert_eq!(fixture.calls().len(), 12);

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    #[test]
    fn warm_export_worker_recovers_from_process_exited_without_touching_runtime() {
        use crate::lumen::test_support::{create_mock_lumen_fixture, MockLumenConfig};

        let cfg = MockLumenConfig {
            crash_on_photo: Some("IMG_0002.CR3".to_string()),
            ..Default::default()
        };
        let fixture = create_mock_lumen_fixture("export_pool_fault", cfg);
        let src_dir = unique_dir("warm_fault_src");
        let dst_dir = unique_dir("warm_fault_dst");
        let mut items = Vec::new();
        for i in 0..5 {
            let raw = src_dir.join(format!("IMG_{:04}.CR3", i));
            fs::write(&raw, b"raw-bytes").unwrap();
            items.push(item_with_raw(&format!("IMG_{:04}", i), &raw));
        }

        let shared_runtime = lumen::LumenRuntime::new();
        let cancel = AtomicBool::new(false);
        let outcome = render_export_items_with_worker_sessions(
            items,
            &dst_dir,
            "jpg",
            92,
            None,
            false,
            None,
            &cancel,
            None,
            1,
            || {
                let mut session = lumen::ExportWorkerSession::new(fixture.exe.clone());
                move |src: &Path, out: &Path| {
                    session
                        .export_photo(&src.to_string_lossy(), &out.to_string_lossy(), 92, None)
                        .map(|_| ())
                        .map_err(|e| e.to_string())
                }
            },
            |_, _, _| {},
        )
        .expect("单项崩溃不应阻断整批");

        assert_eq!(outcome.exported, 4);
        assert_eq!(outcome.failed.len(), 1);
        assert!(outcome.failed[0].path.contains("IMG_0002.CR3"));
        assert_eq!(
            shared_runtime.failure_count(),
            0,
            "批次导出 worker 崩溃绝不能污染共享 LumenRuntime::failure_count()"
        );
        assert_eq!(
            fixture.spawns().len(),
            2,
            "单 worker 崩 1 次后应自动拉起第 2 个干净会话继续跑完剩余照片"
        );

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }

    #[test]
    fn warm_export_worker_cancels_mid_batch_with_zero_target_files_and_clean_eof_exit() {
        use crate::lumen::test_support::{create_mock_lumen_fixture, MockLumenConfig};

        let cfg = MockLumenConfig {
            export_delay_ms: 40,
            ..Default::default()
        };
        let fixture = create_mock_lumen_fixture("export_pool_cancel", cfg);
        let src_dir = unique_dir("warm_cancel_src");
        let dst_dir = unique_dir("warm_cancel_dst");
        let mut items = Vec::new();
        for i in 0..8 {
            let raw = src_dir.join(format!("IMG_{:04}.CR3", i));
            fs::write(&raw, b"raw-bytes").unwrap();
            items.push(item_with_raw(&format!("IMG_{:04}", i), &raw));
        }

        let cancel = AtomicBool::new(false);
        let outcome = render_export_items_with_worker_sessions(
            items,
            &dst_dir,
            "jpg",
            92,
            None,
            false,
            None,
            &cancel,
            None,
            2,
            || {
                let mut session = lumen::ExportWorkerSession::new(fixture.exe.clone());
                move |src: &Path, out: &Path| {
                    session
                        .export_photo(&src.to_string_lossy(), &out.to_string_lossy(), 92, None)
                        .map(|_| ())
                        .map_err(|e| e.to_string())
                }
            },
            |processed, _total, _| {
                if processed >= 1 {
                    cancel.store(true, Ordering::SeqCst);
                }
            },
        )
        .expect("取消导出应正常返回 outcome");

        assert!(
            outcome.cancelled,
            "触发 cancel 后 outcome.cancelled 必须为 true"
        );
        let entries = dir_entries(&dst_dir);
        assert!(
            entries.iter().all(|n| n == EXPORT_MANIFEST_NAME),
            "取消后目标目录除取消清单外不得残留任何成片或临时目录，实际: {:?}",
            entries
        );

        let spawned = fixture.spawns().len();
        assert!(spawned >= 1 && spawned <= 2);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while std::time::Instant::now() < deadline && fixture.eof_count() < spawned {
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        assert_eq!(
            fixture.eof_count(),
            spawned,
            "所有已启动的 worker 进程都必须通过 stdin EOF 干净退出"
        );

        let _ = fs::remove_dir_all(&src_dir);
        let _ = fs::remove_dir_all(&dst_dir);
    }
}
