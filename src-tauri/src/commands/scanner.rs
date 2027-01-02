//! 目录扫描与取消。
//!
//! 进度节流器 `ProgressThrottle` 由 `commands::state` 持有（经 commands 门面转发）—— 导出路径也用它，
//! 两处节流阈值必须一致，分叉会让两条进度条的刷新节奏不同。

use std::sync::atomic::Ordering;

use tauri::{Emitter, State};

use crate::models::{FolderProbe, FolderScanResult};
use crate::scanner::{probe_folder_with_options, scan_folders_with_interop};

use super::{blocking, AppState, ProgressThrottle};

/// `scan-progress` 事件负载。字段名即前端读取的键（都是单词，保持小写）。
#[derive(Clone, serde::Serialize)]
pub struct ScanProgress {
    /// 阶段："enumerate" | "read" | "sort" | "done"
    pub phase: String,
    /// 当前阶段已处理数
    pub processed: usize,
    /// 当前阶段总数（枚举阶段未知时为 0）
    pub total: usize,
}

/// 请求取消正在进行的扫描（幂等：没有进行中的任务时调用也安全）。
#[tauri::command]
pub fn cancel_scan_cmd(state: State<'_, AppState>) -> Result<(), String> {
    state.scan_cancel.store(true, Ordering::SeqCst);
    Ok(())
}

/// 识别一个目录是「只有 JPG / 只有 RAW / 混合 / 空」（#66）。
///
/// 只读一次目录名、不读 EXIF/XMP、不递归；供「打开文件夹」在选目录后
/// 自动配置两个源。放在 Rust 侧是为了扩展名白名单只有一份。
#[tauri::command]
pub async fn probe_folder_cmd(
    folder: String,
    recursive: Option<bool>,
) -> Result<FolderProbe, String> {
    let recursive = recursive.unwrap_or(false);
    blocking("目录识别任务异常", move || {
        probe_folder_with_options(&folder, recursive)
    })
    .await
}

#[tauri::command]
pub async fn scan_folders_cmd(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    jpg_folder: String,
    raw_folder: Option<String>,
    sort_order: Option<String>,
    recursive: Option<bool>,
) -> Result<FolderScanResult, String> {
    // FR-09：必须在碰取消标志**之前**抢占。重入时如果先 `store(false)`，
    // 会把正在跑的第一次扫描的取消请求抹掉 —— 用户点了取消，任务却继续。
    let _guard = state
        .tasks
        .try_begin(crate::taskgate::Activity::Scan)
        .map_err(|e| e.to_string())?;
    let sort = sort_order.unwrap_or_else(|| "time_filename".to_string());
    let recursive = recursive.unwrap_or(false);
    let cancel = state.scan_cancel.clone();
    cancel.store(false, Ordering::SeqCst); // 复位上一轮遗留的取消标志

    // 首帧进度：让 UI 立刻切到"扫描中"并显示阶段，而不是干等到枚举结束
    let _ = app.emit(
        "scan-progress",
        ScanProgress {
            phase: "enumerate".to_string(),
            processed: 0,
            total: 0,
        },
    );

    let app_for_progress = app.clone();
    let db = state.db.clone();
    let result = blocking("扫描任务异常", move || {
        let mut throttle = ProgressThrottle::new();
        let interop = db
            .load_settings()
            .map(|s| s.xmp_interop)
            .unwrap_or_default();
        let result = scan_folders_with_interop(
            &jpg_folder,
            raw_folder.as_deref(),
            &sort,
            recursive,
            &cancel,
            &interop,
            |phase, processed, total| {
                if throttle.should_emit(phase, processed, total) {
                    let _ = app_for_progress.emit(
                        "scan-progress",
                        ScanProgress {
                            phase: phase.to_string(),
                            processed,
                            total,
                        },
                    );
                }
            },
        )?;

        // FR-08：把这次扫描看到的状态记成增量基线。
        //
        // 扫描本来就读过每一份 XMP，这里只多 stat 一次 mtime。不记的话，用户
        // 第一次触发「从 XMP 重新读取」会把全部照片判成「首次见到」，10k 张
        // 白读一遍 —— 增量从第二次才有，等于没有。
        let cursors = crate::xmprefresh::build_cursors(&result.groups);
        if let Err(e) = db.upsert_xmp_cursors(&cursors) {
            // 基线失败不影响扫描结果：最坏情况是下次刷新退化成全量读一次。
            eprintln!("记录 XMP 增量基线失败（已忽略）: {}", e);
        }

        Ok::<_, String>(result)
    })
    .await?;

    // 收尾进度：UI 据此把进度条推到 100%
    let _ = app.emit(
        "scan-progress",
        ScanProgress {
            phase: "done".to_string(),
            processed: result.total_count,
            total: result.total_count,
        },
    );
    Ok(result)
}

