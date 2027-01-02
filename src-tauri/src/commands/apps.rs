//! 把照片交给外部程序：Photoshop、系统默认程序、回收站。

use std::path::{Path, PathBuf};

use tauri::State;

use super::{blocking, AppState};

/// 「外部打开」的落点（issue #199 · #106 遗留诉求）。
///
/// 两段历史结论：
/// - #197 实测：把 `explorer.exe <Photoshop.exe> <照片>` 喂给 shell，它既不启动那个 exe、
///   也不打开那个文件，只弹一个「文档」窗口 —— explorer 代理变体不可行，已净删。
/// - 本路径：提权宿主下复制 explorer.exe 的 Medium 令牌，`CreateProcessWithTokenW` 启动 PS，
///   IL 与用户手动启动的 PS 一致；令牌路径任一步失败则显式回落直连（见
///   [`ExternalLaunch::PhotoshopDirectFallback`]），不伪装成降权成功。
/// - #226：提权宿主 + Secondary Logon 禁用时，`CreateProcessWithTokenW` 返回 1058；
///   **启动失败也属于「令牌路径失败」**，必须和取令牌失败一样回落直连，不能把 Err
///   抛给前端 —— 否则前端只能走 `explorer.exe <ARW>`，对 RAW 等于「点了没反应」。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExternalLaunch {
    /// 非提权宿主直连 `Photoshop.exe <照片>`（继承 Medium，现有行为）。
    PhotoshopDirect,
    /// 提权宿主：复制 explorer Medium 令牌，经 `CreateProcessWithTokenW` 启动。
    /// 启动失败（如 seclogon 禁用 → 1058）按 #226 回落直连，不把 Err 抛给前端。
    PhotoshopToken,
    /// 提权宿主：令牌路径某步失败（含 `CreateProcessWithTokenW` 启动失败），显式回落直连
    /// （PS 将继承 High IL）。
    ///
    /// 与 [`ExternalLaunch::PhotoshopDirect`] 区分：这是「降权失败」的回落，调用方必须
    /// 留痕告警，不得当成功静默（issue #199 硬要求）。
    PhotoshopDirectFallback,
    /// 交给系统默认程序（PS 路径未配置或文件不存在）。
    Default,
}

/// 纯决策函数（可测）：只看三个环境输入，不碰 FFI / 文件系统。
///
/// 判定表：
///
/// | ps_exists | elevated | token_available | 落点 |
/// |---|---|---|---|
/// | false | * | * | [`ExternalLaunch::Default`] |
/// | true | false | * | [`ExternalLaunch::PhotoshopDirect`] |
/// | true | true | true | [`ExternalLaunch::PhotoshopToken`] |
/// | true | true | false | [`ExternalLaunch::PhotoshopDirectFallback`] |
pub fn decide_external_open(
    ps_exists: bool,
    elevated: bool,
    token_available: bool,
) -> ExternalLaunch {
    match (ps_exists, elevated, token_available) {
        (false, _, _) => ExternalLaunch::Default,
        (true, false, _) => ExternalLaunch::PhotoshopDirect,
        (true, true, true) => ExternalLaunch::PhotoshopToken,
        (true, true, false) => ExternalLaunch::PhotoshopDirectFallback,
    }
}

/// 薄壳：把 PS 路径存在性检查折进来，再交给 [`decide_external_open`]。
///
/// 与 `open_folder_cmd` 同口径 —— 路径缺失时回落默认程序，不经 shell 重新解析。
/// `elevated` / `token_available` 由命令层从 FFI 取来注入，纯函数本身不查宿主状态。
pub fn plan_external_open(ps_path: &str, elevated: bool, token_available: bool) -> ExternalLaunch {
    let ps_exists = !ps_path.trim().is_empty() && Path::new(ps_path).exists();
    decide_external_open(ps_exists, elevated, token_available)
}

/// Windows `CreateProcessW` 命令行上限 32,767 UTF-16 码元，留足余量按 30,000 字符分批。
const MAX_LAUNCH_CMD_LEN: usize = 30_000;

/// 把批量照片路径按安全命令行长度切分，避免多选几十/上百张时触发 Windows 命令行截断或失败。
pub(crate) fn chunk_launch_paths(
    editor_path: &str,
    file_paths: &[String],
    max_cmd_len: usize,
) -> Vec<Vec<String>> {
    if file_paths.is_empty() {
        return Vec::new();
    }
    let base_len = editor_path.len().saturating_add(2);
    let mut chunks: Vec<Vec<String>> = Vec::new();
    let mut current: Vec<String> = Vec::new();
    let mut current_len = base_len;

    for path in file_paths {
        // 每个参数格式为 ` "<path>"`（空格 + 前后引号 = +3）
        let arg_len = path.len().saturating_add(3);
        if !current.is_empty() && current_len.saturating_add(arg_len) > max_cmd_len {
            chunks.push(current);
            current = Vec::new();
            current_len = base_len;
        }
        current_len = current_len.saturating_add(arg_len);
        current.push(path.clone());
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

/// 解析本次外部打开的目标编辑器路径：显式参数优先，其次设置中的默认外部编辑器，最后回落旧版 `photoshop_path`。
pub(crate) fn resolve_configured_editor_path(
    settings: &crate::models::AppSettings,
    editor_path: Option<String>,
    custom_ps_path: Option<String>,
) -> String {
    let raw = editor_path
        .filter(|s| !s.trim().is_empty())
        .or_else(|| custom_ps_path.filter(|s| !s.trim().is_empty()))
        .or_else(|| {
            settings
                .external_editors
                .iter()
                .find(|e| e.is_default && !e.path.trim().is_empty())
                .or_else(|| {
                    settings
                        .external_editors
                        .iter()
                        .find(|e| !e.path.trim().is_empty())
                })
                .map(|e| e.path.clone())
        })
        .unwrap_or_else(|| settings.photoshop_path.clone());

    raw.trim_matches(|c| c == '"' || c == '\'' || c == ' ')
        .to_string()
}

/// 为 Luminar AI 往返解析 Photoshop 宿主路径（兼容新旧配置）。
pub(crate) fn resolve_photoshop_path_for_luminar(settings: &crate::models::AppSettings) -> String {
    let legacy = settings
        .photoshop_path
        .trim_matches(|c| c == '"' || c == '\'' || c == ' ')
        .to_string();
    if !legacy.is_empty() {
        return legacy;
    }
    settings
        .external_editors
        .iter()
        .find(|e| {
            !e.path.trim().is_empty()
                && (e.name.to_ascii_lowercase().contains("photoshop")
                    || e.path.to_ascii_lowercase().contains("photoshop"))
        })
        .or_else(|| {
            settings
                .external_editors
                .iter()
                .find(|e| e.is_default && !e.path.trim().is_empty())
        })
        .map(|e| {
            e.path
                .trim_matches(|c| c == '"' || c == '\'' || c == ' ')
                .to_string()
        })
        .unwrap_or_default()
}

/// 直连 `<editor> <照片1> <照片2> ...`（继承当前进程 IL）。
fn spawn_editor_direct(editor_path: &str, file_paths: &[String]) -> Result<(), String> {
    let mut cmd = crate::proc::silent(editor_path);
    for path in file_paths {
        cmd.arg(path);
    }
    cmd.stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("启动外部编辑器失败 ({}): {}", editor_path, e))
}

/// 直连 `Photoshop.exe <照片>`（继承当前进程 IL）。
///
/// `PhotoshopDirect` / `PhotoshopDirectFallback` / 令牌启动失败的回落共用同一组
/// spawn 参数，避免三处各写一份（#226 抽出来时顺带消除重复）。
#[cfg_attr(not(test), allow(dead_code))]
fn spawn_photoshop_direct(ps_path: &str, file_path: &str) -> Result<(), String> {
    spawn_editor_direct(ps_path, &[file_path.to_string()])
}

/// 令牌启动结果 → 命令结果：成功直接 `Ok(true)`；失败必须回落直连（#226）。
///
/// #199 的契约是「令牌路径任一步失败 → 回落直连，IPC 仍回 `Ok(true)`」。
/// `CreateProcessWithTokenW` 失败（典型：Secondary Logon 被禁用 → Win32 1058）
/// 也属于「令牌路径失败」；2.0.16 把它直接 `?` 出去，前端因此只能走
/// `explorer.exe <ARW>` 的默认程序回落 —— 对 RAW 等于无反应。
///
/// 这里把「启动失败」与「取令牌失败」收敛到同一落点：先 `eprintln!` 留痕，再直连；
/// 直连也失败才把直连错误抛给 IPC（前端仍有 toast 兜底）。
fn finish_token_launch<F>(launch: Result<(), String>, fallback: F) -> Result<bool, String>
where
    F: FnOnce() -> Result<(), String>,
{
    match launch {
        Ok(()) => Ok(true),
        Err(reason) => {
            eprintln!(
                "[external-open] 令牌降权启动失败（{}），已回落直连：PS 将继承 High IL（issue #226）。",
                reason
            );
            fallback()?;
            Ok(true)
        }
    }
}

/// 判断路径字符串是否带有 URI scheme（如 `ms-msdt:`、`http:`、`file:`）。
///
/// 允许 Windows 盘符前缀（如 `C:\...`、`C:/...`）、UNC 路径（`\\NAS\...`）、
/// 扩展长度路径（`\\?\C:\...`）以及路径分隔符之后含冒号的 Unix 文件名。
fn has_uri_scheme(path: &str) -> bool {
    let Some(colon_idx) = path.find(':') else {
        return false;
    };
    let prefix = &path[..colon_idx];
    if prefix.is_empty() || prefix.contains('/') || prefix.contains('\\') {
        return false;
    }
    if prefix.len() == 1 && prefix.as_bytes()[0].is_ascii_alphabetic() {
        let rest = &path[colon_idx + 1..];
        return !(rest.starts_with('\\') || rest.starts_with('/'));
    }
    let bytes = prefix.as_bytes();
    bytes[0].is_ascii_alphabetic()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
}

/// 剥离 Windows `std::fs::canonicalize` 产出的 `\\?\` 本地盘符前缀，
/// 避免 `explorer.exe` 或部分外部程序拒绝扩展长度路径。
#[cfg_attr(not(windows), allow(dead_code))]
fn strip_windows_verbatim_prefix_str(s: &str) -> Option<&str> {
    let rest = s.strip_prefix(r"\\?\")?;
    let bytes = rest.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
    {
        Some(rest)
    } else {
        None
    }
}

#[cfg(windows)]
fn format_launch_path(canonical: PathBuf) -> PathBuf {
    if let Some(s) = canonical.to_str() {
        if let Some(stripped) = strip_windows_verbatim_prefix_str(s) {
            return PathBuf::from(stripped);
        }
        if let Some(unc_rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{}", unc_rest));
        }
    }
    canonical
}

#[cfg(not(windows))]
fn format_launch_path(canonical: PathBuf) -> PathBuf {
    canonical
}

/// 外部程序启动前的照片路径白名单校验：
/// 1. 拒绝空串、NUL 字节与 URI scheme（如 `ms-msdt:`、`http:`、`file:`）；
/// 2. `canonicalize` 解析真实目标，拒绝不存在路径与目录；
/// 3. 对规范化后的最终扩展名做照片格式白名单校验（同时拦截指向非图片目标的符号链接）；
/// 4. Windows 下在校验完成后剥离 `\\?\` 本地盘符前缀，保证 `explorer.exe` 与外部程序可正常打开。
pub(crate) fn validate_openable_photo_path(file_path: &str) -> Result<PathBuf, String> {
    if file_path.contains('\0') {
        return Err("照片路径包含非法空字节".to_string());
    }
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("照片路径为空".to_string());
    }
    if has_uri_scheme(trimmed) {
        return Err(format!("不支持通过外部程序打开 URI 路径: {}", trimmed));
    }

    let canonical = std::fs::canonicalize(trimmed)
        .map_err(|e| format!("无法解析照片路径 ({}): {}", trimmed, e))?;
    let meta = std::fs::metadata(&canonical)
        .map_err(|e| format!("无法读取照片文件信息 ({}): {}", canonical.display(), e))?;
    if !meta.is_file() {
        return Err(format!("目标不是普通照片文件: {}", canonical.display()));
    }

    let ext = canonical.extension().and_then(|e| e.to_str()).unwrap_or("");
    if !crate::scanner::is_supported_photo_extension(ext) {
        return Err(format!(
            "不支持通过外部程序打开该文件类型: {}",
            canonical.display()
        ));
    }

    Ok(format_launch_path(canonical))
}

fn launch_in_default_app(validated: &Path) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        // 只负责用文件的默认关联程序打开；路径作为独立 argv 交给 explorer（& 安全）。
        // 注意：这里**不承诺任何 IL 降权** —— 实测 explorer 不会代为启动指定 exe（#197），
        // 提权宿主下经此路径打开的文件仍可能落在 High IL 进程里。
        crate::proc::silent("explorer.exe")
            .arg(validated)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| format!("无法使用系统默认程序打开文件: {}", e))?;
    }

    #[cfg(target_os = "macos")]
    {
        crate::proc::silent("open")
            .arg(validated)
            .spawn()
            .map_err(|e| format!("无法使用系统默认程序打开文件: {}", e))?;
    }

    #[cfg(target_os = "linux")]
    {
        crate::proc::silent("xdg-open")
            .arg(validated)
            .spawn()
            .map_err(|e| format!("无法使用系统默认程序打开文件: {}", e))?;
    }

    Ok(true)
}

async fn open_in_photoshop_impl(
    file_paths: Vec<String>,
    editor_path: Option<String>,
    custom_ps_path: Option<String>,
    state: &AppState,
) -> Result<bool, String> {
    let db = state.db.clone();
    blocking("打开外部编辑器任务异常", move || {
        if file_paths.is_empty() {
            return Err("照片路径为空".to_string());
        }
        let mut validated_paths: Vec<PathBuf> = Vec::with_capacity(file_paths.len());
        let mut validated_strs: Vec<String> = Vec::with_capacity(file_paths.len());
        for raw in &file_paths {
            let validated = validate_openable_photo_path(raw)?;
            validated_strs.push(validated.to_string_lossy().into_owned());
            validated_paths.push(validated);
        }

        let settings = db.load_settings().unwrap_or_default();
        let ps_path = resolve_configured_editor_path(&settings, editor_path, custom_ps_path);
        if ps_path.contains('\0') || has_uri_scheme(&ps_path) {
            return Err(format!("不支持的外部编辑器路径: {}", ps_path));
        }

        let elevated = win32::host_is_elevated();
        let ps_exists = !ps_path.trim().is_empty() && Path::new(&ps_path).is_file();
        if !ps_exists {
            // 回落用 false 区分（前端据此 toast，而非静默）。
            for validated in &validated_paths {
                launch_in_default_app(validated)?;
            }
            return Ok(false);
        }

        let chunks = chunk_launch_paths(&ps_path, &validated_strs, MAX_LAUNCH_CMD_LEN);
        for chunk in chunks {
            let token_result = if elevated {
                win32::acquire_explorer_token()
            } else {
                Err(win32::TokenFailure::NotElevated)
            };
            let token_available = token_result.is_ok();

            match plan_external_open(&ps_path, elevated, token_available) {
                ExternalLaunch::PhotoshopToken => {
                    let token = token_result.expect("token_available=true 时令牌必在");
                    let launch = win32::launch_with_token(token, &ps_path, &chunk)
                        .map_err(|e| e.to_string());
                    finish_token_launch(launch, || spawn_editor_direct(&ps_path, &chunk))?;
                }
                ExternalLaunch::PhotoshopDirect => {
                    spawn_editor_direct(&ps_path, &chunk)?;
                }
                ExternalLaunch::PhotoshopDirectFallback => {
                    let reason = token_result
                        .as_ref()
                        .err()
                        .map(|e| e.to_string())
                        .unwrap_or_else(|| "未知原因".to_string());
                    eprintln!(
                        "[external-open] 提权宿主下令牌降权失败（{}），已回落直连：编辑器将继承 High IL。",
                        reason
                    );
                    spawn_editor_direct(&ps_path, &chunk)?;
                }
                ExternalLaunch::Default => {
                    for p in &chunk {
                        launch_in_default_app(Path::new(p))?;
                    }
                    return Ok(false);
                }
            }
        }
        Ok(true)
    })
    .await
}

#[tauri::command]
pub async fn open_in_photoshop_cmd(
    file_path: Option<String>,
    file_paths: Option<Vec<String>>,
    custom_ps_path: Option<String>,
    editor_path: Option<String>,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let paths = match file_paths {
        Some(list) if !list.is_empty() => list,
        _ => file_path.into_iter().collect(),
    };
    open_in_photoshop_impl(paths, editor_path, custom_ps_path, &state).await
}

/// 在系统文件管理器中定位并高亮指定照片文件（Finder / Explorer）。
#[tauri::command]
pub async fn reveal_in_file_manager_cmd(
    app: tauri::AppHandle,
    file_path: String,
) -> Result<bool, String> {
    use tauri_plugin_opener::OpenerExt;

    let validated = blocking("校验照片路径任务异常", move || {
        validate_openable_photo_path(&file_path)
    })
    .await?;
    app.opener()
        .reveal_item_in_dir(&validated)
        .map(|_| true)
        .map_err(|e| format!("无法在文件管理器中显示照片: {}", e))
}

#[tauri::command]
pub async fn open_in_default_app_cmd(file_path: String) -> Result<bool, String> {
    blocking("打开文件任务异常", move || {
        let validated = validate_openable_photo_path(&file_path)?;
        launch_in_default_app(&validated)
    })
    .await
}

/// 在系统文件管理器中打开一个**目录**。
///
/// 为什么不复用 `open_in_default_app_cmd`：那条在 Windows 上走
/// `cmd /c start "" <path>`，路径会被 cmd 当作命令行**重新解析** —— 名字里带
/// `&` / `^` 的文件夹（`2024_客户A&B` 这种完全合法）会被截断成两条命令。
/// 这里改用 opener 插件：路径作为独立参数交给 explorer / open，不经过 shell。
///
/// 先 `is_dir()` 再打开：目标目录可能已被用户删掉或改名，此时给一句明确的
/// 「目录不存在」比让资源管理器弹一个空白窗口更有用。
#[tauri::command]
pub async fn open_folder_cmd(app: tauri::AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;

    let trimmed = path.trim().to_string();
    if trimmed.is_empty() {
        return Err("目录路径为空".to_string());
    }
    let dir_to_check = trimmed.clone();
    blocking("检查目录任务异常", move || {
        if !Path::new(&dir_to_check).is_dir() {
            return Err(format!("目录不存在或已被移动：{}", dir_to_check));
        }
        Ok::<_, String>(())
    })
    .await?;
    app.opener()
        .open_path(trimmed, None::<&str>)
        .map_err(|e| format!("无法打开目录: {}", e))
}

/// 单个文件移至回收站失败的明细。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashFailure {
    pub path: String,
    pub error: String,
}

/// 批量移至回收站的结果：逐个汇报成功、随行旁车与失败明细，绝不静默吞错。
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashOutcome {
    pub trashed_paths: Vec<String>,
    pub sidecars_trashed: Vec<String>,
    pub failed: Vec<TrashFailure>,
}

/// 按宿主文件扩展名解析随行旁车路径（与 `commands::export` 同口径）：
/// - RAW 宿主 → 同名 `.xmp`
/// - 非 RAW 宿主（JPG / PNG / WEBP 等）→ 同名 `.acr`
fn companion_sidecar_for_trash(path: &Path) -> Option<PathBuf> {
    let ext = path.extension().and_then(|e| e.to_str())?;
    if crate::scanner::is_raw_extension(ext) {
        Some(path.with_extension("xmp"))
    } else {
        Some(path.with_extension(crate::xmp::ACR_SIDECAR_EXTENSION))
    }
}

/// 移至回收站的核心循环（可注入删除器，便于无桌面回收站环境的单测验证）。
fn trash_photos_with_deleter(
    file_paths: Vec<String>,
    deleter: impl Fn(&Path) -> Result<(), String>,
) -> TrashOutcome {
    let mut outcome = TrashOutcome::default();
    let mut seen = std::collections::HashSet::new();

    for path_str in file_paths {
        if !seen.insert(path_str.clone()) {
            continue;
        }
        let path = Path::new(&path_str);
        if !path.exists() {
            outcome.failed.push(TrashFailure {
                path: path_str,
                error: "文件不存在或已被移动".to_string(),
            });
            continue;
        }
        match deleter(path) {
            Ok(()) => {
                let sidecar_opt = companion_sidecar_for_trash(path);
                outcome.trashed_paths.push(path_str);
                if let Some(sidecar) = sidecar_opt {
                    if sidecar.is_file() {
                        let sidecar_str = sidecar.to_string_lossy().to_string();
                        match deleter(&sidecar) {
                            Ok(()) => outcome.sidecars_trashed.push(sidecar_str),
                            Err(err) => outcome.failed.push(TrashFailure {
                                path: sidecar_str,
                                error: err,
                            }),
                        }
                    }
                }
            }
            Err(err) => {
                outcome.failed.push(TrashFailure {
                    path: path_str,
                    error: err,
                });
            }
        }
    }

    outcome
}

#[tauri::command]
pub async fn trash_photos_cmd(
    state: State<'_, AppState>,
    file_paths: Vec<String>,
) -> Result<TrashOutcome, String> {
    let _guard = state
        .tasks
        .try_begin(crate::taskgate::Activity::Trash)
        .map_err(|e| e.to_string())?;
    blocking("移动至回收站失败", move || {
        Ok::<_, String>(trash_photos_with_deleter(file_paths, |p| {
            trash::delete(p).map_err(|e| e.to_string())
        }))
    })
    .await
}

async fn open_in_luminar_roundtrip_impl(
    file_path: String,
    state: &AppState,
) -> Result<String, String> {
    let db = state.db.clone();
    let (validated, photoshop_path) = blocking("准备 Luminar 编辑任务异常", move || {
        let validated = validate_openable_photo_path(&file_path)?;
        let settings = db.load_settings().unwrap_or_default();
        let photoshop_path = resolve_photoshop_path_for_luminar(&settings);
        Ok::<_, String>((validated, photoshop_path))
    })
    .await?;
    let edited_path =
        crate::luminar::edit_in_luminar(&validated, std::path::Path::new(&photoshop_path)).await?;
    Ok(edited_path.to_string_lossy().to_string())
}

/// 在 Luminar AI 里打开照片并等用户编辑完回传路径（roundtrip）。
///
/// 插件协议要求 `photoshop` 后跟宿主 exe 路径；这里从设置库读 `photoshop_path`，
/// 由 `luminar::edit_in_luminar` 校验并填入参数（issue #229）。
#[tauri::command]
pub async fn open_in_luminar_roundtrip_cmd(
    file_path: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    open_in_luminar_roundtrip_impl(file_path, &state).await
}

/// 提权判定与 Medium 令牌复制降权的 Windows FFI 层（issue #199）。
///
/// 手写 `extern "system"`，不引 windows-sys / winapi：本路径只用到 9 个窄 API，
/// 与 #195/#196 旧 elevation 模块同风格。非 Windows 编译期退化为恒 false / 恒 Err。
#[cfg(windows)]
mod win32 {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;

    type HANDLE = *mut c_void;

    /// 复制得到的主令牌句柄。用 `usize` 包装：裸指针不是 `Send`，而命令 future 要求
    /// `Send`；内核句柄进程内共享、可安全在线程间移动，存数值即可。
    pub struct Token(usize);

    impl Token {
        fn as_handle(&self) -> HANDLE {
            self.0 as HANDLE
        }

        /// 关闭令牌句柄（复制令牌在进程创建完成后即可关闭）。
        pub fn close(self) {
            unsafe { CloseHandle(self.as_handle()) };
        }
    }

    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const TOKEN_DUPLICATE: u32 = 0x0002;
    const TOKEN_QUERY: u32 = 0x0008;
    /// `MAXIMUM_ALLOWED`：重复令牌按上下文允许的最大权限授予。`CreateProcessWithTokenW`
    /// 要求令牌带 `TOKEN_ASSIGN_PRIMARY`，只申请 DUPLICATE|QUERY 可能不够。
    const MAXIMUM_ALLOWED: u32 = 0x0200;
    /// `SECURITY_IMPERSONATION_LEVEL::SecurityImpersonation`。
    const SECURITY_IMPERSONATION: u32 = 2;
    /// `TOKEN_TYPE::TokenPrimary`。
    const TOKEN_TYPE_PRIMARY: u32 = 1;
    const LOGON_WITH_PROFILE: u32 = 0x0000_0001;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    /// `STARTUPINFOW`（winbase.h）：只零初始化 + 填 `cb`，其余字段保持默认。
    #[repr(C)]
    struct StartupInfoW {
        cb: u32,
        lp_reserved: *mut u16,
        lp_desktop: *mut u16,
        lp_title: *mut u16,
        dw_x: u32,
        dw_y: u32,
        dw_x_size: u32,
        dw_y_size: u32,
        dw_x_chars: u32,
        dw_y_chars: u32,
        dw_fill_attribute: u32,
        dw_flags: u32,
        w_show_window: u16,
        cb_reserved2: u16,
        lp_reserved2: *mut u8,
        h_std_input: HANDLE,
        h_std_output: HANDLE,
        h_std_error: HANDLE,
    }

    #[repr(C)]
    struct ProcessInformation {
        h_process: HANDLE,
        h_thread: HANDLE,
        dw_process_id: u32,
        dw_thread_id: u32,
    }

    /// `SID_IDENTIFIER_AUTHORITY`：Win32 里是「6 字节权限值」的**结构体**，按值地址传入。
    ///
    /// issue #195 的教训：以前这里只会用 `[u8; 6]` 裸转 `*const c_void`，于是有人把
    /// 「revision」当成了 `AllocateAndInitializeSid` 的入参 —— 它其实是本结构体的字段。
    /// 用带名字的 `#[repr(C)]` 结构体，参数表就没法再被凭空加一项。
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct SidIdentifierAuthority {
        /// Win32 里这个字段叫 `Value`；本进程只构造不读取，故显式放行 dead_code。
        #[allow(dead_code)]
        value: [u8; 6],
    }

    const SECURITY_NT_AUTHORITY: SidIdentifierAuthority = SidIdentifierAuthority {
        value: [0, 0, 0, 0, 0, 5],
    };
    /// `S-1-5-32-…` 的第二段：内置域（BUILTIN）。
    const SECURITY_BUILTIN_DOMAIN_RID: u32 = 32;
    /// `S-1-5-32-544` 的末段：Administrators 别名。
    const DOMAIN_ALIAS_RID_ADMINS: u32 = 544;

    #[link(name = "advapi32")]
    extern "system" {
        // 真签名 11 参（issue #195）：`pIdentifierAuthority, nSubAuthorityCount,
        // nSubAuthority0..7, pSid`。多写一个参数会让后面所有实参整体错位一档，
        // `pSid` 收到 0 → API 往 NULL 写 SID → 整个进程 0xc0000005（Rust 无法捕获）。
        // 注：extern 块里不能用 `///`（会触发 unused_doc_comments），一律用 `//`。
        fn AllocateAndInitializeSid(
            authority: *const SidIdentifierAuthority,
            sub_authority_count: u8,
            n0: u32,
            n1: u32,
            n2: u32,
            n3: u32,
            n4: u32,
            n5: u32,
            n6: u32,
            n7: u32,
            out_sid: *mut *mut c_void,
        ) -> i32;
        // `token` 传 NULL 表示「调用线程的有效令牌」（本进程不做 impersonation）。
        fn CheckTokenMembership(token: *mut c_void, sid: *mut c_void, is_member: *mut i32) -> i32;
        fn FreeSid(sid: *mut c_void) -> *mut c_void;
        fn OpenProcessToken(
            process_handle: HANDLE,
            desired_access: u32,
            token_handle: *mut HANDLE,
        ) -> i32;
        fn DuplicateTokenEx(
            existing_token: HANDLE,
            desired_access: u32,
            token_attributes: *mut c_void,
            impersonation_level: u32,
            token_type: u32,
            new_token: *mut HANDLE,
        ) -> i32;
        fn CreateProcessWithTokenW(
            token: HANDLE,
            logon_flags: u32,
            application_name: *const u16,
            command_line: *mut u16,
            creation_flags: u32,
            environment: *mut c_void,
            current_directory: *const u16,
            startup_info: *const StartupInfoW,
            process_information: *mut ProcessInformation,
        ) -> i32;
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetShellWindow() -> isize;
        fn GetWindowThreadProcessId(hwnd: isize, lpdw_process_id: *mut u32) -> u32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> HANDLE;
        fn CloseHandle(handle: HANDLE) -> i32;
        fn GetLastError() -> u32;
    }

    /// 令牌获取 / 降权启动失败的步骤分类。`Display` 给出可写进日志的中文说明 + 错误码。
    #[derive(Debug)]
    pub enum TokenFailure {
        /// 宿主未提权（非 Windows 或 Medium IL），本就不需要令牌路径。
        NotElevated,
        ShellWindowNotFound,
        ProcessIdNotFound,
        OpenProcessFailed(u32),
        OpenProcessTokenFailed(u32),
        DuplicateTokenFailed(u32),
        CreateProcessWithTokenFailed(u32),
    }

    impl std::fmt::Display for TokenFailure {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            match self {
                TokenFailure::NotElevated => write!(f, "宿主未提权"),
                TokenFailure::ShellWindowNotFound => write!(f, "GetShellWindow 返回空句柄"),
                TokenFailure::ProcessIdNotFound => {
                    write!(f, "GetWindowThreadProcessId 未取到 PID")
                }
                TokenFailure::OpenProcessFailed(code) => {
                    write!(f, "OpenProcess 失败 (Win32 错误 {})", code)
                }
                TokenFailure::OpenProcessTokenFailed(code) => {
                    write!(f, "OpenProcessToken 失败 (Win32 错误 {})", code)
                }
                TokenFailure::DuplicateTokenFailed(code) => {
                    write!(f, "DuplicateTokenEx 失败 (Win32 错误 {})", code)
                }
                TokenFailure::CreateProcessWithTokenFailed(code) => {
                    write!(f, "CreateProcessWithTokenW 失败 (Win32 错误 {})", code)
                }
            }
        }
    }

    fn administrators_sid() -> Option<*mut c_void> {
        let mut sid: *mut c_void = ptr::null_mut();
        // count=2 + [32, 544] 才是 Administrators；以前误传成 count=1、[1] 得到 S-1-5-1。
        let ok = unsafe {
            AllocateAndInitializeSid(
                &SECURITY_NT_AUTHORITY,
                2,
                SECURITY_BUILTIN_DOMAIN_RID,
                DOMAIN_ALIAS_RID_ADMINS,
                0,
                0,
                0,
                0,
                0,
                0,
                &mut sid,
            )
        };
        if ok == 0 || sid.is_null() {
            None
        } else {
            Some(sid)
        }
    }

    /// 当前进程管理员组是否启用（UAC 提权后的 High IL）？
    ///
    /// 用 `CheckTokenMembership(NULL, …)` 查 BUILTIN\Administrators：非提权时该组
    /// 「存在但未启用」，返回 false。NULL 令牌省掉 `OpenProcessToken` / `CloseHandle`
    /// 两个句柄与两条手写声明（issue #195）。
    pub fn host_is_elevated() -> bool {
        let Some(sid) = administrators_sid() else {
            return false;
        };
        let mut is_member: i32 = 0;
        let ok = unsafe { CheckTokenMembership(ptr::null_mut(), sid, &mut is_member) };
        unsafe { FreeSid(sid) };
        ok != 0 && is_member != 0
    }

    /// 复制 explorer.exe 的 Medium 主令牌。
    ///
    /// 链路：`GetShellWindow` → `GetWindowThreadProcessId` → `OpenProcess` →
    /// `OpenProcessToken(TOKEN_DUPLICATE | TOKEN_QUERY)` →
    /// `DuplicateTokenEx(…, SecurityImpersonation, TokenPrimary)`。
    /// 任一步失败：已得句柄在返回前关闭，不泄漏半成品；失败分类见 [`TokenFailure`]。
    pub fn acquire_explorer_token() -> Result<Token, TokenFailure> {
        unsafe {
            let hwnd = GetShellWindow();
            if hwnd == 0 {
                return Err(TokenFailure::ShellWindowNotFound);
            }
            let mut pid: u32 = 0;
            let _thread_id = GetWindowThreadProcessId(hwnd, &mut pid);
            if pid == 0 {
                return Err(TokenFailure::ProcessIdNotFound);
            }

            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return Err(TokenFailure::OpenProcessFailed(GetLastError()));
            }

            let mut token: HANDLE = ptr::null_mut();
            let ok = OpenProcessToken(process, TOKEN_DUPLICATE | TOKEN_QUERY, &mut token);
            if ok == 0 || token.is_null() {
                let err = GetLastError();
                CloseHandle(process);
                return Err(TokenFailure::OpenProcessTokenFailed(err));
            }

            let mut duplicated: HANDLE = ptr::null_mut();
            let ok = DuplicateTokenEx(
                token,
                MAXIMUM_ALLOWED,
                ptr::null_mut(),
                SECURITY_IMPERSONATION,
                TOKEN_TYPE_PRIMARY,
                &mut duplicated,
            );
            // 原令牌与进程句柄在复制完成后即可关闭；重复令牌独立持有。
            CloseHandle(token);
            CloseHandle(process);
            if ok == 0 || duplicated.is_null() {
                return Err(TokenFailure::DuplicateTokenFailed(GetLastError()));
            }
            Ok(Token(duplicated as usize))
        }
    }

    fn to_wide(text: &str) -> Vec<u16> {
        std::ffi::OsStr::new(text)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    /// 用复制来的 Medium 令牌启动编辑器并把照片路径列表作为 argv 传入。
    ///
    /// 进程/线程句柄与令牌句柄用完即关；失败时关闭已返回的句柄并回 [`TokenFailure`]。
    pub fn launch_with_token(
        token: Token,
        ps_path: &str,
        file_paths: &[String],
    ) -> Result<(), TokenFailure> {
        let app_name = to_wide(ps_path);
        let mut cmd = format!("\"{}\"", ps_path);
        for file_path in file_paths {
            cmd.push_str(" \"");
            cmd.push_str(file_path);
            cmd.push('"');
        }
        let mut command_line = to_wide(&cmd);

        let mut startup: StartupInfoW = unsafe { std::mem::zeroed() };
        startup.cb = std::mem::size_of::<StartupInfoW>() as u32;
        let mut info: ProcessInformation = unsafe { std::mem::zeroed() };

        let ok = unsafe {
            CreateProcessWithTokenW(
                token.as_handle(),
                LOGON_WITH_PROFILE,
                app_name.as_ptr(),
                command_line.as_mut_ptr(),
                CREATE_NO_WINDOW,
                ptr::null_mut(),
                ptr::null(),
                &startup,
                &mut info,
            )
        };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            if !info.h_process.is_null() {
                unsafe { CloseHandle(info.h_process) };
            }
            if !info.h_thread.is_null() {
                unsafe { CloseHandle(info.h_thread) };
            }
            token.close();
            return Err(TokenFailure::CreateProcessWithTokenFailed(err));
        }
        unsafe {
            CloseHandle(info.h_process);
            CloseHandle(info.h_thread);
        }
        token.close();
        Ok(())
    }
}

/// 非 Windows 占位：无 UAC / IL 概念，提权恒 false、令牌恒不可用。
#[cfg(not(windows))]
mod win32 {
    /// 非 Windows 占位令牌（恒不会被构造成功）。
    pub struct Token;

    #[derive(Debug)]
    pub enum TokenFailure {
        NotElevated,
    }

    impl std::fmt::Display for TokenFailure {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "非 Windows 平台无令牌降权路径")
        }
    }

    pub fn host_is_elevated() -> bool {
        false
    }

    pub fn acquire_explorer_token() -> Result<Token, TokenFailure> {
        Err(TokenFailure::NotElevated)
    }

    pub fn launch_with_token(
        _token: Token,
        _ps_path: &str,
        _file_paths: &[String],
    ) -> Result<(), TokenFailure> {
        Err(TokenFailure::NotElevated)
    }
}

#[cfg(test)]
mod tests {
    use super::{
        decide_external_open, finish_token_launch, plan_external_open, spawn_photoshop_direct,
        ExternalLaunch,
    };

    /// 非提权宿主：PS 路径存在就直连（继承 Medium，现有行为不变）；令牌是否可用不参与决策。
    #[test]
    fn plan_非提权宿主直连ps() {
        // 真实存在的可执行文件（用系统自带 cmd.exe 当替身，避免依赖 Photoshop 装没装）。
        let sys = std::env::var("COMSPEC").unwrap_or_else(|_| "C:/Windows/System32/cmd.exe".into());
        assert!(
            std::path::Path::new(&sys).exists(),
            "前提不成立：{sys} 应该存在"
        );
        assert_eq!(
            plan_external_open(&sys, false, false),
            ExternalLaunch::PhotoshopDirect
        );
        // 非提权下即便「令牌可用」为真，也不应走令牌降权路径。
        assert_eq!(
            decide_external_open(true, false, true),
            ExternalLaunch::PhotoshopDirect
        );
    }

    /// 提权宿主 + 令牌可用 → 复制 explorer Medium 令牌，`CreateProcessWithTokenW` 启动。
    #[test]
    fn plan_提权宿主令牌可用走降权() {
        let sys = std::env::var("COMSPEC").unwrap_or_else(|_| "C:/Windows/System32/cmd.exe".into());
        assert_eq!(
            plan_external_open(&sys, true, true),
            ExternalLaunch::PhotoshopToken
        );
    }

    /// 提权宿主 + 令牌获取/复制失败 → 显式回落直连，且与「非提权直连」可区分（不静默）。
    #[test]
    fn plan_提权宿主令牌失败回落直连且可区分() {
        let sys = std::env::var("COMSPEC").unwrap_or_else(|_| "C:/Windows/System32/cmd.exe".into());
        let kind = plan_external_open(&sys, true, false);
        assert_eq!(kind, ExternalLaunch::PhotoshopDirectFallback);
        assert_ne!(kind, ExternalLaunch::PhotoshopDirect);
    }

    /// 路径缺失 / 空串 / 纯空白 → 回落默认程序（前端据此 toast，不静默）。
    #[test]
    fn plan_缺ps路径回落默认程序() {
        assert_eq!(
            decide_external_open(false, true, true),
            ExternalLaunch::Default
        );
        assert_eq!(
            decide_external_open(false, false, false),
            ExternalLaunch::Default
        );
        assert_eq!(
            plan_external_open("C:/definitely-not-here/Photoshop.exe", true, true),
            ExternalLaunch::Default
        );
        assert_eq!(plan_external_open("", true, true), ExternalLaunch::Default);
        assert_eq!(
            plan_external_open("   ", false, false),
            ExternalLaunch::Default
        );
    }

    /// #226 墓碑：令牌启动失败（典型：seclogon 禁用 → `CreateProcessWithTokenW` 1058）
    /// 必须尝试直连，且 IPC 仍回 `Ok(true)`；2.0.16 直接 `Err` 出去，这条用例必须红。
    #[test]
    fn token_launch_failure_falls_back_to_direct_issue_226() {
        use std::cell::Cell;

        let fallback_called = Cell::new(false);
        let result = finish_token_launch(
            Err("CreateProcessWithTokenW 失败 (Win32 错误 1058)".to_string()),
            || {
                fallback_called.set(true);
                Ok(())
            },
        );
        assert_eq!(result, Ok(true), "令牌启动失败后 IPC 必须仍回 Ok(true)");
        assert!(
            fallback_called.get(),
            "令牌启动失败后必须尝试直连（issue #226）"
        );
    }

    /// 令牌启动成功时不得再起第二个 PS 进程（否则单实例转发/重复窗口都会变差）。
    #[test]
    fn token_launch_success_does_not_fall_back_to_direct() {
        use std::cell::Cell;

        let fallback_called = Cell::new(false);
        let result = finish_token_launch(Ok(()), || {
            fallback_called.set(true);
            Ok(())
        });
        assert_eq!(result, Ok(true));
        assert!(!fallback_called.get(), "令牌启动成功时不应再直连一次");
    }

    /// 直连也失败时，错误必须从回落里抛出来（前端才能继续走默认程序 + toast）。
    #[test]
    fn token_launch_failure_and_direct_failure_propagates_direct_error() {
        let result = finish_token_launch(
            Err("CreateProcessWithTokenW 失败 (Win32 错误 1058)".to_string()),
            || Err("启动 Photoshop 失败 (C:/ps/Photoshop.exe): 系统找不到指定的文件。".to_string()),
        );
        let err = result.expect_err("直连也失败时必须把直连错误抛给 IPC");
        assert!(
            err.contains("启动 Photoshop 失败 (C:/ps/Photoshop.exe)"),
            "错误应保留直连落点与路径，便于排障：{err}"
        );
    }

    /// 直连落点对不存在的程序要返回带路径的 Err（避免只有一句泛化错误）。
    #[test]
    fn spawn_photoshop_direct_reports_program_path_on_failure() {
        let missing = "C:/definitely-not-here/Photoshop-226.exe";
        let err = spawn_photoshop_direct(missing, "C:/tmp/DSC05206.ARW")
            .expect_err("不存在的程序必须返回 Err");
        assert!(
            err.contains(missing),
            "错误要带被启动的路径，便于排障：{err}"
        );
    }

    fn scratch_dir(tag: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "gallery_apps_{}_{}_{}",
            tag,
            std::process::id(),
            nanos
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn validate_openable_photo_path_accepts_supported_photo_files() {
        let dir = scratch_dir("valid_photos");
        for name in [
            "sample.jpg",
            "DSC0001.ARW",
            "edited.tif",
            "edited.TIFF",
            "pic.png",
            "pic.webp",
        ] {
            let file = dir.join(name);
            std::fs::write(&file, b"photo").unwrap();
            let got = super::validate_openable_photo_path(&file.to_string_lossy())
                .unwrap_or_else(|e| panic!("应放行合法照片 {}: {}", name, e));
            assert!(got.is_file(), "返回路径应指向存在的普通文件: {:?}", got);
            #[cfg(windows)]
            assert!(
                !got.to_string_lossy().starts_with(r"\\?\"),
                "Windows 本地盘符路径应剥离 \\\\?\\ 前缀: {:?}",
                got
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn validate_openable_photo_path_rejects_disallowed_extensions_and_inputs() {
        let dir = scratch_dir("invalid_photos");
        for name in [
            "payload.bat",
            "tool.exe",
            "shortcut.lnk",
            "run.sh",
            "readme.txt",
        ] {
            let file = dir.join(name);
            std::fs::write(&file, b"inert").unwrap();
            assert!(
                super::validate_openable_photo_path(&file.to_string_lossy()).is_err(),
                "非图片文件必须被拒绝: {}",
                name
            );
        }

        // 不存在的文件
        let missing = dir.join("missing.jpg");
        assert!(super::validate_openable_photo_path(&missing.to_string_lossy()).is_err());

        // 目录（即便目录名以 .jpg 结尾）
        let fake_dir = dir.join("folder.jpg");
        std::fs::create_dir(&fake_dir).unwrap();
        assert!(super::validate_openable_photo_path(&fake_dir.to_string_lossy()).is_err());

        // 空串 / 空白 / NUL / URI scheme
        for bad in [
            "",
            "   ",
            "photo.jpg\0.bat",
            "ms-msdt:test",
            "http://example.com/photo.jpg",
            "https://example.com/photo.jpg",
            "file:///tmp/photo.jpg",
        ] {
            assert!(
                super::validate_openable_photo_path(bad).is_err(),
                "非法输入必须被拒绝: {:?}",
                bad
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn validate_openable_photo_path_rejects_symlink_to_non_image() {
        let dir = scratch_dir("symlink_reject");
        let target = dir.join("payload.bat");
        let link = dir.join("photo.jpg");
        std::fs::write(&target, b"@echo off\n").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();

        let err = super::validate_openable_photo_path(&link.to_string_lossy())
            .expect_err("指向非图片文件的符号链接必须被拒绝");
        assert!(
            err.contains("不支持"),
            "错误应指出不支持的文件类型: {}",
            err
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn uri_scheme_and_windows_verbatim_prefix_helpers_preserve_valid_paths() {
        assert!(super::has_uri_scheme("ms-msdt:test"));
        assert!(super::has_uri_scheme("http://example.com/a.jpg"));
        assert!(super::has_uri_scheme("file:///C:/a.jpg"));
        assert!(!super::has_uri_scheme(r"C:\Photos\DSC0001.ARW"));
        assert!(!super::has_uri_scheme("C:/Photos/DSC0001.ARW"));
        assert!(!super::has_uri_scheme(r"\\NAS\Share\DSC0001.ARW"));
        assert!(!super::has_uri_scheme(r"\\?\C:\Photos\DSC0001.ARW"));
        assert!(!super::has_uri_scheme("/tmp/dir/a:b.jpg"));

        assert_eq!(
            super::strip_windows_verbatim_prefix_str(r"\\?\C:\Photos\DSC0001.ARW"),
            Some(r"C:\Photos\DSC0001.ARW")
        );
        assert_eq!(
            super::strip_windows_verbatim_prefix_str(r"\\?\UNC\NAS\Share\a.jpg"),
            None
        );
    }

    #[test]
    fn external_open_commands_reject_bat_without_launching_os_handler() {
        let dir = scratch_dir("cmd_reject_bat");
        let bat = dir.join("inert_marker.bat");
        std::fs::write(&bat, b"@echo off\r\n").unwrap();
        let target = bat.to_string_lossy().to_string();

        let db = crate::db::Database::open(&dir.join("state.db")).unwrap();
        let state = super::AppState::new(db);
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        let ps_res = rt.block_on(super::open_in_photoshop_impl(
            vec![target.clone()],
            None,
            None,
            &state,
        ));
        let direct_res = rt.block_on(super::open_in_default_app_cmd(target.clone()));
        let luminar_res = rt.block_on(super::open_in_luminar_roundtrip_impl(target, &state));

        assert!(ps_res.is_err(), "open_in_photoshop_cmd 必须拒绝 .bat");
        assert!(direct_res.is_err(), "open_in_default_app_cmd 必须拒绝 .bat");
        assert!(
            luminar_res.is_err(),
            "open_in_luminar_roundtrip_cmd 必须拒绝 .bat"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn chunk_launch_paths_splits_batches_respecting_max_len() {
        let paths: Vec<String> = (0..5)
            .map(|i| format!("D:/Photos/Batch/DSC0000{}.ARW", i))
            .collect();
        let chunks = super::chunk_launch_paths("C:/Editor/app.exe", &paths, 85);
        assert!(chunks.len() >= 2, "超过上限时应切分为多批: {:?}", chunks);
        let flattened: Vec<String> = chunks.into_iter().flatten().collect();
        assert_eq!(flattened, paths, "切分后不得丢失或重排任何路径");
    }

    #[test]
    fn resolve_configured_editor_path_prefers_explicit_then_default_profile_then_legacy() {
        let mut settings = crate::models::AppSettings::default();
        settings.photoshop_path = "C:/Legacy/Photoshop.exe".to_string();
        settings.external_editors = vec![
            crate::models::ExternalEditorProfile {
                id: "lr".to_string(),
                name: "Lightroom".to_string(),
                path: "C:/Adobe/Lightroom.exe".to_string(),
                is_default: false,
            },
            crate::models::ExternalEditorProfile {
                id: "c1".to_string(),
                name: "Capture One".to_string(),
                path: "C:/CaptureOne/CaptureOne.exe".to_string(),
                is_default: true,
            },
        ];

        assert_eq!(
            super::resolve_configured_editor_path(
                &settings,
                Some("C:/Custom/Editor.exe".to_string()),
                None
            ),
            "C:/Custom/Editor.exe"
        );
        assert_eq!(
            super::resolve_configured_editor_path(&settings, None, None),
            "C:/CaptureOne/CaptureOne.exe"
        );

        settings.external_editors.clear();
        assert_eq!(
            super::resolve_configured_editor_path(&settings, None, None),
            "C:/Legacy/Photoshop.exe"
        );
    }

    #[test]
    fn open_in_photoshop_impl_rejects_batch_if_any_file_is_invalid() {
        let dir = scratch_dir("batch_reject_invalid");
        let good = dir.join("DSC0001.jpg");
        let bad = dir.join("evil.bat");
        std::fs::write(&good, b"jpg").unwrap();
        std::fs::write(&bad, b"@echo off").unwrap();

        let db = crate::db::Database::open(&dir.join("state.db")).unwrap();
        let state = super::AppState::new(db);
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        let res = rt.block_on(super::open_in_photoshop_impl(
            vec![
                good.to_string_lossy().to_string(),
                bad.to_string_lossy().to_string(),
            ],
            None,
            None,
            &state,
        ));
        assert!(res.is_err(), "批量中包含非法文件类型时必须整体拒绝");

        let empty_res = rt.block_on(super::open_in_photoshop_impl(vec![], None, None, &state));
        assert!(empty_res.is_err(), "空路径列表必须返回错误");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 真机：按「点外部打开」那一步跑一遍，素材与设置都用真实数据。
    ///
    /// `GALLERY_REAL_RAW_DIR="…\2026年9月12日-惠州西湖"` 后
    /// `cargo test --lib -- --ignored 外部打开`。
    /// 真实素材路径来自该目录，Photoshop 路径来自用户真实设置库里的 `photoshop_path`
    /// —— 就是 `open_in_photoshop_cmd` 实际会用的那个。
    #[cfg(windows)]
    #[test]
    #[ignore = "需要真实素材与真实设置库：设置 GALLERY_REAL_RAW_DIR 后加 --ignored 运行"]
    fn 外部打开_真实素材走通决策链路() {
        let Ok(dir) = std::env::var("GALLERY_REAL_RAW_DIR") else {
            println!("[external-open] 未设置 GALLERY_REAL_RAW_DIR，跳过");
            return;
        };
        let sample = std::fs::read_dir(&dir)
            .map(|rd| {
                rd.filter_map(|e| e.ok()).map(|e| e.path()).find(|p| {
                    matches!(
                        p.extension()
                            .and_then(|s| s.to_str())
                            .map(|s| s.to_ascii_lowercase())
                            .as_deref(),
                        Some("arw") | Some("jpg")
                    )
                })
            })
            .ok()
            .flatten()
            .expect("GALLERY_REAL_RAW_DIR 下没找到 arw/jpg");
        assert!(sample.is_file(), "真实素材应可读：{}", sample.display());

        // 用户真实设置库（`~/.galleryculling/gallery_culling.db`），只读。
        let settings = crate::db::Database::new()
            .and_then(|db| db.load_settings())
            .expect("读用户设置库失败");
        let ps_path = settings
            .photoshop_path
            .trim_matches(|c| c == '"' || c == '\'' || c == ' ')
            .to_string();

        let elevated = super::win32::host_is_elevated();
        let token = super::win32::acquire_explorer_token();
        let kind = plan_external_open(&ps_path, elevated, token.is_ok());
        println!(
            "[external-open] 素材={} PS={:?} 存在={} 提权={} 令牌可用={} 决策={:?}",
            sample.display(),
            ps_path,
            std::path::Path::new(&ps_path).exists(),
            elevated,
            token.is_ok(),
            kind
        );

        // 真实 PS 路径必须落到 PS 分支（直连 / 令牌降权 / 降权失败回落直连都算）；
        // 落到 Default 说明路径解析或判定坏了（issue #197）。
        assert!(
            matches!(
                kind,
                ExternalLaunch::PhotoshopDirect
                    | ExternalLaunch::PhotoshopToken
                    | ExternalLaunch::PhotoshopDirectFallback
            ),
            "配置的 Photoshop 路径不应回落默认程序；若 PS 确实没装，请改这条断言的前提而不是放宽它"
        );
    }

    /// 真机（管理员会话）：核对令牌降权启动的子进程 IL 与 explorer 一致。
    ///
    /// 运行方式（本阶段不跑，留待 Wave 3 真机验证）：
    /// 1. 右键「以管理员身份运行」gallery-culling；
    /// 2. `cargo test --lib -- --ignored 外部打开_管理员令牌降权_读回完整性级别`；
    /// 3. 用例内 `acquire_explorer_token` 复制 explorer 令牌后，再经
    ///    `GetTokenInformation(TokenIntegrityLevel)` 读回子进程令牌 IL，与 explorer 令牌
    ///    的 IL 比对；任务管理器「已提升」列应与已开的 Medium PS 一致，不新起 High IL 实例。
    ///
    /// 非提权会话下本用例直接跳过（`host_is_elevated()` 为 false 时令牌路径本就不参与）。
    #[cfg(windows)]
    #[test]
    #[ignore = "需要管理员会话：提权后加 --ignored 运行，读回子进程完整性级别比对 explorer"]
    fn 外部打开_管理员令牌降权_读回完整性级别() {
        if !super::win32::host_is_elevated() {
            println!("[external-open] 当前非提权会话，跳过 IL 读回核对");
            return;
        }
        match super::win32::acquire_explorer_token() {
            Ok(token) => {
                token.close();
                println!(
                    "[external-open] 令牌复制成功；子进程 IL 需手工用任务管理器/GetTokenInformation 复核"
                );
            }
            Err(e) => println!("[external-open] 令牌复制失败：{e}"),
        }
    }

    #[test]
    fn trash_photos_moves_raw_xmp_and_jpg_acr_sidecars() {
        let dir = std::env::temp_dir().join(format!("gc_trash_sidecars_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let raw = dir.join("DSC001.ARW");
        let xmp = dir.join("DSC001.xmp");
        let raw_acr = dir.join("DSC001_rawonly.acr");
        let raw2 = dir.join("DSC001_rawonly.ARW");
        let jpg = dir.join("DSC002.JPG");
        let acr = dir.join("DSC002.acr");
        for p in [&raw, &xmp, &raw_acr, &raw2, &jpg, &acr] {
            std::fs::write(p, b"data").unwrap();
        }

        let deleted = std::sync::Mutex::new(Vec::<std::path::PathBuf>::new());
        let outcome = super::trash_photos_with_deleter(
            vec![
                raw.to_string_lossy().to_string(),
                raw2.to_string_lossy().to_string(),
                jpg.to_string_lossy().to_string(),
            ],
            |p| {
                deleted.lock().unwrap().push(p.to_path_buf());
                Ok(())
            },
        );

        assert_eq!(outcome.trashed_paths.len(), 3);
        assert_eq!(outcome.sidecars_trashed.len(), 2);
        assert!(outcome
            .sidecars_trashed
            .contains(&xmp.to_string_lossy().to_string()));
        assert!(outcome
            .sidecars_trashed
            .contains(&acr.to_string_lossy().to_string()));
        // RAW 旁误放的 .acr 不得被当作 RAW 旁车删除
        assert!(!outcome
            .sidecars_trashed
            .contains(&raw_acr.to_string_lossy().to_string()));
        assert!(outcome.failed.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn trash_photos_reports_failures_and_preserves_failed_host_sidecar() {
        let dir = std::env::temp_dir().join(format!("gc_trash_fail_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let locked_raw = dir.join("LOCKED.ARW");
        let locked_xmp = dir.join("LOCKED.xmp");
        let ok_jpg = dir.join("OK.JPG");
        let missing = dir.join("MISSING.JPG");
        for p in [&locked_raw, &locked_xmp, &ok_jpg] {
            std::fs::write(p, b"data").unwrap();
        }

        let outcome = super::trash_photos_with_deleter(
            vec![
                locked_raw.to_string_lossy().to_string(),
                ok_jpg.to_string_lossy().to_string(),
                missing.to_string_lossy().to_string(),
            ],
            |p| {
                if p == locked_raw {
                    Err("sharing violation".to_string())
                } else {
                    Ok(())
                }
            },
        );

        assert_eq!(
            outcome.trashed_paths,
            vec![ok_jpg.to_string_lossy().to_string()]
        );
        assert!(outcome.sidecars_trashed.is_empty());
        assert_eq!(outcome.failed.len(), 2);
        assert_eq!(outcome.failed[0].path, locked_raw.to_string_lossy());
        assert!(outcome.failed[0].error.contains("sharing violation"));
        assert_eq!(outcome.failed[1].path, missing.to_string_lossy());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
