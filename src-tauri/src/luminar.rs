use image::ImageEncoder;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};

/// Locate Luminar AI executable path via Windows registry or default install directory
pub fn find_luminar_executable() -> Option<PathBuf> {
    // 1. Query HKLM\SOFTWARE\Skylum\Luminar AI
    #[cfg(target_os = "windows")]
    {
        if let Ok(output) = crate::proc::silent("reg")
            .args([
                "query",
                r"HKLM\SOFTWARE\Skylum\Luminar AI",
                "/v",
                "ApplicationPath",
            ])
            .output()
        {
            if output.status.success() {
                let stdout = String::from_utf8_lossy(&output.stdout);
                for line in stdout.lines() {
                    if line.contains("ApplicationPath") {
                        let parts: Vec<&str> = line.split("REG_SZ").collect();
                        if parts.len() >= 2 {
                            let p = PathBuf::from(parts[1].trim());
                            if p.exists() {
                                return Some(p);
                            }
                        }
                    }
                }
            }
        }

        // 2. Query HKCU\SOFTWARE\Skylum\Luminar AI
        if let Ok(output) = crate::proc::silent("reg")
            .args([
                "query",
                r"HKCU\SOFTWARE\Skylum\Luminar AI",
                "/v",
                "ApplicationPath",
            ])
            .output()
        {
            if output.status.success() {
                let stdout = String::from_utf8_lossy(&output.stdout);
                for line in stdout.lines() {
                    if line.contains("ApplicationPath") {
                        let parts: Vec<&str> = line.split("REG_SZ").collect();
                        if parts.len() >= 2 {
                            let p = PathBuf::from(parts[1].trim());
                            if p.exists() {
                                return Some(p);
                            }
                        }
                    }
                }
            }
        }
    }

    // 3. Fallback standard default installation path
    let default_path = PathBuf::from(r"C:\Program Files\Skylum\Luminar AI\Luminar AI.exe");
    if default_path.exists() {
        return Some(default_path);
    }

    None
}

/// Luminar AI 插件模式的启动参数（issue #225 / #229 / #231 / #233）。
///
/// `LuminarAI.8bf` 的协议模板是：
/// `"<exe>" "<target>" photoshop "<original>" origname "<base64-utf7>" document "<doc>" display_dialog true`
///
/// 三个槽位的真实语义（对 `Common.Plugin.dll` 的 `PluginManager.Initialize`
/// 做 IL 反编译确认，issue #233）：
/// - `photoshop` 的值是 **原图完整路径**，Luminar 把它存为 `OriginalImagePath`；
///   传 `Photoshop.exe` 会让它拿 exe 当图片，画布空白且缩放 0%。
/// - `origname` 的值会先 `EncodingHelper.Base64ToUtf7` 再取文件名；传裸文件名
///   会解码失败，画布能出来但旁边仍弹 `Something bad happened while processing image`。
/// - `document` 的值只要 `File.Exists` 为真就进入 Smart Object 模式；传原图会让
///   画布空白。这里传一个启动前清理过的不存在临时 `.psd` 哨兵，退出后再删除。
///
/// `target` 是协议占位/输出基名，实际成果名是原图 stem + `_LuminarAI-edit.tif`；
/// `document` 也被 Luminar 当作 Smart Object 落盘路径，所以哨兵必须放在临时目录。
fn luminar_plugin_args(target: &Path, orig_path: &Path, document_sentinel: &Path) -> Vec<OsString> {
    let orig_name = orig_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("image");
    vec![
        target.as_os_str().to_os_string(),
        OsString::from("photoshop"),
        orig_path.as_os_str().to_os_string(),
        OsString::from("origname"),
        OsString::from(base64_utf7(orig_name)),
        OsString::from("document"),
        document_sentinel.as_os_str().to_os_string(),
        OsString::from("display_dialog"),
        OsString::from("true"),
    ]
}

/// Base64(UTF-7) —— Luminar 的 `origname` 槽要求的编码（issue #233）。
///
/// Luminar 用 .NET `Encoding.UTF7` 解码。Windows 只有 CP_UTF7 能生成标准
/// UTF-7；不能拿 UTF-8 近似，否则中文文件名会解码成乱码。这里直接走
/// `WideCharToMultiByte(65000)`，避免为一个编码引入额外依赖。
fn base64_utf7(value: &str) -> String {
    let bytes = utf7_bytes(value);
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0];
        let b1 = chunk.get(1).copied().unwrap_or(0);
        let b2 = chunk.get(2).copied().unwrap_or(0);
        out.push(B64[(b0 >> 2) as usize]);
        out.push(B64[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize]);
        out.push(if chunk.len() > 1 {
            B64[(((b1 & 0x0F) << 2) | (b2 >> 6)) as usize]
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            B64[(b2 & 0x3F) as usize]
        } else {
            '='
        });
    }
    out
}

const B64: [char; 64] = [
    'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S',
    'T', 'U', 'V', 'W', 'X', 'Y', 'Z', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l',
    'm', 'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z', '0', '1', '2', '3', '4',
    '5', '6', '7', '8', '9', '+', '/',
];

#[cfg(target_os = "windows")]
fn utf7_bytes(value: &str) -> Vec<u8> {
    #[link(name = "kernel32")]
    extern "system" {
        fn WideCharToMultiByte(
            code_page: u32,
            flags: u32,
            wide_char_str: *const u16,
            wide_char_count: i32,
            multi_byte_str: *mut u8,
            multi_byte_count: i32,
            default_char: *const u8,
            used_default_char: *mut i32,
        ) -> i32;
    }

    let wide: Vec<u16> = value.encode_utf16().collect();
    let mut out = vec![0u8; wide.len() * 4 + 16];
    let len = unsafe {
        WideCharToMultiByte(
            65000, // CP_UTF7
            0,
            wide.as_ptr(),
            wide.len() as i32,
            out.as_mut_ptr(),
            out.len() as i32,
            std::ptr::null(),
            std::ptr::null_mut(),
        )
    };
    if len <= 0 {
        // 理论上 CP_UTF7 不会失败；失败时退回 ASCII 字节，至少保留相机文件名。
        return value.as_bytes().to_vec();
    }
    out.truncate(len as usize);
    out
}

#[cfg(not(target_os = "windows"))]
fn utf7_bytes(value: &str) -> Vec<u8> {
    value.as_bytes().to_vec()
}

/// Luminar 的 `target` 占位路径：必须保留原图 stem、扩展名固定 `.tif`。
/// `PhotoshopPlugin.GetResultPath` 用它推导 `<stem>_LuminarAI-edit.tif`
/// （issue #233）；传原图 JPG/ARW 会把成果扩展名带偏。
fn luminar_target_path(parent_dir: &Path, stem: &str) -> PathBuf {
    parent_dir.join(format!("{}.tif", stem))
}

/// Luminar 实际落盘路径：原图 stem + `_LuminarAI-edit.tif`（issue #233）。
fn luminar_result_path(parent_dir: &Path, stem: &str) -> PathBuf {
    parent_dir.join(format!("{}_LuminarAI-edit.tif", stem))
}

/// issue #235：`PhotoshopPlugin.GetResultPath` 只返回文件名，Luminar 用原图
/// 目录落盘，所以成果通常已经在 `final_result`；只有旧版/异常路径才落在
/// `temp_result`。只接受本次启动后新写出的文件，避免把上一次的成果当成这次
/// 的成功（用户在本次编辑里取消时旧文件还在）。
fn resolve_luminar_result(
    final_result: &Path,
    temp_result: &Path,
    started_at: std::time::SystemTime,
) -> Result<PathBuf, String> {
    let is_fresh = |path: &Path| {
        path.metadata()
            .and_then(|m| m.modified())
            .map(|m| m >= started_at)
            .unwrap_or(false)
    };

    if is_fresh(final_result) {
        return Ok(final_result.to_path_buf());
    }
    if is_fresh(temp_result) {
        fs::copy(temp_result, final_result).map_err(|e| {
            format!(
                "Luminar 成果文件回传失败 {} -> {}: {}",
                temp_result.display(),
                final_result.display(),
                e
            )
        })?;
        return Ok(final_result.to_path_buf());
    }
    Err(format!(
        "用户在 Luminar AI 中取消或未生成成果文件（原图目录 {}、临时目录 {} 均无本次新成果）",
        final_result.display(),
        temp_result.display()
    ))
}

/// Luminar 的 Photoshop 插件协议要求 `target` 指向一张真实可解码的 TIFF
/// （`ImageReader::getImageSize` 会直接打开它；传 JPG/ARW 改名会报
/// `TIFF directory is missing required "ImageLength"`，画布空白或进程崩溃）。
/// RAW 没有配对 JPG 时无法在 Rust 侧解码，给出可执行的下一步而不是空画布。
fn luminar_target_source(file_path: &Path) -> Result<PathBuf, String> {
    let is_raw = file_path
        .extension()
        .and_then(|e| e.to_str())
        .map(crate::scanner::is_raw_extension)
        .unwrap_or(false);
    if !is_raw {
        return Ok(file_path.to_path_buf());
    }

    let stem = file_path
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or_else(|| format!("RAW 文件名无法识别: {}", file_path.display()))?;
    let parent = file_path.parent().unwrap_or_else(|| Path::new("."));
    let mut paired = fs::read_dir(parent)
        .map_err(|e| format!("读取 RAW 所在目录失败: {}", e))?
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .find(|path| {
            path.is_file()
                && path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .is_some_and(|s| s.eq_ignore_ascii_case(stem))
                && path.extension().and_then(|e| e.to_str()).is_some_and(|e| {
                    e.eq_ignore_ascii_case("jpg") || e.eq_ignore_ascii_case("jpeg")
                })
        });

    paired.take().ok_or_else(|| {
        format!(
            "Luminar 编辑 RAW 需要同名的 JPG 作为渲染底稿，但目录中没有找到 {}.jpg / {}.jpeg（{}）。请同时导入配对 JPG 后再试，或直接对 JPG 使用 Luminar。",
            stem,
            stem,
            parent.display()
        )
    })
}

/// 把原图 / 配对 JPG 转成 Luminar 能打开的 TIFF 底稿（LZW 压缩，避免
/// 24MP 未压缩 TIFF 写出 70MB+）。这一步只写临时目录，不碰用户照片目录。
fn prepare_luminar_target(source: &Path, target: &Path) -> Result<(), String> {
    let image = image::open(source)
        .map_err(|e| format!("无法读取 Luminar 底稿源文件 {}: {}", source.display(), e))?;
    let orientation = crate::thumbnail::read_orientation(source);
    let oriented = crate::thumbnail::apply_orientation(image, orientation);
    let rgb = oriented.to_rgb8();

    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 Luminar 临时目录失败: {}", e))?;
    }
    let file = fs::File::create(target)
        .map_err(|e| format!("创建 Luminar 底稿失败 {}: {}", target.display(), e))?;
    let mut encoder = tiff::encoder::TiffEncoder::new(file)
        .map_err(|e| format!("初始化 TIFF 编码失败: {}", e))?
        .with_compression(tiff::encoder::Compression::Lzw);
    let image_encoder = encoder
        .new_image::<tiff::encoder::colortype::RGB8>(rgb.width(), rgb.height())
        .map_err(|e| format!("创建 TIFF 图像失败: {}", e))?;
    image_encoder
        .write_data(rgb.as_raw())
        .map_err(|e| format!("写入 TIFF 底稿失败: {}", e))
}

fn luminar_work_dir() -> PathBuf {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    std::env::temp_dir().join(format!(
        "gallery-culling-luminar-{}-{}",
        std::process::id(),
        stamp
    ))
}

/// WebView2/Chromium 不能直接渲染 TIFF；Luminar 交回的是真 TIFF，必须再
/// 生成一张同 stem 的 JPEG 预览给 `BeforeAfterViewport` 用（TIFF 保留）。
fn luminar_preview_path(parent_dir: &Path, stem: &str) -> PathBuf {
    parent_dir.join(format!("{}_LuminarAI-edit.jpg", stem))
}

fn write_luminar_preview(tiff_path: &Path, preview_path: &Path) -> Result<(), String> {
    let rgb = image::open(tiff_path)
        .map_err(|e| format!("读取 Luminar TIFF 成果失败 {}: {}", tiff_path.display(), e))?
        .to_rgb8();
    if let Some(parent) = preview_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 Luminar 预览目录失败: {}", e))?;
    }
    let file = fs::File::create(preview_path).map_err(|e| {
        format!(
            "创建 Luminar JPEG 预览失败 {}: {}",
            preview_path.display(),
            e
        )
    })?;
    let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(file, 95);
    encoder
        .write_image(
            rgb.as_raw(),
            rgb.width(),
            rgb.height(),
            image::ExtendedColorType::Rgb8,
        )
        .map_err(|e| format!("写入 Luminar JPEG 预览失败: {}", e))
}

/// 校验 Luminar 插件协议里的宿主路径（issue #229）。
///
/// 该槽在协议里是 `photoshop "<path>"`，Luminar 需要的是一个可执行文件；
/// 传 `.8bf` 插件 DLL 仍会弹 `Something bad happened while processing image`。
/// 路径缺失时必须在启动前给「去设置里配 Photoshop」的可执行提示，而不是让
/// Luminar 自己弹一个无法恢复的错误对话框。
fn validate_photoshop_host(photoshop_exe: &Path) -> Result<(), String> {
    if !photoshop_exe.is_file() {
        return Err(format!(
            "Luminar AI 插件模式需要 Photoshop 作为宿主，但 Photoshop 路径不存在: {}。请在「设置」中配置 Photoshop.exe 的完整路径。",
            photoshop_exe.display()
        ));
    }

    let is_exe = photoshop_exe
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("exe"))
        .unwrap_or(false);
    if !is_exe {
        return Err(format!(
            "Luminar AI 插件模式需要 Photoshop 可执行文件（.exe）作为宿主，当前路径不是 .exe: {}。请在「设置」中配置 Photoshop.exe。",
            photoshop_exe.display()
        ));
    }

    Ok(())
}

/// 把进程退出状态翻译成可诊断的错误（issue #225）。
///
/// `-2146232797` 是 CLR 的 FailFast HRESULT `0x80131623`：Luminar 自身
/// 异常终止（例如把启动参数里的空串当路径）。只打十进制 `Option` 的
/// `Debug` 会让用户无法据此搜索或反馈，所以这里同时给十六进制与语义。
fn describe_luminar_exit(code: Option<i32>) -> String {
    match code {
        Some(code) => {
            let hex = format!("0x{:08X}", code as u32);
            if code as u32 == 0x8013_1623 {
                format!("Luminar AI 自身异常终止（.NET FailFast，Exit Code: {code} / {hex}）")
            } else {
                format!("Luminar AI 进程非正常退出 (Exit Code: {code} / {hex})")
            }
        }
        None => "Luminar AI 进程被终止，未返回退出码".to_string(),
    }
}

/// Launch Luminar AI in Photoshop Plugin mode, wait for user to click Apply, and return modified file path.
/// `photoshop_exe` 仍保留设置项校验（issue #229）；实际协议槽位已按 #233 修正。
pub async fn edit_in_luminar(file_path: &Path, photoshop_exe: &Path) -> Result<PathBuf, String> {
    validate_photoshop_host(photoshop_exe)?;

    let luminar_exe = find_luminar_executable()
        .ok_or_else(|| "未检测到 Luminar AI，请确认计算机上已安装 Luminar AI。".to_string())?;

    if !file_path.exists() {
        return Err(format!("原图片文件不存在: {}", file_path.display()));
    }

    let parent_dir = file_path.parent().unwrap_or_else(|| Path::new("."));
    let stem = file_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("image");

    // `target` 槽只用来推导成果路径：PhotoshopPlugin.GetResultPath 会取它的
    // stem，拼成 `<stem>_LuminarAI-edit.tif`。target 必须是一张可解码的真 TIFF
    // （Luminar 的 ImageReader 会直接打开它），放在临时工作目录，不污染照片目录。
    let source = luminar_target_source(file_path)?;
    let work_dir = luminar_work_dir();
    let target_tif = luminar_target_path(&work_dir, stem);
    let temp_result_tif = luminar_result_path(&work_dir, stem);
    let final_result_tif = luminar_result_path(parent_dir, stem);
    let final_preview = luminar_preview_path(parent_dir, stem);

    // `document` 槽必须不存在，否则 Luminar 进 Smart Object 模式且画布空白。
    // 它还会在该路径落一个占位 .psd，所以哨兵放临时工作目录并随目录清理。
    let document_sentinel = work_dir.join("no-smartobject.psd");
    let _ = fs::remove_file(&document_sentinel);

    let mut cmd = crate::proc::silent(&luminar_exe);
    cmd.args(luminar_plugin_args(
        &target_tif,
        file_path,
        &document_sentinel,
    ));

    let temp_result_clone = temp_result_tif.clone();
    let final_result_clone = final_result_tif.clone();
    let final_preview_clone = final_preview.clone();
    let work_dir_clone = work_dir.clone();

    let joined = tokio::task::spawn_blocking(move || {
        prepare_luminar_target(&source, &target_tif)?;

        // issue #235：Luminar 的 `GetResultPath` 只给文件名，目录取原图目录；
        // 必须在进程退出后检查实际落盘位置，而不是盲信临时 work_dir。
        let started_at = std::time::SystemTime::now();
        let status = cmd
            .status()
            .map_err(|e| format!("启动 Luminar AI 进程失败: {}", e))?;

        if !status.success() {
            return Err(describe_luminar_exit(status.code()));
        }

        let final_result =
            resolve_luminar_result(&final_result_clone, &temp_result_clone, started_at)?;
        write_luminar_preview(&final_result, &final_preview_clone)?;

        let _ = fs::remove_dir_all(&work_dir_clone);
        Ok(final_preview_clone)
    })
    .await;

    let _ = fs::remove_dir_all(&work_dir);
    joined.map_err(|e| format!("Luminar 执行任务异常: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::{
        base64_utf7, describe_luminar_exit, luminar_plugin_args, luminar_preview_path,
        luminar_result_path, luminar_target_path, luminar_target_source, prepare_luminar_target,
        resolve_luminar_result, validate_photoshop_host, write_luminar_preview,
    };
    use std::fs;
    use std::path::Path;
    use std::time::{Duration, SystemTime};

    fn luminar_test_dir(tag: &str) -> std::path::PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!(
            "gallery-culling-luminar-test-{}-{}-{}",
            std::process::id(),
            tag,
            stamp
        ))
    }

    /// issue #225/#229/#231/#233 墓碑：三个槽位的值必须分别是
    /// `photoshop=<原图完整路径>`、`origname=<Base64 UTF-7 文件名>`、
    /// `document=<不存在的哨兵>`，顺序与非空都不能变。
    /// 变异：把 `photoshop` 改回宿主 exe、`origname` 改回裸文件名、`document`
    /// 改回原图，本用例必须红。
    #[test]
    fn luminar_plugin_args_三个槽位与顺序固定() {
        let target = Path::new(r"C:\photos\DSC04337_Luminar.tif");
        let orig = Path::new(r"C:\photos\DSC04337.NEF");
        let sentinel = Path::new(r"C:\Temp\gallery-culling-luminar-no-smartobject-1.psd");
        let args = luminar_plugin_args(target, orig, sentinel);
        let rendered: Vec<String> = args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            rendered,
            vec![
                r"C:\photos\DSC04337_Luminar.tif",
                "photoshop",
                r"C:\photos\DSC04337.NEF",
                "origname",
                "RFNDMDQzMzcuTkVG",
                "document",
                r"C:\Temp\gallery-culling-luminar-no-smartobject-1.psd",
                "display_dialog",
                "true",
            ]
        );
        assert!(
            args.iter().all(|a| !a.is_empty()),
            "任何空参数都会让 Luminar 1.5.5 FailFast（issue #225）"
        );
    }

    /// issue #233：`photoshop` 槽不是宿主 exe，`document` 槽不是原图。
    /// 前者传 exe 会让 Luminar 拿 exe 当图片（画布空白）；后者传原图会让
    /// `File.Exists` 命中并进入 Smart Object 模式（画布同样空白）。
    /// 变异：分别改回 `photoshop_exe` / `orig_path`，本用例必须红。
    #[test]
    fn luminar_plugin_args_photoshop槽是原图而document槽是哨兵() {
        let target = Path::new(r"C:\photos\DSC04337_Luminar.tif");
        let orig = Path::new(r"C:\photos\DSC04337.NEF");
        let sentinel = Path::new(r"C:\Temp\gallery-culling-luminar-no-smartobject-1.psd");
        let args = luminar_plugin_args(target, orig, sentinel);
        assert_eq!(
            args[2],
            std::ffi::OsString::from(r"C:\photos\DSC04337.NEF"),
            "photoshop 槽必须是原图完整路径（issue #233）"
        );
        assert_eq!(
            args[6],
            std::ffi::OsString::from(r"C:\Temp\gallery-culling-luminar-no-smartobject-1.psd"),
            "document 槽必须是不存在的哨兵（issue #233）"
        );
        assert_ne!(
            args[6],
            std::ffi::OsString::from(r"C:\photos\DSC04337.NEF"),
            "document 不能传原图，否则会进 Smart Object 模式（issue #233）"
        );
    }

    /// issue #233：`target` 必须是 `<stem>.tif`，不能直接拿原图当占位；
    /// 否则 `GetResultPath` 推导出的成果会带 `.JPG` / `.ARW` 扩展名。
    /// 变异：改回 `file_path`，本用例红。
    #[test]
    fn luminar_target_必须是原图stem加tif扩展名() {
        assert_eq!(
            luminar_target_path(Path::new(r"C:\photos"), "DSC04337"),
            std::path::PathBuf::from(r"C:\photos\DSC04337.tif")
        );
    }

    /// issue #233：Luminar 的成果名是 `_LuminarAI-edit.tif`，不是 `_Luminar.tif`。
    /// 变异：改回 `_Luminar.tif`，本用例红。
    #[test]
    fn luminar_结果路径是_luminarai_edit_tif() {
        assert_eq!(
            luminar_result_path(Path::new(r"C:\photos"), "DSC04337"),
            std::path::PathBuf::from(r"C:\photos\DSC04337_LuminarAI-edit.tif")
        );
    }

    fn set_fresh_mtime(path: &Path, modified: SystemTime) {
        let file = fs::OpenOptions::new().write(true).open(path).unwrap();
        file.set_modified(modified).unwrap();
    }

    /// issue #235：真机 Apply 后 Luminar 把成果写在原图目录，app 却只查
    /// 临时 work_dir，导致结果存在仍报“取消或未生成”。最终目录的新成果优先，
    /// 且不能被上一次留下的旧成果冒充本次成功。
    /// 变异：删掉 final 优先分支 / 删掉 mtime 新鲜度判断，本用例红。
    #[test]
    fn luminar_结果优先原图目录的新成果() {
        let dir = luminar_test_dir("result-final");
        fs::create_dir_all(&dir).unwrap();
        let final_result = luminar_result_path(&dir, "DSC05212");
        let temp_result = dir.join("work").join("DSC05212_LuminarAI-edit.tif");
        fs::create_dir_all(temp_result.parent().unwrap()).unwrap();
        let started_at = SystemTime::now();

        fs::write(&final_result, b"final").unwrap();
        fs::write(&temp_result, b"temp").unwrap();
        let fresh = started_at + Duration::from_secs(1);
        set_fresh_mtime(&final_result, fresh);
        set_fresh_mtime(&temp_result, fresh);

        assert_eq!(
            resolve_luminar_result(&final_result, &temp_result, started_at).unwrap(),
            final_result,
            "原图目录的成果必须优先，不能误用临时目录"
        );
        assert_eq!(fs::read(&final_result).unwrap(), b"final");

        let _ = fs::remove_dir_all(&dir);
    }

    /// issue #235：旧版/异常路径可能仍把成果落在临时 work_dir；此时回退复制到
    /// 原图目录，确保 UI 拿到的路径稳定。
    /// 变异：删掉 temp 回退分支，本用例红。
    #[test]
    fn luminar_结果缺失时回退临时目录并复制() {
        let dir = luminar_test_dir("result-temp");
        fs::create_dir_all(&dir).unwrap();
        let final_result = luminar_result_path(&dir, "DSC05212");
        let temp_result = dir.join("work").join("DSC05212_LuminarAI-edit.tif");
        fs::create_dir_all(temp_result.parent().unwrap()).unwrap();
        let started_at = SystemTime::now();

        fs::write(&temp_result, b"temp").unwrap();
        set_fresh_mtime(&temp_result, started_at + Duration::from_secs(1));

        assert_eq!(
            resolve_luminar_result(&final_result, &temp_result, started_at).unwrap(),
            final_result
        );
        assert_eq!(fs::read(&final_result).unwrap(), b"temp");

        let _ = fs::remove_dir_all(&dir);
    }

    /// issue #235：本次启动前就存在的旧成果不能被当成这次 Apply 的成功。
    /// 变异：把新鲜度判断改成 exists()，本用例红。
    #[test]
    fn luminar_旧成果不能冒充本次成功() {
        let dir = luminar_test_dir("result-stale");
        fs::create_dir_all(&dir).unwrap();
        let final_result = luminar_result_path(&dir, "DSC05212");
        let temp_result = dir.join("work").join("DSC05212_LuminarAI-edit.tif");
        fs::create_dir_all(temp_result.parent().unwrap()).unwrap();
        fs::write(&final_result, b"old").unwrap();
        set_fresh_mtime(&final_result, SystemTime::now() - Duration::from_secs(60));
        std::thread::sleep(Duration::from_millis(20));
        let started_at = SystemTime::now();

        let err = resolve_luminar_result(&final_result, &temp_result, started_at).unwrap_err();
        assert!(
            err.contains("取消") || err.contains("未生成"),
            "旧成果必须报未生成而不是成功: {err}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn luminar_origname_必须是_base64_utf7() {
        assert_eq!(base64_utf7("DSC05212.JPG"), "RFNDMDUyMTIuSlBH");
    }

    /// issue #233：RAW 走 Luminar 时用同名配对 JPG 做可渲染底稿；没有配对
    /// JPG 时 fail-closed 并给出下一步，而不是把 RAW 改名成 .tif 让画布空白。
    /// 变异：不找配对 JPG / 找不到时返回原 RAW，本用例红。
    #[test]
    fn luminar_raw_底稿优先配对jpg() {
        let dir = luminar_test_dir("raw-pair");
        fs::create_dir_all(&dir).unwrap();
        let raw = dir.join("IMG_0001.NEF");
        let jpg = dir.join("IMG_0001.JPG");
        fs::write(&raw, b"raw").unwrap();
        fs::write(&jpg, b"jpg").unwrap();
        assert_eq!(luminar_target_source(&raw).unwrap(), jpg);

        let no_pair = luminar_test_dir("raw-no-pair");
        fs::create_dir_all(&no_pair).unwrap();
        let lonely = no_pair.join("IMG_0002.ARW");
        fs::write(&lonely, b"raw").unwrap();
        let err = luminar_target_source(&lonely).unwrap_err();
        assert!(err.contains("同名"), "错误要告诉用户补配对 JPG: {err}");

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&no_pair);
    }

    #[test]
    fn luminar_raw_sr2与srf支持配对jpg与缺失报错() {
        let dir = luminar_test_dir("raw-pair-sony-legacy");
        fs::create_dir_all(&dir).unwrap();

        let sr2 = dir.join("IMG_0003.SR2");
        let sr2_jpg = dir.join("IMG_0003.JPG");
        fs::write(&sr2, b"raw").unwrap();
        fs::write(&sr2_jpg, b"jpg").unwrap();
        assert_eq!(luminar_target_source(&sr2).unwrap(), sr2_jpg);

        let srf = dir.join("IMG_0004.srf");
        let srf_jpg = dir.join("IMG_0004.jpeg");
        fs::write(&srf, b"raw").unwrap();
        fs::write(&srf_jpg, b"jpg").unwrap();
        assert_eq!(luminar_target_source(&srf).unwrap(), srf_jpg);

        let no_pair = luminar_test_dir("raw-no-pair-sony-legacy");
        fs::create_dir_all(&no_pair).unwrap();
        for name in ["IMG_0005.sr2", "IMG_0006.SRF"] {
            let lonely = no_pair.join(name);
            fs::write(&lonely, b"raw").unwrap();
            let err = luminar_target_source(&lonely).unwrap_err();
            assert!(
                err.contains("同名"),
                "{name} 缺少配对 JPG 时应 fail-closed 并提示补配对 JPG: {err}"
            );
        }

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&no_pair);
    }

    #[test]
    fn luminar_raw_扩展名判定与scanner保持一致() {
        let paired_dir = luminar_test_dir("raw-parity-paired");
        let lonely_dir = luminar_test_dir("raw-parity-lonely");
        fs::create_dir_all(&paired_dir).unwrap();
        fs::create_dir_all(&lonely_dir).unwrap();

        let cases = [
            "arw", "ARW", "cr2", "cr3", "nef", "dng", "orf", "rw2", "raf", "pef", "sr2", "SR2",
            "srf", "SRF", "x3f", "jpg", "png", "tif", "srw", "nrw", "kdc", "mrw",
        ];

        for (idx, ext) in cases.iter().enumerate() {
            let stem = format!("IMG_{idx:04}");
            let paired_file = paired_dir.join(format!("{stem}.{ext}"));
            let paired_jpg = paired_dir.join(format!("{stem}.jpg"));
            fs::write(&paired_file, b"data").unwrap();
            if !ext.eq_ignore_ascii_case("jpg") {
                fs::write(&paired_jpg, b"jpg").unwrap();
            }

            let lonely_file = lonely_dir.join(format!("{stem}.{ext}"));
            fs::write(&lonely_file, b"data").unwrap();

            if crate::scanner::is_raw_extension(ext) {
                assert_eq!(
                    luminar_target_source(&paired_file).unwrap(),
                    paired_jpg,
                    "scanner 识别为 RAW 的扩展名 .{ext} 应优先选择配对 JPG"
                );
                let err = luminar_target_source(&lonely_file).unwrap_err();
                assert!(
                    err.contains("同名"),
                    "scanner 识别为 RAW 的扩展名 .{ext} 无配对 JPG 时应报错: {err}"
                );
            } else {
                assert_eq!(
                    luminar_target_source(&paired_file).unwrap(),
                    paired_file,
                    "非 scanner RAW 扩展名 .{ext} 应原样透传"
                );
                assert_eq!(
                    luminar_target_source(&lonely_file).unwrap(),
                    lonely_file,
                    "非 scanner RAW 扩展名 .{ext} 无配对 JPG 时也应原样透传"
                );
            }
        }

        let no_ext = lonely_dir.join("IMG_NOEXT");
        fs::write(&no_ext, b"data").unwrap();
        assert_eq!(
            luminar_target_source(&no_ext).unwrap(),
            no_ext,
            "无扩展名文件应原样透传"
        );

        let _ = fs::remove_dir_all(&paired_dir);
        let _ = fs::remove_dir_all(&lonely_dir);
    }

    /// issue #233：底稿必须是真 TIFF（Luminar 的 ImageReader 直接打开它）。
    /// 变异：把 prepare 改成只复制源文件，TIFF magic 断言红。
    #[test]
    fn luminar_底稿生成可解码的tiff() {
        let dir = luminar_test_dir("target");
        fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.jpg");
        image::RgbImage::from_fn(4, 3, |x, y| {
            image::Rgb([(x * 60) as u8, (y * 80) as u8, 128])
        })
        .save(&src)
        .unwrap();

        let target = dir.join("out.tif");
        prepare_luminar_target(&src, &target).unwrap();
        let bytes = fs::read(&target).unwrap();
        assert!(
            bytes.starts_with(b"II*\0") || bytes.starts_with(b"MM\0*"),
            "Luminar 底稿必须是 TIFF magic，不能是改了扩展名的 JPEG"
        );
        let decoded = image::open(&target).expect("Luminar 底稿必须是可解码 TIFF");
        assert_eq!(decoded.to_rgb8().dimensions(), (4, 3));

        let _ = fs::remove_dir_all(&dir);
    }

    /// issue #233：WebView2 不能直接渲染 TIFF，回传前必须生成 JPEG 预览。
    /// 变异：不生成预览 / 把 TIFF 直接当 jpg 返回，JPEG magic 断言红。
    #[test]
    fn luminar_预览必须是可解码jpeg() {
        let dir = luminar_test_dir("preview");
        fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.jpg");
        image::RgbImage::from_fn(4, 3, |x, y| {
            image::Rgb([(x * 60) as u8, (y * 80) as u8, 128])
        })
        .save(&src)
        .unwrap();
        let tiff = dir.join("edited.tif");
        prepare_luminar_target(&src, &tiff).unwrap();

        let preview = luminar_preview_path(&dir, "edited");
        write_luminar_preview(&tiff, &preview).unwrap();
        let bytes = fs::read(&preview).unwrap();
        assert!(
            bytes.starts_with(&[0xFF, 0xD8]),
            "预览必须是 JPEG，WebView2 才能显示"
        );
        assert_eq!(
            image::open(&preview).unwrap().to_rgb8().dimensions(),
            (4, 3)
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// issue #229：宿主槽只接受存在且后缀为 `.exe` 的文件。
    /// `.8bf` 插件 DLL 在 A/B 里仍会弹 `Something bad happened...`，缺失路径
    /// 则会连启动都失败；两者都要在应用内给「去设置里配 Photoshop」的提示。
    #[test]
    fn luminar_宿主必须是存在且为_exe_的文件() {
        let dir = std::env::temp_dir().join(format!("gallery_luminar_host_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        let exe = dir.join("Photoshop.exe");
        std::fs::write(&exe, b"stub").unwrap();
        assert!(validate_photoshop_host(&exe).is_ok());

        let dll = dir.join("LuminarAI.8bf");
        std::fs::write(&dll, b"stub").unwrap();
        let err = validate_photoshop_host(&dll).unwrap_err();
        assert!(err.contains(".exe"), "错误要说明必须是 .exe: {err}");
        assert!(err.contains("设置"), "错误要给出下一步: {err}");

        let missing = dir.join("Photoshop-missing.exe");
        let err = validate_photoshop_host(&missing).unwrap_err();
        assert!(err.contains("不存在"), "错误要指出路径不存在: {err}");
        assert!(err.contains("设置"), "错误要给出下一步: {err}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// issue #225：CLR FailFast 退出码必须同时给十六进制与语义，
    /// 只给 `Some(-2146232797)` 会让用户无从检索。
    #[test]
    fn luminar_exit_failfast_给出十六进制与语义() {
        let message = describe_luminar_exit(Some(-2146232797));
        assert!(message.contains("-2146232797"));
        assert!(message.contains("0x80131623"));
        assert!(message.contains("FailFast"));
    }

    #[test]
    fn luminar_exit_普通退出码保留十六进制() {
        assert_eq!(
            describe_luminar_exit(Some(7)),
            "Luminar AI 进程非正常退出 (Exit Code: 7 / 0x00000007)"
        );
    }

    #[test]
    fn luminar_exit_无退出码不伪装成功() {
        assert_eq!(
            describe_luminar_exit(None),
            "Luminar AI 进程被终止，未返回退出码"
        );
    }
}
