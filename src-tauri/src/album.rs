//! 选片集（`.galleryalbum`）：跨目录的「这批照片的清单」。
//!
//! 与「目录会话」（`db.rs` 的 `sessions` 表）**不是一回事**：会话记「上次看到
//! 哪」，选片集记「这批照片是哪些」。婚礼/活动摄影师分多张卡、多个目录导入，
//! 最后要合成一个精选集交给修图师 —— 会话做不到跨目录，选片集可以。
//!
//! 格式（`application` + `version` 双校验，防止误开别的 JSON）：
//!
//! ```json
//! {
//!   "application": "Gallery Culling album",
//!   "version": 1,
//!   "documents": [
//!     { "source": "wedding/DSC04339.ARW", "rating": 3, "flag": "pick", "label": "Red" }
//!   ]
//! }
//! ```
//!
//! 三条硬约束，都是为了避免有人把它当图库用：
//! - **≤2000 张 / ≤128MB**（照抄 LUMEN 的边界）；
//! - **相对路径优先**（相对 album 文件所在目录），跨盘/不同子树时退回绝对路径；
//! - **原子写**（temp + rename），写一半断电不会毁掉上一份。
//!
//! 打开时**逐条 stat、缺失只报告不阻塞**：一次外拍的照片散在几个盘上是常态，
//! 少一张不该让整本打不开。

use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

pub const ALBUM_APPLICATION: &str = "Gallery Culling album";
pub const ALBUM_VERSION: u32 = 1;
pub const ALBUM_MAX_DOCUMENTS: usize = 2000;
pub const ALBUM_MAX_BYTES: u64 = 128 * 1024 * 1024;

/// 临时文件名的进程内自增序号：保证并发写同一选片集时每个线程持有**各自**的
/// 临时文件（避免互相 clobber），与 `xmp.rs` / `cullstore.rs` 的 `TMP_SEQ` 同口径；
/// 另带 pid，多进程同 target 亦不撞名（issue #135）。
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 选片集里的一条：`source` 是相对（或绝对）路径，其余是当时记下的状态。
///
/// `rating`/`flag`/`label` 一律**原样存取**：album 是用户手里的文件，可能被
/// 手改过。归一化（非法旗标当 `none`）留给前端边界层，与 `cullstore` 同口径 ——
/// 读侧做两套归一化只会让「谁说了算」变模糊。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AlbumDoc {
    /// 主路径：与 `utils/groupPath` 同序（**RAW 优先**），写 XMP 与打开原片都走它。
    pub source: String,
    /// 配对 JPG（可不在同一目录 —— 本应用本来就支持 JPG / RAW 分目录）。
    ///
    /// 为什么必须记：只存 RAW 的话，重新打开时这一组会退化成 `RAW_ONLY`，
    /// 而 C2 规则规定「无 JPG 的 RAW 组不许回落 `.NEF` 资产 URL」—— LUMEN 没开
    /// 时整屏黑框。用户在文件夹视图里明明是彩色的，打开选片集变黑，是纯粹的回退。
    ///
    /// 缺省（`None`）= 保存时这一组就没有 JPG，不是「忘了记」。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jpg: Option<String>,
    #[serde(default)]
    pub rating: u8,
    #[serde(default)]
    pub flag: String,
    #[serde(default)]
    pub label: String,
}

/// 磁盘上的完整结构。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AlbumFile {
    pub application: String,
    pub version: u32,
    pub documents: Vec<AlbumDoc>,
}

/// 打开后的一条：路径已解析成绝对路径，`exists` 是打开那一刻的事实。
///
/// `rating/flag/label` 在 `resolve_documents` 里先填文件里记的快照，
/// 命令层随后用**磁盘状态**覆盖存在的那些（XMP 是本应用的唯一真值，见
/// ADR-001/003）；缺失的文件没有磁盘状态可读，保留快照即可 —— 报告里说
/// 「它原来是 3 星 / 已标」比什么都不说有用。
// 不派生 `Eq`：`tone` 里是 f32（调色参数），浮点没有全序。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedDoc {
    /// 文件里记的原始值（相对或绝对），保留给 UI 显示「它原来记的是哪个」。
    pub source: String,
    /// 解析后的绝对路径（不保证存在）。
    pub path: String,
    pub exists: bool,
    /// 主路径是不是 RAW（由扩展名判定，扩展名表只在 `scanner` 里有一份）。
    ///
    /// 前端据此把这一条放进 `PhotoGroupInfo.raw` 还是 `.jpg` —— 浏览器解不了
    /// RAW，判错会让视口拿 `.ARW` 去当 `<img src>`（C2 的破图老问题）。
    pub is_raw: bool,
    /// 存在的文件才填真实值；缺失时是 0。
    pub size: u64,
    /// 秒级 mtime（与扫描结果同口径）。
    pub mtime: u64,
    /// 配对 JPG 的绝对路径（`None` = 保存时就没有）。
    pub jpg_path: Option<String>,
    /// 配对 JPG 是否真的在磁盘上（`false` 时前端只当它不存在）。
    pub jpg_exists: bool,
    /// 配对 JPG 的体积 / 秒级 mtime（不在时为 0）。前端要据此填 `PhotoFileInfo`。
    pub jpg_size: u64,
    pub jpg_mtime: u64,
    /// 主路径旁有没有 XMP 侧边栏。
    ///
    /// 由**命令层**填（`resolve_documents` 一律给 `false`）：本模块只管格式，
    /// 不该知道 XMP 的命名规则。
    pub has_xmp: bool,
    /// 宿主旁有没有同名 `.acr` 编辑旁车（issue #206）；命令层填，缺省 `false`。
    #[serde(default)]
    pub has_acr: bool,
    /// 是否经 ACR / Photoshop 精修过（issue #200）。
    ///
    /// 与 `has_xmp` 同理，由命令层读完 XMP 之后填（判据需要 `crs:HasSettings`
    /// 与同名 `.acr`，本模块不该知道这些细节）。
    #[serde(default)]
    pub retouched: bool,
    /// XMP 里记的调色（命令层填，`None` = 没读过 / 没记过）。
    ///
    /// **不能省**：调色面板的基线来自它。给 `None` 会让面板显示全 0，用户
    /// 以为没调过、点一下保存就把真实调色覆盖成 0 —— 与扫描路径
    /// （`extract_tone_from_xmp` → `toneSeed`）必须同源。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tone: Option<crate::models::ToneAdjustments>,
    /// 相机参数。**配对 JPG 优先**，没有 JPG 才读主路径。
    ///
    /// 实测（24MP：ARW 25MB / JPG 1.5MB）：JPG **0.14 ms/张**、RAW **11.1 ms/张**，
    /// 差 80 倍。扫描路径（`scanner.rs`）早就写着 prefer JPG，选片集没有理由
    /// 比扫描更慢 —— 也不该让同一张照片在文件夹视图有相机参数、在选片集没有。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exif: Option<crate::models::ExifData>,
    pub rating: u8,
    pub flag: String,
    pub label: String,
}

/// 把绝对路径转成「相对 album 目录」的形式；做不到就保留绝对路径。
///
/// 只用 `strip_prefix`（祖先关系），不拼 `..`：`..` 只在 album 与照片的相对
/// 位置不变时成立，用户把 album 拖到别处就全废；而「同子树」是最常见的摆放
/// （album 放在拍摄目录根部），跨盘/跨子树退回绝对路径是 LUMEN 同款取舍。
pub fn album_source(album_dir: &Path, photo: &Path) -> String {
    match photo.strip_prefix(album_dir) {
        Ok(rel) if !rel.as_os_str().is_empty() => rel.to_string_lossy().to_string(),
        _ => photo.to_string_lossy().to_string(),
    }
}

fn is_path_sep(b: u8) -> bool {
    b == b'\\' || b == b'/'
}

/// 跨平台判断字符串是否是 Windows 盘符绝对路径（`C:\...` 或 `C:/...`）。
fn is_windows_drive_abs(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && is_path_sep(bytes[2])
}

/// 校验 UNC 共享段 `host\share...`：主机名与共享名都必须非空且不得为 `.`/`..`/`?`。
fn is_valid_unc_host_share(rest: &str) -> bool {
    let mut parts = rest.split(['/', '\\']);
    let Some(host) = parts.next() else {
        return false;
    };
    let Some(share) = parts.next() else {
        return false;
    };
    !host.is_empty()
        && !share.is_empty()
        && host != "."
        && host != ".."
        && host != "?"
        && share != "."
        && share != ".."
}

/// 跨平台判断字符串是否是「绝对路径」：
/// - 本地绝对路径：`C:\...`、`C:/...`、`/shoot/...`、`\\?\C:\...`
/// - 合法 UNC / NAS 共享路径：`\\NAS\share\...`、`//NAS/share/...`、`\\?\UNC\NAS\share\...`
fn is_absolute_album_path(raw: &str) -> bool {
    if is_windows_drive_abs(raw) {
        return true;
    }
    let bytes = raw.as_bytes();
    if bytes.len() >= 2 && bytes[0] == bytes[1] && is_path_sep(bytes[0]) {
        let rest = &raw[2..];
        if let Some(after_q) = rest.strip_prefix(r"?\").or_else(|| rest.strip_prefix("?/")) {
            if is_windows_drive_abs(after_q) {
                return true;
            }
            if after_q.len() >= 4
                && after_q[..3].eq_ignore_ascii_case("UNC")
                && is_path_sep(after_q.as_bytes()[3])
            {
                return is_valid_unc_host_share(&after_q[4..]);
            }
            return false;
        }
        return is_valid_unc_host_share(rest);
    }
    bytes.first() == Some(&b'/')
}

/// 校验选片集中的单条路径（主路径 `source` 或配对 `jpg`）。
///
/// 放行：
/// - 相对路径（`wedding/DSC1.ARW`、`wedding\DSC1.ARW`、含 `..` 的文件名如 `a..b.jpg`）；
/// - 本地绝对路径（`C:\shoot\DSC2.ARW`、`/shoot/DSC2.ARW`、`\\?\C:\shoot\DSC2.ARW`）；
/// - 合法 NAS / SMB UNC 共享路径（`\\NAS\Photos\...`、`//NAS/Photos/...`、`\\?\UNC\NAS\Photos\...`）。
///
/// 拒绝：
/// - 空字符串或纯空白、NUL 字节（`\0`）；
/// - Windows 设备与非文件系统命名空间路径（`\\.\...`、`\\?\GLOBALROOT\...`、`\\?\pipe\...` 等）；
/// - 残缺或混用斜杠前缀的 UNC（`\\`、`\\NAS`、`\\NAS\`、`\/...`、`/\...`）；
/// - Windows 根相对路径（单反斜杠 `\...`）与盘符相对路径（`C:...` 无分隔符）；
/// - 任意位置上的 `..` 上级目录遍历段（同时检查 `/`、`\` 与 `Component::ParentDir`）。
pub fn validate_album_path(raw: &str) -> Result<(), String> {
    if raw.trim().is_empty() {
        return Err("选片集包含空路径".to_string());
    }
    if raw.contains('\0') {
        return Err("选片集路径包含非法 NUL 字节".to_string());
    }
    let bytes = raw.as_bytes();
    if bytes.len() >= 2 && is_path_sep(bytes[0]) && is_path_sep(bytes[1]) {
        if bytes[0] != bytes[1] {
            return Err(format!("选片集路径前缀非法: {raw}"));
        }
        let rest = &raw[2..];
        if rest == "." || rest.starts_with(r".\") || rest.starts_with("./") {
            return Err(format!("选片集不允许 Windows 设备路径: {raw}"));
        }
        if rest == "?" || rest.starts_with(r"?\") || rest.starts_with("?/") {
            let after_q = rest.get(2..).unwrap_or("");
            if is_windows_drive_abs(after_q) {
                // `\\?\C:\...` 合法超长本地路径，继续做 `..` 段检查
            } else if after_q.len() >= 4
                && after_q[..3].eq_ignore_ascii_case("UNC")
                && is_path_sep(after_q.as_bytes()[3])
            {
                if !is_valid_unc_host_share(&after_q[4..]) {
                    return Err(format!("选片集 UNC 路径不完整: {raw}"));
                }
            } else {
                return Err(format!("选片集不允许 Windows 设备或命名空间路径: {raw}"));
            }
        } else if !is_valid_unc_host_share(rest) {
            return Err(format!("选片集 UNC 路径不完整: {raw}"));
        }
    } else if bytes.first() == Some(&b'\\') {
        return Err(format!("选片集不允许根相对路径: {raw}"));
    } else if bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && !bytes.get(2).copied().is_some_and(is_path_sep)
    {
        return Err(format!("选片集不允许盘符相对路径: {raw}"));
    }

    let has_parent_dir = raw.split(['/', '\\']).any(|seg| seg == "..")
        || Path::new(raw)
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir));
    if has_parent_dir {
        return Err(format!("选片集不允许路径越界（..）: {raw}"));
    }
    Ok(())
}

/// 把 `source` 解析成绝对路径：绝对路径（含合法 NAS UNC）原样返回，
/// 相对路径按 album 目录展开并校验留在 `album_dir` 内（已存在文件额外经 `canonicalize` 拦截符号链接逃逸）。
pub fn resolve_source(album_dir: &Path, source: &str) -> Result<PathBuf, String> {
    validate_album_path(source)?;
    let p = Path::new(source);
    if p.is_absolute() || is_absolute_album_path(source) {
        return Ok(p.to_path_buf());
    }
    let base_dir = if album_dir.as_os_str().is_empty() {
        Path::new(".")
    } else {
        album_dir
    };
    let joined = base_dir.join(p);
    if let Ok(canon_target) = fs::canonicalize(&joined) {
        let canon_dir = fs::canonicalize(base_dir)
            .map_err(|e| format!("无法解析选片集目录 {}: {e}", base_dir.display()))?;
        if !canon_target.starts_with(&canon_dir) {
            return Err(format!(
                "选片集相对路径通过符号链接逃逸出选片集目录: {source}"
            ));
        }
    }
    Ok(joined)
}

/// 主路径是不是 RAW。扩展名表只在 `scanner` 里有一份 —— 选片集不该再抄一遍。
fn is_raw_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(crate::scanner::is_raw_extension)
        .unwrap_or(false)
}

/// 校验文档数量（写之前与读之后都要过，前端不该是唯一的守门人）。
pub fn check_document_count(n: usize) -> Result<(), String> {
    if n > ALBUM_MAX_DOCUMENTS {
        return Err(format!(
            "选片集最多 {} 张，当前 {} 张。选片集是「清单」不是图库，再多请拆成多个。",
            ALBUM_MAX_DOCUMENTS, n
        ));
    }
    Ok(())
}

/// 校验文件体积（读之前）。纯函数，便于用假数字测边界而不造 128MB 文件。
pub fn check_file_size(bytes: u64) -> Result<(), String> {
    if bytes > ALBUM_MAX_BYTES {
        return Err(format!(
            "选片集文件过大（{} MB，上限 {} MB）",
            bytes / (1024 * 1024),
            ALBUM_MAX_BYTES / (1024 * 1024)
        ));
    }
    Ok(())
}

/// 原子写：先写 `<name>.tmp<pid>_<seq>` 再 rename 覆盖。
///
/// 不建父目录：路径来自「另存为」对话框，目录一定已存在；悄悄建目录会让
/// 「保存到不存在的盘」变成静默成功。
pub fn write_album(path: &Path, docs: &[AlbumDoc]) -> Result<(), String> {
    check_document_count(docs.len())?;
    for d in docs {
        validate_album_path(&d.source)?;
        if let Some(jpg) = d.jpg.as_deref() {
            validate_album_path(jpg)?;
        }
    }
    let payload = AlbumFile {
        application: ALBUM_APPLICATION.to_string(),
        version: ALBUM_VERSION,
        documents: docs.to_vec(),
    };
    let json = serde_json::to_string_pretty(&payload).map_err(|e| format!("序列化失败: {e}"))?;
    check_file_size(json.len() as u64)?;

    let file_name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .ok_or_else(|| format!("选片集路径非法: {}", path.display()))?;
    // 临时名带 `.tmp<pid>_<seq>` 后缀：既不会被选片集文件选择框误认，
    // 也不会在同进程多线程/多进程并发保存同一 target 时互相覆盖（issue #135）。
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_file_name(format!("{file_name}.tmp{}_{}", std::process::id(), seq));
    fs::write(&tmp, json.as_bytes()).map_err(|e| {
        let _ = fs::remove_file(&tmp); // 尽力清理残留
        format!("写入临时文件失败: {e}")
    })?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp); // 别把半成品留在用户目录里
        format!("替换选片集失败: {e}")
    })?;
    Ok(())
}

/// 读：体积 → 解析 → application/version/数量 三道校验。
pub fn read_album(path: &Path) -> Result<Vec<AlbumDoc>, String> {
    let bytes = fs::metadata(path).map_err(|e| format!("读取选片集失败: {e}"))?.len();
    check_file_size(bytes)?;

    let text = fs::read_to_string(path).map_err(|e| format!("读取选片集失败: {e}"))?;
    let parsed: AlbumFile =
        serde_json::from_str(&text).map_err(|e| format!("不是有效的选片集文件: {e}"))?;

    if parsed.application != ALBUM_APPLICATION {
        return Err(format!(
            "不是本应用的选片集（application = {:?}）",
            parsed.application
        ));
    }
    if parsed.version != ALBUM_VERSION {
        return Err(format!(
            "选片集版本 {} 不受支持（当前支持 {}）",
            parsed.version, ALBUM_VERSION
        ));
    }
    check_document_count(parsed.documents.len())?;
    for d in &parsed.documents {
        validate_album_path(&d.source)?;
        if let Some(jpg) = d.jpg.as_deref() {
            validate_album_path(jpg)?;
        }
    }
    Ok(parsed.documents)
}

/// 逐条 stat：缺失只标 `exists=false`，绝不中断；
/// 非法路径或符号链接逃逸显式返回 `Err`，不静默丢弃。
pub fn resolve_documents(album_path: &Path, docs: &[AlbumDoc]) -> Result<Vec<ResolvedDoc>, String> {
    let dir = album_dir(album_path);
    let one = |d: &AlbumDoc| -> Result<ResolvedDoc, String> {
        let resolved = resolve_source(dir, &d.source)?;
        let jpg = match d.jpg.as_deref() {
            Some(s) => Some(resolve_source(dir, s)?),
            None => None,
        };
        let meta = fs::metadata(&resolved).ok().filter(|m| m.is_file());
        let jpg_meta = jpg
            .as_ref()
            .and_then(|p| fs::metadata(p).ok().filter(|m| m.is_file()));
        // EXIF：与扫描/水印同一顺序（ADR-010，issue #144）—— 配对 JPG 优先，
        // 坏了回落主路径。stat 守卫保留：选片集记录可能指向已删文件，
        // 不存在的路径不进读取（存在性另喂 exists/jpg_exists 字段）。
        let jpg_path = jpg.as_deref().filter(|_| jpg_meta.is_some());
        let raw_path = Some(resolved.as_path()).filter(|_| meta.is_some());
        let exif = crate::scanner::read_exif_preferring_jpg(jpg_path, raw_path);
        Ok(ResolvedDoc {
            source: d.source.clone(),
            exists: meta.is_some(),
            is_raw: is_raw_path(&resolved),
            size: meta.as_ref().map(|m| m.len()).unwrap_or(0),
            mtime: crate::clock::mtime_u64(
                crate::clock::MtimeInput::Metadata(meta.as_ref()),
                crate::clock::MtimeUnit::Secs,
                0,
            ),
            path: resolved.to_string_lossy().to_string(),
            // 配对 JPG 只有**真的在磁盘上**才算数：记着路径但文件已被删，
            // 前端拿到一个不存在的 jpg 会渲染成破图，比没有更糟。
            jpg_path: jpg
                .filter(|_| jpg_meta.is_some())
                .map(|p| p.to_string_lossy().to_string()),
            jpg_exists: jpg_meta.is_some(),
            jpg_size: jpg_meta.as_ref().map(|m| m.len()).unwrap_or(0),
            jpg_mtime: crate::clock::mtime_u64(
                crate::clock::MtimeInput::Metadata(jpg_meta.as_ref()),
                crate::clock::MtimeUnit::Secs,
                0,
            ),
            // 命令层读完 XMP 再填（本模块不碰 XMP）。
            has_xmp: false,
            has_acr: false,
            retouched: false,
            tone: None,
            exif,
            rating: d.rating,
            flag: d.flag.clone(),
            label: d.label.clone(),
        })
    };
    match exif_pool() {
        // `par_iter().map().collect::<Result<Vec<_>, _>>()` **保序**（rayon 对
        // indexed iterator 的保证），所以返回顺序与 `docs` 一致 —— 前端按下标认照片，
        // 乱序就张冠李戴；遇到非法路径或符号链接逃逸显式返回 `Err`。
        Some(pool) => pool.install(|| docs.par_iter().map(one).collect()),
        None => docs.iter().map(one).collect(),
    }
}

/// 读 EXIF 用的线程池（8 线程，进程内只建一次）。
///
/// **为什么并行**：EXIF 读取是整文件读，一张 24MP RAW 是 25MB。实测 125 张
/// （3.13 GB，SSD）：
///
/// | | 串行 | 8 线程 | 20 线程 |
/// |---|---|---|---|
/// | 冷缓存（首次打开） | 3516 ms（28.1/张） | — | 392 ms（3.1/张） |
/// | 热缓存 | 1554 ms（12.4/张） | 354 ms（2.8/张） | 314 ms（2.5/张） |
///
/// 8 → 20 线程只再省 13%，但同时在读的文件从 8 个变 20 个（峰值内存
/// 8×25MB → 20×25MB）。取 8：拿到绝大部分收益，不把内存拉满。
///
/// 用**局部池**而不是全局池：不占别的模块（以后可能用 rayon）的线程，也不依赖
/// `build_global` 只能成功一次这个约束。建池失败（线程创建不了）时回退串行 ——
/// 打开选片集不该因为「开不出线程」而失败。
fn exif_pool() -> Option<&'static rayon::ThreadPool> {
    static POOL: OnceLock<Option<rayon::ThreadPool>> = OnceLock::new();
    POOL.get_or_init(|| {
        rayon::ThreadPoolBuilder::new()
            .num_threads(8)
            .thread_name(|i| format!("album-exif-{i}"))
            .build()
            .ok()
    })
    .as_ref()
}

/// 保存时的一条输入：主路径 + 可选配对 JPG + 三项状态。
pub struct AlbumEntryInput {
    /// 主路径（RAW 优先，与 `groupPath` 同序）。
    pub path: PathBuf,
    /// 配对 JPG；主路径本身就是 JPG 时为 `None`。
    pub jpg: Option<PathBuf>,
    pub rating: u8,
    pub flag: String,
    pub label: String,
}

/// 把「当前这批照片」转成文档：路径相对化 + 状态原样带上。
pub fn to_documents(album_path: &Path, items: &[AlbumEntryInput]) -> Vec<AlbumDoc> {
    let dir = album_dir(album_path);
    items
        .iter()
        .map(|it| AlbumDoc {
            source: album_source(dir, &it.path),
            jpg: it.jpg.as_ref().map(|p| album_source(dir, p)),
            rating: it.rating,
            flag: it.flag.clone(),
            label: it.label.clone(),
        })
        .collect()
}

/// album 文件所在目录（相对路径的基准）。取不到父目录或父目录为空时用 `.`。
fn album_dir(album_path: &Path) -> &Path {
    match album_path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn scratch(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "gallery_album_{}_{}_{}",
            tag,
            std::process::id(),
            nanos
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn doc(src: &str, rating: u8, flag: &str, label: &str) -> AlbumDoc {
        AlbumDoc {
            source: src.to_string(),
            jpg: None,
            rating,
            flag: flag.to_string(),
            label: label.to_string(),
        }
    }

    /// 一条输入：主路径 + 无配对 JPG。
    fn entry(path: PathBuf, rating: u8, flag: &str, label: &str) -> AlbumEntryInput {
        AlbumEntryInput {
            path,
            jpg: None,
            rating,
            flag: flag.to_string(),
            label: label.to_string(),
        }
    }

    #[test]
    fn round_trip_keeps_every_field() {
        let dir = scratch("rt");
        let album = dir.join("pick.galleryalbum");
        let docs = vec![
            doc("a/1.ARW", 5, "pick", "Red"),
            doc("b/2.JPG", 0, "none", ""),
            doc("c/3.ARW", 2, "reject", "Purple"),
        ];
        write_album(&album, &docs).unwrap();
        assert_eq!(read_album(&album).unwrap(), docs);
    }

    #[test]
    fn write_leaves_no_tmp_and_replaces_previous() {
        let dir = scratch("atomic");
        let album = dir.join("a.galleryalbum");
        write_album(&album, &[doc("one.ARW", 1, "pick", "")]).unwrap();
        write_album(&album, &[doc("two.ARW", 2, "reject", "Blue")]).unwrap();

        let names: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names, vec!["a.galleryalbum".to_string()], "不得残留 tmp");

        let back = read_album(&album).unwrap();
        assert_eq!(back.len(), 1, "覆盖写必须整份替换，不是追加");
        assert_eq!(back[0].source, "two.ARW");
    }

    /// issue #135 墓碑：同 target 多线程并发写不得互覆 tmp。
    /// 固定 `{file_name}.tmp` 时 N 个线程抢同一 tmp → 只有一次 rename 能
    /// 成功，其余 rename 抢不到文件返回 Err（或终值是交错的混合/截断内容）；
    /// pid_seq 命名下每次写均 Ok，终值必为一整份载荷（后落地 rename 原子替换）。
    #[test]
    fn concurrent_write_same_target_never_interleaves() {
        use std::sync::{Arc, Barrier};
        const THREADS: usize = 8;
        // 大载荷：拉长写入窗口、放大交错概率；条数卡在 2000 上限内。
        let big = |tag: char| -> Vec<AlbumDoc> {
            (0..1500)
                .map(|i| {
                    doc(
                        &format!("{tag}/{i:04}.ARW"),
                        5,
                        "pick",
                        &tag.to_string().repeat(300),
                    )
                })
                .collect()
        };
        let payloads: Vec<Arc<Vec<AlbumDoc>>> = ('a'..='h').map(|t| Arc::new(big(t))).collect();
        let dir = scratch("conc");
        let album = dir.join("c.galleryalbum");
        for _round in 0..10 {
            let barrier = Arc::new(Barrier::new(THREADS));
            let mut handles = Vec::new();
            for payload in &payloads {
                let payload = Arc::clone(payload);
                let barrier = Arc::clone(&barrier);
                let album = album.clone();
                handles.push(std::thread::spawn(move || {
                    barrier.wait();
                    write_album(&album, &payload)
                }));
            }
            for h in handles {
                h.join().expect("写线程不应 panic").expect("并发写均应成功");
            }
            let back = read_album(&album).expect("终值必须是完整可读的选片集，不得是混合/截断内容");
            assert!(
                payloads.iter().any(|p| back == **p),
                "终值必须恰为一整份载荷（后落地 rename 原子替换），不得是多份交错的混合物"
            );
        }
    }

    #[test]
    fn source_is_relative_when_photo_is_under_album_dir() {
        let dir = scratch("rel");
        let photo = dir.join("wedding").join("DSC1.ARW");
        // 期望值用 Path 拼，别写死分隔符
        let want = Path::new("wedding").join("DSC1.ARW");
        assert_eq!(album_source(&dir, &photo), want.to_string_lossy());
        // 解析回来必须是同一个绝对路径
        assert_eq!(
            resolve_source(&dir, &want.to_string_lossy()).unwrap(),
            photo
        );
    }

    #[test]
    fn source_is_absolute_when_not_under_album_dir() {
        let dir = scratch("abs");
        let elsewhere = scratch("abs_other");
        let photo = elsewhere.join("DSC2.ARW");
        let source = album_source(&dir, &photo);
        assert!(Path::new(&source).is_absolute(), "跨子树必须退回绝对路径");
        assert_eq!(resolve_source(&dir, &source).unwrap(), photo);
    }

    /// issue #144 裁决：坏 JPG + 好 RAW → 选片集也回落 RAW（与扫描同序）。
    ///
    /// 旧 stat 分流 JPG 在场即停，坏 JPG 让整本选集 exif 全空；本用例先红后改。
    #[test]
    fn resolve_documents_corrupt_jpg_falls_back_to_raw_exif() {
        let dir = scratch("exif_fb");
        fs::write(dir.join("C0001.ARW"), crate::scanner::exif_test_blob("RAW")).unwrap();
        fs::write(dir.join("C0001.jpg"), b"not an image").unwrap();

        let album = dir.join("pick.galleryalbum");
        let docs = vec![AlbumDoc {
            source: "C0001.ARW".to_string(),
            jpg: Some("C0001.jpg".to_string()),
            rating: 0,
            flag: "none".to_string(),
            label: "".to_string(),
        }];
        write_album(&album, &docs).unwrap();

        let resolved = resolve_documents(&album, &docs).unwrap();
        assert_eq!(resolved.len(), 1);
        let exif = resolved[0]
            .exif
            .as_ref()
            .expect("坏 JPG 必须回落 RAW，exif 必须有值");
        assert_eq!(exif.camera_make.as_deref(), Some("RAW"));

        let _ = fs::remove_dir_all(&dir);
    }

    /// stat 守卫（issue #144）：jpg 字段记着但文件已删 → 不读 JPG，只读主路径。
    ///
    /// 复用 helper 不得把「磁盘上不存在」的路径塞进读取 —— 存在性仍由 stat 判。
    #[test]
    fn resolve_documents_missing_jpg_reads_main_path_only() {
        let dir = scratch("exif_stat");
        fs::write(dir.join("D0001.ARW"), crate::scanner::exif_test_blob("RAW")).unwrap();
        // 故意不写 D0001.jpg —— 记录里 jpg 字段在，磁盘上没有

        let album = dir.join("pick.galleryalbum");
        let docs = vec![AlbumDoc {
            source: "D0001.ARW".to_string(),
            jpg: Some("D0001.jpg".to_string()),
            rating: 0,
            flag: "none".to_string(),
            label: "".to_string(),
        }];
        write_album(&album, &docs).unwrap();

        let resolved = resolve_documents(&album, &docs).unwrap();
        assert_eq!(resolved.len(), 1);
        assert!(!resolved[0].jpg_exists, "前提：JPG 不在盘上");
        let exif = resolved[0]
            .exif
            .as_ref()
            .expect("JPG 缺失时必须读主路径 RAW");
        assert_eq!(exif.camera_make.as_deref(), Some("RAW"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_rejects_foreign_json() {
        let dir = scratch("foreign");
        let p = dir.join("x.json");
        fs::write(
            &p,
            r#"{"application":"Something Else","version":1,"documents":[]}"#,
        )
        .unwrap();
        let err = read_album(&p).expect_err("别的应用的文件必须拒绝");
        assert!(err.contains("不是本应用的选片集"), "实际: {err}");
    }

    #[test]
    fn read_rejects_unsupported_version() {
        let dir = scratch("ver");
        let p = dir.join("x.galleryalbum");
        fs::write(
            &p,
            format!(
                r#"{{"application":"{}","version":2,"documents":[]}}"#,
                ALBUM_APPLICATION
            ),
        )
        .unwrap();
        let err = read_album(&p).expect_err("未来版本必须拒绝而不是猜");
        assert!(err.contains("版本 2 不受支持"), "实际: {err}");
    }

    #[test]
    fn read_rejects_too_many_documents() {
        let dir = scratch("many");
        let p = dir.join("x.galleryalbum");
        let docs: Vec<AlbumDoc> = (0..=ALBUM_MAX_DOCUMENTS)
            .map(|i| doc(&format!("{i}.ARW"), 0, "none", ""))
            .collect();
        let payload = AlbumFile {
            application: ALBUM_APPLICATION.to_string(),
            version: ALBUM_VERSION,
            documents: docs,
        };
        fs::write(&p, serde_json::to_string(&payload).unwrap()).unwrap();
        let err = read_album(&p).expect_err("超量必须拒绝");
        assert!(err.contains("最多 2000 张"), "实际: {err}");
    }

    #[test]
    fn write_rejects_too_many_documents() {
        let dir = scratch("write_many");
        let docs: Vec<AlbumDoc> = (0..=ALBUM_MAX_DOCUMENTS)
            .map(|i| doc(&format!("{i}.ARW"), 0, "none", ""))
            .collect();
        let err = write_album(&dir.join("a.galleryalbum"), &docs).expect_err("超量必须拒绝");
        assert!(err.contains("最多 2000 张"), "实际: {err}");
    }

    #[test]
    fn size_limit_boundary() {
        assert!(check_file_size(ALBUM_MAX_BYTES).is_ok(), "刚好等于上限应放行");
        let err = check_file_size(ALBUM_MAX_BYTES + 1).expect_err("超 1 字节就该拒绝");
        assert!(err.contains("过大"), "实际: {err}");
    }

    #[test]
    fn resolve_reports_missing_without_blocking_others() {
        let dir = scratch("missing");
        let album = dir.join("a.galleryalbum");
        let present = dir.join("here.ARW");
        fs::write(&present, b"x").unwrap();
        let docs = vec![
            doc("here.ARW", 4, "pick", "Green"),
            doc("gone.ARW", 0, "none", ""),
        ];
        let out = resolve_documents(&album, &docs).unwrap();
        assert_eq!(out.len(), 2, "缺失项也要留在结果里（要能列出来）");
        assert!(out[0].exists);
        assert!(!out[1].exists);
        assert!(out[1].path.ends_with("gone.ARW"));
    }

    #[test]
    fn resolve_accepts_absolute_source() {
        let dir = scratch("absdoc");
        let album = dir.join("a.galleryalbum");
        let other = scratch("absdoc_other").join("x.ARW");
        fs::write(&other, b"x").unwrap();
        let docs = vec![doc(&other.to_string_lossy(), 1, "pick", "")];
        let out = resolve_documents(&album, &docs).unwrap();
        assert!(out[0].exists, "绝对路径必须能直接解析");
        assert_eq!(PathBuf::from(&out[0].path), other);
    }

    #[test]
    fn empty_album_round_trips() {
        let dir = scratch("empty");
        let album = dir.join("e.galleryalbum");
        write_album(&album, &[]).unwrap();
        assert!(read_album(&album).unwrap().is_empty());
    }

    #[test]
    fn to_documents_relativizes_and_keeps_state() {
        let dir = scratch("todocs");
        let album = dir.join("a.galleryalbum");
        let items = vec![
            entry(dir.join("sub").join("a.ARW"), 3, "pick", "Red"),
            entry(dir.join("b.JPG"), 0, "none", ""),
        ];
        let docs = to_documents(&album, &items);
        assert_eq!(docs[0].source, Path::new("sub").join("a.ARW").to_string_lossy());
        assert_eq!(docs[0].rating, 3);
        assert_eq!(docs[0].flag, "pick");
        assert_eq!(docs[0].label, "Red");
        assert_eq!(docs[1].source, "b.JPG");
        assert_eq!(docs[0].jpg, None, "没有配对 JPG 时字段必须缺席");
    }

    #[test]
    fn paired_jpg_survives_round_trip_even_across_directories() {
        let dir = scratch("pair");
        let album = dir.join("pick.galleryalbum");
        // JPG / RAW 分目录是本应用的常规摆放，配对必须能跨目录
        let raw = dir.join("raw").join("DSC1.ARW");
        let jpg = dir.join("jpg").join("DSC1.JPG");
        fs::create_dir_all(raw.parent().unwrap()).unwrap();
        fs::create_dir_all(jpg.parent().unwrap()).unwrap();
        fs::write(&raw, b"r").unwrap();
        fs::write(&jpg, b"j").unwrap();

        let docs = to_documents(
            &album,
            &[AlbumEntryInput {
                path: raw.clone(),
                jpg: Some(jpg.clone()),
                rating: 2,
                flag: "pick".to_string(),
                label: String::new(),
            }],
        );
        write_album(&album, &docs).unwrap();
        let out = resolve_documents(&album, &read_album(&album).unwrap()).unwrap();

        assert_eq!(out[0].path, raw.to_string_lossy());
        assert_eq!(out[0].jpg_path.as_deref(), Some(jpg.to_string_lossy().as_ref()));
        assert!(out[0].jpg_exists, "文件在就必须标成存在");
        assert!(out[0].is_raw, ".ARW 必须判成 RAW");
    }

    #[test]
    fn missing_paired_jpg_is_reported_as_absent() {
        let dir = scratch("pairgone");
        let album = dir.join("a.galleryalbum");
        let raw = dir.join("DSC2.ARW");
        fs::write(&raw, b"r").unwrap();
        let docs = vec![AlbumDoc {
            source: "DSC2.ARW".to_string(),
            jpg: Some("DSC2.JPG".to_string()), // 记着，但磁盘上没有
            rating: 0,
            flag: "none".to_string(),
            label: String::new(),
        }];
        write_album(&album, &docs).unwrap();
        let out = resolve_documents(&album, &read_album(&album).unwrap()).unwrap();
        assert!(!out[0].jpg_exists);
        assert_eq!(out[0].jpg_path, None, "不存在的 JPG 不能交给前端（会渲染成破图）");
    }

    #[test]
    fn is_raw_follows_the_scanner_extension_table() {
        let dir = scratch("israw");
        let album = dir.join("a.galleryalbum");
        let mut docs = Vec::new();
        for name in ["a.ARW", "b.cr3", "c.NEF", "d.DNG", "e.JPG", "f.jpeg", "g.png"] {
            fs::write(dir.join(name), b"x").unwrap();
            docs.push(doc(name, 0, "none", ""));
        }
        let out = resolve_documents(&album, &docs).unwrap();
        let flags: Vec<bool> = out.iter().map(|d| d.is_raw).collect();
        assert_eq!(
            flags,
            vec![true, true, true, true, false, false, false],
            "RAW 判定必须与 scanner 的扩展名表一致（大小写不敏感）"
        );
    }

    #[test]
    fn has_xmp_is_left_to_the_command_layer() {
        let dir = scratch("hasxmp");
        let album = dir.join("a.galleryalbum");
        let raw = dir.join("a.ARW");
        fs::write(&raw, b"x").unwrap();
        let out = resolve_documents(&album, &[doc("a.ARW", 0, "none", "")]).unwrap();
        assert!(!out[0].has_xmp, "格式模块不读 XMP，一律 false");
    }

    /// 造一个最小 JPEG：只有 SOI + APP1(EXIF) + EOI，没有任何图像数据。
    ///
    /// `read_from_container` 只按容器格式找 APP1 段，不检查后面有没有图像数据，
    /// 所以这几个字节足够回答「读的是哪一份文件的 EXIF」。
    fn minimal_jpeg_with_exif(iso: u16) -> Vec<u8> {
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"II\x2a\x00");
        tiff.extend_from_slice(&8u32.to_le_bytes()); // IFD0 @ 8
        // IFD0：一条 ExifIFDPointer
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x8769u16.to_le_bytes());
        tiff.extend_from_slice(&4u16.to_le_bytes()); // LONG
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&26u32.to_le_bytes()); // ExifIFD @ 26
        tiff.extend_from_slice(&0u32.to_le_bytes());
        // ExifIFD：ISO / FNumber / ExposureTime
        tiff.extend_from_slice(&3u16.to_le_bytes());
        tiff.extend_from_slice(&0x8827u16.to_le_bytes()); // PhotographicSensitivity
        tiff.extend_from_slice(&3u16.to_le_bytes()); // SHORT
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&(iso as u32).to_le_bytes());
        tiff.extend_from_slice(&0x829Du16.to_le_bytes()); // FNumber
        tiff.extend_from_slice(&5u16.to_le_bytes()); // RATIONAL
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&68u32.to_le_bytes());
        tiff.extend_from_slice(&0x829Au16.to_le_bytes()); // ExposureTime
        tiff.extend_from_slice(&5u16.to_le_bytes());
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&76u32.to_le_bytes());
        tiff.extend_from_slice(&0u32.to_le_bytes());
        tiff.extend_from_slice(&28u32.to_le_bytes()); // f/2.8
        tiff.extend_from_slice(&10u32.to_le_bytes());
        tiff.extend_from_slice(&1u32.to_le_bytes()); // 1/500
        tiff.extend_from_slice(&500u32.to_le_bytes());
        assert_eq!(tiff.len(), 84);

        let mut out = vec![0xFF, 0xD8, 0xFF, 0xE1];
        out.extend_from_slice(&((2 + 6 + tiff.len()) as u16).to_be_bytes());
        out.extend_from_slice(b"Exif\x00\x00");
        out.extend_from_slice(&tiff);
        out.extend_from_slice(&[0xFF, 0xD9]);
        out
    }

    #[test]
    fn exif_is_read_from_the_paired_jpg_first() {
        // 配对 JPG 有 ISO 800，主路径（`.ARW` 后缀）是**读不出 EXIF 的字节**。
        // 实现若改成读主路径，这里会拿到 None。
        let dir = scratch("exif_jpg");
        let album = dir.join("a.galleryalbum");
        fs::write(dir.join("a.JPG"), minimal_jpeg_with_exif(800)).unwrap();
        fs::write(dir.join("a.ARW"), b"not an image").unwrap();
        let mut d = doc("a.ARW", 0, "none", "");
        d.jpg = Some("a.JPG".to_string());

        let out = resolve_documents(&album, &[d]).unwrap();
        let exif = out[0].exif.as_ref().expect("配对 JPG 里的 EXIF 要读出来");
        assert_eq!(exif.iso.as_deref(), Some("800"));
        assert_eq!(exif.aperture.as_deref(), Some("f/2.8"));
        assert_eq!(exif.shutter_speed.as_deref(), Some("1/500"));
    }

    #[test]
    fn exif_falls_back_to_the_source_without_a_paired_jpg() {
        // RAW_ONLY 组：没有配对 JPG 时兜底读主路径。
        let dir = scratch("exif_src");
        let album = dir.join("a.galleryalbum");
        fs::write(dir.join("a.ARW"), minimal_jpeg_with_exif(3200)).unwrap();
        let out = resolve_documents(&album, &[doc("a.ARW", 0, "none", "")]).unwrap();
        let exif = out[0].exif.as_ref().expect("没有 JPG 时应读主路径");
        assert_eq!(exif.iso.as_deref(), Some("3200"));
    }

    #[test]
    fn missing_files_have_no_exif() {
        // 主路径不存在时不该 panic，也不该编一个空 EXIF 出来。
        let dir = scratch("exif_none");
        let album = dir.join("a.galleryalbum");
        let out = resolve_documents(&album, &[doc("ghost.ARW", 0, "none", "")]).unwrap();
        assert!(out[0].exif.is_none());
    }

    #[test]
    fn parallel_resolution_keeps_the_document_order() {
        // 并行读 EXIF 之后，返回顺序必须与 `docs` 一致 —— 前端按下标认照片。
        // 实现若退化成「谁先读完谁在前」（比如误用 `par_bridge`），这条会红。
        // 20 条足够让 8 个线程真的并行起来。
        let dir = scratch("order");
        let album = dir.join("a.galleryalbum");
        let docs: Vec<AlbumDoc> = (0..20)
            .map(|i| {
                let name = format!("IMG_{i:03}.JPG");
                fs::write(dir.join(&name), minimal_jpeg_with_exif(100 + i as u16)).unwrap();
                doc(&name, 0, "none", "")
            })
            .collect();

        let out = resolve_documents(&album, &docs).unwrap();

        let got: Vec<&str> = out.iter().map(|d| d.source.as_str()).collect();
        let want: Vec<&str> = docs.iter().map(|d| d.source.as_str()).collect();
        assert_eq!(got, want, "并行后顺序必须与输入一致");

        // 顺带确认并行路径真的把 EXIF 读出来了（不是「顺序对了但活没干」）。
        for (i, d) in out.iter().enumerate() {
            assert_eq!(
                d.exif.as_ref().and_then(|e| e.iso.as_deref()),
                Some((100 + i).to_string().as_str()),
                "第 {i} 条的 ISO 应来自它自己那份文件"
            );
        }
    }

    #[test]
    fn missing_fields_default_to_empty() {
        let dir = scratch("defaults");
        let p = dir.join("x.galleryalbum");
        fs::write(
            &p,
            format!(
                r#"{{"application":"{}","version":1,"documents":[{{"source":"a.ARW"}}]}}"#,
                ALBUM_APPLICATION
            ),
        )
        .unwrap();
        let docs = read_album(&p).unwrap();
        assert_eq!(docs[0].rating, 0);
        assert_eq!(docs[0].flag, "", "缺省空串，由前端归一化成 none");
        assert_eq!(docs[0].label, "");
    }

    #[test]
    fn exif_pool_is_capped_at_eight_threads_and_reused() {
        // 8 是实测拐点：20 线程只再省 13%，但同时在读的文件从 8 个变 20 个。
        // 这条锁住配置，防止有人顺手调成 `current_num_threads()`（=20）。
        let pool = exif_pool().expect("线程池应能建起来");
        assert_eq!(pool.current_num_threads(), 8);
        // `OnceLock` 复用：反复打开选片集不该每次新建 8 个线程。
        assert!(
            std::ptr::eq(pool, exif_pool().expect("第二次也应拿到同一个池")),
            "池应只建一次"
        );
    }

    #[test]
    fn validate_album_path_allows_nas_unc_and_rejects_device_or_traversal_inputs() {
        let rejected = [
            "",
            "   ",
            "wedding/a\0b.jpg",
            "../outside-canary.jpg",
            r"..\outside-canary.jpg",
            "sub/../../outside.jpg",
            r"sub\..\..\outside.jpg",
            "..",
            r"\\NAS\Photos\..\..\secret.jpg",
            r"\\?\C:\shoot\..\secret.jpg",
            r"\\?\UNC\NAS\Photos\..\secret.jpg",
            r"\\.\pipe\foo",
            r"\\.\PhysicalDrive0",
            r"\\.\C$\secret.jpg",
            "//./pipe/foo",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1\a.jpg",
            r"\\?\pipe\foo",
            r"\\",
            "//",
            r"\\NAS",
            r"\\NAS\",
            "///etc/passwd",
            r"\/NAS/share/a.jpg",
            r"/\NAS\share\a.jpg",
            r"\root-relative.jpg",
            r"C:..\drive-relative.jpg",
            "C:drive-relative.jpg",
        ];
        for bad in rejected {
            assert!(
                validate_album_path(bad).is_err(),
                "应拒绝不安全路径: {bad:?}"
            );
        }

        let allowed = [
            "wedding/DSC1.ARW",
            r"wedding\DSC1.ARW",
            "wedding/a..b.jpg",
            r"C:\shoot\DSC2.ARW",
            "C:/shoot/DSC2.ARW",
            "/shoot/DSC2.ARW",
            r"\\NAS\Photos\wedding\DSC1.ARW",
            r"\\192.168.1.10\share\DSC1.ARW",
            "//NAS/Photos/wedding/DSC1.ARW",
            r"\\?\UNC\NAS\Photos\wedding\DSC1.ARW",
            r"\\?\C:\shoot\DSC2.ARW",
        ];
        for ok in allowed {
            assert!(
                validate_album_path(ok).is_ok(),
                "合法路径（含 NAS UNC）不应被误杀: {ok:?}"
            );
        }
    }

    #[test]
    fn resolve_source_preserves_nas_unc_as_absolute() {
        let dir = scratch("nas_unc");
        let nas = r"\\NAS\Photos\wedding\DSC1.ARW";
        assert_eq!(resolve_source(&dir, nas).unwrap(), PathBuf::from(nas));

        let extended_unc = r"\\?\UNC\NAS\Photos\wedding\DSC1.ARW";
        assert_eq!(
            resolve_source(&dir, extended_unc).unwrap(),
            PathBuf::from(extended_unc)
        );
    }

    #[test]
    fn read_album_rejects_traversal_and_device_paths_in_source_and_jpg() {
        let dir = scratch("read_unsafe");
        let bad_paths = [
            "../outside-canary.jpg",
            "sub/../../outside.jpg",
            r"\\NAS\share\..\..\outside.jpg",
            r"\\.\pipe\foo",
            r"\\.\C$\secret.jpg",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1\a.jpg",
        ];
        for (idx, bad) in bad_paths.iter().enumerate() {
            let p_src = dir.join(format!("src_{idx}.galleryalbum"));
            let payload_src = AlbumFile {
                application: ALBUM_APPLICATION.to_string(),
                version: ALBUM_VERSION,
                documents: vec![doc(bad, 0, "none", "")],
            };
            fs::write(&p_src, serde_json::to_string(&payload_src).unwrap()).unwrap();
            assert!(
                read_album(&p_src).is_err(),
                "read_album 必须拒绝非法 source: {bad}"
            );

            let p_jpg = dir.join(format!("jpg_{idx}.galleryalbum"));
            let payload_jpg = AlbumFile {
                application: ALBUM_APPLICATION.to_string(),
                version: ALBUM_VERSION,
                documents: vec![AlbumDoc {
                    source: "safe.ARW".to_string(),
                    jpg: Some((*bad).to_string()),
                    rating: 0,
                    flag: "none".to_string(),
                    label: String::new(),
                }],
            };
            fs::write(&p_jpg, serde_json::to_string(&payload_jpg).unwrap()).unwrap();
            assert!(
                read_album(&p_jpg).is_err(),
                "read_album 必须拒绝非法 jpg: {bad}"
            );
        }

        // 合法 NAS UNC 相册应正常读取，不误伤
        let p_nas = dir.join("nas.galleryalbum");
        let payload_nas = AlbumFile {
            application: ALBUM_APPLICATION.to_string(),
            version: ALBUM_VERSION,
            documents: vec![AlbumDoc {
                source: r"\\NAS\Photos\wedding\DSC1.ARW".to_string(),
                jpg: Some(r"\\NAS\Photos\wedding\DSC1.JPG".to_string()),
                rating: 3,
                flag: "pick".to_string(),
                label: String::new(),
            }],
        };
        fs::write(&p_nas, serde_json::to_string(&payload_nas).unwrap()).unwrap();
        let docs = read_album(&p_nas).expect("合法 NAS UNC 选片集不应被拒绝");
        assert_eq!(docs.len(), 1);
    }

    #[test]
    fn resolve_documents_returns_err_for_traversal_and_device_paths_instead_of_dropping() {
        let root = scratch("resolve_unsafe");
        let album_dir = root.join("album");
        fs::create_dir_all(&album_dir).unwrap();
        let outside = root.join("outside-canary.jpg");
        fs::write(&outside, minimal_jpeg_with_exif(6400)).unwrap();
        let valid_raw = album_dir.join("safe.ARW");
        fs::write(&valid_raw, b"not an image").unwrap();

        let album = album_dir.join("pick.galleryalbum");
        let bad_cases = [
            doc("../outside-canary.jpg", 0, "none", ""),
            doc("sub/../../outside-canary.jpg", 0, "none", ""),
            doc(r"\\.\pipe\foo", 0, "none", ""),
            doc(
                r"\\?\GLOBALROOT\Device\HarddiskVolume1\a.jpg",
                0,
                "none",
                "",
            ),
            AlbumDoc {
                source: "safe.ARW".to_string(),
                jpg: Some("../outside-canary.jpg".to_string()),
                rating: 0,
                flag: "none".to_string(),
                label: String::new(),
            },
            AlbumDoc {
                source: "safe.ARW".to_string(),
                jpg: Some(r"\\.\pipe\foo".to_string()),
                rating: 0,
                flag: "none".to_string(),
                label: String::new(),
            },
        ];

        for bad in bad_cases {
            assert!(
                resolve_documents(&album, &[bad.clone()]).is_err(),
                "resolve_documents 必须显式报错而不是静默丢弃: {:?}",
                bad
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn resolve_blocks_symlink_escape_for_source_and_jpg() {
        use std::os::unix::fs::symlink;

        let root = scratch("symlink_escape");
        let album_dir = root.join("album");
        fs::create_dir_all(&album_dir).unwrap();
        let outside = root.join("secret.jpg");
        fs::write(&outside, minimal_jpeg_with_exif(1600)).unwrap();
        let inside = album_dir.join("real.ARW");
        fs::write(&inside, b"not an image").unwrap();

        let evil_link = album_dir.join("link.jpg");
        symlink(&outside, &evil_link).unwrap();
        let safe_link = album_dir.join("inside_link.ARW");
        symlink(&inside, &safe_link).unwrap();

        assert!(
            resolve_source(&album_dir, "link.jpg").is_err(),
            "指向 album_dir 外的符号链接必须拒绝"
        );
        assert!(
            resolve_source(&album_dir, "inside_link.ARW").is_ok(),
            "指向 album_dir 内的符号链接应放行"
        );

        let album = album_dir.join("pick.galleryalbum");
        let err_src = resolve_documents(&album, &[doc("link.jpg", 0, "none", "")])
            .expect_err("符号链接逃逸的主路径必须显式返回 Err");
        assert!(err_src.contains("符号链接"), "实际: {err_src}");

        let err_jpg = resolve_documents(
            &album,
            &[AlbumDoc {
                source: "real.ARW".to_string(),
                jpg: Some("link.jpg".to_string()),
                rating: 0,
                flag: "none".to_string(),
                label: String::new(),
            }],
        )
        .expect_err("符号链接逃逸的配对 JPG 必须显式返回 Err，不得静默丢弃");
        assert!(err_jpg.contains("符号链接"), "实际: {err_jpg}");
    }

    /// 真实 RAW_ONLY 集合的打开耗时（没有配对 JPG，只能读主路径）。
    ///
    /// 这是并行化瞄准的最坏情况：125 张 24MP ARW = 3.13 GB。
    /// `GALLERY_BENCH_DIR` 指到任意「ARW + JPG 配对」的拍摄目录即可。
    #[test]
    #[ignore = "基准测量：真实 ARW，需 --ignored 明确触发"]
    fn bench_resolve_raw_only() {
        let dir = PathBuf::from(std::env::var("GALLERY_BENCH_DIR").unwrap_or_else(|_| {
            "C:/Users/VerNe/Pictures/Camera Roll/2026年8月29日-新桥市民广场格温".into()
        }));
        let mut raws: Vec<PathBuf> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.extension()
                    .and_then(|x| x.to_str())
                    .map(|x| x.eq_ignore_ascii_case("ARW"))
                    .unwrap_or(false)
            })
            .collect();
        raws.sort();
        assert!(!raws.is_empty(), "{} 里没有 ARW", dir.display());

        let album = dir.join("bench.galleryalbum");
        let docs: Vec<AlbumDoc> = raws
            .iter()
            .map(|p| AlbumDoc {
                source: p.file_name().unwrap().to_string_lossy().to_string(),
                jpg: None, // 关键：RAW_ONLY，强制走主路径
                rating: 0,
                flag: "none".into(),
                label: String::new(),
            })
            .collect();

        // 跑两轮：第 1 轮接近冷缓存（用户首次打开），第 2 轮热缓存。
        for round in 1..=2 {
            let t = std::time::Instant::now();
            let out = resolve_documents(&album, &docs).unwrap();
            let ms = t.elapsed().as_secs_f64() * 1000.0;
            let hit = out.iter().filter(|d| d.exif.is_some()).count();
            println!(
                "[bench] RAW_ONLY 第{round}轮 {} 张 {ms:.0} ms（{:.2} ms/张）/ EXIF 命中 {hit}",
                docs.len(),
                ms / docs.len() as f64
            );
            assert_eq!(hit, docs.len(), "每一张都该读出 EXIF");
        }
    }
}
