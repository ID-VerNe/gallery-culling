//! 调色统一管线：**一条命令，两个落点**。
//!
//! - 总是写 XMP（互操作底线，引擎挂了也不受影响）；
//! - 引擎可用时在**同一常驻进程**内 apply_edits -> save_project（落盘持久，
//!   否则重启后调色消失）；
//! - 引擎失败**不回滚 XMP**，只在报告里带 warning。
//!
//! 引擎不可用与写盘失败是两件事：apply_tone 的守卫在 XMP 已落盘**之后**，
//! 走 report.warnings 记账而非 `?` 早退 —— 早退会把「XMP 已写成功」报成
//! 失败，UI 状态再也回滚不了。

use std::path::PathBuf;

use tauri::State;

use crate::models::{ToneAdjustments, ToneState, ToneWriteReport};
use crate::lumen;
use crate::xmp;
use crate::xmp::read_xmp_full;

use super::{blocking, lumen_exe, AppState};

/// 统一调色写入：**一条命令，两个落点**。
///
/// - 总是写 XMP（互操作底线，引擎挂了也不受影响）；
/// - 引擎可用且 `write_lumen != false` 时在**同一常驻进程**内 `apply_edits`
///   → `save_project`（落盘持久，否则重启后调色消失）；
/// - 引擎失败不回滚 XMP，只在报告里带 warning。
///
/// `write_lumen` 为 `Some(false)` 是 FR-07 批量套用的「只写 XMP」模式：200 张
/// 逐张落 `.lumen` 工程可能几分钟，用户按需开启。**主动不写工程不算警告**——
/// 否则批量会产生 N 条同义提示。
#[tauri::command]
pub async fn apply_tone_cmd(
    state: State<'_, AppState>,
    file_path: String,
    tone: ToneAdjustments,
    write_lumen: Option<bool>,
) -> Result<ToneWriteReport, String> {
    let db = state.db.clone();
    let runtime = state.lumen.clone();

    blocking("调色写入任务异常", move || {
        let settings = db.load_settings()?;
        let path = PathBuf::from(&file_path);

        // 1) XMP（同步 IO、必做）。挪进阻塞线程池，避免同步文件写入阻塞 async 执行器。
        crate::xmp::update_xmp_tone(
            &path,
            Some(tone.exposure),
            Some(tone.highlights),
            Some(tone.shadows),
            Some(tone.temperature),
            Some(tone.tint),
            Some(tone.contrast),
        )?;
        let mut report = ToneWriteReport {
            xmp_written: true,
            ..Default::default()
        };

        // 用户主动选择「只写 XMP」：不是异常，静默返回（批量默认走这条）。
        // 必须排在引擎可用性检查**之前** —— 否则批量默认模式会为每张照片
        // 攒一条「引擎未启用」，前端汇总时变成 N 条同义提示。
        if write_lumen == Some(false) {
            return Ok::<_, String>(report);
        }
        if !settings.lumen_enabled {
            report
                .warnings
                .push("LUMEN RAW 引擎未启用：只写入了 XMP，预览仍用 CSS 滤镜。".to_string());
            return Ok(report);
        }
        let exe = match lumen::find_lumen_cli(&settings.lumen_cli_path) {
            Some(e) => e,
            None => {
                report
                    .warnings
                    .push("未找到 lumen-cli：只写入了 XMP。".to_string());
                return Ok(report);
            }
        };

        // 2) lumen：apply + save 必须同进程（编辑态是 session 态）
        let changes = lumen::tone_to_recipe(&tone);
        let applied = match runtime.apply_recipe(&exe, &file_path, &changes) {
            Ok(v) => runtime
                .save_project(&exe, &file_path)
                .map(|project| (v, project))
                .map_err(|e| format!("保存 LUMEN RAW 工程失败: {}", e)),
            Err(e) => Err(format!("应用 LUMEN RAW 调色失败: {}", e)),
        };

        match applied {
            Ok((_state, project)) => {
                report.lumen_applied = true;
                report.project_path = Some(project);
            }
            Err(e) => {
                // XMP 已写成功 —— 不回滚，只如实报告
                report.warnings.push(e);
            }
        }
        Ok(report)
    })
    .await
}

/// 统一调色读取：XMP（互操作真值）+ lumen 工程（渲染真值），并报告是否分歧。
///
/// `include_masks = Some(true)` 时从同一次 `read_project_state` 中同时解析蒙版列表，
/// 避免打开调色面板或切图时并发发起两次侧车读取。
#[tauri::command]
pub async fn get_tone_state_cmd(
    state: State<'_, AppState>,
    file_path: String,
    include_masks: Option<bool>,
) -> Result<ToneState, String> {
    let db = state.db.clone();
    let runtime = state.lumen.clone();
    let include_masks = include_masks.unwrap_or(false);

    blocking("读取调色状态任务异常", move || {
        let settings = db.load_settings()?;
        let exe = lumen_exe(&settings);
        Ok::<_, String>(get_tone_state_impl(
            exe.as_deref(),
            &runtime,
            &file_path,
            include_masks,
        ))
    })
    .await
}

pub(crate) fn get_tone_state_impl(
    exe: Option<&std::path::Path>,
    runtime: &lumen::LumenRuntime,
    file_path: &str,
    include_masks: bool,
) -> ToneState {
    let path = PathBuf::from(file_path);
    let xmp_tone = read_xmp_tone(&xmp::get_xmp_path(&path));

    let mut result = ToneState {
        tone: xmp_tone.clone(),
        xmp_tone,
        masks: if include_masks {
            Some(Vec::new())
        } else {
            None
        },
        ..Default::default()
    };

    let Some(exe) = exe else {
        return result; // 不可用 → 零请求，沿用 XMP 读回的状态
    };

    let project_out = runtime.read_project_state(exe, file_path);
    match project_out {
        Some(out) => {
            let state_val = out.get("state").unwrap_or(&serde_json::Value::Null);
            let t = lumen::recipe_to_tone(state_val);
            result.divergent = lumen::LumenRuntime::tone_diverges(&result.xmp_tone, &t);
            // 引擎可用时以 lumen 为准（它决定实际渲染），分歧另行提示
            result.tone = t.clone();
            result.lumen_tone = Some(t);
            result.lumen_available = true;
            if include_masks {
                result.masks = Some(lumen::project_masks(state_val));
            }
        }
        None => {
            // 没有 .lumen 工程 → 引擎是"在的但这张没调过色"，仍算可用
            result.lumen_available = true;
        }
    }
    result
}

/// 从 XMP 读回六滑杆（缺失按 0，与滑杆零点一致）。
///
/// 走 `read_xmp_tone_values` 的 Default 语义入口（issue #144）：面板读回永不
/// 表达「没调过」，与滑杆零点一致；「没调过」的 Option 语义归扫描路径。
fn read_xmp_tone(path: &std::path::Path) -> ToneAdjustments {
    read_xmp_full(path)
        .map(|m| crate::scanner::read_xmp_tone_values(&m))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "gallery_tone_{}_{}_{}",
            tag,
            std::process::id(),
            nanos
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 缺失文件 → 全零默认（Default 语义），不 panic。
    #[test]
    fn read_xmp_tone_missing_file_is_default() {
        let dir = scratch("miss");
        let t = read_xmp_tone(&dir.join("nope.xmp"));
        assert_eq!(t.exposure, 0.0);
        assert_eq!(t.contrast, 0.0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 真 XMP 文件：读回的曝光/对比度与缺项按 0 —— 与旧实现逐字段等价。
    #[test]
    fn read_xmp_tone_reads_crs_fields() {
        let dir = scratch("crs");
        let xmp = dir.join("a.xmp");
        std::fs::write(
            &xmp,
            "<?xpacket begin=\"\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n\
             <x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\n\
             \x20 <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n\
             \x20  <rdf:Description rdf:about=\"\"\n\
             \x20    xmlns:crs=\"http://ns.adobe.com/camera-raw-settings/1.0/\">\n\
             \x20   <crs:Exposure2012>0.50</crs:Exposure2012>\n\
             \x20   <crs:Contrast2012>-10</crs:Contrast2012>\n\
             \x20  </rdf:Description>\n\
             \x20 </rdf:RDF>\n\
             </x:xmpmeta>\n",
        )
        .unwrap();

        let t = read_xmp_tone(&xmp);
        assert_eq!(t.exposure, 0.5);
        assert_eq!(t.contrast, -10.0);
        assert_eq!(t.highlights, 0.0, "缺项按 0");
        assert_eq!(t.temperature, 0.0, "缺项按 0");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn get_tone_state_impl_reads_tone_and_masks_in_single_call_when_include_masks_true() {
        use crate::lumen::test_support::{create_mock_lumen_fixture, MockLumenConfig};

        let fixture = create_mock_lumen_fixture("tone_cmd_masks", MockLumenConfig::default());
        let photo = fixture.dir.join("IMG_0010.CR3");
        std::fs::write(&photo, b"raw").unwrap();
        std::fs::write(photo.with_extension("lumen"), b"{}").unwrap();

        let rt = lumen::LumenRuntime::new();
        let state = get_tone_state_impl(Some(&fixture.exe), &rt, &photo.to_string_lossy(), true);

        assert!(state.lumen_available);
        assert_eq!(state.tone.exposure, 0.75);
        assert_eq!(state.lumen_tone.as_ref().map(|t| t.exposure), Some(0.75));
        assert!(state.divergent);
        let masks = state.masks.expect("include_masks=true 必须返回 masks");
        assert_eq!(masks.len(), 1);
        assert_eq!(masks[0]["name"], "sky");
        assert_eq!(
            fixture.calls(),
            vec!["mcp:get_edits".to_string()],
            "同时读取调色与蒙版只应触发一次 read_project_state"
        );

        rt.shutdown();
    }

    #[test]
    fn get_tone_state_impl_preserves_semantics_without_spawn_when_lumen_missing() {
        use crate::lumen::test_support::{create_mock_lumen_fixture, MockLumenConfig};

        let fixture = create_mock_lumen_fixture("tone_cmd_miss", MockLumenConfig::default());
        let photo = fixture.dir.join("IMG_0011.CR3");
        std::fs::write(&photo, b"raw").unwrap();

        let rt = lumen::LumenRuntime::new();
        let state = get_tone_state_impl(Some(&fixture.exe), &rt, &photo.to_string_lossy(), true);

        assert!(state.lumen_available);
        assert!(state.lumen_tone.is_none());
        assert!(!state.divergent);
        assert_eq!(state.masks, Some(Vec::new()));
        assert!(
            fixture.spawns().is_empty(),
            "无 .lumen 工程时不得 spawn 子进程"
        );
    }
}
