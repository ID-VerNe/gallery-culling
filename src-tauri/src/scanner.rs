use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};

mod metadata;
#[cfg(test)]
pub(crate) use metadata::exif_test_blob;
/// 底层「打开 + 解析容器」入口（issue #144）：缩略图的方向角/内嵌图与主读法
/// 共享这一步，字段语义各自留在调用方。
pub use metadata::open_exif_reader;
pub use metadata::read_exif_metadata;
/// 「配对 JPG 优先、主路径兜底」的 EXIF 读法（ADR-010 修订后全项目唯一顺序）。
pub use metadata::read_exif_preferring_jpg;

#[cfg(test)]
mod real_smoke;

use crate::cullstore::{self, Entry, Store};
use crate::models::{
    ExifData, FolderMode, FolderProbe, FolderScanResult, PhotoFileInfo, PhotoGroupInfo,
    PhotoGroupStatus, ToneAdjustments, TASK_CANCELLED,
};
use crate::pathutil::normalize_dir_str;
use crate::xmp::{
    flag_from_xmp, get_xmp_path, legacy_flag_from_label, XmpMetadata, ACR_SIDECAR_EXTENSION,
};

/// 递归扫描最大子目录深度（根层为 0，最多下钻 8 层）。
const MAX_RECURSIVE_DEPTH: usize = 8;

/// 按需缓存每个目录的 `.gallerycull.json` 旗标存储，避免平铺或递归扫描重复读盘。
#[derive(Default)]
struct DirStoreCache {
    stores: HashMap<PathBuf, Store>,
}

impl DirStoreCache {
    fn ensure_loaded(&mut self, dir: &Path) {
        if !self.stores.contains_key(dir) {
            self.stores.insert(dir.to_path_buf(), cullstore::load(dir));
        }
    }

    fn preload<'a>(&mut self, dirs: impl IntoIterator<Item = &'a Path>) {
        for dir in dirs {
            self.ensure_loaded(dir);
        }
    }

    /// 旗标查表顺序：RAW 所在目录优先，JPG 所在目录兜底。
    fn lookup(
        &self,
        raw_dir: Option<&Path>,
        jpg_dir: Option<&Path>,
        base_name: &str,
    ) -> Option<&Entry> {
        raw_dir
            .and_then(|d| self.stores.get(d))
            .and_then(|s| s.get(base_name))
            .or_else(|| {
                jpg_dir
                    .and_then(|d| self.stores.get(d))
                    .and_then(|s| s.get(base_name))
            })
    }
}

/// 扫描阶段逐组读元数据用的局部线程池（8 线程，进程内只建一次）。
///
/// 遵循 `album::exif_pool` 的内存与隔离取舍：8 线程把并发 25 MB RAW 读取缓冲
/// 限制在约 200 MB 内，不占用全局 rayon 线程池；建池失败时自动回退串行。
fn scan_pool() -> Option<&'static rayon::ThreadPool> {
    static POOL: OnceLock<Option<rayon::ThreadPool>> = OnceLock::new();
    POOL.get_or_init(|| {
        rayon::ThreadPoolBuilder::new()
            .num_threads(8)
            .thread_name(|i| format!("scanner-meta-{i}"))
            .build()
            .ok()
    })
    .as_ref()
}

/// 扫描阶段的文件记录：保留相对子目录（原始大小写，`/` 分隔；根目录为空串）。
#[derive(Debug, Clone)]
struct ScannedFile {
    info: PhotoFileInfo,
    rel_dir: String,
}

fn is_hidden_dir_name(name: &OsStr) -> bool {
    name.to_string_lossy().starts_with('.')
}

fn make_group_key(rel_dir: &str, stem: &str) -> String {
    if rel_dir.is_empty() {
        stem.to_lowercase()
    } else {
        format!("{}/{}", rel_dir.to_lowercase(), stem.to_lowercase())
    }
}

fn make_group_id(rel_dir: &str, base_name: &str) -> String {
    if rel_dir.is_empty() {
        base_name.to_string()
    } else {
        format!("{}/{}", rel_dir, base_name)
    }
}

const RAW_EXTENSIONS: &[&str] = &[
    "arw", "cr2", "cr3", "nef", "dng", "orf", "rw2", "raf", "pef", "sr2", "srf", "x3f",
];
const JPG_EXTENSIONS: &[&str] = &["jpg", "jpeg", "png", "webp"];
const EDITED_TIFF_EXTENSIONS: &[&str] = &["tif", "tiff"];

/// 扩展名是不是 RAW。**唯一一份**扩展名表就在上面 —— 选片集（`album.rs`）等
/// 别处要判「这张是原片还是成品」时调这里，不要再抄一份常量。
pub(crate) fn is_raw_extension(ext: &str) -> bool {
    RAW_EXTENSIONS
        .iter()
        .any(|x| x.eq_ignore_ascii_case(ext.trim_start_matches('.')))
}

/// 扩展名是不是本应用支持打开/解析的照片格式（RAW / 常规图 / 精修 TIFF）。
///
/// 扫描、选片集解析（`album.rs`）与外部程序启动校验（`commands/apps.rs`）
/// 共享这唯一一份白名单。
pub(crate) fn is_supported_photo_extension(ext: &str) -> bool {
    let trimmed = ext.trim_start_matches('.');
    RAW_EXTENSIONS
        .iter()
        .chain(JPG_EXTENSIONS.iter())
        .chain(EDITED_TIFF_EXTENSIONS.iter())
        .any(|x| x.eq_ignore_ascii_case(trimmed))
}

/// 按固定 12 级优先级解析已编辑变体文件名（stem 与 ext 均已小写化）。
///
/// 返回 `(base_stem_lower, rank)`，`rank` 越小优先级越高（`0..=11`）：
/// Luminar 插件模式实际落盘（TIFF 成果 + 给 WebView2 的 JPEG 预览，issue #233）
/// 必须排在旧 `_Luminar.tif` 前面：2.0.19 之前的占位文件可能还在用户目录里。
fn parse_edited_candidate<'a>(stem_lower: &'a str, ext_lower: &str) -> Option<(&'a str, u8)> {
    if let Some(base) = stem_lower.strip_suffix("_luminarai-edit") {
        if base.is_empty() {
            return None;
        }
        let rank = match ext_lower {
            "jpg" => 0,
            "jpeg" => 1,
            "tif" => 2,
            "tiff" => 3,
            _ => return None,
        };
        return Some((base, rank));
    }
    if let Some(base) = stem_lower.strip_suffix("_luminar") {
        if base.is_empty() {
            return None;
        }
        let rank = match ext_lower {
            "tif" => 4,
            "jpg" => 5,
            "jpeg" => 6,
            "tiff" => 7,
            _ => return None,
        };
        return Some((base, rank));
    }
    if let Some(base) = stem_lower.strip_suffix("_edit") {
        if base.is_empty() {
            return None;
        }
        let rank = match ext_lower {
            "tif" => 8,
            "jpg" => 9,
            "jpeg" => 10,
            "tiff" => 11,
            _ => return None,
        };
        return Some((base, rank));
    }
    None
}

/// 若当前目录项命中已编辑变体且优先级高于已记录项，则更新索引。
/// 仅在胜出时调用 `build_photo_file_info`，避免为被覆盖的低优先级候选做多余元数据构造。
fn record_edited_candidate(
    edited_ranked: &mut HashMap<String, (u8, PhotoFileInfo)>,
    rel_dir: &str,
    entry: &fs::DirEntry,
    path: &Path,
    stem_lower: &str,
    ext_lower: &str,
) {
    let Some((base_stem, rank)) = parse_edited_candidate(stem_lower, ext_lower) else {
        return;
    };
    let key = make_group_key(rel_dir, base_stem);
    let should_insert = match edited_ranked.get(&key) {
        Some((existing_rank, _)) => rank < *existing_rank,
        None => true,
    };
    if should_insert {
        let info = build_photo_file_info(entry, path, ext_lower);
        edited_ranked.insert(key, (rank, info));
    }
}

fn is_edited_candidate_ext(ext_lower: &str) -> bool {
    matches!(ext_lower, "jpg" | "jpeg" | "tif" | "tiff")
}

fn is_sidecar_ext(ext_lower: &str) -> bool {
    ext_lower == "xmp" || ext_lower == ACR_SIDECAR_EXTENSION
}

/// 按宿主 OS 路径语义生成旁车查表键：
/// - Unix 保持精确 `PathBuf`（区分大小写，与 `Path::exists()` 一致）；
/// - Windows 归一化分隔符并小写化（匹配 NTFS 大小写不敏感路径语义）。
fn sidecar_key(path: &Path) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(path.to_string_lossy().replace('\\', "/").to_lowercase())
    } else {
        path.to_path_buf()
    }
}

/// 扫描目录阶段预构建的旁车索引（`.xmp` 与 `.acr`），供 `assemble_group` 无锁只读查表，
/// 消除逐图 `stat` 系统调用。
#[derive(Debug, Default)]
struct SidecarIndex {
    xmp: HashMap<PathBuf, Option<i64>>,
    acr: HashSet<PathBuf>,
}

impl SidecarIndex {
    fn record(&mut self, entry: &fs::DirEntry, path: &Path, ext_lower: &str) {
        if ext_lower == "xmp" {
            let metadata = entry.metadata().ok();
            let mtime_ms = crate::clock::mtime_opt_i64(
                crate::clock::MtimeInput::Metadata(metadata.as_ref()),
                crate::clock::MtimeUnit::Millis,
            );
            self.xmp.insert(sidecar_key(path), mtime_ms);
        } else if ext_lower == ACR_SIDECAR_EXTENSION {
            self.acr.insert(sidecar_key(path));
        }
    }

    fn merge(&mut self, other: SidecarIndex) {
        self.xmp.extend(other.xmp);
        self.acr.extend(other.acr);
    }

    fn has_xmp(&self, image_path: &Path) -> bool {
        self.xmp
            .contains_key(&sidecar_key(&get_xmp_path(image_path)))
    }

    fn has_acr(&self, image_path: &Path) -> bool {
        self.acr.contains(&sidecar_key(
            &image_path.with_extension(ACR_SIDECAR_EXTENSION),
        ))
    }

    fn acr_exists_with_pair(&self, primary: &Path, paired: Option<&Path>) -> bool {
        self.has_acr(primary) || paired.is_some_and(|p| self.has_acr(p))
    }

    #[cfg(test)]
    fn insert_xmp_path(&mut self, path: &Path, mtime_ms: Option<i64>) {
        self.xmp.insert(sidecar_key(path), mtime_ms);
    }

    #[cfg(test)]
    fn insert_acr_path(&mut self, path: &Path) {
        self.acr.insert(sidecar_key(path));
    }
}

type DualScanOutput = (
    HashMap<String, ScannedFile>,
    HashMap<String, ScannedFile>,
    HashMap<String, PhotoFileInfo>,
    SidecarIndex,
);

/// XMP 调色读取的显式分歧（issue #144）：「没调过」与「调过但全零」是两个真
/// 语义，原本散落在三处、靠返回值形状（`Option` vs `Default`）隐式表达，调用
/// 方极易拿错（`ToneState` 同时带 `tone`/`xmp_tone`/`lumen_tone: Option` 即为
/// 实证）。显式 enum 后，分歧由类型名担着，不再靠猜。
///
/// `lumen/tone.rs` 的 JSON→Tone 输入域不同（`serde_json::Value`），不在此枚举
/// 覆盖内，也**不**强行并入 —— Option vs Default 不可一药两治。
pub(crate) enum XmpTone {
    /// 六项全空 —— 用户从没动过滑杆。
    Untouched,
    /// 有编辑；缺失项按 0 补全（滑杆零点语义）。
    Edited(ToneAdjustments),
}

impl XmpTone {
    /// 六个参数**全空**才算「没调过」—— 只填一个曝光也是用户的编辑，
    /// 不能因为其余是 0 就当成没有。
    fn from_xmp(meta: &XmpMetadata) -> Self {
        if meta.exposure.is_some()
            || meta.highlights.is_some()
            || meta.shadows.is_some()
            || meta.temperature.is_some()
            || meta.tint.is_some()
            || meta.contrast.is_some()
        {
            XmpTone::Edited(ToneAdjustments {
                exposure: meta.exposure.unwrap_or(0.0),
                highlights: meta.highlights.unwrap_or(0.0),
                shadows: meta.shadows.unwrap_or(0.0),
                temperature: meta.temperature.unwrap_or(0.0),
                tint: meta.tint.unwrap_or(0.0),
                contrast: meta.contrast.unwrap_or(0.0),
            })
        } else {
            XmpTone::Untouched
        }
    }
}

/// 入口一（Option 语义）：扫描与选片集 —— 没调过就是 `None`，前端不亮调色徽标。
///
/// `pub(crate)`：选片集打开时（`albumcmds`）要用同一份判定，否则「文件夹视图
/// 有调色、选片集视图全 0」会让面板基线说谎。
pub(crate) fn extract_tone_from_xmp(meta: &XmpMetadata) -> Option<ToneAdjustments> {
    match XmpTone::from_xmp(meta) {
        XmpTone::Untouched => None,
        XmpTone::Edited(t) => Some(t),
    }
}

/// 入口二（Default 语义）：面板读回 —— 缺失按 0，与滑杆零点一致，永不表达
/// 「没调过」。`commands/tone.rs` 的 `read_xmp_tone` 走这里。
pub(crate) fn read_xmp_tone_values(meta: &XmpMetadata) -> ToneAdjustments {
    match XmpTone::from_xmp(meta) {
        XmpTone::Untouched => ToneAdjustments::default(),
        XmpTone::Edited(t) => t,
    }
}

/// 取已取到的 metadata 里的 mtime 秒数（缺省 0）。
///
/// 两处调用点都**已经**持有 `metadata`（为了同时拿 `len()`），所以这里收
/// `Option<&Metadata>` 而不是路径 —— 免得为了取时间戳再 stat 一次。
///
/// 缺省取 0 而非别的值：mtime 在本文件里只用于「同一目录内排序的次级键」，
/// 0 表示"没有时间信息"，与真实的 epoch 0 在排序上等价。
/// 实现收敛到 clock（issue #139）：哨兵经参数传入，仍为 0 —— 与
/// `db::file_mtime_secs` 的 **-1** 区分（那边判 `> 0`，语义不同，不可换哨兵）。
fn secs_from_meta(metadata: Option<&std::fs::Metadata>) -> u64 {
    crate::clock::mtime_u64(
        crate::clock::MtimeInput::Metadata(metadata),
        crate::clock::MtimeUnit::Secs,
        0,
    )
}

/// 丢弃「原图也在同一批扫描结果里」的 Luminar JPEG 预览组。
///
/// `luminar.rs` 回传时会在照片目录写 `<base>_LuminarAI-edit.jpg` 供 WebView2
/// 显示（TIFF 无法直接渲染）。JPG 白名单按词干分组，若不拦，这个预览会变成
/// 一张独立照片，宫格凭空多出一组（issue #233 评审 P1）。只删有 base 的预览：
/// 孤儿预览仍保留，避免用户唯一能看到的成果被藏起来。
fn drop_luminar_preview_groups(
    jpg_files: &mut HashMap<String, ScannedFile>,
    raw_files: &HashMap<String, ScannedFile>,
) {
    let all_stems: HashSet<String> = jpg_files.keys().chain(raw_files.keys()).cloned().collect();
    jpg_files.retain(|stem, _| match stem.strip_suffix("_luminarai-edit") {
        Some(base) => !all_stems.contains(base),
        None => true,
    });
}

/// 求 JPG / RAW 词干并集。
///
/// 旧实现用 `Vec::contains` 逐个查重 → **O(J×R)**（1 万 JPG × 1 万 RAW ≈ 10⁸ 次
/// 字符串比较，是"万张秒级加载"的正面威胁）。改用 HashSet 后降为 O(J+R)。
///
/// 并集**顺序不影响结果**：分组最终顺序由末尾的排序阶段统一决定，且所有排序
/// 比较器在键相等时都会用 `base_name` / `id` 兜底（键唯一 → 全序严格 → 与输入顺序无关）。
fn union_stems<V>(jpg_files: &HashMap<String, V>, raw_files: &HashMap<String, V>) -> Vec<String> {
    let mut seen: HashSet<&str> = jpg_files.keys().map(|s| s.as_str()).collect();
    for k in raw_files.keys() {
        seen.insert(k.as_str());
    }
    seen.into_iter().map(|s| s.to_string()).collect()
}

fn count_photo_ext(path: &Path, jpg_count: &mut usize, raw_count: &mut usize) {
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        let ext_lower = ext.to_lowercase();
        if JPG_EXTENSIONS.contains(&ext_lower.as_str()) {
            *jpg_count += 1;
        } else if RAW_EXTENSIONS.contains(&ext_lower.as_str()) {
            *raw_count += 1;
        }
    }
}

/// 共享的迭代 DFS 递归目录遍历器：强制 `MAX_RECURSIVE_DEPTH`、跳过隐藏目录、
/// 通过 `canonicalize` 去重防符号链接环路，并支持可选取消标记与可选相对路径追踪。
fn walk_recursive_entries(
    root_dir: &Path,
    root_entries: fs::ReadDir,
    track_rel_dir: bool,
    cancel: Option<&AtomicBool>,
    mut on_dir: impl FnMut(),
    mut on_file: impl FnMut(&fs::DirEntry, &Path, &str),
) {
    let mut visited: HashSet<PathBuf> = HashSet::new();
    if let Ok(canon) = root_dir.canonicalize() {
        visited.insert(canon);
    }
    let mut stack: Vec<(PathBuf, String, usize)> = Vec::new();
    let mut current_entries = Some(root_entries);
    let mut current_rel = String::new();
    let mut current_depth = 0usize;

    loop {
        if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
            return;
        }
        let entries = match current_entries.take() {
            Some(e) => e,
            None => {
                let Some((next_dir, next_rel, next_depth)) = stack.pop() else {
                    break;
                };
                if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                    return;
                }
                current_rel = next_rel;
                current_depth = next_depth;
                let Ok(e) = fs::read_dir(&next_dir) else {
                    continue;
                };
                e
            }
        };

        for entry in entries.flatten() {
            if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                return;
            }
            let path = entry.path();
            if path.is_dir() {
                if current_depth >= MAX_RECURSIVE_DEPTH {
                    continue;
                }
                let dir_name = entry.file_name();
                if is_hidden_dir_name(&dir_name) {
                    continue;
                }
                let Ok(canon) = path.canonicalize() else {
                    continue;
                };
                if !visited.insert(canon) {
                    continue;
                }
                on_dir();
                let child_rel = if !track_rel_dir {
                    String::new()
                } else if current_rel.is_empty() {
                    dir_name.to_string_lossy().into_owned()
                } else {
                    format!("{}/{}", current_rel, dir_name.to_string_lossy())
                };
                stack.push((path, child_rel, current_depth + 1));
                continue;
            }
            if !path.is_file() {
                continue;
            }
            on_file(&entry, &path, &current_rel);
        }
    }
}

/// 枚举骨架共用：`read_dir`/`flatten`/取消检查点/`is_file`/扩展名小写提取。
///
/// `recursive == false` 时仅遍历根目录一层；`recursive == true` 时受深度上限
/// `MAX_RECURSIVE_DEPTH` 约束、跳过 `.` 开头的隐藏目录，并通过 `canonicalize`
/// 集合拦截符号链接环路。每处理一个目录与文件 entry 前均检查 `cancel`。
fn for_each_photo_file(
    dir_path: &Path,
    recursive: bool,
    cancel: &AtomicBool,
    mut f: impl FnMut(&fs::DirEntry, &Path, &str, &str),
) {
    let Ok(entries) = fs::read_dir(dir_path) else {
        return;
    };
    if !recursive {
        for entry in entries.flatten() {
            // 取消检查点：枚举阶段（每处理一个 entry）
            if cancel.load(Ordering::Relaxed) {
                break;
            }
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
                let ext_lower = ext.to_lowercase();
                f(&entry, &path, &ext_lower, "");
            }
        }
        return;
    }

    walk_recursive_entries(
        dir_path,
        entries,
        true,
        Some(cancel),
        || {},
        |entry, path, rel_dir| {
            if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
                let ext_lower = ext.to_lowercase();
                f(entry, path, &ext_lower, rel_dir);
            }
        },
    );
}

fn index_edited_if_candidate(
    edited_ranked: &mut HashMap<String, (u8, PhotoFileInfo)>,
    is_edited_ext: bool,
    rel_dir: &str,
    entry: &fs::DirEntry,
    path: &Path,
    stem: &str,
    ext_lower: &str,
) {
    if is_edited_ext {
        let stem_lower = stem.to_lowercase();
        record_edited_candidate(edited_ranked, rel_dir, entry, path, &stem_lower, ext_lower);
    }
}

fn insert_scanned_file(
    map: &mut HashMap<String, ScannedFile>,
    rel_dir: &str,
    stem: &str,
    entry: &fs::DirEntry,
    path: &Path,
    ext_lower: &str,
) {
    let key = make_group_key(rel_dir, stem);
    map.insert(
        key,
        ScannedFile {
            info: build_photo_file_info(entry, path, ext_lower),
            rel_dir: rel_dir.to_string(),
        },
    );
}

fn finalize_edited_map(
    edited_ranked: HashMap<String, (u8, PhotoFileInfo)>,
) -> HashMap<String, PhotoFileInfo> {
    edited_ranked
        .into_iter()
        .map(|(k, (_, info))| (k, info))
        .collect()
}

/// Scan a directory and collect file info, an edited-variant index keyed by lowercased base stem,
/// and a prebuilt `.xmp`/`.acr` sidecar index.
fn scan_directory(
    dir_path: &Path,
    allowed_exts: &[&str],
    recursive: bool,
    cancel: &AtomicBool,
) -> (
    HashMap<String, ScannedFile>,
    HashMap<String, PhotoFileInfo>,
    SidecarIndex,
) {
    let mut map = HashMap::new();
    let mut edited_ranked: HashMap<String, (u8, PhotoFileInfo)> = HashMap::new();
    let mut sidecars = SidecarIndex::default();
    for_each_photo_file(
        dir_path,
        recursive,
        cancel,
        |entry, path, ext_lower, rel_dir| {
            if is_sidecar_ext(ext_lower) {
                sidecars.record(entry, path, ext_lower);
                return;
            }
            let is_allowed = allowed_exts.contains(&ext_lower);
            let is_edited_ext = is_edited_candidate_ext(ext_lower);
            if !is_allowed && !is_edited_ext {
                return;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                return;
            };
            index_edited_if_candidate(
                &mut edited_ranked,
                is_edited_ext,
                rel_dir,
                entry,
                path,
                stem,
                ext_lower,
            );
            if is_allowed {
                insert_scanned_file(&mut map, rel_dir, stem, entry, path, ext_lower);
            }
        },
    );
    (map, finalize_edited_map(edited_ranked), sidecars)
}

/// 由目录项构造 `PhotoFileInfo`；单表扫描与双表扫描共用，避免两套文件名/元数据规则漂移。
fn build_photo_file_info(entry: &fs::DirEntry, path: &Path, ext_lower: &str) -> PhotoFileInfo {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_string();
    let metadata = entry.metadata().ok();
    let size = metadata.as_ref().map(|m| m.len()).unwrap_or(0);
    let mtime = secs_from_meta(metadata.as_ref());
    PhotoFileInfo {
        name,
        extension: ext_lower.to_string(),
        path: path.to_string_lossy().to_string(),
        size,
        mtime,
    }
}

/// 单目录双白名单扫描：一次 `read_dir` 同时产出 JPG 与 RAW 两张表。
///
/// 「选一个目录就够了」的关键性能约束：同一目录绝不能按两张白名单各枚举一遍。
/// 分类复用上方唯一一份 `JPG_EXTENSIONS` / `RAW_EXTENSIONS`，不在前端或别处另抄。
fn scan_directory_dual(dir_path: &Path, recursive: bool, cancel: &AtomicBool) -> DualScanOutput {
    let mut jpg_map = HashMap::new();
    let mut raw_map = HashMap::new();
    let mut edited_ranked: HashMap<String, (u8, PhotoFileInfo)> = HashMap::new();
    let mut sidecars = SidecarIndex::default();
    for_each_photo_file(
        dir_path,
        recursive,
        cancel,
        |entry, path, ext_lower, rel_dir| {
            if is_sidecar_ext(ext_lower) {
                sidecars.record(entry, path, ext_lower);
                return;
            }
            let is_jpg = JPG_EXTENSIONS.contains(&ext_lower);
            let is_raw = !is_jpg && RAW_EXTENSIONS.contains(&ext_lower);
            let is_edited_ext = is_edited_candidate_ext(ext_lower);
            if !is_jpg && !is_raw && !is_edited_ext {
                return;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                return;
            };
            index_edited_if_candidate(
                &mut edited_ranked,
                is_edited_ext,
                rel_dir,
                entry,
                path,
                stem,
                ext_lower,
            );
            if is_jpg {
                insert_scanned_file(&mut jpg_map, rel_dir, stem, entry, path, ext_lower);
            } else if is_raw {
                insert_scanned_file(&mut raw_map, rel_dir, stem, entry, path, ext_lower);
            }
        },
    );
    (
        jpg_map,
        raw_map,
        finalize_edited_map(edited_ranked),
        sidecars,
    )
}

/// 两个路径是否指向同一个目录。Windows 路径大小写不敏感、`/` 与 `\` 可混用，
/// 先尝试 `canonicalize`，失败时退化为归一化字符串比较（不额外 IO）。
/// 归一化口径唯一真值在 `pathutil::normalize_dir_str`（issue #140）。
fn dirs_are_same(a: &Path, b: &Path) -> bool {
    if let (Ok(ca), Ok(cb)) = (a.canonicalize(), b.canonicalize()) {
        return ca == cb;
    }
    normalize_dir_str(&a.to_string_lossy()) == normalize_dir_str(&b.to_string_lossy())
}

fn folder_mode(jpg_count: usize, raw_count: usize) -> FolderMode {
    match (jpg_count > 0, raw_count > 0) {
        (true, true) => FolderMode::Mixed,
        (true, false) => FolderMode::JpgOnly,
        (false, true) => FolderMode::RawOnly,
        (false, false) => FolderMode::Empty,
    }
}

/// 识别一个目录的内容构成（#66）：只数扩展名，不读 EXIF/XMP、默认不递归子目录。
///
/// 供「打开文件夹」按钮在选目录后自动配置 JPG / RAW 两个源。目录不存在、
/// 无权限都返回带下一步的错误文案，而不是让前端猜。
pub fn probe_folder(folder: &str) -> Result<FolderProbe, String> {
    probe_folder_with_options(folder, false)
}

/// 带递归选项的目录探测：`recursive == true` 时在最大深度 8、跳过隐藏目录与
/// 符号链接环路保护下统计嵌套子目录里的 JPG / RAW 与子目录数量。
pub fn probe_folder_with_options(folder: &str, recursive: bool) -> Result<FolderProbe, String> {
    let trimmed = folder.trim();
    if trimmed.is_empty() {
        return Err(
            "还没有选择文件夹。请点击「打开文件夹」选择一个包含 JPG 或 RAW 照片的目录。"
                .to_string(),
        );
    }
    let path = Path::new(trimmed);
    if !path.is_dir() {
        return Err(format!(
            "文件夹不存在或不是有效目录：{}。请重新选择文件夹。",
            trimmed
        ));
    }
    let entries = fs::read_dir(path).map_err(|e| {
        format!(
            "无法读取文件夹（可能没有权限）：{}。系统返回：{}。请换一个文件夹，或在系统里检查该目录的读取权限。",
            trimmed, e
        )
    })?;

    let mut jpg_count = 0usize;
    let mut raw_count = 0usize;
    let mut subdir_count = 0usize;

    if !recursive {
        for entry in entries.flatten() {
            let entry_path = entry.path();
            if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                subdir_count += 1;
                continue;
            }
            if !entry_path.is_file() {
                continue;
            }
            count_photo_ext(&entry_path, &mut jpg_count, &mut raw_count);
        }
    } else {
        walk_recursive_entries(
            path,
            entries,
            false,
            None,
            || subdir_count += 1,
            |_entry, entry_path, _rel_dir| {
                count_photo_ext(entry_path, &mut jpg_count, &mut raw_count);
            },
        );
    }

    Ok(FolderProbe {
        mode: folder_mode(jpg_count, raw_count),
        jpg_count,
        raw_count,
        subdir_count,
    })
}

fn merge_xmp_metadata_into_exif(exif: &mut Option<ExifData>, xmp_meta: &XmpMetadata) {
    if let Some(e) = exif.as_mut() {
        if xmp_meta.lens_model.is_some() {
            e.lens_model = xmp_meta.lens_model.clone();
        }
        if xmp_meta.focal_length.is_some() {
            e.focal_length = xmp_meta.focal_length.clone();
        }
        if xmp_meta.aperture.is_some() {
            e.aperture = xmp_meta.aperture.clone();
        }
    } else if xmp_meta.lens_model.is_some()
        || xmp_meta.focal_length.is_some()
        || xmp_meta.aperture.is_some()
    {
        *exif = Some(ExifData {
            lens_model: xmp_meta.lens_model.clone(),
            focal_length: xmp_meta.focal_length.clone(),
            aperture: xmp_meta.aperture.clone(),
            ..Default::default()
        });
    }
}

/// Assemble a single photo group from an optional JPG and RAW pair.
///
/// `is_viewer` is the mode switch: viewer reads the JPG sidecar only and
/// maps flags through `legacy_flag_from_label`, pairing reads RAW sidecar
/// first with JPG fallback and maps flags through `flag_from_xmp`. The
/// sidecar double-read and flag bifurcation are load-bearing (issue #138
/// hard constraints) and must not be unified.
/// Returns `None` for `(None, None)` (caller skips, matching the old
/// pairing `continue`).
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn assemble_group(
    stem_lower: &str,
    rel_dir: &str,
    jpg_opt: Option<PhotoFileInfo>,
    raw_opt: Option<PhotoFileInfo>,
    is_viewer: bool,
    store_cache: &DirStoreCache,
    jpg_edited: &HashMap<String, PhotoFileInfo>,
    raw_edited: &HashMap<String, PhotoFileInfo>,
    sidecars: &SidecarIndex,
) -> Option<PhotoGroupInfo> {
    let default_interop = crate::models::XmpInteropConfig::default();
    assemble_group_with_interop(
        stem_lower,
        rel_dir,
        jpg_opt,
        raw_opt,
        is_viewer,
        store_cache,
        jpg_edited,
        raw_edited,
        sidecars,
        &default_interop,
    )
}

#[allow(clippy::too_many_arguments)]
fn assemble_group_with_interop(
    stem_lower: &str,
    rel_dir: &str,
    jpg_opt: Option<PhotoFileInfo>,
    raw_opt: Option<PhotoFileInfo>,
    is_viewer: bool,
    store_cache: &DirStoreCache,
    jpg_edited: &HashMap<String, PhotoFileInfo>,
    raw_edited: &HashMap<String, PhotoFileInfo>,
    sidecars: &SidecarIndex,
    interop: &crate::models::XmpInteropConfig,
) -> Option<PhotoGroupInfo> {
    let status = if is_viewer {
        if jpg_opt.is_none() {
            return None;
        }
        PhotoGroupStatus::JpgOnly
    } else {
        match (&jpg_opt, &raw_opt) {
            (Some(_), Some(_)) => PhotoGroupStatus::Complete,
            (Some(_), None) => PhotoGroupStatus::JpgOnly,
            (None, Some(_)) => PhotoGroupStatus::RawOnly,
            (None, None) => return None,
        }
    };

    let mut has_xmp = false;
    let mut rating = 0u8;
    let mut xmp_meta: Option<XmpMetadata> = None;
    let mut pairing_flag = "none".to_string();

    if is_viewer {
        let jpg = jpg_opt.as_ref().expect("viewer guarantees JPG");
        let path_obj = Path::new(&jpg.path);
        let jpg_has_xmp = sidecars.has_xmp(path_obj);
        has_xmp = jpg_has_xmp || sidecars.has_acr(path_obj);
        xmp_meta = if jpg_has_xmp {
            let xmp_path = get_xmp_path(path_obj);
            crate::xmp::read_xmp_full_with_config(&xmp_path, interop)
        } else {
            None
        };
    } else {
        // Detect XMP from RAW first, then JPG
        //
        // 两条路径**各自独立判定**，不是 `if raw {} else if jpg {}`：
        // 配了 RAW 目录后 sidecar 可能仍只存在于 JPG 旁（历史评级就是这么写的），
        // 用 else 会把那份直接跳过，界面上表现为「配了 RAW 之后评的分全没了」。
        // RAW 侧优先，JPG 侧兜底；两边都没有就不动。
        //
        // issue #206：RAW 宿主只认 `.xmp`；`.acr` 只属于非 RAW 宿主，RAW 旁误放的
        // `.acr` 不点亮 `has_xmp`。
        let read_sidecar_of = |path: &str,
                               is_raw: bool,
                               has_xmp: &mut bool,
                               rating: &mut u8,
                               flag: &mut String,
                               xmp_meta: &mut Option<XmpMetadata>| {
            let p = Path::new(path);
            let file_has_xmp = sidecars.has_xmp(p);
            let file_has_sidecar = file_has_xmp || (!is_raw && sidecars.has_acr(p));
            if !file_has_sidecar {
                return;
            }
            *has_xmp = true;
            if file_has_xmp {
                if let Some(m) =
                    crate::xmp::read_xmp_full_with_config(&get_xmp_path(p), interop)
                {
                    *rating = m.rating;
                    // 统一映射（Rating=-1 / Label 约定见 xmp::flag_from_xmp）
                    *flag = flag_from_xmp(&m);
                    *xmp_meta = Some(m);
                }
            }
        };

        if let Some(raw) = &raw_opt {
            read_sidecar_of(
                &raw.path,
                is_raw_extension(&raw.extension),
                &mut has_xmp,
                &mut rating,
                &mut pairing_flag,
                &mut xmp_meta,
            );
        }
        // JPG 侧仅在 RAW 侧没读到时才作为兜底，避免 RAW 侧的值被覆盖
        if xmp_meta.is_none() {
            if let Some(jpg) = &jpg_opt {
                read_sidecar_of(
                    &jpg.path,
                    false,
                    &mut has_xmp,
                    &mut rating,
                    &mut pairing_flag,
                    &mut xmp_meta,
                );
            }
        }
    }

    let base_name = jpg_opt
        .as_ref()
        .map(|j| {
            Path::new(&j.path)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(stem_lower)
                .to_string()
        })
        .or_else(|| {
            raw_opt.as_ref().map(|r| {
                Path::new(&r.path)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or(stem_lower)
                    .to_string()
            })
        })
        .unwrap_or_else(|| stem_lower.to_string());

    let raw_dir = raw_opt.as_ref().and_then(|r| Path::new(&r.path).parent());
    let jpg_dir = jpg_opt.as_ref().and_then(|j| Path::new(&j.path).parent());

    let flag = if is_viewer {
        // 评级来自 XMP；旗标以本地 store 为准，旧文件回落 `Label` 约定。
        // 注意「只有旗标、没有侧边栏」的照片：`xmp_meta` 为 None，也必须查 store，
        // 否则 pick 会在下次扫描时消失。
        let entry = store_cache.lookup(raw_dir, jpg_dir, &base_name);
        let (flag_rating, resolved) = match &xmp_meta {
            Some(m) => (
                m.rating,
                cullstore::resolve_flag(m.rejected, legacy_flag_from_label(&m.label), entry),
            ),
            None => (0, cullstore::resolve_flag(false, "none", entry)),
        };
        rating = flag_rating;
        resolved
    } else {
        // 旗标以本地 store 为准（旧文件回落 `Label` 约定）；`Rating=-1` 仍是
        // 硬信号，外部工具写的淘汰必须立刻生效。
        let entry = store_cache.lookup(raw_dir, jpg_dir, &base_name);
        cullstore::resolve_flag(
            xmp_meta.as_ref().map(|m| m.rejected).unwrap_or(false),
            &pairing_flag,
            entry,
        )
    };

    // EXIF：与水印同一读法（ADR-010，issue #144）—— 配对 JPG 优先，
    // JPG 坏了回落 RAW。旧写法 JPG 在场即止，注释写 fallback 代码却没有，
    // 坏 JPG 时用户见空 EXIF。
    let mut exif = read_exif_preferring_jpg(
        jpg_opt.as_ref().map(|j| Path::new(&j.path)),
        raw_opt.as_ref().map(|r| Path::new(&r.path)),
    );
    if let Some(m) = &xmp_meta {
        merge_xmp_metadata_into_exif(&mut exif, m);
    }

    let tone = xmp_meta.as_ref().and_then(extract_tone_from_xmp);
    // 「已精修」判据（issue #200）：sidecar 里的 ACR 痕迹 **或** 同名 `.acr` 文件。
    // 两者取或 —— `.acr` 更像可清的缓存，`HasSettings` 是 Adobe 持久写下的设置记录，
    // 任一命中都算修过；两者在本机 161 组真实素材上逐一对应（4 / 161）。
    // `.acr` 可能落在 RAW 旁边，也可能落在配对 JPG 旁边（PS 的「存储为」跟着
    // 主文件走；RAW/JPG 分目录摆放时两边都可能出现），所以两处都要看 ——
    // 旧写法 `raw.or(jpg)` 在 RAW 在场时短路，JPG 侧的证据就永远读不到。
    // 规则收敛到 `xmp::acr_exists_with_pair`（issue #203）：选片集与裁决也用它，
    // 三处判据只剩一份实现，不会再各自漂移。
    let primary_path = raw_opt
        .as_ref()
        .or(jpg_opt.as_ref())
        .map(|f| Path::new(&f.path));
    let paired_path = raw_opt
        .as_ref()
        .and(jpg_opt.as_ref())
        .map(|j| Path::new(&j.path));
    let acr_pair_evidence =
        primary_path.is_some_and(|p| sidecars.acr_exists_with_pair(p, paired_path));
    let retouched = xmp_meta.as_ref().is_some_and(|m| m.acr_edited) || acr_pair_evidence;
    // issue #206：`.acr` 是挂在非 RAW 宿主上的编辑旁车 —— 只认配对 JPG（或
    // JPG-only 宿主）旁的同名 `.acr`；RAW 旁误放的 `.acr` 不计入（防冒充）。
    // 这条是导出复制的预测信号，与 `retouched`（徽章）判据相互独立。
    let group_has_acr = jpg_opt
        .as_ref()
        .is_some_and(|j| sidecars.has_acr(Path::new(&j.path)));
    let edited = if jpg_opt.is_some() {
        jpg_edited.get(stem_lower).cloned()
    } else if raw_opt.is_some() {
        raw_edited.get(stem_lower).cloned()
    } else {
        None
    };

    let id = make_group_id(rel_dir, &base_name);
    let relative_dir = if rel_dir.is_empty() {
        None
    } else {
        Some(rel_dir.to_string())
    };

    let keywords = xmp_meta
        .as_ref()
        .map(|m| m.keywords.clone())
        .unwrap_or_default();
    let caption = xmp_meta.as_ref().and_then(|m| m.caption.clone());
    let headline = xmp_meta.as_ref().and_then(|m| m.headline.clone());
    let creator = xmp_meta.as_ref().and_then(|m| m.creator.clone());
    let copyright = xmp_meta.as_ref().and_then(|m| m.copyright.clone());
    let orientation = xmp_meta
        .as_ref()
        .and_then(|m| m.orientation)
        .or_else(|| exif.as_ref().and_then(|e| e.orientation));

    Some(PhotoGroupInfo {
        id,
        base_name,
        jpg: jpg_opt,
        raw: raw_opt,
        edited,
        tone,
        status,
        rating,
        flag,
        // RAW 侧边栏优先、JPG 兜底 —— 与评级/旗标同一条读取路径，
        // 不会出现「星级读 RAW、色标读 JPG」这种自相矛盾的组合。
        label: xmp_meta.as_ref().map(|m| m.label.clone()).unwrap_or_default(),
        has_xmp,
        has_acr: group_has_acr,
        retouched,
        exif,
        keywords,
        caption,
        headline,
        creator,
        copyright,
        orientation,
        relative_dir,
    })
}

/// Scan JPG and optional RAW folder and assemble pairs (flat single-level default).
///
/// - `cancel`：协作式取消标志。检查点位于：枚举循环内、逐组主循环每次迭代开头、
///   排序之前。**绝不在 `sort_by` 比较器内检查**——比较器会被调用 O(n log n) 次
///   且必须满足全序，在里面读 atomic 会导致排序不稳定/逻辑错乱。
/// - `report`：进度回调 `(phase, processed, total)`。phase ∈
///   `"read"`（逐组读 EXIF/XMP/精修探测）、`"sort"`（进入排序）。是否节流由调用方决定。
///
/// 取消时返回 `Err(TASK_CANCELLED)`，前端据该文案区分「取消」与「失败」。
pub fn scan_folders(
    jpg_folder: &str,
    raw_folder: Option<&str>,
    sort_order: &str,
    cancel: &AtomicBool,
    report: impl FnMut(&str, usize, usize) + Send,
) -> Result<FolderScanResult, String> {
    scan_folders_with_options(jpg_folder, raw_folder, sort_order, false, cancel, report)
}

/// 带递归选项的扫描入口：`recursive == true` 时启用受限深度递归与相对路径配对。
pub fn scan_folders_with_options(
    jpg_folder: &str,
    raw_folder: Option<&str>,
    sort_order: &str,
    recursive: bool,
    cancel: &AtomicBool,
    report: impl FnMut(&str, usize, usize) + Send,
) -> Result<FolderScanResult, String> {
    let default_interop = crate::models::XmpInteropConfig::default();
    scan_folders_inner(
        jpg_folder,
        raw_folder,
        sort_order,
        recursive,
        cancel,
        report,
        true,
        &default_interop,
    )
}

/// 带递归选项与 XMP 互通配置的扫描入口。
#[allow(clippy::too_many_arguments)]
pub fn scan_folders_with_interop(
    jpg_folder: &str,
    raw_folder: Option<&str>,
    sort_order: &str,
    recursive: bool,
    cancel: &AtomicBool,
    interop: &crate::models::XmpInteropConfig,
    report: impl FnMut(&str, usize, usize) + Send,
) -> Result<FolderScanResult, String> {
    scan_folders_inner(
        jpg_folder,
        raw_folder,
        sort_order,
        recursive,
        cancel,
        report,
        true,
        interop,
    )
}

#[allow(clippy::too_many_arguments)]
fn scan_folders_inner(
    jpg_folder: &str,
    raw_folder: Option<&str>,
    sort_order: &str,
    recursive: bool,
    cancel: &AtomicBool,
    mut report: impl FnMut(&str, usize, usize) + Send,
    use_parallel: bool,
    interop: &crate::models::XmpInteropConfig,
) -> Result<FolderScanResult, String> {
    let jpg_path = Path::new(jpg_folder.trim());
    if !jpg_path.is_dir() {
        return Err(format!(
            "照片文件夹不存在或不是有效目录：{}。请重新选择文件夹。",
            jpg_folder
        ));
    }

    let raw_path_buf = raw_folder.and_then(|s| {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(Path::new(trimmed))
        }
    });
    // 显式给了 RAW 目录却不存在：旧实现静默降级成 viewer，用户只会看到「少了一堆 RAW」。
    // 直接失败并把下一步写清楚。
    if let Some(p) = raw_path_buf {
        if !p.is_dir() {
            return Err(format!(
                "RAW 文件夹不存在或不是有效目录：{}。请重新选择 RAW 文件夹，或清空 RAW 路径后只扫 JPG。",
                p.display()
            ));
        }
    }

    // 同一目录（或根本没给 RAW 源）只枚举一次，两张白名单一起分类；
    // 只有「JPG / RAW 是两个不同目录」时才各扫一次。
    let scan_single_dir = match raw_path_buf {
        None => true,
        Some(p) => dirs_are_same(jpg_path, p),
    };
    let (mut jpg_files, raw_files, jpg_edited, raw_edited_opt, sidecars) = if scan_single_dir {
        let (jpg_files, raw_files, edited_files, sidecars) =
            scan_directory_dual(jpg_path, recursive, cancel);
        (jpg_files, raw_files, edited_files, None, sidecars)
    } else {
        let (jpg_files, jpg_edited, mut sidecars) =
            scan_directory(jpg_path, JPG_EXTENSIONS, recursive, cancel);
        if cancel.load(Ordering::Relaxed) {
            return Err(TASK_CANCELLED.to_string());
        }
        let (raw_files, raw_edited, raw_sidecars) =
            scan_directory(raw_path_buf.unwrap(), RAW_EXTENSIONS, recursive, cancel);
        sidecars.merge(raw_sidecars);
        (jpg_files, raw_files, jpg_edited, Some(raw_edited), sidecars)
    };
    let raw_edited_ref = raw_edited_opt.as_ref().unwrap_or(&jpg_edited);
    if cancel.load(Ordering::Relaxed) {
        return Err(TASK_CANCELLED.to_string());
    }
    // issue #233：`<base>_LuminarAI-edit.jpg` 是给 WebView2 的预览，不是新照片。
    drop_luminar_preview_groups(&mut jpg_files, &raw_files);

    // viewer 模式 = 没有配置独立 RAW 源，且目录里也确实没有 RAW。
    // 单目录里扫到 RAW 时自动进入配对分支，这是「选一个目录就够了」的核心。
    let is_viewer_mode = raw_path_buf.is_none() && raw_files.is_empty();

    // 旗标存储：并行组装前先按唯一父目录预加载，之后工作线程无锁只读查询。
    let mut store_cache = DirStoreCache::default();
    store_cache.preload(
        jpg_files
            .values()
            .chain(raw_files.values())
            .filter_map(|f| Path::new(&f.info.path).parent()),
    );

    let pool = if use_parallel { scan_pool() } else { None };
    let mut groups: Vec<PhotoGroupInfo> = if is_viewer_mode || raw_files.is_empty() {
        // Viewer mode: only JPG files
        let viewer_total = jpg_files.len();
        report("read", 0, viewer_total);
        let completed = AtomicUsize::new(0);
        let report_mutex = Mutex::new(&mut report);
        let assemble_one = |(stem_lower, scanned_jpg): (String, ScannedFile)| -> Result<Option<PhotoGroupInfo>, String> {
            // 取消检查点：逐组组装开头（此处是 EXIF/XMP 重 IO 所在）
            if cancel.load(Ordering::Relaxed) {
                return Err(TASK_CANCELLED.to_string());
            }
            let group = assemble_group_with_interop(
                &stem_lower,
                &scanned_jpg.rel_dir,
                Some(scanned_jpg.info),
                None,
                true,
                &store_cache,
                &jpg_edited,
                raw_edited_ref,
                &sidecars,
                interop,
            );
            if group.is_some() {
                let mut cb = report_mutex.lock().unwrap_or_else(|e| e.into_inner());
                let done = completed.fetch_add(1, Ordering::Relaxed) + 1;
                cb("read", done, viewer_total);
            }
            Ok(group)
        };
        let assembled: Result<Vec<Option<PhotoGroupInfo>>, String> = match pool {
            Some(p) => p.install(|| jpg_files.into_par_iter().map(assemble_one).collect()),
            None => jpg_files.into_iter().map(assemble_one).collect(),
        };
        assembled?.into_iter().flatten().collect()
    } else {
        // Pairing mode: match JPG and RAW by relative-path stem
        let all_stems = union_stems(&jpg_files, &raw_files);
        let pair_total = all_stems.len();
        report("read", 0, pair_total);
        let completed = AtomicUsize::new(0);
        let report_mutex = Mutex::new(&mut report);
        let assemble_one = |stem_lower: &String| -> Result<Option<PhotoGroupInfo>, String> {
            // 取消检查点：逐组组装开头（EXIF/XMP 重 IO 所在）
            if cancel.load(Ordering::Relaxed) {
                return Err(TASK_CANCELLED.to_string());
            }
            let jpg_entry = jpg_files.get(stem_lower);
            let raw_entry = raw_files.get(stem_lower);
            let rel_dir = jpg_entry
                .map(|e| e.rel_dir.as_str())
                .or_else(|| raw_entry.map(|e| e.rel_dir.as_str()))
                .unwrap_or("");
            let jpg_opt = jpg_entry.map(|e| e.info.clone());
            let raw_opt = raw_entry.map(|e| e.info.clone());
            let group = assemble_group_with_interop(
                stem_lower,
                rel_dir,
                jpg_opt,
                raw_opt,
                false,
                &store_cache,
                &jpg_edited,
                raw_edited_ref,
                &sidecars,
                interop,
            );
            if group.is_some() {
                let mut cb = report_mutex.lock().unwrap_or_else(|e| e.into_inner());
                let done = completed.fetch_add(1, Ordering::Relaxed) + 1;
                cb("read", done, pair_total);
            }
            Ok(group)
        };
        let assembled: Result<Vec<Option<PhotoGroupInfo>>, String> = match pool {
            Some(p) => p.install(|| all_stems.par_iter().map(assemble_one).collect()),
            None => all_stems.iter().map(assemble_one).collect(),
        };
        assembled?.into_iter().flatten().collect()
    };

    // Sort groups
    report("sort", groups.len(), groups.len());
    // 排序前的取消检查点（排序不产生 IO，此点仅避免"已经取消还白排"）
    if cancel.load(Ordering::Relaxed) {
        return Err(TASK_CANCELLED.to_string());
    }
    match sort_order {
        "filename" => {
            groups.sort_by(|a, b| {
                a.base_name
                    .to_lowercase()
                    .cmp(&b.base_name.to_lowercase())
                    .then_with(|| a.id.to_lowercase().cmp(&b.id.to_lowercase()))
            });
        }
        "rating" => {
            groups.sort_by(|a, b| {
                b.rating
                    .cmp(&a.rating)
                    .then_with(|| a.base_name.to_lowercase().cmp(&b.base_name.to_lowercase()))
                    .then_with(|| a.id.to_lowercase().cmp(&b.id.to_lowercase()))
            });
        }
        _ => {
            // "time_filename" default: sort by capture time if available, or mtime, then base_name
            groups.sort_by(|a, b| {
                let time_a = a
                    .exif
                    .as_ref()
                    .and_then(|e| e.date_time.as_ref())
                    .cloned()
                    .unwrap_or_else(|| {
                        a.jpg
                            .as_ref()
                            .map(|j| j.mtime.to_string())
                            .unwrap_or_default()
                    });
                let time_b = b
                    .exif
                    .as_ref()
                    .and_then(|e| e.date_time.as_ref())
                    .cloned()
                    .unwrap_or_else(|| {
                        b.jpg
                            .as_ref()
                            .map(|j| j.mtime.to_string())
                            .unwrap_or_default()
                    });

                time_a
                    .cmp(&time_b)
                    .then_with(|| a.base_name.to_lowercase().cmp(&b.base_name.to_lowercase()))
                    .then_with(|| a.id.to_lowercase().cmp(&b.id.to_lowercase()))
            });
        }
    }

    let total_count = groups.len();
    Ok(FolderScanResult {
        groups,
        total_count,
        jpg_folder: jpg_folder.to_string(),
        raw_folder: raw_folder.unwrap_or("").to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn test_scan_empty_directory() {
        let temp_dir = std::env::temp_dir();
        let no_cancel = AtomicBool::new(false);
        let res = scan_folders(
            temp_dir.to_str().unwrap(),
            None,
            "filename",
            &no_cancel,
            |_, _, _| {},
        );
        assert!(res.is_ok());
    }

    /// 造一个唯一临时子目录（进程 id + 纳秒时间戳）。
    fn unique_dir(tag: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "gallery_scan_test_{}_{}_{}",
            tag,
            std::process::id(),
            nanos
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn info(name: &str) -> PhotoFileInfo {
        PhotoFileInfo {
            name: name.to_string(),
            extension: name.rsplit('.').next().unwrap_or("").to_string(),
            path: format!("/tmp/{}", name),
            size: 0,
            mtime: 0,
        }
    }

    /// N-11 回归护栏：新的 HashSet 并集必须与旧的 `Vec::contains` 逐项等价。
    /// 修复前若把 `union_stems` 回退成 Vec::contains 版，本用例仍会通过（两者等价），
    /// 它守护的是"重写配对逻辑时不得改变行为"，而不是性能本身。
    #[test]
    fn union_stems_matches_naive_vec_contains() {
        let jpg_keys = ["img_0001", "img_0002", "img_0004", "img_0005"];
        let raw_keys = ["img_0001", "img_0003", "img_0005", "img_0006"];

        let mut jpg_files: HashMap<String, PhotoFileInfo> = HashMap::new();
        for k in jpg_keys {
            jpg_files.insert(k.to_string(), info(&format!("{}.jpg", k)));
        }
        let mut raw_files: HashMap<String, PhotoFileInfo> = HashMap::new();
        for k in raw_keys {
            raw_files.insert(k.to_string(), info(&format!("{}.cr3", k)));
        }

        // 旧实现（逐项等价参照）
        let mut naive: Vec<String> = jpg_files.keys().cloned().collect();
        for k in raw_files.keys() {
            if !naive.contains(k) {
                naive.push(k.clone());
            }
        }

        let mut got = union_stems(&jpg_files, &raw_files);
        let mut want = naive;
        got.sort();
        want.sort();
        assert_eq!(got, want, "HashSet 并集必须与 Vec::contains 并集等价");

        // 且并集恰好覆盖两侧全部词干、无重复
        assert_eq!(got.len(), 6, "并集应为 6 个唯一词干");
        assert_eq!(got.iter().collect::<HashSet<_>>().len(), got.len(), "不得有重复");
    }

    /// 回归：一张照片同时有 JPG + RAW，而 sidecar **只存在于 JPG 旁**时，
    /// 星级/旗标必须仍被读到。
    ///
    /// 缺陷：XMP 解析写成 `if raw { … } else if jpg { … }`，配了 RAW 目录后
    /// JPG 旁的 sidecar 被**整个跳过**，用户此前在 JPG 侧打的分/旗标在界面上
    /// 一律变成「未打分」（e2e 实测：12 张里带 XMP 的 3 张配了 RAW 后全部丢分）。
    /// 注释本就写着 "Detect XMP from RAW first, then JPG"（意为回退），
    /// 紧接着的 EXIF 块用的也是带回退的写法。
    #[test]
    fn jpg_sidecar_is_read_even_when_a_raw_pair_exists() {
        let jpg_dir = unique_dir("xmp_jpg");
        let raw_dir = unique_dir("xmp_raw");

        fs::write(jpg_dir.join("A0001.jpg"), b"jpeg").unwrap();
        fs::write(raw_dir.join("A0001.ARW"), b"raw").unwrap();
        // sidecar 只写在 JPG 旁（RAW 旁没有）
        fs::write(
            jpg_dir.join("A0001.xmp"),
            "<?xpacket begin=\"\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n\
             <x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\n\
             \x20 <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n\
             \x20  <rdf:Description rdf:about=\"\"\n\
             \x20    xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\">\n\
             \x20   <xmp:Rating>4</xmp:Rating>\n\
             \x20   <xmp:Label>Green</xmp:Label>\n\
             \x20  </rdf:Description>\n\
             \x20 </rdf:RDF>\n\
             </x:xmpmeta>\n",
        )
        .unwrap();
        assert!(
            !raw_dir.join("A0001.xmp").exists(),
            "前提：RAW 旁不应有 sidecar"
        );

        let cancel = AtomicBool::new(false);
        let res = scan_folders(
            jpg_dir.to_str().unwrap(),
            Some(raw_dir.to_str().unwrap()),
            "filename",
            &cancel,
            |_, _, _| {},
        )
        .expect("扫描应成功");

        let g = res
            .groups
            .iter()
            .find(|g| g.base_name == "A0001")
            .expect("应产出 A0001 组");
        assert_eq!(
            g.rating, 4,
            "配了 RAW 后 JPG 旁的星级被跳过（应为 4）"
        );
        assert_eq!(g.flag, "pick", "JPG 旁的 Label=Green 应读回 pick");
        assert!(g.has_xmp, "has_xmp 应为真");

        let _ = fs::remove_dir_all(&jpg_dir);
        let _ = fs::remove_dir_all(&raw_dir);
    }

    /// issue #144 裁决：坏 JPG + 好 RAW → 扫描路径回落 RAW 读 EXIF。
    ///
    /// 旧分流 JPG 在场即停（注释写 "fallback to RAW"，代码却没有），JPG 损坏时
    /// 用户见空 EXIF；本用例先红后改。
    #[test]
    fn corrupt_jpg_falls_back_to_raw_exif() {
        let jpg_dir = unique_dir("exif_badjpg");
        let raw_dir = unique_dir("exif_goodraw");

        fs::write(jpg_dir.join("B0001.jpg"), b"not an image at all").unwrap();
        fs::write(raw_dir.join("B0001.ARW"), metadata::exif_test_blob("RAW")).unwrap();

        let cancel = AtomicBool::new(false);
        let res = scan_folders(
            jpg_dir.to_str().unwrap(),
            Some(raw_dir.to_str().unwrap()),
            "filename",
            &cancel,
            |_, _, _| {},
        )
        .expect("扫描应成功");

        let g = res
            .groups
            .iter()
            .find(|g| g.base_name == "B0001")
            .expect("应产出 B0001 组");
        let exif = g.exif.as_ref().expect("坏 JPG 必须回落 RAW，exif 必须有值");
        assert_eq!(exif.camera_make.as_deref(), Some("RAW"));

        let _ = fs::remove_dir_all(&jpg_dir);
        let _ = fs::remove_dir_all(&raw_dir);
    }

    /// tone 双入口（issue #144）：Option 语义 —— 六项全空 = 没调过 = None。
    #[test]
    fn tone_option_semantics_all_empty_is_none() {
        let m = XmpMetadata::default();
        assert!(extract_tone_from_xmp(&m).is_none());
    }

    /// 只填一项也是编辑；其余缺失项按 0 补，不因其余是 0 吞掉这次编辑。
    #[test]
    fn tone_option_semantics_partial_is_some_zero_filled() {
        let m = XmpMetadata {
            exposure: Some(0.5),
            ..Default::default()
        };
        let t = extract_tone_from_xmp(&m).expect("有编辑即 Some");
        assert_eq!(t.exposure, 0.5);
        assert_eq!(t.highlights, 0.0, "缺失项按 0 补");
    }

    /// Default 语义：全空也给出全零面板值，永不表达「没调过」。
    #[test]
    fn tone_default_semantics_all_empty_is_zero() {
        let t = read_xmp_tone_values(&XmpMetadata::default());
        assert_eq!(t.exposure, 0.0);
        assert_eq!(t.contrast, 0.0);
    }

    /// Default 语义：缺失项按 0，与滑杆零点一致。
    #[test]
    fn tone_default_semantics_missing_field_is_zero() {
        let m = XmpMetadata {
            temperature: Some(10.0),
            ..Default::default()
        };
        let t = read_xmp_tone_values(&m);
        assert_eq!(t.temperature, 10.0);
        assert_eq!(t.exposure, 0.0, "缺失项按 0");
    }

    /// sidecar 双读：RAW 侧单独有 sidecar 时，评级/旗标必须从 RAW 侧读回。
    #[test]
    fn raw_sidecar_is_read_in_pairing() {
        let jpg_dir = unique_dir("raw_xmp_jpg");
        let raw_dir = unique_dir("raw_xmp_raw");

        fs::write(jpg_dir.join("B0001.jpg"), b"jpeg").unwrap();
        fs::write(raw_dir.join("B0001.ARW"), b"raw").unwrap();
        write_legacy_sidecar(&raw_dir, "B0001", "3", "Red");
        assert!(!jpg_dir.join("B0001.xmp").exists(), "前提：JPG 旁不应有 sidecar");

        let cancel = AtomicBool::new(false);
        let res = scan_folders(
            jpg_dir.to_str().unwrap(),
            Some(raw_dir.to_str().unwrap()),
            "filename",
            &cancel,
            |_, _, _| {},
        )
        .expect("扫描应成功");

        let g = res
            .groups
            .iter()
            .find(|g| g.base_name == "B0001")
            .expect("应产出 B0001 组");
        assert_eq!(g.rating, 3, "RAW 旁的星级必须被读到");
        assert_eq!(g.flag, "reject", "RAW 旁的 Label=Red 应读回 reject");
        assert!(g.has_xmp, "has_xmp 应为真");

        let _ = fs::remove_dir_all(&jpg_dir);
        let _ = fs::remove_dir_all(&raw_dir);
    }

    /// sidecar 双读：RAW 与 JPG 两侧都有 sidecar 时，RAW 侧优先，JPG 侧不得覆盖。
    #[test]
    fn raw_sidecar_takes_priority_over_jpg_sidecar() {
        let jpg_dir = unique_dir("prio_xmp_jpg");
        let raw_dir = unique_dir("prio_xmp_raw");

        fs::write(jpg_dir.join("C0001.jpg"), b"jpeg").unwrap();
        fs::write(raw_dir.join("C0001.ARW"), b"raw").unwrap();
        write_legacy_sidecar(&jpg_dir, "C0001", "1", "Green");
        write_legacy_sidecar(&raw_dir, "C0001", "5", "Red");

        let cancel = AtomicBool::new(false);
        let res = scan_folders(
            jpg_dir.to_str().unwrap(),
            Some(raw_dir.to_str().unwrap()),
            "filename",
            &cancel,
            |_, _, _| {},
        )
        .expect("扫描应成功");

        let g = res
            .groups
            .iter()
            .find(|g| g.base_name == "C0001")
            .expect("应产出 C0001 组");
        assert_eq!(g.rating, 5, "RAW 侧 sidecar 必须优先于 JPG 侧");
        assert_eq!(g.flag, "reject", "RAW 侧的 Label=Red 必须胜出");
        assert!(g.has_xmp, "has_xmp 应为真");

        let _ = fs::remove_dir_all(&jpg_dir);
        let _ = fs::remove_dir_all(&raw_dir);
    }

    /// viewer RAW-only 守卫（issue #138 硬约束）：`is_viewer=true` 时即便误传了
    /// raw 也必须返回 `None`——viewer 只产 JPG 组，RAW-only 组不得进 viewer 分支。
    /// 回归锁：`assemble_group` 的 `if jpg_opt.is_none() { return None; }` 守卫。
    #[test]
    fn viewer_guard_drops_raw_only_group() {
        let raw = Some(PhotoFileInfo {
            name: "Z0001.ARW".to_string(),
            extension: "arw".to_string(),
            path: "/tmp/gallery_scan_test_z/Z0001.ARW".to_string(),
            size: 0,
            mtime: 0,
        });

        let store_cache = DirStoreCache::default();
        let empty_edited = HashMap::new();
        let empty_sidecars = SidecarIndex::default();
        let g = assemble_group(
            "z0001",
            "",
            None,
            raw,
            true,
            &store_cache,
            &empty_edited,
            &empty_edited,
            &empty_sidecars,
        );
        assert!(g.is_none(), "viewer 模式不得产出 RAW-only 组");

        // (None, None) 同样必须落 None（对应 pairing 旧 `continue`）
        let g2 = assemble_group(
            "z0002",
            "",
            None,
            None,
            false,
            &store_cache,
            &empty_edited,
            &empty_edited,
            &empty_sidecars,
        );
        assert!(g2.is_none(), "pairing (None, None) 不得产出组");
    }

    /// viewer 支 flag 分岔（issue #138 硬约束）：viewer 模式不用 `flag_from_xmp`，
    /// 旧文件只有 `Label` 时走 `legacy_flag_from_label` 映射（Green→pick）。
    /// 锁定这条分岔不被配对支的映射替换掉。
    #[test]
    fn viewer_flag_uses_legacy_label_mapping() {
        let dir = unique_dir("viewer_legacy_label");
        fs::write(dir.join("H0001.jpg"), b"jpeg").unwrap();
        write_legacy_sidecar(&dir, "H0001", "0", "Green");

        let g = scan_one(&dir);
        assert_eq!(g.flag, "pick", "viewer 支必须把 Label=Green 映射为 pick");
        assert_eq!(g.label, "Green", "色标随扫描带出");

        let _ = fs::remove_dir_all(&dir);
    }

    /// 写一份只含评级与色标的最小侧边栏（模拟旧版本 / Lightroom 写出的文件）。
    fn write_legacy_sidecar(dir: &Path, stem: &str, rating: &str, label: &str) {
        let body = format!(
            "<?xpacket begin=\"\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n\
             <x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\n\
             \x20 <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n\
             \x20  <rdf:Description rdf:about=\"\"\n\
             \x20    xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\">\n\
             \x20   <xmp:Rating>{}</xmp:Rating>\n\
             \x20   <xmp:Label>{}</xmp:Label>\n\
             \x20  </rdf:Description>\n\
             \x20 </rdf:RDF>\n\
             </x:xmpmeta>\n",
            rating, label
        );
        fs::write(dir.join(format!("{}.xmp", stem)), body).unwrap();
    }

    // ------------------------------------------------------------------
    // issue #200：扫描层必须真的把「已精修」带到 PhotoGroupInfo 上
    //
    // 这三条是在补一道**接线**测试：xmp.rs 单测能证明「解析对」，但不能证明
    // 「扫描真的调了它并写进分组」。把 build_group 里的 retouched 改成常量
    // false（或常量 true）时，只有这里会红。
    // ------------------------------------------------------------------

    /// Adobe 写的 `crs:HasSettings="True"` → 扫描结果标已修。
    #[test]
    fn scan_marks_retouched_from_has_settings() {
        let dir = unique_dir("retouch_has_settings");
        fs::write(dir.join("R0001.ARW"), b"raw").unwrap();
        fs::write(
            dir.join("R0001.xmp"),
            "<?xpacket begin=\"\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n\
             <x:xmpmeta xmlns:x=\"adobe:ns:meta/\" x:xmptk=\"Adobe XMP Core 7.0\">\n\
             \x20 <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n\
             \x20  <rdf:Description rdf:about=\"\"\n\
             \x20    xmlns:crs=\"http://ns.adobe.com/camera-raw-settings/1.0/\"\n\
             \x20    crs:HasSettings=\"True\" />\n\
             \x20 </rdf:RDF>\n\
             </x:xmpmeta>\n",
        )
        .unwrap();

        let g = scan_one(&dir);
        assert!(g.has_xmp, "前提：侧边栏存在");
        assert!(g.retouched, "HasSettings 必须让分组标成已修");

        let _ = fs::remove_dir_all(&dir);
    }

    /// 只有同名 `.acr`、连侧边栏都没有 → 同样算已修。
    ///
    /// 顺带把反向也钉住：`.acr` 出现之前同一次扫描必须读到 **false**，
    /// 否则「恒 true」这种改坏方式会漏网。
    #[test]
    fn scan_marks_retouched_from_acr_file() {
        let dir = unique_dir("retouch_acr_file");
        fs::write(dir.join("R0002.ARW"), b"raw").unwrap();

        let before = scan_one(&dir);
        assert!(!before.has_xmp, "前提：没有任何侧边栏");
        assert!(!before.retouched, "什么都没有时不得标成已修");

        fs::write(dir.join("R0002.acr"), b"ACR\0placeholder").unwrap();

        let after = scan_one(&dir);
        assert!(after.retouched, ".acr 旁证必须让分组标成已修");
        // issue #206：`.acr` 只属于非 RAW 宿主，RAW 自己旁误放的 `.acr` 不点亮
        // `has_xmp` / `has_acr`；`retouched` 这条 #200/#203 基线判据仍认它。
        assert!(!after.has_xmp, "RAW 旁 .acr 不得冒充 sidecar");
        assert!(!after.has_acr, "RAW 不认 .acr，has_acr 必须为假");

        let _ = fs::remove_dir_all(&dir);
    }

    /// RAW 与配对 JPG 都在、`.acr` 只在 JPG 旁边时，也必须算已修。
    ///
    /// 旧写法 `raw.or(jpg)` 在 RAW 在场时短路，JPG 侧的证据永远读不到 ——
    /// 分目录摆放（RAW/ 与 JPG/）的用户会整批丢标记。
    #[test]
    fn scan_finds_acr_on_paired_jpg() {
        let dir = unique_dir("retouch_acr_on_jpg");
        let raw_dir = dir.join("RAW");
        let jpg_dir = dir.join("JPG");
        fs::create_dir_all(&raw_dir).unwrap();
        fs::create_dir_all(&jpg_dir).unwrap();
        fs::write(raw_dir.join("R0004.ARW"), b"raw").unwrap();
        fs::write(jpg_dir.join("R0004.JPG"), b"jpeg").unwrap();
        // .acr 只落在 JPG 旁边
        fs::write(jpg_dir.join("R0004.acr"), b"ACR\0placeholder").unwrap();

        let cancel = AtomicBool::new(false);
        let res = scan_folders(
            jpg_dir.to_str().unwrap(),
            Some(raw_dir.to_str().unwrap()),
            "filename",
            &cancel,
            |_, _, _| {},
        )
        .expect("扫描应成功");
        assert_eq!(res.groups.len(), 1);
        assert!(
            res.groups[0].retouched,
            "配对 JPG 旁的 .acr 漏读了（`raw.or(jpg)` 短路？）"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// issue #206：配对 JPG 旁的同名 `.acr` 是 JPG 宿主的编辑旁车 —— 要点亮
    /// `has_xmp` 与 `has_acr`；主路径（RAW）旁有没有 `.acr` 不影响这条。
    #[test]
    fn scan_paired_jpg_acr_lights_has_xmp_and_has_acr() {
        let dir = unique_dir("acr_pair_jpg");
        let raw_dir = dir.join("RAW");
        let jpg_dir = dir.join("JPG");
        fs::create_dir_all(&raw_dir).unwrap();
        fs::create_dir_all(&jpg_dir).unwrap();
        fs::write(raw_dir.join("P0001.ARW"), b"raw").unwrap();
        fs::write(jpg_dir.join("P0001.JPG"), b"jpeg").unwrap();
        fs::write(jpg_dir.join("P0001.acr"), b"ACR\0placeholder").unwrap();

        let cancel = AtomicBool::new(false);
        let res = scan_folders(
            jpg_dir.to_str().unwrap(),
            Some(raw_dir.to_str().unwrap()),
            "filename",
            &cancel,
            |_, _, _| {},
        )
        .expect("扫描应成功");
        assert_eq!(res.groups.len(), 1);
        assert!(res.groups[0].has_xmp, "配对 JPG 旁的 .acr 要点亮 has_xmp");
        assert!(res.groups[0].has_acr, "配对 JPG 旁的 .acr 要点亮 has_acr");

        let _ = fs::remove_dir_all(&dir);
    }

    /// issue #206：RAW 自己旁误放的同名 `.acr` 是异常旁车 —— 不得点亮 `has_xmp`
    /// 也不计入 `has_acr`（防冒充）；`retouched` 仍按 #203 基线认它。
    #[test]
    fn scan_raw_side_acr_does_not_light_has_xmp() {
        let dir = unique_dir("acr_raw_side");
        fs::write(dir.join("P0002.ARW"), b"raw").unwrap();
        fs::write(dir.join("P0002.acr"), b"ACR\0placeholder").unwrap();

        let group = scan_one(&dir);
        assert!(!group.has_xmp, "RAW 自己旁的 .acr 不得冒充 sidecar");
        assert!(!group.has_acr, "RAW 不认 .acr，has_acr 必须为假");
        assert!(group.retouched, "#203 基线：retouched 仍认 RAW 旁 .acr");

        let _ = fs::remove_dir_all(&dir);
    }

    /// 本应用自己写出的调色侧边栏（元素形式 `crs:Exposure2012`）**不得**被标成已修。
    ///
    /// 扫描层这一条尤其重要：判据若退化成「含 crs:」，用户在应用里调过色的
    /// 照片会全部亮「已修」，而他们从没进过 PS —— 这个错误会直接毁掉标记的可信度。
    #[test]
    fn scan_does_not_mark_our_own_tone_edit_as_retouched() {
        let dir = unique_dir("retouch_own_tone");
        fs::write(dir.join("R0003.ARW"), b"raw").unwrap();
        let photo = dir.join("R0003.ARW");
        crate::xmp::write_xmp_preserving(
            &photo,
            &crate::xmp::XmpMetadata {
                acr_edited: false,
                rating: 3,
                label: String::new(),
                rejected: false,
                lens_model: Some("RF 24-70mm F2.8".into()),
                focal_length: Some("50mm".into()),
                aperture: Some("f/2.8".into()),
                exposure: Some(0.65),
                highlights: Some(-20.0),
                shadows: Some(15.0),
                temperature: Some(8.0),
                tint: Some(-3.0),
                contrast: Some(12.0),
                ..Default::default()
            },
        )
        .expect("写入调色侧边栏应成功");

        let g = scan_one(&dir);
        assert!(g.has_xmp, "前提：调色确实写了侧边栏");
        assert!(
            !g.retouched,
            "本应用自己的调色被判成「已修」—— 判据太宽，标记失去意义"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    fn scan_one(dir: &Path) -> PhotoGroupInfo {
        let cancel = AtomicBool::new(false);
        let res = scan_folders(dir.to_str().unwrap(), None, "filename", &cancel, |_, _, _| {})
            .expect("扫描应成功");
        assert_eq!(res.groups.len(), 1, "前提：目录里只有一张照片");
        res.groups.into_iter().next().unwrap()
    }

    /// 旗标只存在本地 store、照片连侧边栏都没有时，也必须读回来。
    ///
    /// 这是 pick 从 `xmp:Label` 迁出后的核心保证：pick 不再产生 XMP 文件，
    /// 若扫描只看 XMP，用户按 P 之后重开应用就什么都没了。
    #[test]
    fn store_pick_survives_without_any_sidecar() {
        let dir = unique_dir("store_only");
        fs::write(dir.join("B0001.jpg"), b"jpeg").unwrap();
        cullstore::upsert(&dir, "B0001", "pick").expect("写旗标应成功");

        let g = scan_one(&dir);
        assert!(!g.has_xmp, "前提：这张照片没有侧边栏");
        assert_eq!(g.flag, "pick", "只有 store 时也必须读回 pick");

        let _ = fs::remove_dir_all(&dir);
    }

    /// 本地条目 `none` 必须压住旧文件里的 `Label=Green`，且**不改写**那份文件。
    ///
    /// 旧实现只能靠「清空 Label」来清旗标 —— 那会删掉用户真正的色标。
    /// 现在清除表达为 store 里的 `none`，色标原样留在磁盘上。
    #[test]
    fn store_none_suppresses_legacy_green_label() {
        let dir = unique_dir("store_none");
        fs::write(dir.join("C0001.jpg"), b"jpeg").unwrap();
        write_legacy_sidecar(&dir, "C0001", "3", "Green");
        cullstore::upsert(&dir, "C0001", "none").expect("写 none 应成功");

        let g = scan_one(&dir);
        assert_eq!(g.flag, "none", "本地 none 必须压住旧的 Label=Green");
        assert_eq!(g.rating, 3, "评级仍来自 XMP");

        let sidecar = fs::read_to_string(dir.join("C0001.xmp")).unwrap();
        assert!(
            sidecar.contains("<xmp:Label>Green</xmp:Label>"),
            "扫描不得改写/删除用户的色标: {}",
            sidecar
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// 色标必须随扫描带出：它读的就是 `xmp:Label`，与 Lightroom 双向可见。
    #[test]
    fn scan_reads_colour_label_from_sidecar() {
        let dir = unique_dir("label_read");
        fs::write(dir.join("E0001.jpg"), b"jpeg").unwrap();
        write_legacy_sidecar(&dir, "E0001", "2", "Blue");

        let g = scan_one(&dir);
        assert_eq!(g.label, "Blue", "色标应随扫描带出");
        assert_eq!(g.rating, 2, "评级不受影响");
        assert_eq!(g.flag, "none", "Blue 不属于旧 pick/reject 约定");

        let _ = fs::remove_dir_all(&dir);
    }

    /// 没有侧边栏 = 无色标。必须是空串，不能是 `"None"`/`"null"` 之类的字符串，
    /// 否则前端色点会把"没有色标"渲染成一个灰点。
    #[test]
    fn scan_without_sidecar_has_empty_label() {
        let dir = unique_dir("label_empty");
        fs::write(dir.join("F0001.jpg"), b"jpeg").unwrap();

        let g = scan_one(&dir);
        assert_eq!(g.label, "", "无色标必须是空串");

        let _ = fs::remove_dir_all(&dir);
    }

    /// 外部（Lightroom / LUMEN）写的 `Rating=-1` 是硬信号：不能被本地 pick 压住。
    #[test]
    fn rating_minus_one_beats_store_pick() {
        let dir = unique_dir("store_vs_reject");
        fs::write(dir.join("D0001.jpg"), b"jpeg").unwrap();
        write_legacy_sidecar(&dir, "D0001", "-1", "");
        cullstore::upsert(&dir, "D0001", "pick").expect("写 pick 应成功");

        let g = scan_one(&dir);
        assert_eq!(g.flag, "reject", "外部淘汰必须立刻生效");

        let _ = fs::remove_dir_all(&dir);
    }

    /// 扫描主循环的取消检查点：预置取消标志 → 返回 Err(哨兵)，且不产出结果。
    #[test]
    fn scan_returns_cancelled_sentinel_when_flag_set() {
        let dir = unique_dir("cancel_read");
        fs::write(dir.join("IMG_0001.jpg"), b"jpeg").unwrap();
        fs::write(dir.join("IMG_0002.jpg"), b"jpeg").unwrap();

        let cancel = AtomicBool::new(true); // 一开始就置位
        let res = scan_folders(
            dir.to_str().unwrap(),
            None,
            "filename",
            &cancel,
            |_, _, _| {},
        );

        assert!(res.is_err(), "取消时必须返回 Err 以便前端区分取消与失败");
        assert_eq!(res.unwrap_err(), TASK_CANCELLED, "取消哨兵文案须精确匹配");

        let _ = fs::remove_dir_all(&dir);
    }

    /// 未取消时正常返回，进度回调被调用且末次 processed == total。
    #[test]
    fn scan_reports_progress_and_completes() {
        let dir = unique_dir("progress_ok");
        fs::write(dir.join("IMG_0010.jpg"), b"jpeg").unwrap();
        fs::write(dir.join("IMG_0011.jpg"), b"jpeg").unwrap();

        let cancel = AtomicBool::new(false);
        let mut last = (String::new(), 0usize, 0usize);
        let res = scan_folders(
            dir.to_str().unwrap(),
            None,
            "filename",
            &cancel,
            |phase, processed, total| {
                last = (phase.to_string(), processed, total);
            },
        )
        .expect("未取消应成功");

        assert_eq!(res.total_count, 2);
        assert_eq!(last.1, 2, "末次 processed 应等于总数");
        assert_eq!(last.2, 2, "末次 total 应等于总数");

        let _ = fs::remove_dir_all(&dir);
    }

    /// N-11 基线测量①：1 万 × 1 万词干的并集，`Vec::contains`（旧）对比 `HashSet`（新）。
    /// 默认不跑（`cargo test --lib -- --ignored --nocapture` 才执行）。
    #[test]
    #[ignore = "基准测量：需要跑 --ignored 明确触发"]
    fn bench_union_10k_vec_contains_vs_hashset() {
        use std::time::Instant;
        const N: usize = 10_000;

        let jpg_keys: Vec<String> = (0..N).map(|i| format!("img_{:06}", i)).collect();
        let raw_keys: Vec<String> = (0..N).map(|i| format!("img_{:06}", i + N / 2)).collect();

        let t0 = Instant::now();
        let mut naive: Vec<String> = jpg_keys.clone();
        for k in &raw_keys {
            if !naive.contains(k) {
                naive.push(k.clone());
            }
        }
        let legacy = t0.elapsed();

        let mut jpg_files: HashMap<String, PhotoFileInfo> = HashMap::new();
        for k in &jpg_keys {
            jpg_files.insert(k.clone(), info(k));
        }
        let mut raw_files: HashMap<String, PhotoFileInfo> = HashMap::new();
        for k in &raw_keys {
            raw_files.insert(k.clone(), info(k));
        }
        let t1 = Instant::now();
        let fast = union_stems(&jpg_files, &raw_files);
        let new = t1.elapsed();

        assert_eq!(fast.len(), naive.len());
        println!(
            "[bench_union] Vec::contains = {:?} | HashSet = {:?} | 旧/新 = {:.1}x",
            legacy,
            new,
            legacy.as_secs_f64() / new.as_secs_f64().max(1e-9)
        );
    }

    /// N-11 基线测量②：合成 N 张假 JPG 的**串行**扫描耗时（用于判定是否值得上 rayon）。
    /// 默认不跑。
    #[test]
    #[ignore = "基准测量：需要跑 --ignored 明确触发"]
    fn bench_scan_baseline_serial() {
        use std::time::Instant;
        const N: usize = 1500;
        let dir = unique_dir("bench_scan");
        for i in 0..N {
            fs::write(dir.join(format!("IMG_{:05}.jpg", i)), b"FAKEJPEG").unwrap();
        }

        let cancel = AtomicBool::new(false);
        let t0 = Instant::now();
        let res = scan_folders(dir.to_str().unwrap(), None, "time_filename", &cancel, |_, _, _| {})
            .expect("扫描应成功");
        let elapsed = t0.elapsed();
        println!(
            "[bench_scan] N={} groups={} serial={:?} ({:.3} ms/张)",
            N,
            res.total_count,
            elapsed,
            elapsed.as_secs_f64() * 1000.0 / N as f64
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// #66：识别只看扩展名与目录构成，覆盖四种模式 + 子目录计数 + 大小写。
    #[test]
    fn probe_folder_detects_modes_counts_and_subdirs() {
        let root = unique_dir("probe_modes");
        let jpg_only = root.join("jpg_only");
        let raw_only = root.join("raw_only");
        let mixed = root.join("mixed");
        let empty = root.join("empty");
        let root_empty_with_subdirs = root.join("parent");
        for d in [&jpg_only, &raw_only, &mixed, &empty] {
            fs::create_dir_all(d).unwrap();
        }
        fs::create_dir_all(root_empty_with_subdirs.join("2026-11-05")).unwrap();

        // 纯 JPG：大写 .JPG、.JPEG、png 都算 JPG；不该混进 RAW 计数
        fs::write(jpg_only.join("A.JPG"), b"jpeg").unwrap();
        fs::write(jpg_only.join("B.jpeg"), b"jpeg").unwrap();
        fs::write(jpg_only.join("C.png"), b"png").unwrap();
        fs::write(jpg_only.join("notes.txt"), b"txt").unwrap();

        // 纯 RAW：大小写混合的扩展名都要认
        fs::write(raw_only.join("D.NEF"), b"raw").unwrap();
        fs::write(raw_only.join("E.cr3"), b"raw").unwrap();

        // 混合
        fs::write(mixed.join("F.jpg"), b"jpeg").unwrap();
        fs::write(mixed.join("F.NEF"), b"raw").unwrap();

        // 空目录：只有一个非照片文件
        fs::write(empty.join("readme.txt"), b"txt").unwrap();

        let jpg = probe_folder(jpg_only.to_str().unwrap()).unwrap();
        assert_eq!(jpg.mode, FolderMode::JpgOnly);
        assert_eq!((jpg.jpg_count, jpg.raw_count, jpg.subdir_count), (3, 0, 0));

        let raw = probe_folder(raw_only.to_str().unwrap()).unwrap();
        assert_eq!(raw.mode, FolderMode::RawOnly);
        assert_eq!((raw.jpg_count, raw.raw_count, raw.subdir_count), (0, 2, 0));

        let both = probe_folder(mixed.to_str().unwrap()).unwrap();
        assert_eq!(both.mode, FolderMode::Mixed);
        assert_eq!(
            (both.jpg_count, both.raw_count, both.subdir_count),
            (1, 1, 0)
        );

        let none = probe_folder(empty.to_str().unwrap()).unwrap();
        assert_eq!(none.mode, FolderMode::Empty);
        assert_eq!(
            (none.jpg_count, none.raw_count, none.subdir_count),
            (0, 0, 0)
        );

        // 根层没有照片、但有子目录：不递归，返回 Empty + 子目录数量供 UI 提示
        let parent = probe_folder(root_empty_with_subdirs.to_str().unwrap()).unwrap();
        assert_eq!(parent.mode, FolderMode::Empty);
        assert_eq!(parent.subdir_count, 1);

        let missing = probe_folder(root.join("nope").to_str().unwrap()).unwrap_err();
        assert!(
            missing.contains("文件夹不存在") && missing.contains("重新选择"),
            "目录不存在要给下一步，实际: {missing}"
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// #66：前端自动配置会把同一个目录同时填进 JPG 与 RAW；这条路径必须等价于单目录扫描。
    #[test]
    fn same_path_raw_folder_pairs_without_second_enumeration() {
        let dir = unique_dir("same_path");
        fs::write(dir.join("G001.jpg"), b"jpeg").unwrap();
        fs::write(dir.join("G001.NEF"), b"raw").unwrap();

        let cancel = AtomicBool::new(false);
        let res = scan_folders(
            dir.to_str().unwrap(),
            Some(dir.to_str().unwrap()),
            "filename",
            &cancel,
            |_, _, _| {},
        )
        .unwrap();

        assert_eq!(res.total_count, 1);
        assert_eq!(res.groups[0].status, PhotoGroupStatus::Complete);

        let _ = fs::remove_dir_all(&dir);
    }

    /// #66：只传一个目录（RAW 源为空）时，混合目录里的 JPG 与 RAW 必须按词干配对。
    ///
    /// 旧实现把「RAW 源为空」翻译成 viewer 模式并只枚举 JPG 扩展名，
    /// 目录里的 RAW 被整批丢弃 —— 这正是「选一个目录就够了」要解决的主症状。
    #[test]
    fn single_folder_mixed_pairs_raw_and_jpg_without_second_input() {
        let dir = unique_dir("single_mixed");

        // 大写扩展名同时覆盖「大小写不能漏判」
        fs::write(dir.join("IMG_001.JPG"), b"jpeg").unwrap();
        fs::write(dir.join("IMG_001.NEF"), b"raw").unwrap();
        fs::write(dir.join("IMG_002.jpg"), b"jpeg").unwrap();
        fs::write(dir.join("IMG_003.nef"), b"raw").unwrap();

        let cancel = AtomicBool::new(false);
        let res = scan_folders(
            dir.to_str().unwrap(),
            None,
            "filename",
            &cancel,
            |_, _, _| {},
        )
        .expect("单目录扫描应成功");

        assert_eq!(res.total_count, 3, "同词干应合成一组，共 3 组");

        let by_name = |n: &str| {
            res.groups
                .iter()
                .find(|g| g.base_name.eq_ignore_ascii_case(n))
                .unwrap_or_else(|| panic!("缺少 {n} 组"))
        };
        let complete = by_name("IMG_001");
        assert_eq!(
            complete.status,
            PhotoGroupStatus::Complete,
            "同名 RAW+JPG 必须合成 Complete 组"
        );
        assert!(complete.jpg.is_some() && complete.raw.is_some());

        assert_eq!(
            by_name("IMG_002").status,
            PhotoGroupStatus::JpgOnly,
            "只有 JPG 的组仍按 JpgOnly 显示"
        );
        assert_eq!(
            by_name("IMG_003").status,
            PhotoGroupStatus::RawOnly,
            "只有 RAW 的组仍按 RawOnly 处理"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// #66：纯 RAW 目录只传一个路径时也必须产出 RawOnly 组，而不是 0 组。
    #[test]
    fn single_folder_raw_only_produces_raw_only_groups() {
        let dir = unique_dir("single_raw_only");
        fs::write(dir.join("A001.ARW"), b"raw").unwrap();
        fs::write(dir.join("A002.cr3"), b"raw").unwrap();

        let cancel = AtomicBool::new(false);
        let res = scan_folders(
            dir.to_str().unwrap(),
            None,
            "filename",
            &cancel,
            |_, _, _| {},
        )
        .expect("单目录扫描应成功");

        assert_eq!(res.total_count, 2);
        for g in &res.groups {
            assert_eq!(g.status, PhotoGroupStatus::RawOnly);
            assert!(g.jpg.is_none(), "纯 RAW 组不得被塞进 JPG 文件");
            assert!(g.raw.is_some());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    /// #66：用户手填的 RAW 目录不存在时必须报错并给下一步，不能静默降级成 viewer。
    #[test]
    fn missing_raw_folder_returns_actionable_error() {
        let dir = unique_dir("missing_raw");
        fs::write(dir.join("B001.jpg"), b"jpeg").unwrap();
        let missing = dir.join("not_a_dir");

        let cancel = AtomicBool::new(false);
        let err = scan_folders(
            dir.to_str().unwrap(),
            Some(missing.to_str().unwrap()),
            "filename",
            &cancel,
            |_, _, _| {},
        )
        .expect_err("RAW 目录不存在时必须失败");

        assert!(
            err.contains("RAW 文件夹不存在") && err.contains("清空 RAW"),
            "错误文案要说明原因与下一步，实际: {err}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// #66 性能基准：5000 组（5000 JPG + 5000 同名 RAW）的单目录扫描耗时。
    ///
    /// 必须 release 口径（AGENTS §4：debug 数字无效）。
    /// 运行：`cargo test --release --lib bench_single_folder_mixed_scan -- --ignored --nocapture`
    #[test]
    #[ignore = "性能基准，需 --release 手动运行"]
    fn bench_single_folder_mixed_scan() {
        use std::time::Instant;

        let dir = unique_dir("bench_single");
        let bytes = b"jpeg-bytes";
        let t_create = Instant::now();
        for i in 0..5000 {
            let stem = format!("IMG_{i:05}");
            fs::write(dir.join(format!("{stem}.JPG")), bytes).unwrap();
            fs::write(dir.join(format!("{stem}.NEF")), bytes).unwrap();
        }
        let create = t_create.elapsed();

        let cancel = AtomicBool::new(false);
        let t_scan = Instant::now();
        let res = scan_folders(
            dir.to_str().unwrap(),
            None,
            "filename",
            &cancel,
            |_, _, _| {},
        )
        .unwrap();
        let scan = t_scan.elapsed();

        eprintln!(
            "bench_single_folder_mixed_scan: 创建 10000 个文件 {:?}；单目录扫描 {:?}，产出 {} 组",
            create, scan, res.total_count
        );
        assert_eq!(res.total_count, 5000);

        let _ = fs::remove_dir_all(&dir);
    }

    /// issue #233：Luminar 实际输出 `_LuminarAI-edit.tif`，扫描时必须识别为
    /// 已编辑版本；否则应用回传后界面仍把原图当未编辑。
    /// 变异：删掉 `_LuminarAI-edit.tif` 候选，本用例必须红。
    #[test]
    fn find_edited_version_识别_luminarai_edit() {
        let dir = unique_dir("luminarai_edit");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("DSC05212_LuminarAI-edit.tif"), b"edited").unwrap();

        let cancel = AtomicBool::new(false);
        let (_, _, edited_map, _) = scan_directory_dual(&dir, false, &cancel);
        let info = edited_map.get("dsc05212").expect("必须识别 Luminar 成果");
        assert_eq!(info.name, "DSC05212_LuminarAI-edit.tif");
        assert_eq!(info.extension, "tif");

        let _ = fs::remove_dir_all(&dir);
    }

    /// issue #233：Luminar 同时留下 TIFF 成果和 JPEG 预览；界面必须取 JPEG，
    /// 否则 WebView2 显示不了 TIFF。变异：候选顺序改回 TIFF 优先，本用例红。
    #[test]
    fn find_edited_version_优先_luminarai_jpeg_预览() {
        let dir = unique_dir("luminarai_preview");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("DSC05212_LuminarAI-edit.tif"), b"tiff").unwrap();
        fs::write(dir.join("DSC05212_LuminarAI-edit.jpg"), b"jpeg").unwrap();
        // 2.0.19 之前的占位文件可能还躺在目录里，不能让旧名字抢在新成果前面。
        fs::write(dir.join("DSC05212_Luminar.tif"), b"old").unwrap();

        let cancel = AtomicBool::new(false);
        let (_, _, edited_map, _) = scan_directory_dual(&dir, false, &cancel);
        let info = edited_map.get("dsc05212").expect("必须识别 Luminar 成果");
        assert_eq!(
            info.name, "DSC05212_LuminarAI-edit.jpg",
            "界面应优先用 JPEG 预览，TIFF 留给外部使用"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// 校验全部 12 级已编辑变体优先级与大小写无关匹配，且与 `read_dir` 顺序无关。
    #[test]
    fn edited_index_preserves_all_12_precedence_ranks_regardless_of_dir_order() {
        let ordered = [
            ("_LuminarAI-edit", "jpg", 0u8),
            ("_LuminarAI-edit", "jpeg", 1),
            ("_LuminarAI-edit", "tif", 2),
            ("_LuminarAI-edit", "tiff", 3),
            ("_Luminar", "tif", 4),
            ("_Luminar", "jpg", 5),
            ("_Luminar", "jpeg", 6),
            ("_Luminar", "tiff", 7),
            ("_edit", "tif", 8),
            ("_edit", "jpg", 9),
            ("_edit", "jpeg", 10),
            ("_edit", "tiff", 11),
        ];

        // 1. 纯函数逐级校验 rank 0..=11，同时校验空 base stem 被拒绝
        for (suffix, ext, expected_rank) in ordered {
            let stem_lower = format!("img_0001{}", suffix).to_lowercase();
            assert_eq!(
                parse_edited_candidate(&stem_lower, ext),
                Some(("img_0001", expected_rank)),
                "suffix={suffix} ext={ext} 应映射到 rank={expected_rank}"
            );
            assert_eq!(
                parse_edited_candidate(&suffix.to_lowercase(), ext),
                None,
                "空 base stem 不得被当成已编辑变体"
            );
        }
        assert_eq!(parse_edited_candidate("img_0001_edit", "png"), None);
        assert_eq!(parse_edited_candidate("img_0001", "jpg"), None);

        // 2. 逐对（相邻等级）在真实目录中验证高优先级始终胜出，无论文件系统返回顺序如何
        let cancel = AtomicBool::new(false);
        for i in 0..ordered.len() {
            let dir = unique_dir(&format!("edited_rank_{i}"));
            // 写入从 rank i 到 rank 11 的全部文件，且交替使用大写扩展名验证大小写无关
            for &(suffix, ext, rank) in &ordered[i..] {
                let ext_written = if rank % 2 == 0 {
                    ext.to_uppercase()
                } else {
                    ext.to_string()
                };
                let filename = format!("DSC0001{suffix}.{ext_written}");
                fs::write(dir.join(filename), b"edited").unwrap();
            }

            let (_, _, edited_map, _) = scan_directory_dual(&dir, false, &cancel);
            let winner = edited_map
                .get("dsc0001")
                .unwrap_or_else(|| panic!("rank {i} 应命中已编辑文件"));
            let (win_suffix, win_ext, _) = ordered[i];
            let expected_ext = if i % 2 == 0 {
                win_ext.to_uppercase()
            } else {
                win_ext.to_string()
            };
            assert_eq!(
                winner.name,
                format!("DSC0001{win_suffix}.{expected_ext}"),
                "rank {i} 必须压过所有更低优先级候选"
            );
            assert_eq!(winner.extension, win_ext);

            let _ = fs::remove_dir_all(&dir);
        }
    }

    /// 孤儿 `_LuminarAI-edit.jpg` 预览保留为独立组时，不得把自己匹配成自己的 `edited`。
    #[test]
    fn orphan_luminar_preview_does_not_match_itself_as_edited() {
        let dir = unique_dir("orphan_luminar_preview");
        fs::write(dir.join("IMG_0001_LuminarAI-edit.jpg"), b"preview").unwrap();

        let cancel = AtomicBool::new(false);
        let res = scan_folders(
            dir.to_str().unwrap(),
            None,
            "filename",
            &cancel,
            |_, _, _| {},
        )
        .expect("扫描应成功");

        assert_eq!(res.groups.len(), 1);
        let g = &res.groups[0];
        assert_eq!(g.base_name, "IMG_0001_LuminarAI-edit");
        assert!(
            g.edited.is_none(),
            "孤儿预览组不得把自身匹配成 edited，实际: {:?}",
            g.edited
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// 双目录配对模式下：Complete/JpgOnly 读 JPG 目录已编辑索引，RawOnly 读 RAW 目录已编辑索引；
    /// 单目录模式下 RawOnly 同样能从共享目录索引命中已编辑文件。
    #[test]
    fn dual_and_single_folder_raw_only_edited_lookup() {
        let root = unique_dir("dual_edited_lookup");
        let jpg_dir = root.join("JPG");
        let raw_dir = root.join("RAW");
        fs::create_dir_all(&jpg_dir).unwrap();
        fs::create_dir_all(&raw_dir).unwrap();

        // Complete 组：JPG 与 RAW 目录各有不同已编辑文件，应优先 JPG 目录（与原行为一致）
        fs::write(jpg_dir.join("A001.jpg"), b"jpg").unwrap();
        fs::write(raw_dir.join("A001.ARW"), b"raw").unwrap();
        fs::write(jpg_dir.join("A001_edit.jpg"), b"jpg-edit").unwrap();
        fs::write(raw_dir.join("A001_LuminarAI-edit.jpg"), b"raw-edit").unwrap();

        // RawOnly 组：仅 RAW 目录有原图与已编辑 TIFF（大写扩展名）
        fs::write(raw_dir.join("R001.ARW"), b"raw").unwrap();
        fs::write(raw_dir.join("R001_LuminarAI-edit.TIF"), b"raw-tif-edit").unwrap();

        let cancel = AtomicBool::new(false);
        let res = scan_folders(
            jpg_dir.to_str().unwrap(),
            Some(raw_dir.to_str().unwrap()),
            "filename",
            &cancel,
            |_, _, _| {},
        )
        .expect("双目录扫描应成功");

        let by_name = |name: &str| {
            res.groups
                .iter()
                .find(|g| g.base_name == name)
                .unwrap_or_else(|| panic!("缺少组 {name}"))
        };
        let a001 = by_name("A001");
        assert_eq!(a001.status, PhotoGroupStatus::Complete);
        assert_eq!(
            a001.edited.as_ref().map(|e| e.name.as_str()),
            Some("A001_edit.jpg"),
            "Complete 组应从 JPG 目录索引查找已编辑版本"
        );

        let r001 = by_name("R001");
        assert_eq!(r001.status, PhotoGroupStatus::RawOnly);
        assert_eq!(
            r001.edited.as_ref().map(|e| e.name.as_str()),
            Some("R001_LuminarAI-edit.TIF"),
            "双目录 RawOnly 组应从 RAW 目录索引查找已编辑版本"
        );
        assert_eq!(
            r001.edited.as_ref().map(|e| e.extension.as_str()),
            Some("tif")
        );

        // 单目录模式下的 RawOnly 组也必须命中同一目录的已编辑索引
        let single_res = scan_folders(
            raw_dir.to_str().unwrap(),
            None,
            "filename",
            &cancel,
            |_, _, _| {},
        )
        .expect("单目录扫描应成功");
        let single_r001 = single_res
            .groups
            .iter()
            .find(|g| g.base_name == "R001")
            .expect("单目录应产出 R001");
        assert_eq!(single_r001.status, PhotoGroupStatus::RawOnly);
        assert_eq!(
            single_r001.edited.as_ref().map(|e| e.name.as_str()),
            Some("R001_LuminarAI-edit.TIF"),
            "单目录 RawOnly 组应从共享目录索引命中已编辑版本"
        );

        let _ = fs::remove_dir_all(&root);
    }

    /// 回归锁：`assemble_group` 必须纯粹从预构建的 edited 索引解析已编辑版本，不触碰磁盘。
    #[test]
    fn assemble_group_resolves_edited_from_prebuilt_index_without_disk_probes() {
        let non_existent_dir = "/tmp/gallery_nonexistent_dir_for_index_only_test_99999";
        let jpg = PhotoFileInfo {
            name: "IMG_42.JPG".to_string(),
            extension: "jpg".to_string(),
            path: format!("{non_existent_dir}/IMG_42.JPG"),
            size: 123,
            mtime: 1000,
        };
        let raw = PhotoFileInfo {
            name: "IMG_43.ARW".to_string(),
            extension: "arw".to_string(),
            path: format!("{non_existent_dir}/IMG_43.ARW"),
            size: 456,
            mtime: 1001,
        };
        let jpg_edited_info = PhotoFileInfo {
            name: "IMG_42_LuminarAI-edit.jpg".to_string(),
            extension: "jpg".to_string(),
            path: format!("{non_existent_dir}/IMG_42_LuminarAI-edit.jpg"),
            size: 789,
            mtime: 2000,
        };
        let raw_edited_info = PhotoFileInfo {
            name: "IMG_43_edit.tif".to_string(),
            extension: "tif".to_string(),
            path: format!("{non_existent_dir}/IMG_43_edit.tif"),
            size: 987,
            mtime: 2001,
        };

        let mut jpg_edited = HashMap::new();
        jpg_edited.insert("img_42".to_string(), jpg_edited_info.clone());
        let mut raw_edited = HashMap::new();
        raw_edited.insert("img_43".to_string(), raw_edited_info.clone());

        let store_cache = DirStoreCache::default();
        let empty_sidecars = SidecarIndex::default();
        let g_jpg = assemble_group(
            "img_42",
            "",
            Some(jpg),
            None,
            true,
            &store_cache,
            &jpg_edited,
            &raw_edited,
            &empty_sidecars,
        )
        .expect("应组装 JPG 组");
        assert_eq!(
            g_jpg.edited.as_ref().map(|e| e.name.as_str()),
            Some("IMG_42_LuminarAI-edit.jpg"),
            "即使磁盘路径不存在，也必须从预构建 JPG 索引解析 edited"
        );
        assert_eq!(g_jpg.edited.as_ref().map(|e| e.size), Some(789));

        let g_raw = assemble_group(
            "img_43",
            "",
            None,
            Some(raw),
            false,
            &store_cache,
            &jpg_edited,
            &raw_edited,
            &empty_sidecars,
        )
        .expect("应组装 RAW 组");
        assert_eq!(
            g_raw.edited.as_ref().map(|e| e.name.as_str()),
            Some("IMG_43_edit.tif"),
            "即使磁盘路径不存在，也必须从预构建 RAW 索引解析 edited"
        );
        assert_eq!(g_raw.edited.as_ref().map(|e| e.size), Some(987));
    }

    /// 递归模式下已编辑成果按 rel_dir + 词干隔离：子目录 A 的精修成果不能串到子目录 B 的同名 RAW 上。
    #[test]
    fn edited_index_is_scoped_by_relative_subfolder() {
        let dir = unique_dir("edited_rel_dir_isolation");
        fs::create_dir_all(dir.join("A")).unwrap();
        fs::create_dir_all(dir.join("B")).unwrap();
        fs::write(dir.join("A/IMG_7.ARW"), b"raw-a").unwrap();
        fs::write(dir.join("A/IMG_7_LuminarAI-edit.tif"), b"edit-a").unwrap();
        fs::write(dir.join("B/IMG_7.ARW"), b"raw-b").unwrap();

        let res = scan_folders_with_options(
            dir.to_str().unwrap(),
            None,
            "filename",
            true,
            &AtomicBool::new(false),
            |_, _, _| {},
        )
        .unwrap();
        assert_eq!(
            res.total_count, 2,
            "应只产出 A、B 两组 RAW，预览/成果不单独成组"
        );
        let ga = res
            .groups
            .iter()
            .find(|g| g.relative_dir.as_deref() == Some("A"))
            .expect("应有 A 组");
        let gb = res
            .groups
            .iter()
            .find(|g| g.relative_dir.as_deref() == Some("B"))
            .expect("应有 B 组");
        assert_eq!(
            ga.edited.as_ref().map(|e| e.name.as_str()),
            Some("IMG_7_LuminarAI-edit.tif")
        );
        assert!(
            gb.edited.is_none(),
            "B 子目录没有精修成果，不能误配 A 的同名精修"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// issue #233：写回照片目录的 JPEG 预览不能被当成一张独立照片。
    ///
    /// 预览词干是 `<base>_LuminarAI-edit`，而 JPG 白名单按词干分组；如果目录里
    /// 同时有 `DSC05212.JPG`，不加过滤就会多出一个「DSC05212_LuminarAI-edit」
    /// 组，宫格里看起来像多拍了一张。只在 base 存在时丢弃预览组；孤儿预览
    /// 仍保留可见（它是用户唯一能看到的成果）。
    ///
    /// 变异：删掉 `drop_luminar_preview_groups` 调用，本用例必须红（会得到 2 组）。
    #[test]
    fn luminar_preview_jpeg_不形成独立照片组() {
        let dir = unique_dir("luminar_preview_group");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("DSC05212.JPG"), b"original-jpeg").unwrap();
        fs::write(dir.join("DSC05212_LuminarAI-edit.jpg"), b"preview-jpeg").unwrap();

        let cancel = AtomicBool::new(false);
        let res = scan_folders(
            dir.to_str().unwrap(),
            None,
            "filename",
            &cancel,
            |_, _, _| {},
        )
        .expect("扫描应成功");

        assert_eq!(
            res.groups.len(),
            1,
            "预览 JPEG 不能成为独立组；实际组: {:?}",
            res.groups
                .iter()
                .map(|g| g.base_name.as_str())
                .collect::<Vec<_>>()
        );
        let g = res
            .groups
            .iter()
            .find(|g| g.base_name == "DSC05212")
            .expect("原图组必须存在");
        assert_eq!(
            g.edited.as_ref().map(|e| e.name.as_str()),
            Some("DSC05212_LuminarAI-edit.jpg"),
            "原图组必须把预览 JPEG 认成 edited"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// #140：dirs_are_same 的退化比较走 normalize_dir_str —— 大小写 / 正反斜杠 /
    /// 尾分隔符差异必须判同，不同目录判异。canonicalize 失败（路径不存在）时
    /// 走字符串兜底，这条用例同时锁住两层语义。
    #[test]
    fn dirs_are_same_normalizes_case_separators_and_trailing_slash() {
        let root = unique_dir("dirs_same");
        let sub = root.join("Sub");
        fs::create_dir_all(&sub).unwrap();

        // 大小写差异
        assert!(dirs_are_same(&sub, &root.join("sub")));
        // 正反斜杠混用 + 尾分隔符
        let alt_back = PathBuf::from(format!(r"{}\", sub.display()));
        let alt_fwd = PathBuf::from(format!("{}/", sub.display()));
        assert!(dirs_are_same(&alt_back, &alt_fwd));
        // 不同目录
        assert!(!dirs_are_same(&sub, &root));
        // 不存在的路径：canonicalize 失败 → 字符串兜底口径
        assert!(dirs_are_same(&root.join("nope"), &root.join("NOPE")));
        assert!(!dirs_are_same(&root.join("nope"), &root.join("nope2")));
        // 兜底口径同样去尾分隔符（写法差异不得判异）
        assert!(dirs_are_same(&root.join("nope/"), &root.join("NOPE")));
        assert!(dirs_are_same(&root.join(r"nope\"), &root.join("NOPE")));
        // 兜底口径同样统一正反斜杠
        assert!(dirs_are_same(
            &root.join("nope/sub"),
            &root.join(r"nope\sub")
        ));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn recursive_scan_discovers_nested_subfolders_and_flat_skips_them() {
        let root = unique_dir("rec_nested");
        let card_a = root.join("Day1").join("CardA");
        let card_b = root.join("Day1").join("CardB");
        let day2 = root.join("Day2").join("Ceremony");
        let hidden = root.join(".hidden");
        fs::create_dir_all(&card_a).unwrap();
        fs::create_dir_all(&card_b).unwrap();
        fs::create_dir_all(&day2).unwrap();
        fs::create_dir_all(&hidden).unwrap();

        fs::write(root.join("ROOT_0001.JPG"), b"jpg").unwrap();
        fs::write(card_a.join("DSC00001.JPG"), b"jpg").unwrap();
        fs::write(card_a.join("DSC00001.ARW"), b"raw").unwrap();
        fs::write(card_b.join("DSC00002.JPG"), b"jpg").unwrap();
        fs::write(day2.join("DSC00003.ARW"), b"raw").unwrap();
        fs::write(hidden.join("SECRET.JPG"), b"jpg").unwrap();

        let cancel = AtomicBool::new(false);
        let flat = scan_folders_with_options(
            root.to_str().unwrap(),
            None,
            "filename",
            false,
            &cancel,
            |_, _, _| {},
        )
        .unwrap();
        assert_eq!(flat.total_count, 1);
        assert_eq!(flat.groups[0].id, "ROOT_0001");
        assert_eq!(flat.groups[0].relative_dir, None);

        let rec = scan_folders_with_options(
            root.to_str().unwrap(),
            None,
            "filename",
            true,
            &cancel,
            |_, _, _| {},
        )
        .unwrap();
        assert_eq!(
            rec.total_count, 4,
            "应发现根目录与 3 个子目录照片，跳过隐藏目录"
        );
        assert!(
            rec.groups.iter().all(|g| g.base_name != "SECRET"),
            "隐藏目录里的照片不得被扫入"
        );
        let dsc1 = rec
            .groups
            .iter()
            .find(|g| g.base_name == "DSC00001")
            .unwrap();
        assert_eq!(dsc1.id, "Day1/CardA/DSC00001");
        assert_eq!(dsc1.relative_dir.as_deref(), Some("Day1/CardA"));
        assert_eq!(dsc1.status, PhotoGroupStatus::Complete);

        let dsc3 = rec
            .groups
            .iter()
            .find(|g| g.base_name == "DSC00003")
            .unwrap();
        assert_eq!(dsc3.id, "Day2/Ceremony/DSC00003");
        assert_eq!(dsc3.relative_dir.as_deref(), Some("Day2/Ceremony"));
        assert_eq!(dsc3.status, PhotoGroupStatus::RawOnly);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn recursive_scan_keeps_duplicate_stems_distinct_with_per_folder_cullstore() {
        let root = unique_dir("rec_dup_stems");
        let card_a = root.join("CardA");
        let card_b = root.join("CardB");
        fs::create_dir_all(&card_a).unwrap();
        fs::create_dir_all(&card_b).unwrap();

        fs::write(card_a.join("IMG_0001.JPG"), b"jpg-a").unwrap();
        fs::write(card_a.join("IMG_0001.ARW"), b"raw-a").unwrap();
        fs::write(card_b.join("IMG_0001.JPG"), b"jpg-b").unwrap();
        fs::write(card_b.join("IMG_0001.ARW"), b"raw-b").unwrap();

        cullstore::upsert(&card_a, "IMG_0001", "pick").unwrap();
        cullstore::upsert(&card_b, "IMG_0001", "reject").unwrap();

        let cancel = AtomicBool::new(false);
        let res = scan_folders_with_options(
            root.to_str().unwrap(),
            None,
            "filename",
            true,
            &cancel,
            |_, _, _| {},
        )
        .unwrap();

        assert_eq!(res.total_count, 2);
        let a = res
            .groups
            .iter()
            .find(|g| g.id == "CardA/IMG_0001")
            .unwrap();
        let b = res
            .groups
            .iter()
            .find(|g| g.id == "CardB/IMG_0001")
            .unwrap();
        assert_eq!(a.status, PhotoGroupStatus::Complete);
        assert_eq!(b.status, PhotoGroupStatus::Complete);
        assert!(a.jpg.as_ref().unwrap().path.contains("CardA"));
        assert!(a.raw.as_ref().unwrap().path.contains("CardA"));
        assert!(b.jpg.as_ref().unwrap().path.contains("CardB"));
        assert!(b.raw.as_ref().unwrap().path.contains("CardB"));
        assert_eq!(a.flag, "pick");
        assert_eq!(b.flag, "reject");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn recursive_scan_does_not_cross_pair_across_different_relative_dirs() {
        let root = unique_dir("rec_no_cross_pair");
        let jpg_root = root.join("JPG");
        let raw_root = root.join("RAW");
        fs::create_dir_all(jpg_root.join("CardA")).unwrap();
        fs::create_dir_all(raw_root.join("CardB")).unwrap();

        fs::write(jpg_root.join("CardA").join("IMG_0001.JPG"), b"jpg").unwrap();
        fs::write(raw_root.join("CardB").join("IMG_0001.ARW"), b"raw").unwrap();

        let cancel = AtomicBool::new(false);
        let res = scan_folders_with_options(
            jpg_root.to_str().unwrap(),
            Some(raw_root.to_str().unwrap()),
            "filename",
            true,
            &cancel,
            |_, _, _| {},
        )
        .unwrap();

        assert_eq!(res.total_count, 2);
        let jpg_only = res
            .groups
            .iter()
            .find(|g| g.id == "CardA/IMG_0001")
            .unwrap();
        let raw_only = res
            .groups
            .iter()
            .find(|g| g.id == "CardB/IMG_0001")
            .unwrap();
        assert_eq!(jpg_only.status, PhotoGroupStatus::JpgOnly);
        assert_eq!(raw_only.status, PhotoGroupStatus::RawOnly);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn recursive_scan_enforces_max_depth_of_8() {
        let root = unique_dir("rec_depth");
        let mut current = root.clone();
        for level in 1..=9 {
            current = current.join(format!("L{}", level));
            fs::create_dir_all(&current).unwrap();
            fs::write(current.join(format!("P_{:02}.JPG", level)), b"jpg").unwrap();
        }

        let cancel = AtomicBool::new(false);
        let res = scan_folders_with_options(
            root.to_str().unwrap(),
            None,
            "filename",
            true,
            &cancel,
            |_, _, _| {},
        )
        .unwrap();

        assert_eq!(res.total_count, 8, "最多递归 8 层，第 9 层应被忽略");
        assert!(res.groups.iter().any(|g| g.base_name == "P_08"));
        assert!(res.groups.iter().all(|g| g.base_name != "P_09"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn recursive_scan_stops_promptly_when_cancelled() {
        let root = unique_dir("rec_cancel");
        let sub = root.join("Day1").join("CardA");
        fs::create_dir_all(&sub).unwrap();
        fs::write(sub.join("IMG_0001.JPG"), b"jpg").unwrap();

        let cancel = AtomicBool::new(true);
        let err = scan_folders_with_options(
            root.to_str().unwrap(),
            None,
            "filename",
            true,
            &cancel,
            |_, _, _| {},
        )
        .unwrap_err();
        assert_eq!(err, TASK_CANCELLED);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn probe_folder_recursive_counts_nested_photos_and_subdirs() {
        let root = unique_dir("rec_probe");
        let card_a = root.join("Day1").join("CardA");
        let card_b = root.join("Day1").join("CardB");
        fs::create_dir_all(&card_a).unwrap();
        fs::create_dir_all(&card_b).unwrap();
        fs::write(card_a.join("A.JPG"), b"jpg").unwrap();
        fs::write(card_b.join("B.ARW"), b"raw").unwrap();

        let flat = probe_folder_with_options(root.to_str().unwrap(), false).unwrap();
        assert_eq!(flat.mode, FolderMode::Empty);
        assert_eq!(flat.subdir_count, 1);

        let rec = probe_folder_with_options(root.to_str().unwrap(), true).unwrap();
        assert_eq!(rec.mode, FolderMode::Mixed);
        assert_eq!(rec.jpg_count, 1);
        assert_eq!(rec.raw_count, 1);
        assert_eq!(rec.subdir_count, 3);

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn recursive_scan_terminates_safely_on_symlink_loop() {
        let root = unique_dir("rec_symlink_loop");
        let sub = root.join("CardA");
        fs::create_dir_all(&sub).unwrap();
        fs::write(sub.join("IMG_0001.JPG"), b"jpg").unwrap();
        std::os::unix::fs::symlink(&root, sub.join("loop_to_root")).unwrap();

        let cancel = AtomicBool::new(false);
        let res = scan_folders_with_options(
            root.to_str().unwrap(),
            None,
            "filename",
            true,
            &cancel,
            |_, _, _| {},
        )
        .unwrap();

        assert_eq!(res.total_count, 1);
        assert_eq!(res.groups[0].id, "CardA/IMG_0001");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn parallel_scan_matches_sequential_parity_across_modes_and_sorts() {
        let root = unique_dir("par_seq_parity");
        let jpg_root = root.join("JPG");
        let raw_root = root.join("RAW");
        let jpg_sub = jpg_root.join("CardA");
        let raw_sub = raw_root.join("CardA");
        fs::create_dir_all(&jpg_sub).unwrap();
        fs::create_dir_all(&raw_sub).unwrap();

        for i in 0..16 {
            let name = format!("IMG_{:04}", i);
            let j_dir = if i % 2 == 0 { &jpg_root } else { &jpg_sub };
            let r_dir = if i % 2 == 0 { &raw_root } else { &raw_sub };
            let j_path = j_dir.join(format!("{name}.JPG"));
            let r_path = r_dir.join(format!("{name}.ARW"));
            fs::write(&j_path, b"jpg").unwrap();
            if i % 3 != 0 {
                fs::write(&r_path, b"raw").unwrap();
                crate::xmp::write_xmp(&r_path, (i % 5) as u8, "none", None).unwrap();
            } else {
                crate::xmp::write_xmp(&j_path, (i % 5) as u8, "none", None).unwrap();
            }
            if i % 4 == 0 {
                fs::write(j_path.with_extension("acr"), b"ACR\0").unwrap();
            }
        }
        crate::cullstore::upsert(&raw_root, "IMG_0002", "pick").unwrap();
        crate::cullstore::upsert(&jpg_sub, "IMG_0003", "reject").unwrap();

        let cancel = AtomicBool::new(false);
        let default_interop = crate::models::XmpInteropConfig::default();
        for sort_order in ["filename", "rating", "time_filename"] {
            for recursive in [false, true] {
                // Viewer mode (JPG only)
                let par_v = scan_folders_inner(
                    jpg_root.to_str().unwrap(),
                    None,
                    sort_order,
                    recursive,
                    &cancel,
                    |_, _, _| {},
                    true,
                    &default_interop,
                )
                .expect("parallel viewer scan");
                let seq_v = scan_folders_inner(
                    jpg_root.to_str().unwrap(),
                    None,
                    sort_order,
                    recursive,
                    &cancel,
                    |_, _, _| {},
                    false,
                    &default_interop,
                )
                .expect("sequential viewer scan");
                assert_eq!(
                    serde_json::to_value(&par_v).unwrap(),
                    serde_json::to_value(&seq_v).unwrap(),
                    "viewer 模式并行与串行输出必须逐字段一致 (sort={sort_order}, recursive={recursive})"
                );

                // Pairing mode (JPG + RAW)
                let par_p = scan_folders_inner(
                    jpg_root.to_str().unwrap(),
                    Some(raw_root.to_str().unwrap()),
                    sort_order,
                    recursive,
                    &cancel,
                    |_, _, _| {},
                    true,
                    &default_interop,
                )
                .expect("parallel pairing scan");
                let seq_p = scan_folders_inner(
                    jpg_root.to_str().unwrap(),
                    Some(raw_root.to_str().unwrap()),
                    sort_order,
                    recursive,
                    &cancel,
                    |_, _, _| {},
                    false,
                    &default_interop,
                )
                .expect("sequential pairing scan");
                assert_eq!(
                    serde_json::to_value(&par_p).unwrap(),
                    serde_json::to_value(&seq_p).unwrap(),
                    "pairing 模式并行与串行输出必须逐字段一致 (sort={sort_order}, recursive={recursive})"
                );
            }
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn parallel_scan_reports_monotonic_progress_concurrently() {
        let root = unique_dir("par_progress");
        let jpg_dir = root.join("JPG");
        let raw_dir = root.join("RAW");
        fs::create_dir_all(&jpg_dir).unwrap();
        fs::create_dir_all(&raw_dir).unwrap();

        let count = 40usize;
        for i in 0..count {
            fs::write(jpg_dir.join(format!("P_{:03}.JPG", i)), b"jpg").unwrap();
            fs::write(raw_dir.join(format!("P_{:03}.ARW", i)), b"raw").unwrap();
        }

        let cancel = AtomicBool::new(false);
        for raw_opt in [None, Some(raw_dir.to_str().unwrap())] {
            let mut events: Vec<(String, usize, usize)> = Vec::new();
            let res = scan_folders_with_options(
                jpg_dir.to_str().unwrap(),
                raw_opt,
                "filename",
                false,
                &cancel,
                |phase, processed, total| {
                    events.push((phase.to_string(), processed, total));
                },
            )
            .expect("scan should succeed");

            assert_eq!(res.total_count, count);
            let read_counts: Vec<usize> = events
                .iter()
                .filter(|(p, _, _)| p == "read")
                .map(|(_, processed, total)| {
                    assert_eq!(*total, count);
                    *processed
                })
                .collect();
            let expected: Vec<usize> = (0..=count).collect();
            assert_eq!(
                read_counts, expected,
                "并行进度回调必须严格单调递增 0..={count}"
            );
            assert_eq!(
                events.last(),
                Some(&("sort".to_string(), count, count)),
                "收尾阶段必须是 sort"
            );
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn parallel_scan_cancels_mid_read_phase() {
        let root = unique_dir("par_mid_cancel");
        let jpg_dir = root.join("JPG");
        let raw_dir = root.join("RAW");
        fs::create_dir_all(&jpg_dir).unwrap();
        fs::create_dir_all(&raw_dir).unwrap();

        let count = 64usize;
        for i in 0..count {
            fs::write(jpg_dir.join(format!("C_{:03}.JPG", i)), b"jpg").unwrap();
            fs::write(raw_dir.join(format!("C_{:03}.ARW", i)), b"raw").unwrap();
        }

        for raw_opt in [None, Some(raw_dir.to_str().unwrap())] {
            let cancel = AtomicBool::new(false);
            let err = scan_folders_with_options(
                jpg_dir.to_str().unwrap(),
                raw_opt,
                "filename",
                false,
                &cancel,
                |phase, processed, _| {
                    if phase == "read" && processed >= 1 {
                        cancel.store(true, Ordering::Relaxed);
                    }
                },
            )
            .expect_err("读取阶段中途取消必须返回 Err(TASK_CANCELLED)");
            assert_eq!(err, TASK_CANCELLED);
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn probe_folder_hidden_and_symlink_subdirs_flat_vs_recursive() {
        let root = unique_dir("probe_hidden_symlink");
        let target_external = unique_dir("probe_symlink_target");
        let normal_sub = root.join("day1");
        let hidden_sub = root.join(".hidden");
        fs::create_dir_all(&normal_sub).unwrap();
        fs::create_dir_all(&hidden_sub).unwrap();

        fs::write(root.join("root.jpg"), b"jpg").unwrap();
        fs::write(normal_sub.join("nested.arw"), b"raw").unwrap();
        fs::write(hidden_sub.join("secret.jpg"), b"jpg").unwrap();
        fs::write(target_external.join("linked.arw"), b"raw").unwrap();

        let link_path = root.join("linked_dir");
        #[cfg(unix)]
        let symlink_created = std::os::unix::fs::symlink(&target_external, &link_path).is_ok();
        #[cfg(windows)]
        let symlink_created =
            std::os::windows::fs::symlink_dir(&target_external, &link_path).is_ok();

        let flat = probe_folder_with_options(root.to_str().unwrap(), false).unwrap();
        // Flat mode counts immediate non-symlink directories (including hidden) via entry.file_type().is_dir().
        assert_eq!(flat.jpg_count, 1);
        assert_eq!(flat.raw_count, 0);
        assert_eq!(flat.subdir_count, 2);

        let rec = probe_folder_with_options(root.to_str().unwrap(), true).unwrap();
        // Recursive mode skips `.hidden`, follows valid symlinks, and counts nested photos.
        assert_eq!(rec.jpg_count, 1);
        if symlink_created {
            assert_eq!(rec.raw_count, 2);
            assert_eq!(rec.subdir_count, 2);
        } else {
            assert_eq!(rec.raw_count, 1);
            assert_eq!(rec.subdir_count, 1);
        }

        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&target_external);
    }

    /// 回归锁：`assemble_group` 必须纯粹从预构建的 `SidecarIndex` 解析 `has_xmp` /
    /// `has_acr` / `retouched`，不触碰磁盘。
    #[test]
    fn assemble_group_resolves_sidecars_from_prebuilt_index_without_disk_probes() {
        let non_existent_dir = "/tmp/gallery_nonexistent_sidecar_index_test_99999";
        let mk_file = |name: &str, ext: &str| PhotoFileInfo {
            name: name.to_string(),
            extension: ext.to_string(),
            path: format!("{non_existent_dir}/{name}"),
            size: 100,
            mtime: 1000,
        };

        let store_cache = DirStoreCache::default();
        let empty_edited = HashMap::new();
        let mut sidecars = SidecarIndex::default();

        // 1. Viewer mode: jpg.xmp only
        let v_xmp = mk_file("V_XMP.JPG", "jpg");
        sidecars.insert_xmp_path(
            Path::new(&format!("{non_existent_dir}/V_XMP.xmp")),
            Some(100),
        );
        let g = assemble_group(
            "v_xmp",
            "",
            Some(v_xmp),
            None,
            true,
            &store_cache,
            &empty_edited,
            &empty_edited,
            &sidecars,
        )
        .unwrap();
        assert!(g.has_xmp);
        assert!(!g.has_acr);
        assert!(!g.retouched);

        // 2. Viewer mode: jpg.acr only
        let v_acr = mk_file("V_ACR.JPG", "jpg");
        sidecars.insert_acr_path(Path::new(&format!("{non_existent_dir}/V_ACR.acr")));
        let g = assemble_group(
            "v_acr",
            "",
            Some(v_acr),
            None,
            true,
            &store_cache,
            &empty_edited,
            &empty_edited,
            &sidecars,
        )
        .unwrap();
        assert!(g.has_xmp);
        assert!(g.has_acr);
        assert!(g.retouched);

        // 3. Pairing mode: raw.acr only (has_xmp=false, has_acr=false, retouched=true)
        let p_raw_acr_jpg = mk_file("P_RAW_ACR.JPG", "jpg");
        let p_raw_acr_raw = mk_file("P_RAW_ACR.ARW", "arw");
        sidecars.insert_acr_path(Path::new(&format!("{non_existent_dir}/P_RAW_ACR.acr")));
        // Use separate subdirs so raw.acr does not share path with jpg.acr
        let raw_sub = format!("{non_existent_dir}/raw");
        let jpg_sub = format!("{non_existent_dir}/jpg");
        let mut sep_sidecars = SidecarIndex::default();
        sep_sidecars.insert_acr_path(Path::new(&format!("{raw_sub}/P_RAW_ACR.acr")));
        let g = assemble_group(
            "p_raw_acr",
            "",
            Some(PhotoFileInfo {
                path: format!("{jpg_sub}/P_RAW_ACR.JPG"),
                ..p_raw_acr_jpg
            }),
            Some(PhotoFileInfo {
                path: format!("{raw_sub}/P_RAW_ACR.ARW"),
                ..p_raw_acr_raw
            }),
            false,
            &store_cache,
            &empty_edited,
            &empty_edited,
            &sep_sidecars,
        )
        .unwrap();
        assert!(!g.has_xmp, "RAW 旁误放的 .acr 不得点亮 has_xmp");
        assert!(!g.has_acr, "RAW 旁误放的 .acr 不得计入 has_acr");
        assert!(g.retouched, "RAW 旁 .acr 仍计入 retouched 证据");

        // 4. Pairing mode: jpg.acr only (has_xmp=true, has_acr=true, retouched=true)
        let mut jpg_acr_sidecars = SidecarIndex::default();
        jpg_acr_sidecars.insert_acr_path(Path::new(&format!("{jpg_sub}/P_JPG_ACR.acr")));
        let g = assemble_group(
            "p_jpg_acr",
            "",
            Some(PhotoFileInfo {
                name: "P_JPG_ACR.JPG".to_string(),
                extension: "jpg".to_string(),
                path: format!("{jpg_sub}/P_JPG_ACR.JPG"),
                size: 100,
                mtime: 1000,
            }),
            Some(PhotoFileInfo {
                name: "P_JPG_ACR.ARW".to_string(),
                extension: "arw".to_string(),
                path: format!("{raw_sub}/P_JPG_ACR.ARW"),
                size: 200,
                mtime: 1000,
            }),
            false,
            &store_cache,
            &empty_edited,
            &empty_edited,
            &jpg_acr_sidecars,
        )
        .unwrap();
        assert!(g.has_xmp);
        assert!(g.has_acr);
        assert!(g.retouched);

        // 5. Pairing mode: no sidecars at all
        let empty_sidecars = SidecarIndex::default();
        let g = assemble_group(
            "p_none",
            "",
            Some(mk_file("P_NONE.JPG", "jpg")),
            Some(mk_file("P_NONE.ARW", "arw")),
            false,
            &store_cache,
            &empty_edited,
            &empty_edited,
            &empty_sidecars,
        )
        .unwrap();
        assert!(!g.has_xmp);
        assert!(!g.has_acr);
        assert!(!g.retouched);
    }

    /// 验证预构建旁车索引在配对模式下的全部域规则以及独立 JPG/RAW 目录递归子目录场景：
    /// - `.xmp` 在 RAW 侧（优先读取）
    /// - `.xmp` 在 JPG 侧兜底
    /// - `.acr` 仅在 RAW 侧（`has_xmp == false`, `has_acr == false`, `retouched == true`）
    /// - `.acr` 仅在 JPG 侧（`has_xmp == true`, `has_acr == true`, `retouched == true`）
    #[test]
    fn sidecar_index_preserves_paired_rules_in_separate_recursive_dirs() {
        let root = unique_dir("sidecar_sep_recursive");
        let jpg_root = root.join("JPG");
        let raw_root = root.join("RAW");
        let jpg_sub = jpg_root.join("Day1").join("Morning");
        let raw_sub = raw_root.join("Day1").join("Morning");
        fs::create_dir_all(&jpg_sub).unwrap();
        fs::create_dir_all(&raw_sub).unwrap();

        // 1) raw.xmp 优先（JPG 侧放不同星级确认不会被覆盖）
        fs::write(jpg_sub.join("A01.JPG"), b"jpg").unwrap();
        fs::write(raw_sub.join("A01.ARW"), b"raw").unwrap();
        crate::xmp::write_xmp(&raw_sub.join("A01.ARW"), 5, "none", Some("Red")).unwrap();
        crate::xmp::write_xmp(&jpg_sub.join("A01.JPG"), 1, "none", Some("Blue")).unwrap();

        // 2) jpg.xmp 兜底
        fs::write(jpg_sub.join("A02.JPG"), b"jpg").unwrap();
        fs::write(raw_sub.join("A02.ARW"), b"raw").unwrap();
        crate::xmp::write_xmp(&jpg_sub.join("A02.JPG"), 4, "none", Some("Yellow")).unwrap();

        // 3) raw.acr 仅在 RAW 侧
        fs::write(jpg_sub.join("A03.JPG"), b"jpg").unwrap();
        fs::write(raw_sub.join("A03.ARW"), b"raw").unwrap();
        fs::write(raw_sub.join("A03.acr"), b"acr").unwrap();

        // 4) jpg.acr 仅在 JPG 侧
        fs::write(jpg_sub.join("A04.JPG"), b"jpg").unwrap();
        fs::write(raw_sub.join("A04.ARW"), b"raw").unwrap();
        fs::write(jpg_sub.join("A04.acr"), b"acr").unwrap();

        // 5) 根目录无旁车配对
        fs::write(jpg_root.join("A05.JPG"), b"jpg").unwrap();
        fs::write(raw_root.join("A05.ARW"), b"raw").unwrap();

        let res = scan_folders_with_options(
            jpg_root.to_str().unwrap(),
            Some(raw_root.to_str().unwrap()),
            "filename",
            true,
            &AtomicBool::new(false),
            |_, _, _| {},
        )
        .unwrap();

        assert_eq!(res.total_count, 5);
        let by_name: HashMap<&str, &PhotoGroupInfo> = res
            .groups
            .iter()
            .map(|g| (g.base_name.as_str(), g))
            .collect();

        let a01 = by_name["A01"];
        assert!(a01.has_xmp);
        assert!(!a01.has_acr);
        assert!(!a01.retouched);
        assert_eq!(a01.rating, 5, "RAW .xmp 应优先于 JPG .xmp");
        assert_eq!(a01.label, "Red");
        assert_eq!(a01.relative_dir.as_deref(), Some("Day1/Morning"));

        let a02 = by_name["A02"];
        assert!(a02.has_xmp);
        assert!(!a02.has_acr);
        assert!(!a02.retouched);
        assert_eq!(a02.rating, 4, "RAW 无 .xmp 时应回退读取 JPG .xmp");
        assert_eq!(a02.label, "Yellow");

        let a03 = by_name["A03"];
        assert!(!a03.has_xmp, "RAW 侧 .acr 不得点亮 has_xmp");
        assert!(!a03.has_acr, "RAW 侧 .acr 不得计入 has_acr");
        assert!(a03.retouched, "RAW 侧 .acr 应点亮 retouched");

        let a04 = by_name["A04"];
        assert!(a04.has_xmp, "JPG 侧 .acr 应点亮 has_xmp");
        assert!(a04.has_acr, "JPG 侧 .acr 应点亮 has_acr");
        assert!(a04.retouched, "JPG 侧 .acr 应点亮 retouched");

        let a05 = by_name["A05"];
        assert!(!a05.has_xmp);
        assert!(!a05.has_acr);
        assert!(!a05.retouched);

        let _ = fs::remove_dir_all(&root);
    }

    /// 性能基准（手工/对比用）：在 5,000 组配对 RAW+JPG（0% 与 20% sidecar）上
    /// 测量 `scan_folders_with_options` + `xmprefresh::build_cursors` 端到端耗时。
    #[test]
    #[ignore]
    fn benchmark_paired_scan_and_build_cursors() {
        use std::time::Instant;

        const PAIRS: usize = 5_000;
        const RUNS: usize = 3;

        for sidecar_pct in [0usize, 20usize] {
            let dir = unique_dir(&format!("bench_sidecar_{sidecar_pct}pct"));
            let sidecar_every = 100usize.checked_div(sidecar_pct);
            let mut expected_cursors = 0usize;
            for i in 0..PAIRS {
                let stem = format!("IMG_{i:05}");
                fs::write(dir.join(format!("{stem}.JPG")), b"jpg").unwrap();
                fs::write(dir.join(format!("{stem}.ARW")), b"raw").unwrap();
                if sidecar_every.is_some_and(|step| i % step == 0) {
                    crate::xmp::write_xmp(&dir.join(format!("{stem}.ARW")), 3, "none", None)
                        .unwrap();
                    expected_cursors += 1;
                }
            }

            let cancel = AtomicBool::new(false);
            let mut scan_ms_runs = Vec::with_capacity(RUNS);
            let mut cursor_ms_runs = Vec::with_capacity(RUNS);
            let mut total_ms_runs = Vec::with_capacity(RUNS);

            for _ in 0..RUNS {
                let t0 = Instant::now();
                let res = scan_folders_with_options(
                    dir.to_str().unwrap(),
                    None,
                    "filename",
                    false,
                    &cancel,
                    |_, _, _| {},
                )
                .unwrap();
                let t1 = Instant::now();
                let cursors = crate::xmprefresh::build_cursors(&res.groups);
                let t2 = Instant::now();

                assert_eq!(res.total_count, PAIRS);
                assert_eq!(cursors.len(), expected_cursors);

                scan_ms_runs.push(t1.duration_since(t0).as_secs_f64() * 1000.0);
                cursor_ms_runs.push(t2.duration_since(t1).as_secs_f64() * 1000.0);
                total_ms_runs.push(t2.duration_since(t0).as_secs_f64() * 1000.0);
            }

            scan_ms_runs.sort_by(f64::total_cmp);
            cursor_ms_runs.sort_by(f64::total_cmp);
            total_ms_runs.sort_by(f64::total_cmp);
            println!(
                "[bench {PAIRS} pairs, {sidecar_pct}% sidecars] median: scan={:.2}ms, build_cursors={:.2}ms, total={:.2}ms (all total={:?})",
                scan_ms_runs[RUNS / 2],
                cursor_ms_runs[RUNS / 2],
                total_ms_runs[RUNS / 2],
                total_ms_runs
                    .iter()
                    .map(|v| format!("{v:.2}ms"))
                    .collect::<Vec<_>>(),
            );

            let _ = fs::remove_dir_all(&dir);
        }
    }
}
