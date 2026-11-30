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

/// Luminar AI 插件模式的启动参数（issue #225 / #229 / #231）。
///
/// `LuminarAI.8bf` 逆向出的协议模板是：
/// `"<exe>" "<target.tif>" photoshop "<photoshop.exe>" origname "<orig_name>" document "<doc>" display_dialog true`
///
/// `photoshop` 后必须跟宿主 Photoshop 的 exe 路径。#225 曾把这里的空串直接删掉，
/// 结果后续参数整体左移：Luminar 把 `origname` / 原文件名当路径，加载图片失败并弹
/// `Something bad happened while processing image`；点「移至垃圾桶」还会在
/// `SyncTrashAttribute` 空引用 FailFast（0x80131623）。#229 用真实宿主路径填回该槽。
///
/// `document` 不是展示用的标题，而是**原图的完整路径**（issue #231）。#229 后仍写死
/// `"Gallery Culling"`，Luminar 会按这个值找原图失败，照样弹同一个错误框；换回
/// `file_path` 后同一批文件 40 秒内不弹。`origname` 仍只传文件名。
///
/// 任何参数为空都会让 Luminar 1.5.5 把空串当图片路径 FailFast；
/// `luminar_plugin_args_包含_photoshop_宿主且顺序固定` 锁住顺序与非空。
fn luminar_plugin_args(target_tif: &Path, orig_path: &Path, photoshop_exe: &Path) -> Vec<OsString> {
    let orig_name = orig_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("image");
    vec![
        target_tif.as_os_str().to_os_string(),
        OsString::from("photoshop"),
        photoshop_exe.as_os_str().to_os_string(),
        OsString::from("origname"),
        OsString::from(orig_name),
        OsString::from("document"),
        orig_path.as_os_str().to_os_string(),
        OsString::from("display_dialog"),
        OsString::from("true"),
    ]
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
/// `photoshop_exe` 是插件协议要求回传的宿主路径（issue #229），不能为空。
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

    // Output target file name: e.g. "DSC04337_Luminar.tif"
    let target_tif = parent_dir.join(format!("{}_Luminar.tif", stem));

    let ext = file_path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    let is_raw = matches!(
        ext.as_str(),
        "arw" | "cr2" | "cr3" | "nef" | "dng" | "orf" | "rw2" | "pef"
    );

    // Prepare target TIFF for Luminar AI
    if !target_tif.exists() {
        if is_raw {
            // Priority: check if a paired JPG exists
            let paired_jpg = parent_dir.join(format!("{}.jpg", stem));
            let paired_jpeg = parent_dir.join(format!("{}.jpeg", stem));
            let paired_jpg_upper = parent_dir.join(format!("{}.JPG", stem));

            if paired_jpg.exists() {
                let _ = fs::copy(&paired_jpg, &target_tif);
            } else if paired_jpeg.exists() {
                let _ = fs::copy(&paired_jpeg, &target_tif);
            } else if paired_jpg_upper.exists() {
                let _ = fs::copy(&paired_jpg_upper, &target_tif);
            } else {
                // Fallback: copy file directly
                let _ = fs::copy(file_path, &target_tif);
            }
        } else {
            let _ = fs::copy(file_path, &target_tif);
        }
    }

    let orig_mtime = fs::metadata(&target_tif).and_then(|m| m.modified()).ok();

    // Photoshop plugin protocol arguments reverse-engineered from LuminarAI.8bf.
    // `photoshop` 后必须跟宿主的 exe 路径；#225 删掉空串后漏补这个槽，导致
    // 参数整体左移、加载必弹 "Something bad happened..."（issue #229）。
    // `document` 必须是原图完整路径；写死标题会让 Luminar 找不到原图（issue #231）。
    let mut cmd = crate::proc::silent(&luminar_exe);
    cmd.args(luminar_plugin_args(&target_tif, file_path, photoshop_exe));

    let target_path_clone = target_tif.clone();

    tokio::task::spawn_blocking(move || {
        let status = cmd
            .status()
            .map_err(|e| format!("启动 Luminar AI 进程失败: {}", e))?;

        if !status.success() {
            return Err(describe_luminar_exit(status.code()));
        }

        // Verify that target_tif exists
        if !target_path_clone.exists() {
            return Err("用户在 Luminar AI 中取消或未生成成果文件。".to_string());
        }

        // Check if modified time has changed
        if let Ok(meta) = fs::metadata(&target_path_clone) {
            if let Ok(new_mtime) = meta.modified() {
                if Some(new_mtime) != orig_mtime {
                    return Ok(target_path_clone);
                }
            }
        }

        // Even if mtime hasn't noticeably changed, if target exists, return success
        Ok(target_path_clone)
    })
    .await
    .map_err(|e| format!("Luminar 执行任务异常: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::{describe_luminar_exit, luminar_plugin_args, validate_photoshop_host};
    use std::path::Path;

    /// issue #225/#229/#231 墓碑：`photoshop` 后必须跟宿主 exe 路径，
    /// `document` 必须跟原图完整路径。
    /// #225 把空串删掉后参数整体左移，Luminar 把 `origname` 当路径，加载必弹
    /// `Something bad happened...`；#229 用真实宿主路径填回该槽；#231 把写死的
    /// `document "Gallery Culling"` 换成 `file_path`。
    /// 变异：删掉宿主路径、改回空串、或把 `document` 写回固定标题，本用例必须红。
    #[test]
    fn luminar_plugin_args_包含_photoshop_宿主且顺序固定() {
        let photoshop = Path::new(r"C:\Program Files\Adobe\Adobe Photoshop 2026\Photoshop.exe");
        let orig = Path::new(r"C:\photos\DSC04337.NEF");
        let args = luminar_plugin_args(
            Path::new(r"C:\photos\DSC04337_Luminar.tif"),
            orig,
            photoshop,
        );
        let rendered: Vec<String> = args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            rendered,
            vec![
                r"C:\photos\DSC04337_Luminar.tif",
                "photoshop",
                r"C:\Program Files\Adobe\Adobe Photoshop 2026\Photoshop.exe",
                "origname",
                "DSC04337.NEF",
                "document",
                r"C:\photos\DSC04337.NEF",
                "display_dialog",
                "true",
            ]
        );
        assert!(
            args.iter().all(|a| !a.is_empty()),
            "任何空参数都会让 Luminar 1.5.5 FailFast（issue #225）"
        );
    }

    /// issue #231：`document` 槽必须是原图完整路径，不能是展示标题。
    /// 变异：把第 7 个参数改回 `"Gallery Culling"` 或文件名，本用例必须红。
    #[test]
    fn luminar_plugin_args_document_必须是原图完整路径() {
        let photoshop = Path::new(r"C:\Program Files\Adobe\Adobe Photoshop 2026\Photoshop.exe");
        let orig = Path::new(r"C:\photos\DSC04337.NEF");
        let args = luminar_plugin_args(
            Path::new(r"C:\photos\DSC04337_Luminar.tif"),
            orig,
            photoshop,
        );
        assert_eq!(
            args[6],
            std::ffi::OsString::from(r"C:\photos\DSC04337.NEF"),
            "document 必须传原图完整路径（issue #231）"
        );
        assert!(
            !args
                .iter()
                .any(|a| a.to_string_lossy() == "Gallery Culling"),
            "document 不能写死展示标题（issue #231）"
        );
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
