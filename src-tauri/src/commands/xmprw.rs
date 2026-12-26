//! 评级与旗标写入：评级进 XMP 侧边栏，旗标进本地 `.gallerycull.json`。
//!
//! 两条写入互不依赖（旗标不再借用 `xmp:Label`，见
//! `.plan/adr-001-cull-flag-store.md`），但都失败即报错 —— 界面已乐观更新，
//! 静默吞错会让用户以为标记已落盘。
//!
//! 落盘走 `syncqueue` 的合并队列（FR-03）：先记 pending 意图，再由队列把同一张
//! 照片的连续改动折叠成一次写盘。命令本身仍然**阻塞到真正写完**，所以调用方
//! 拿到的是磁盘上的事实，不是「已排队」。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::{Emitter, State};

use crate::cullstore;
use crate::db::{Database, PendingWrite, RatingSyncEntry, XmpCursor};
use crate::lumen;
use crate::models::AppSettings;
use crate::syncqueue::{Coalescer, Intent, IntentSink, Outcome};
use crate::taskgate::Activity;
use crate::xmp;
use crate::xmp::{update_xmp_metadata, write_xmp};

use super::{blocking, lumen_exe, AppState, ProgressThrottle};
/// 批量评级/旗标落盘每块大小：兼顾进度刷新、取消响应与磁盘/事务摊销。
pub const BATCH_CULL_CHUNK_SIZE: usize = 64;

fn default_sync_xmp() -> bool {
    true
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchCullItem {
    pub file_path: String,
    pub rating: u8,
    pub flag: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default = "default_sync_xmp")]
    pub sync_xmp: bool,
    #[serde(default)]
    pub jpg_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchCullFailure {
    pub index: usize,
    pub file_path: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchCullReport {
    pub succeeded: Vec<usize>,
    pub failed: Vec<BatchCullFailure>,
    pub processed: usize,
    pub cancelled: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchCullProgress {
    pub processed: usize,
    pub total: usize,
}

struct ValidatedBatchItem {
    global_idx: usize,
    file_path: String,
    path: PathBuf,
    folder: PathBuf,
    base_name: String,
    rating: u8,
    flag: String,
    label: String,
    sync_xmp: bool,
    jpg_path: Option<PathBuf>,
    jpg_path_str: Option<String>,
}

/// 真正的落盘动作：本地旗标存储 → XMP → 删除 pending 意图。
pub struct DiskSink {
    db: Database,
}

impl DiskSink {
    pub fn new(db: Database) -> Self {
        Self { db }
    }
}

impl IntentSink for DiskSink {
    fn write(&self, intent: &Intent) -> Result<(), String> {
        let path = &intent.photo_path;
        let folder = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .ok_or_else(|| format!("无法确定照片所在目录: {}", path.display()))?;
        let base_name = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");

        // 旗标先落：它是本地独占的数据，且与 XMP 无关。
        cullstore::upsert(folder, base_name, &intent.flag)?;
        if intent.sync_xmp {
            // 色标是**整组状态**的一部分（与星级/旗标同进同退）：调用方每次都传
            // 当前值，`""` 表示这张照片现在没有色标。只传增量会让折叠后的意图
            // 丢掉被覆盖那次改动里的色标。
            write_xmp(path, intent.rating, &intent.flag, Some(&intent.label))?;

            // FR-08：写盘成功后立刻推进增量游标。
            //
            // 不推进的话，下次「从 XMP 重新读取」会把这个 sidecar 判成外部改动，
            // 白读一遍 —— 值相同所以无害，但 10k 张就是 10k 次多余读取。
            //
            // 记的必须是**磁盘上的实际值**：reject 会被 `write_xmp` 写成
            // `Rating=-1`（读回是 0 星 + 淘汰），照抄 `intent.rating` 会让游标
            // 与磁盘长期不一致，下次 mtime 一变就误报「外部把 5 星改成了 0 星」。
            let xmp_path = xmp::get_xmp_path(path);
            if let Some(mtime_ms) = crate::db::file_mtime_ms(&xmp_path) {
                let disk_rating = if intent.flag == "reject" {
                    0
                } else {
                    intent.rating
                };
                let _ = self.db.upsert_xmp_cursor(&XmpCursor {
                    sidecar_path: xmp_path.to_string_lossy().to_string(),
                    mtime_ms,
                    rating: disk_rating,
                    flag: intent.flag.clone(),
                    label: intent.label.clone(),
                    // 刚写完的是评级/旗标/色标，ACR 设置原样保留 → 记磁盘现状即可（issue #200）。
                    // 精修判据与扫描/裁决同口径：配对 JPG 旁的 `.acr` 也算（issue #206，
                    // 复用 #203 落地的 pair-aware 判据）。
                    retouched: xmp::is_acr_edited_with_pair(path, intent.jpg_path.as_deref()),
                });
            }
        }

        // **只有全部写成功才删意图。** 失败时留着，下次启动回放。
        let _ = self.db.delete_pending(&path.to_string_lossy());
        Ok(())
    }
}

/// 校验星级与淘汰旗标是否互斥：XMP 把淘汰编码为 `Rating=-1`（读回即 0 星），
/// 正星级与 `reject` 不可同时落盘；在入队前直接拦截，避免写入矛盾意图或静默丢星。
fn validate_rating_flag_pair(rating: u8, flag: &str) -> Result<(), String> {
    if flag == "reject" && rating > 0 {
        return Err(format!(
            "非法状态：星级（{} 星）与淘汰标记（reject）互斥，请先解除淘汰或将星级归零",
            rating
        ));
    }
    Ok(())
}

/// `update_rating_flag_cmd` 的核心校验、入队与落盘路径（不含 Tauri `State` 壳，便于单测直接覆盖命令边界）。
#[allow(clippy::too_many_arguments)]
fn submit_rating_flag(
    db: &Database,
    queue: &Coalescer,
    file_path: &str,
    rating: u8,
    flag: String,
    label: Option<String>,
    sync_xmp: bool,
    coalesce: bool,
    jpg_path: Option<String>,
) -> Result<Outcome, String> {
    let path = Path::new(file_path);

    // 路径与旗标先验：非法输入不该进队列，更不该在 pending 表里留垃圾。
    if path
        .parent()
        .map(|p| p.as_os_str().is_empty())
        .unwrap_or(true)
    {
        return Err(format!("无法确定照片所在目录: {}", file_path));
    }
    cullstore::validate_flag(&flag)?;
    validate_rating_flag_pair(rating, &flag)?;
    // 色标先归一（小写/别名 → Lightroom 的规范色名），非法值直接拒。
    // `None` 按"无色标"处理：命令契约是**整组状态**，不是增量补丁。
    let label = xmp::validate_label(label.as_deref().unwrap_or(""))?.to_string();

    // 先记意图（同步、极快），再交给合并队列。进程在这里被杀也不丢。
    db.enqueue_pending(
        file_path,
        rating,
        &flag,
        &label,
        crate::db::now_secs(),
        jpg_path.as_deref(),
    )?;

    let outcome = queue.submit(
        Intent {
            photo_path: path.to_path_buf(),
            rating,
            flag,
            label,
            sync_xmp,
            jpg_path: jpg_path.map(PathBuf::from),
        },
        coalesce,
    )?;

    Ok(outcome)
}

#[tauri::command]
pub async fn update_rating_flag_cmd(
    state: State<'_, AppState>,
    file_path: String,
    rating: u8,
    flag: String,
    label: Option<String>,
    sync_xmp: bool,
    coalesce: Option<bool>,
    jpg_path: Option<String>,
) -> Result<bool, String> {
    let runtime = state.lumen.clone();
    let settings = state.db.load_settings()?;
    let db = state.db.clone();
    let queue = Arc::clone(&state.sync);

    blocking("更新评级任务异常", move || {
        let outcome = submit_rating_flag(
            &db,
            &queue,
            &file_path,
            rating,
            flag,
            label,
            sync_xmp,
            coalesce.unwrap_or(true),
            jpg_path,
        )?;

        // 落盘失败直接上报：界面已乐观更新，调用方负责提示「可能丢失」。
        outcome.result?;

        // 评级同步（P1）：引擎启用时推给 LUMEN RAW。
        //
        // 只有**真正落盘的那一次**推：折叠掉的调用方各推一遍会对着同一文件连开
        // N 个 sidecar 进程，而且推的是被覆盖掉的过期值。失败只记账不回滚 ——
        // 宿主 XMP 已写成功，UI 不该因 sidecar 抖动而回退。
        if outcome.wrote {
            let intent = &outcome.intent;
            if lumen::should_push_rating(intent.rating, &intent.flag) {
                if let Some(exe) = lumen_exe(&settings) {
                    match runtime.push_rating(
                        &exe,
                        &intent.photo_path,
                        intent.rating,
                        &intent.flag,
                    ) {
                        Ok(()) => {
                            let xmp_path = xmp::get_xmp_path(&intent.photo_path);
                            let _ = db.upsert_rating_sync(
                                &intent.photo_path.to_string_lossy(),
                                intent.rating,
                                &intent.flag,
                                "host",
                                crate::db::file_mtime_secs(&xmp_path),
                            );
                        }
                        Err(e) => {
                            eprintln!("LUMEN RAW 评级推送失败（已忽略）: {}", e);
                        }
                    }
                }
            }
        }
        Ok::<_, String>(true)
    })
    .await
}

/// 请求取消正在进行的批量评级/旗标落盘（幂等）。
#[tauri::command]
pub fn cancel_batch_cull_cmd(state: State<'_, AppState>) -> Result<(), String> {
    state.batch_cull_cancel.store(true, Ordering::SeqCst);
    Ok(())
}

/// 分块执行批量评级/旗标/色标落盘（核心逻辑，供命令与单测/基准共用）。
pub(crate) fn execute_batch_cull<F>(
    db: &Database,
    lumen_runtime: &lumen::LumenRuntime,
    settings: &AppSettings,
    cancel: &AtomicBool,
    items: &[BatchCullItem],
    chunk_size: usize,
    mut on_progress: F,
) -> BatchCullReport
where
    F: FnMut(BatchCullProgress),
{
    let total = items.len();
    let mut report = BatchCullReport::default();
    if total == 0 {
        return report;
    }

    let chunk_size = chunk_size.max(1);
    let mut throttle = ProgressThrottle::new();
    if throttle.should_emit("batch-cull", 0, total) {
        on_progress(BatchCullProgress {
            processed: 0,
            total,
        });
    }

    let lumen_exe_path = lumen_exe(settings);
    let mut offset = 0usize;

    for chunk in items.chunks(chunk_size) {
        if cancel.load(Ordering::SeqCst) {
            report.cancelled = true;
            break;
        }

        let mut valid_items = Vec::with_capacity(chunk.len());
        for (local_idx, item) in chunk.iter().enumerate() {
            let global_idx = offset + local_idx;
            let path = PathBuf::from(&item.file_path);
            let folder = match path.parent().filter(|p| !p.as_os_str().is_empty()) {
                Some(f) => f.to_path_buf(),
                None => {
                    report.failed.push(BatchCullFailure {
                        index: global_idx,
                        file_path: item.file_path.clone(),
                        reason: format!("无法确定照片所在目录: {}", item.file_path),
                    });
                    continue;
                }
            };
            let base_name = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string();
            if base_name.trim().is_empty() {
                report.failed.push(BatchCullFailure {
                    index: global_idx,
                    file_path: item.file_path.clone(),
                    reason: "旗标写入缺少文件名".to_string(),
                });
                continue;
            }
            let normalized_flag = match cullstore::validate_flag(&item.flag) {
                Ok(f) => f.to_string(),
                Err(e) => {
                    report.failed.push(BatchCullFailure {
                        index: global_idx,
                        file_path: item.file_path.clone(),
                        reason: e,
                    });
                    continue;
                }
            };
            if let Err(e) = validate_rating_flag_pair(item.rating, &normalized_flag) {
                report.failed.push(BatchCullFailure {
                    index: global_idx,
                    file_path: item.file_path.clone(),
                    reason: e,
                });
                continue;
            }
            let normalized_label = match xmp::validate_label(item.label.as_deref().unwrap_or("")) {
                Ok(l) => l.to_string(),
                Err(e) => {
                    report.failed.push(BatchCullFailure {
                        index: global_idx,
                        file_path: item.file_path.clone(),
                        reason: e,
                    });
                    continue;
                }
            };

            let jpg_path = item.jpg_path.as_ref().map(PathBuf::from);
            valid_items.push(ValidatedBatchItem {
                global_idx,
                file_path: item.file_path.clone(),
                path,
                folder,
                base_name,
                rating: item.rating,
                flag: normalized_flag,
                label: normalized_label,
                sync_xmp: item.sync_xmp,
                jpg_path,
                jpg_path_str: item.jpg_path.clone(),
            });
        }

        if !valid_items.is_empty() {
            let now = crate::db::now_secs();
            let pending_rows: Vec<PendingWrite> = valid_items
                .iter()
                .map(|v| PendingWrite {
                    photo_path: v.file_path.clone(),
                    rating: v.rating,
                    flag: v.flag.clone(),
                    label: v.label.clone(),
                    jpg_path: v.jpg_path_str.clone(),
                    updated_at: now,
                })
                .collect();

            if let Err(e) = db.enqueue_pending_batch(&pending_rows) {
                for v in &valid_items {
                    report.failed.push(BatchCullFailure {
                        index: v.global_idx,
                        file_path: v.file_path.clone(),
                        reason: e.clone(),
                    });
                }
            } else {
                // 按父目录分组，每目录只读写一次 `.gallerycull.json`；单目录失败不连坐其他目录。
                let mut by_folder: BTreeMap<PathBuf, Vec<usize>> = BTreeMap::new();
                for (i, v) in valid_items.iter().enumerate() {
                    by_folder.entry(v.folder.clone()).or_default().push(i);
                }

                let mut flag_ok = vec![false; valid_items.len()];
                for (folder, indices) in by_folder {
                    let updates: Vec<(&str, &str)> = indices
                        .iter()
                        .map(|&i| {
                            (
                                valid_items[i].base_name.as_str(),
                                valid_items[i].flag.as_str(),
                            )
                        })
                        .collect();
                    match cullstore::upsert_batch(&folder, &updates) {
                        Ok(_) => {
                            for i in indices {
                                flag_ok[i] = true;
                            }
                        }
                        Err(e) => {
                            for i in indices {
                                report.failed.push(BatchCullFailure {
                                    index: valid_items[i].global_idx,
                                    file_path: valid_items[i].file_path.clone(),
                                    reason: e.clone(),
                                });
                            }
                        }
                    }
                }

                let mut cursors = Vec::with_capacity(valid_items.len());
                let mut completed_paths = Vec::with_capacity(valid_items.len());
                let mut chunk_succeeded_indices = Vec::with_capacity(valid_items.len());

                for (i, v) in valid_items.iter().enumerate() {
                    if !flag_ok[i] {
                        continue;
                    }
                    if v.sync_xmp {
                        if let Err(e) = write_xmp(&v.path, v.rating, &v.flag, Some(&v.label)) {
                            report.failed.push(BatchCullFailure {
                                index: v.global_idx,
                                file_path: v.file_path.clone(),
                                reason: e,
                            });
                            continue;
                        }
                        let xmp_path = xmp::get_xmp_path(&v.path);
                        if let Some(mtime_ms) = crate::db::file_mtime_ms(&xmp_path) {
                            let disk_rating = if v.flag == "reject" { 0 } else { v.rating };
                            cursors.push(XmpCursor {
                                sidecar_path: xmp_path.to_string_lossy().to_string(),
                                mtime_ms,
                                rating: disk_rating,
                                flag: v.flag.clone(),
                                label: v.label.clone(),
                                retouched: xmp::is_acr_edited_with_pair(
                                    &v.path,
                                    v.jpg_path.as_deref(),
                                ),
                            });
                        }
                    }
                    report.succeeded.push(v.global_idx);
                    completed_paths.push(v.file_path.clone());
                    chunk_succeeded_indices.push(i);
                }

                let _ = db.commit_xmp_batch(&cursors, &completed_paths);

                if let Some(ref exe) = lumen_exe_path {
                    let mut sync_entries = Vec::new();
                    for i in chunk_succeeded_indices {
                        let v = &valid_items[i];
                        if lumen::should_push_rating(v.rating, &v.flag) {
                            match lumen_runtime.push_rating(exe, &v.path, v.rating, &v.flag) {
                                Ok(()) => {
                                    let xmp_path = xmp::get_xmp_path(&v.path);
                                    sync_entries.push(RatingSyncEntry {
                                        photo_path: v.path.to_string_lossy().to_string(),
                                        rating: v.rating,
                                        flag: v.flag.clone(),
                                        source: "host".to_string(),
                                        sidecar_mtime: crate::db::file_mtime_secs(&xmp_path),
                                    });
                                }
                                Err(e) => {
                                    eprintln!("LUMEN RAW 评级推送失败（已忽略）: {}", e);
                                }
                            }
                        }
                    }
                    if !sync_entries.is_empty() {
                        let _ = db.upsert_rating_sync_batch(&sync_entries);
                    }
                }
            }
        }

        report.processed += chunk.len();
        if throttle.should_emit("batch-cull", report.processed, total) {
            on_progress(BatchCullProgress {
                processed: report.processed,
                total,
            });
        }
        offset += chunk.len();
    }

    report
}

/// 批量持久化评级、旗标与色标：一次加载设置、分块事务提交、按目录合并旗标写盘。
#[tauri::command]
pub async fn batch_update_rating_flag_cmd(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    items: Vec<BatchCullItem>,
) -> Result<BatchCullReport, String> {
    state.batch_cull_cancel.store(false, Ordering::SeqCst);
    let runtime = state.lumen.clone();
    let settings = state.db.load_settings()?;
    let db = state.db.clone();
    let cancel = Arc::clone(&state.batch_cull_cancel);

    blocking("批量更新评级任务异常", move || {
        let report = execute_batch_cull(
            &db,
            &runtime,
            &settings,
            &cancel,
            &items,
            BATCH_CULL_CHUNK_SIZE,
            |progress| {
                let _ = app.emit("batch-cull-progress", progress);
            },
        );
        Ok::<_, String>(report)
    })
    .await
}

/// 批量元数据写入中单个失败项的明细。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct MetadataFailure {
    pub path: String,
    pub reason: String,
}

/// 批量元数据写入结果（与前端 `BatchMetadataResult` 对齐）。
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
pub struct BatchMetadataResult {
    pub succeeded: Vec<String>,
    pub failed: Vec<MetadataFailure>,
    pub cancelled: bool,
}

/// `metadata-batch-progress` 事件负载。
#[derive(Clone, serde::Serialize)]
pub struct MetadataBatchProgress {
    pub processed: usize,
    pub total: usize,
    pub current: String,
}

/// 请求取消正在进行的批量元数据写入（幂等，在下一个文件边界生效）。
#[tauri::command]
pub fn cancel_metadata_batch_cmd(state: State<'_, AppState>) -> Result<(), String> {
    state.metadata_cancel.store(true, Ordering::SeqCst);
    Ok(())
}

/// 为刚写完镜头元数据的 sidecar 构造最新游标：
/// 已有游标时保留其评级/旗标/色标/精修状态，只推进 mtime；
/// 无游标时从磁盘读回实际状态，避免下次增量刷新误判或重复解析。
fn build_metadata_cursor(db: &Database, photo_path: &Path, xmp_path: &Path) -> Option<XmpCursor> {
    let mtime_ms = crate::db::file_mtime_ms(xmp_path)?;
    let sidecar_path = xmp_path.to_string_lossy().to_string();
    if let Ok(Some(mut existing)) = db.lookup_xmp_cursor(&sidecar_path) {
        existing.mtime_ms = mtime_ms;
        return Some(existing);
    }
    let meta = xmp::read_xmp_full(xmp_path).unwrap_or_default();
    let rating = if meta.rejected { 0 } else { meta.rating };
    let flag = xmp::flag_from_xmp(&meta);
    let retouched = meta.acr_edited || xmp::is_acr_edited_with_pair(photo_path, None);
    Some(XmpCursor {
        sidecar_path,
        mtime_ms,
        rating,
        flag,
        label: meta.label,
        retouched,
    })
}

/// 批量写入镜头元数据的核心实现（抽离以便单测直接覆盖真实文件系统与 SQLite）。
pub fn batch_update_metadata_inner(
    db: &Database,
    file_paths: Vec<String>,
    lens_model: Option<&str>,
    focal_length: Option<&str>,
    aperture: Option<&str>,
    cancel: &AtomicBool,
    mut on_progress: impl FnMut(usize, usize, &str),
) -> BatchMetadataResult {
    let total = file_paths.len();
    let mut result = BatchMetadataResult::default();
    let mut cursors: Vec<XmpCursor> = Vec::new();
    let mut processed = 0usize;

    on_progress(0, total, "");

    for file_path in file_paths {
        if cancel.load(Ordering::SeqCst) {
            result.cancelled = true;
            break;
        }

        let path = Path::new(&file_path);
        let current_name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&file_path);

        if !path.exists() {
            result.failed.push(MetadataFailure {
                path: file_path.clone(),
                reason: "文件不存在".to_string(),
            });
        } else {
            match update_xmp_metadata(path, lens_model, focal_length, aperture) {
                Ok(xmp_path) => {
                    result.succeeded.push(file_path.clone());
                    if let Some(cursor) = build_metadata_cursor(db, path, &xmp_path) {
                        cursors.push(cursor);
                    }
                }
                Err(reason) => {
                    result.failed.push(MetadataFailure {
                        path: file_path.clone(),
                        reason,
                    });
                }
            }
        }

        processed += 1;
        on_progress(processed, total, current_name);
    }

    if !cursors.is_empty() {
        if let Err(e) = db.upsert_xmp_cursors(&cursors) {
            eprintln!("批量更新元数据后推进 XMP 游标失败（已忽略）: {}", e);
        }
    }

    on_progress(processed, total, "");
    result
}

#[tauri::command]
pub async fn batch_update_metadata_cmd(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    file_paths: Vec<String>,
    lens_model: Option<String>,
    focal_length: Option<String>,
    aperture: Option<String>,
) -> Result<BatchMetadataResult, String> {
    let _guard = state
        .tasks
        .try_begin(Activity::BatchWrite)
        .map_err(|e| e.to_string())?;
    let cancel = state.metadata_cancel.clone();
    cancel.store(false, Ordering::SeqCst);
    let db = state.db.clone();
    let app_for_progress = app.clone();

    blocking("批量更新元数据任务异常", move || {
        let mut throttle = ProgressThrottle::new();
        let res = batch_update_metadata_inner(
            &db,
            file_paths,
            lens_model.as_deref(),
            focal_length.as_deref(),
            aperture.as_deref(),
            &cancel,
            |processed, total, current| {
                if throttle.should_emit("metadata", processed, total) {
                    let _ = app_for_progress.emit(
                        "metadata-batch-progress",
                        MetadataBatchProgress {
                            processed,
                            total,
                            current: current.to_string(),
                        },
                    );
                }
            },
        );
        Ok::<_, String>(res)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::now_secs;
    use crate::syncqueue::{replay_pending, Coalescer};
    use std::fs;
    use std::path::PathBuf;
    use std::time::Duration;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("gc_replay_{}_{}", tag, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("建临时目录");
        dir
    }

    fn queue_for(db: &Database) -> Coalescer {
        Coalescer::with_debounce(
            Arc::new(DiskSink::new(db.clone())),
            Duration::from_millis(20),
        )
    }

    /// 回放必须真的写出侧边栏与本地旗标，并且**写成功才删意图**。
    #[test]
    fn replay_writes_sidecar_and_clears_intent() {
        let dir = temp_dir("ok");
        let photo = dir.join("DSC_0001.ARW");
        let xmp_path = crate::xmp::get_xmp_path(&photo);
        let db = Database::open(&dir.join("test.db")).expect("临时库");

        db.enqueue_pending(&photo.to_string_lossy(), 4, "pick", "", now_secs(), None)
            .expect("记意图");

        let written = replay_pending(&db, &queue_for(&db)).expect("回放");
        assert_eq!(written, 1);
        assert!(xmp_path.exists(), "回放必须真的写出侧边栏");
        assert_eq!(
            db.count_pending().expect("计数"),
            0,
            "写成功必须删掉意图，否则每次启动都重放"
        );

        let store = cullstore::load(&dir);
        assert_eq!(
            store.get("DSC_0001").map(|e| e.flag.as_str()),
            Some("pick"),
            "旗标也要落到本地存储"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// 色标必须完整穿过「pending → Intent → DiskSink → XMP」这条链。
    ///
    /// 只测 `write_xmp` 不够：命令层/意图层漏传 label 时那些单测仍然全绿，
    /// 而用户按 6 什么也写不出去。
    #[test]
    fn replay_writes_colour_label_to_sidecar() {
        let dir = temp_dir("label");
        let photo = dir.join("DSC_0003.ARW");
        let xmp_path = crate::xmp::get_xmp_path(&photo);
        let db = Database::open(&dir.join("test.db")).expect("临时库");

        db.enqueue_pending(&photo.to_string_lossy(), 4, "pick", "Red", now_secs(), None)
            .expect("记意图");

        let written = replay_pending(&db, &queue_for(&db)).expect("回放");
        assert_eq!(written, 1);

        let meta = crate::xmp::read_xmp_full(&xmp_path).expect("侧边栏应存在");
        assert_eq!(meta.label, "Red", "色标必须写进 XMP");
        assert_eq!(meta.rating, 4, "评级同时落盘");
        let content = fs::read_to_string(&xmp_path).unwrap();
        assert_eq!(
            content.matches("<xmp:Label>").count(),
            1,
            "只能有一份色标: {}",
            content
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// reject 落盘后游标必须记**磁盘实际值**（0 星），不是意图里的星级。
    ///
    /// 记错的话，下次 mtime 一变（外部重新保存一次）就会误报
    /// 「外部把 5 星改成了 0 星」—— 而磁盘上本来就是淘汰态，什么都没发生。
    #[test]
    fn reject_records_disk_rating_in_cursor() {
        let dir = temp_dir("reject_cursor");
        let photo = dir.join("DSC_0004.ARW");
        let db = Database::open(&dir.join("test.db")).expect("临时库");
        db.enqueue_pending(&photo.to_string_lossy(), 5, "reject", "", now_secs(), None)
            .expect("记意图");

        replay_pending(&db, &queue_for(&db)).expect("回放");

        let sidecar = crate::xmp::get_xmp_path(&photo)
            .to_string_lossy()
            .to_string();
        let cursor = db
            .lookup_xmp_cursor(&sidecar)
            .expect("查游标")
            .expect("写盘后必须推进游标");
        assert_eq!(cursor.rating, 0, "磁盘上是 Rating=-1，读回 0 星");
        assert_eq!(cursor.flag, "reject");

        let _ = fs::remove_dir_all(&dir);
    }

    /// issue #206：分目录摆放，`.acr` 只落在配对 JPG 旁。写盘后游标必须仍判
    /// 「已修」；只看主路径会漏掉 JPG 旁的 `.acr`，错值 + 当前 mtime 写进游标后，
    /// 下次刷新因 mtime 未变直接跳过，徽章一直错到文件被外部再改一次。
    #[test]
    fn cursor_retouched_sees_acr_beside_paired_jpg() {
        let dir = temp_dir("pair_acr_jpg");
        let raw_dir = dir.join("RAW");
        let jpg_dir = dir.join("JPG");
        fs::create_dir_all(&raw_dir).expect("建 RAW 目录");
        fs::create_dir_all(&jpg_dir).expect("建 JPG 目录");
        let raw = raw_dir.join("IMG_001.ARW");
        let jpg = jpg_dir.join("IMG_001.jpg");
        // 只有配对 JPG 旁有 `.acr`，主路径（RAW）旁没有。
        fs::write(jpg.with_extension("acr"), b"acr").expect("写 JPG 旁 .acr");

        let db = Database::open(&dir.join("test.db")).expect("临时库");
        db.enqueue_pending(
            &raw.to_string_lossy(),
            4,
            "pick",
            "",
            now_secs(),
            Some(&jpg.to_string_lossy()),
        )
        .expect("记意图");

        replay_pending(&db, &queue_for(&db)).expect("回放");

        let sidecar = crate::xmp::get_xmp_path(&raw).to_string_lossy().to_string();
        let cursor = db
            .lookup_xmp_cursor(&sidecar)
            .expect("查游标")
            .expect("写盘后必须推进游标");
        assert!(
            cursor.retouched,
            "配对 JPG 旁的 .acr 必须被写盘后游标判成已修"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// 防退化：`.acr` 落在主路径旁时，游标仍必须判「已修」。
    #[test]
    fn cursor_retouched_true_when_acr_beside_primary() {
        let dir = temp_dir("pair_acr_raw");
        let raw = dir.join("IMG_002.ARW");
        fs::write(raw.with_extension("acr"), b"acr").expect("写主路径旁 .acr");

        let db = Database::open(&dir.join("test.db")).expect("临时库");
        db.enqueue_pending(&raw.to_string_lossy(), 4, "pick", "", now_secs(), None)
            .expect("记意图");

        replay_pending(&db, &queue_for(&db)).expect("回放");

        let sidecar = crate::xmp::get_xmp_path(&raw).to_string_lossy().to_string();
        let cursor = db
            .lookup_xmp_cursor(&sidecar)
            .expect("查游标")
            .expect("写盘后必须推进游标");
        assert!(cursor.retouched, "主路径旁的 .acr 仍必须判成已修");

        let _ = fs::remove_dir_all(&dir);
    }

    /// 防误报：两侧都没有 `.acr` 时，游标不得把未修判成已修。
    #[test]
    fn cursor_retouched_false_without_acr_on_either_side() {
        let dir = temp_dir("pair_no_acr");
        let raw_dir = dir.join("RAW");
        let jpg_dir = dir.join("JPG");
        fs::create_dir_all(&raw_dir).expect("建 RAW 目录");
        fs::create_dir_all(&jpg_dir).expect("建 JPG 目录");
        let raw = raw_dir.join("IMG_003.ARW");
        let jpg = jpg_dir.join("IMG_003.jpg");

        let db = Database::open(&dir.join("test.db")).expect("临时库");
        db.enqueue_pending(
            &raw.to_string_lossy(),
            4,
            "pick",
            "",
            now_secs(),
            Some(&jpg.to_string_lossy()),
        )
        .expect("记意图");

        replay_pending(&db, &queue_for(&db)).expect("回放");

        let sidecar = crate::xmp::get_xmp_path(&raw).to_string_lossy().to_string();
        let cursor = db
            .lookup_xmp_cursor(&sidecar)
            .expect("查游标")
            .expect("写盘后必须推进游标");
        assert!(!cursor.retouched, "两侧都没有 .acr 时不得误报为已修");

        let _ = fs::remove_dir_all(&dir);
    }

    /// 侧边栏在本次改动之后被外部改过 → 以外部为准，不覆盖，只清掉过期意图。
    #[test]
    fn replay_skips_intent_older_than_external_edit() {
        let dir = temp_dir("conflict");
        let photo = dir.join("DSC_0002.ARW");
        let xmp_path = crate::xmp::get_xmp_path(&photo);
        let external = "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"></x:xmpmeta>";
        fs::write(&xmp_path, external).expect("外部侧边栏");

        let db = Database::open(&dir.join("test.db")).expect("临时库");
        // updated_at = 1：远早于侧边栏 mtime，模拟「用户改完，Lightroom 又改过」
        db.enqueue_pending(&photo.to_string_lossy(), 4, "pick", "", 1, None)
            .expect("记意图");

        let written = replay_pending(&db, &queue_for(&db)).expect("回放");
        assert_eq!(written, 0, "冲突时不该写");
        assert_eq!(
            fs::read_to_string(&xmp_path).expect("读回"),
            external,
            "外部内容必须原样保留"
        );
        assert_eq!(
            db.count_pending().expect("计数"),
            0,
            "过期意图要清掉，否则每次启动都判一次冲突"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// issue #141 墓碑：评级同步的推送门控必须先过 `lumen_enabled`，再看
    /// `should_push_rating` —— 即便 exe 真实存在，引擎未启用时也不得推送。
    ///
    /// `lumen_exe` 是唯一真值（`commands.rs`），`update_rating_flag_cmd` 的
    /// 评级同步段（`xmprw.rs`）收敛到它；本用例用真实存在的 fixture
    /// 固定「禁用即挡」这一维，删掉 `lumen_exe` 里的 `lumen_enabled`
    /// 检查（或反转条件）时本用例必须红。
    #[test]
    fn rating_push_gate_respects_lumen_enabled() {
        use crate::models::AppSettings;

        // 用真实存在的 fixture 指向 exe：禁用时若把 enabled 检查删掉，
        // `find_lumen_cli` 会返回 Some，门控断言即红。
        let fixture = std::path::Path::new("tests/fixtures/lumen_fixture_ok.cmd")
            .canonicalize()
            .expect("fixture 必须存在（cargo test 在 src-tauri 下运行）");
        let disabled = AppSettings {
            lumen_enabled: false,
            lumen_cli_path: fixture.to_string_lossy().to_string(),
            ..Default::default()
        };
        let mut enabled = disabled.clone();
        enabled.lumen_enabled = true;

        let push_gate = |settings: &AppSettings, rating: u8, flag: &str| {
            super::super::lumen_exe(settings).is_some() && lumen::should_push_rating(rating, flag)
        };

        // 禁用 + 可推评级（3 星）→ 必须挡住
        assert!(
            !push_gate(&disabled, 3, "none"),
            "lumen_enabled=false 时即便 exe 存在也不得推送评级"
        );
        assert!(
            super::super::lumen_exe(&disabled).is_none(),
            "lumen_enabled=false 时 lumen_exe 必须返回 None"
        );
        // 启用 + 可推评级 → 放行
        assert!(
            push_gate(&enabled, 3, "none"),
            "启用且可推时评级同步门控必须放行"
        );
        // 启用 + 不可推评级（0 星无旗标）→ 仍挡住（should_push 维度）
        assert!(
            !push_gate(&enabled, 0, "none"),
            "0 星无旗标按 should_push_rating 仍不得推送"
        );
    }

    #[test]
    fn batch_cull_matches_single_write_semantics_and_pair_acr_and_reject_cursor() {
        let dir = temp_dir("batch_parity");
        let raw_dir = dir.join("RAW");
        let jpg_dir = dir.join("JPG");
        fs::create_dir_all(&raw_dir).unwrap();
        fs::create_dir_all(&jpg_dir).unwrap();

        let p1_raw = raw_dir.join("IMG_001.ARW");
        let p1_jpg = jpg_dir.join("IMG_001.jpg");
        let p2_raw = raw_dir.join("IMG_002.ARW");
        fs::write(p1_jpg.with_extension("acr"), b"acr").unwrap();

        let db = Database::open(&dir.join("test.db")).unwrap();
        let settings = AppSettings {
            lumen_enabled: false,
            ..Default::default()
        };
        let cancel = AtomicBool::new(false);
        let runtime = lumen::LumenRuntime::new();

        let items = vec![
            BatchCullItem {
                file_path: p1_raw.to_string_lossy().to_string(),
                rating: 4,
                flag: "pick".into(),
                label: Some("Red".into()),
                sync_xmp: true,
                jpg_path: Some(p1_jpg.to_string_lossy().to_string()),
            },
            BatchCullItem {
                file_path: p2_raw.to_string_lossy().to_string(),
                rating: 0,
                flag: "reject".into(),
                label: Some("Blue".into()),
                sync_xmp: true,
                jpg_path: None,
            },
        ];

        let mut progress_events = Vec::new();
        let report = execute_batch_cull(
            &db,
            &runtime,
            &settings,
            &cancel,
            &items,
            BATCH_CULL_CHUNK_SIZE,
            |p| progress_events.push(p),
        );

        assert!(!report.cancelled);
        assert_eq!(report.processed, 2);
        assert_eq!(report.succeeded, vec![0, 1]);
        assert!(report.failed.is_empty());
        assert_eq!(db.count_pending().unwrap(), 0);
        assert!(!progress_events.is_empty());

        let store = cullstore::load(&raw_dir);
        assert_eq!(store.get("IMG_001").map(|e| e.flag.as_str()), Some("pick"));
        assert_eq!(
            store.get("IMG_002").map(|e| e.flag.as_str()),
            Some("reject")
        );

        let xmp1 = crate::xmp::get_xmp_path(&p1_raw);
        let meta1 = crate::xmp::read_xmp_full(&xmp1).unwrap();
        assert_eq!(meta1.rating, 4);
        assert_eq!(meta1.label, "Red");

        let c1 = db
            .lookup_xmp_cursor(&xmp1.to_string_lossy())
            .unwrap()
            .expect("IMG_001 游标应存在");
        assert_eq!(c1.rating, 4);
        assert_eq!(c1.flag, "pick");
        assert_eq!(c1.label, "Red");
        assert!(c1.retouched, "配对 JPG 旁的 .acr 必须判为已修");

        let xmp2 = crate::xmp::get_xmp_path(&p2_raw);
        let c2 = db
            .lookup_xmp_cursor(&xmp2.to_string_lossy())
            .unwrap()
            .expect("IMG_002 游标应存在");
        assert_eq!(c2.rating, 0, "reject 落盘后游标必须记 0 星");
        assert_eq!(c2.flag, "reject");
        assert_eq!(c2.label, "Blue");
        assert!(!c2.retouched);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn batch_cull_isolates_malformed_folder_and_invalid_items() {
        let dir = temp_dir("batch_isolation");
        let good_dir = dir.join("good");
        let bad_dir = dir.join("bad");
        fs::create_dir_all(&good_dir).unwrap();
        fs::create_dir_all(&bad_dir).unwrap();
        fs::write(cullstore::store_path(&bad_dir), "{ broken json").unwrap();

        let good_photo = good_dir.join("OK_001.ARW");
        let bad_photo = bad_dir.join("BAD_001.ARW");
        let invalid_flag_photo = good_dir.join("INV_001.ARW");
        let contradictory_photo = good_dir.join("CONTRA_001.ARW");

        let db = Database::open(&dir.join("test.db")).unwrap();
        let settings = AppSettings {
            lumen_enabled: false,
            ..Default::default()
        };
        let cancel = AtomicBool::new(false);
        let runtime = lumen::LumenRuntime::new();

        let items = vec![
            BatchCullItem {
                file_path: bad_photo.to_string_lossy().to_string(),
                rating: 3,
                flag: "pick".into(),
                label: None,
                sync_xmp: true,
                jpg_path: None,
            },
            BatchCullItem {
                file_path: invalid_flag_photo.to_string_lossy().to_string(),
                rating: 3,
                flag: "not_a_flag".into(),
                label: None,
                sync_xmp: true,
                jpg_path: None,
            },
            BatchCullItem {
                file_path: good_photo.to_string_lossy().to_string(),
                rating: 5,
                flag: "pick".into(),
                label: Some("Green".into()),
                sync_xmp: true,
                jpg_path: None,
            },
            BatchCullItem {
                file_path: contradictory_photo.to_string_lossy().to_string(),
                rating: 4,
                flag: "reject".into(),
                label: None,
                sync_xmp: true,
                jpg_path: None,
            },
        ];

        let report = execute_batch_cull(
            &db,
            &runtime,
            &settings,
            &cancel,
            &items,
            BATCH_CULL_CHUNK_SIZE,
            |_| {},
        );

        assert_eq!(report.succeeded, vec![2]);
        assert_eq!(report.failed.len(), 3);
        assert_eq!(report.processed, 4);
        assert!(!report.cancelled);
        assert!(report
            .failed
            .iter()
            .any(|f| f.index == 3 && f.reason.contains("互斥")));

        // 坏目录失败后其 pending_xmp 必须保留，好目录的已清理，矛盾载荷不得进入 pending。
        assert!(db
            .lookup_pending(&bad_photo.to_string_lossy())
            .unwrap()
            .is_some());
        assert!(db
            .lookup_pending(&good_photo.to_string_lossy())
            .unwrap()
            .is_none());
        assert!(db
            .lookup_pending(&contradictory_photo.to_string_lossy())
            .unwrap()
            .is_none());
        assert!(!crate::xmp::get_xmp_path(&contradictory_photo).exists());
        assert_eq!(
            cullstore::load(&good_dir)
                .get("OK_001")
                .map(|e| e.flag.as_str()),
            Some("pick")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// 命令边界必须拦截矛盾的 `(rating > 0, flag == "reject")` 载荷：
    /// 不得落入 pending 表，也不得写出 XMP 静默丢星。
    #[test]
    fn submit_rejects_positive_rating_with_reject_flag() {
        let dir = temp_dir("reject_contradictory");
        let photo = dir.join("DSC_0099.ARW");
        let xmp_path = crate::xmp::get_xmp_path(&photo);
        let db = Database::open(&dir.join("test.db")).expect("临时库");
        let queue = queue_for(&db);

        let err = submit_rating_flag(
            &db,
            &queue,
            &photo.to_string_lossy(),
            4,
            "reject".to_string(),
            Some(String::new()),
            true,
            false,
            None,
        )
        .expect_err("正星级与 reject 互斥，命令边界必须拒绝");
        assert!(err.contains("互斥"), "错误信息应说明互斥原因: {}", err);
        assert_eq!(
            db.count_pending().expect("计数"),
            0,
            "被拦截的矛盾意图不得写入 pending 表"
        );
        assert!(!xmp_path.exists(), "被拦截的矛盾意图不得写出 XMP 侧边栏");

        let _ = fs::remove_dir_all(&dir);
    }

    /// 合法组合放行：`(0, "reject")` 与 `(4, "pick")` 均可落盘，且分目录 `jpg_path`
    /// 能让 `xmp_cursor.retouched` 正确识别 JPG 旁的 `.acr`。
    #[test]
    fn submit_allows_valid_pairs_and_preserves_split_folder_retouched() {
        let dir = temp_dir("submit_valid_pair");
        let raw_dir = dir.join("RAW");
        let jpg_dir = dir.join("JPG");
        fs::create_dir_all(&raw_dir).expect("建 RAW 目录");
        fs::create_dir_all(&jpg_dir).expect("建 JPG 目录");
        let raw = raw_dir.join("IMG_0100.ARW");
        let jpg = jpg_dir.join("IMG_0100.jpg");
        fs::write(jpg.with_extension("acr"), b"acr").expect("写 JPG 旁 .acr");

        let db = Database::open(&dir.join("test.db")).expect("临时库");
        let queue = queue_for(&db);

        let reject_outcome = submit_rating_flag(
            &db,
            &queue,
            &raw.to_string_lossy(),
            0,
            "reject".to_string(),
            Some(String::new()),
            true,
            false,
            Some(jpg.to_string_lossy().to_string()),
        )
        .expect("0 星 + reject 合法");
        reject_outcome.result.expect("reject 写盘成功");

        let rate_outcome = submit_rating_flag(
            &db,
            &queue,
            &raw.to_string_lossy(),
            4,
            "none".to_string(),
            Some("Red".to_string()),
            true,
            false,
            Some(jpg.to_string_lossy().to_string()),
        )
        .expect("4 星 + none 合法");
        rate_outcome.result.expect("打星写盘成功");

        let sidecar = crate::xmp::get_xmp_path(&raw);
        let meta = crate::xmp::read_xmp_full(&sidecar).expect("读回侧边栏");
        assert_eq!(meta.rating, 4);
        assert!(!meta.rejected);
        assert_eq!(meta.label, "Red");

        let cursor = db
            .lookup_xmp_cursor(&sidecar.to_string_lossy())
            .expect("查游标")
            .expect("写盘后必须有游标");
        assert_eq!(cursor.rating, 4);
        assert_eq!(cursor.flag, "none");
        assert!(
            cursor.retouched,
            "分目录配对 JPG 旁的 .acr 必须保持已修状态"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn batch_metadata_all_succeed_updates_cursors_and_preserves_existing_fields() {
        let dir = temp_dir("batch_meta_ok");
        let p1 = dir.join("DSC_0101.ARW");
        let p2 = dir.join("DSC_0102.ARW");
        fs::write(&p1, b"raw1").expect("写照片1");
        fs::write(&p2, b"raw2").expect("写照片2");

        // p1 已有旧游标（5 星 / pick / Blue / retouched=true），推进后应保留这些字段。
        let db = Database::open(&dir.join("test.db")).expect("临时库");
        let s1 = xmp::get_xmp_path(&p1).to_string_lossy().to_string();
        db.upsert_xmp_cursor(&XmpCursor {
            sidecar_path: s1.clone(),
            mtime_ms: 1,
            rating: 5,
            flag: "pick".to_string(),
            label: "Blue".to_string(),
            retouched: true,
        })
        .expect("预置游标");

        // p2 没有游标，但磁盘上已有含评级与色标的 sidecar，应从磁盘读回。
        xmp::write_xmp(&p2, 3, "none", Some("Yellow")).expect("预置 p2 XMP");

        let cancel = AtomicBool::new(false);
        let mut progress_calls = Vec::new();
        let res = batch_update_metadata_inner(
            &db,
            vec![
                p1.to_string_lossy().to_string(),
                p2.to_string_lossy().to_string(),
            ],
            Some("Voigtlander 50mm F2"),
            Some("50mm"),
            Some("f/2.0"),
            &cancel,
            |processed, total, _| progress_calls.push((processed, total)),
        );

        assert!(!res.cancelled);
        assert!(res.failed.is_empty());
        assert_eq!(res.succeeded.len(), 2);
        assert_eq!(progress_calls.first(), Some(&(0, 2)));
        assert_eq!(progress_calls.last(), Some(&(2, 2)));

        let c1 = db
            .lookup_xmp_cursor(&s1)
            .expect("查游标1")
            .expect("p1 游标应存在");
        assert!(c1.mtime_ms > 1, "mtime 应已推进");
        assert_eq!(c1.rating, 5);
        assert_eq!(c1.flag, "pick");
        assert_eq!(c1.label, "Blue");
        assert!(c1.retouched);

        let s2 = xmp::get_xmp_path(&p2).to_string_lossy().to_string();
        let c2 = db
            .lookup_xmp_cursor(&s2)
            .expect("查游标2")
            .expect("p2 游标应创建");
        assert_eq!(c2.rating, 3);
        assert_eq!(c2.label, "Yellow");
        assert_eq!(
            c2.mtime_ms,
            crate::db::file_mtime_ms(&xmp::get_xmp_path(&p2)).unwrap()
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn batch_cull_cancels_cooperatively_between_chunks() {
        let dir = temp_dir("batch_cancel");
        let db = Database::open(&dir.join("test.db")).unwrap();
        let settings = AppSettings {
            lumen_enabled: false,
            ..Default::default()
        };
        let cancel = AtomicBool::new(false);
        let runtime = lumen::LumenRuntime::new();

        let items: Vec<BatchCullItem> = (0..70)
            .map(|i| BatchCullItem {
                file_path: dir
                    .join(format!("IMG_{:04}.ARW", i))
                    .to_string_lossy()
                    .to_string(),
                rating: 4,
                flag: "pick".into(),
                label: None,
                sync_xmp: true,
                jpg_path: None,
            })
            .collect();

        let report = execute_batch_cull(&db, &runtime, &settings, &cancel, &items, 32, |p| {
            if p.processed >= 32 {
                cancel.store(true, Ordering::SeqCst);
            }
        });

        assert!(report.cancelled);
        assert_eq!(report.processed, 32);
        assert_eq!(report.succeeded.len(), 32);
        assert!(report.failed.is_empty());
        assert!(crate::xmp::get_xmp_path(&dir.join("IMG_0031.ARW")).exists());
        assert!(!crate::xmp::get_xmp_path(&dir.join("IMG_0032.ARW")).exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn batch_cull_100_photos_rewrites_store_at_most_once_per_chunk() {
        let dir = temp_dir("batch_100_rewrites");
        let db = Database::open(&dir.join("test.db")).unwrap();
        let settings = AppSettings {
            lumen_enabled: false,
            ..Default::default()
        };
        let cancel = AtomicBool::new(false);
        let runtime = lumen::LumenRuntime::new();

        let items: Vec<BatchCullItem> = (0..100)
            .map(|i| BatchCullItem {
                file_path: dir
                    .join(format!("P_{:04}.ARW", i))
                    .to_string_lossy()
                    .to_string(),
                rating: (i % 5 + 1) as u8,
                flag: "pick".into(),
                label: None,
                sync_xmp: true,
                jpg_path: None,
            })
            .collect();

        cullstore::reset_folder_write_count(&dir);
        db.reset_write_tx_count();

        let report = execute_batch_cull(
            &db,
            &runtime,
            &settings,
            &cancel,
            &items,
            BATCH_CULL_CHUNK_SIZE,
            |_| {},
        );

        let expected_chunks = (100 + BATCH_CULL_CHUNK_SIZE - 1) / BATCH_CULL_CHUNK_SIZE;
        let rewrites = cullstore::folder_write_count(&dir);
        let tx_count = db.write_tx_count();

        assert_eq!(report.succeeded.len(), 100);
        assert!(report.failed.is_empty());
        assert!(
            rewrites <= expected_chunks,
            "100 张同目录批量写入最多重写 {} 次 .gallerycull.json，实际 {} 次",
            expected_chunks,
            rewrites
        );
        assert_eq!(
            tx_count,
            expected_chunks * 2,
            "每块应只有 2 次 SQLite 事务（enqueue + commit），实际 {} 次",
            tx_count
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn batch_metadata_partial_failure_records_errors_and_only_syncs_succeeded_cursors() {
        let dir = temp_dir("batch_meta_partial");
        let ok_photo = dir.join("DSC_0201.ARW");
        let missing_photo = dir.join("DSC_0202.ARW");
        let blocked_photo = dir.join("DSC_0203.ARW");
        fs::write(&ok_photo, b"raw_ok").expect("写正常照片");
        fs::write(&blocked_photo, b"raw_blocked").expect("写受阻照片");
        // 把目标 sidecar 路径占成目录，使写入在各平台必然失败。
        fs::create_dir_all(xmp::get_xmp_path(&blocked_photo)).expect("造同名目录阻断写入");

        let db = Database::open(&dir.join("test.db")).expect("临时库");
        let cancel = AtomicBool::new(false);
        let res = batch_update_metadata_inner(
            &db,
            vec![
                ok_photo.to_string_lossy().to_string(),
                missing_photo.to_string_lossy().to_string(),
                blocked_photo.to_string_lossy().to_string(),
            ],
            Some("Zeiss 35mm F2"),
            Some("35mm"),
            Some("f/2.0"),
            &cancel,
            |_, _, _| {},
        );

        assert!(!res.cancelled);
        assert_eq!(res.succeeded, vec![ok_photo.to_string_lossy().to_string()]);
        assert_eq!(res.failed.len(), 2);
        assert_eq!(res.failed[0].path, missing_photo.to_string_lossy());
        assert_eq!(res.failed[0].reason, "文件不存在");
        assert_eq!(res.failed[1].path, blocked_photo.to_string_lossy());
        assert!(!res.failed[1].reason.is_empty());

        // 只有成功文件推进了游标。
        let ok_sidecar = xmp::get_xmp_path(&ok_photo).to_string_lossy().to_string();
        assert!(db.lookup_xmp_cursor(&ok_sidecar).unwrap().is_some());
        let missing_sidecar = xmp::get_xmp_path(&missing_photo)
            .to_string_lossy()
            .to_string();
        assert!(db.lookup_xmp_cursor(&missing_sidecar).unwrap().is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn benchmark_500_photos_batch_vs_sequential() {
        let dir = temp_dir("bench_500");
        let seq_dir = dir.join("seq");
        let batch_dir = dir.join("batch");
        fs::create_dir_all(&seq_dir).unwrap();
        fs::create_dir_all(&batch_dir).unwrap();

        // 两个目录各自预置 1,000 条已有 .gallerycull.json 记录
        let seed_names: Vec<String> = (0..1000).map(|i| format!("EXIST_{:04}", i)).collect();
        let seed_updates: Vec<(&str, &str)> = seed_names
            .iter()
            .map(|n| (n.as_str(), "none"))
            .collect();
        cullstore::upsert_batch(&seq_dir, &seed_updates).unwrap();
        cullstore::upsert_batch(&batch_dir, &seed_updates).unwrap();

        let seq_db = Database::open(&dir.join("seq.db")).unwrap();
        let batch_db = Database::open(&dir.join("batch.db")).unwrap();
        let settings = AppSettings {
            lumen_enabled: false,
            ..Default::default()
        };

        // 1) 基线顺序路径：逐张 load_settings + enqueue_pending + DiskSink::write
        cullstore::reset_folder_write_count(&seq_dir);
        seq_db.reset_write_tx_count();
        let sink = DiskSink::new(seq_db.clone());
        let seq_start = std::time::Instant::now();
        for i in 0..500 {
            let _ = seq_db.load_settings().unwrap();
            let photo = seq_dir.join(format!("PHOTO_{:04}.ARW", i));
            let path_str = photo.to_string_lossy().to_string();
            seq_db
                .enqueue_pending(&path_str, 4, "pick", "", now_secs(), None)
                .unwrap();
            sink.write(&Intent {
                photo_path: photo,
                rating: 4,
                flag: "pick".into(),
                label: String::new(),
                sync_xmp: true,
                jpg_path: None,
            })
            .unwrap();
        }
        let seq_elapsed = seq_start.elapsed();
        let seq_rewrites = cullstore::folder_write_count(&seq_dir);
        let seq_tx = seq_db.write_tx_count();

        // 2) 新批量路径：一次 load_settings + execute_batch_cull
        let batch_items: Vec<BatchCullItem> = (0..500)
            .map(|i| BatchCullItem {
                file_path: batch_dir
                    .join(format!("PHOTO_{:04}.ARW", i))
                    .to_string_lossy()
                    .to_string(),
                rating: 4,
                flag: "pick".into(),
                label: None,
                sync_xmp: true,
                jpg_path: None,
            })
            .collect();
        let cancel = AtomicBool::new(false);
        let runtime = lumen::LumenRuntime::new();
        cullstore::reset_folder_write_count(&batch_dir);
        batch_db.reset_write_tx_count();
        let batch_start = std::time::Instant::now();
        let _ = batch_db.load_settings().unwrap();
        let report = execute_batch_cull(
            &batch_db,
            &runtime,
            &settings,
            &cancel,
            &batch_items,
            BATCH_CULL_CHUNK_SIZE,
            |_| {},
        );
        let batch_elapsed = batch_start.elapsed();
        let batch_rewrites = cullstore::folder_write_count(&batch_dir);
        let batch_tx = batch_db.write_tx_count();

        let expected_chunks = (500 + BATCH_CULL_CHUNK_SIZE - 1) / BATCH_CULL_CHUNK_SIZE;
        let reduction_pct = if seq_elapsed.as_secs_f64() > 0.0 {
            (1.0 - batch_elapsed.as_secs_f64() / seq_elapsed.as_secs_f64()) * 100.0
        } else {
            0.0
        };
        eprintln!(
            "[BENCH 500 photos, 1000 existing entries] seq: {:.1}ms (rewrites={}, tx={}) | batch: {:.1}ms (rewrites={}, tx={}) | reduction: {:.1}%",
            seq_elapsed.as_secs_f64() * 1000.0,
            seq_rewrites,
            seq_tx,
            batch_elapsed.as_secs_f64() * 1000.0,
            batch_rewrites,
            batch_tx,
            reduction_pct
        );

        assert_eq!(report.succeeded.len(), 500);
        assert_eq!(seq_rewrites, 500);
        assert_eq!(batch_rewrites, expected_chunks);
        assert_eq!(seq_tx, 1500);
        assert_eq!(batch_tx, expected_chunks * 2);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn batch_metadata_cancel_stops_at_boundary_and_commits_written_cursors() {
        let dir = temp_dir("batch_meta_cancel");
        let p1 = dir.join("DSC_0301.ARW");
        let p2 = dir.join("DSC_0302.ARW");
        let p3 = dir.join("DSC_0303.ARW");
        fs::write(&p1, b"raw1").expect("写照片1");
        fs::write(&p2, b"raw2").expect("写照片2");
        fs::write(&p3, b"raw3").expect("写照片3");

        let db = Database::open(&dir.join("test.db")).expect("临时库");
        let cancel = AtomicBool::new(false);
        let res = batch_update_metadata_inner(
            &db,
            vec![
                p1.to_string_lossy().to_string(),
                p2.to_string_lossy().to_string(),
                p3.to_string_lossy().to_string(),
            ],
            Some("Leica 28mm F2.8"),
            Some("28mm"),
            Some("f/2.8"),
            &cancel,
            |processed, _, _| {
                if processed == 1 {
                    cancel.store(true, Ordering::SeqCst);
                }
            },
        );

        assert!(res.cancelled);
        assert!(res.failed.is_empty());
        assert_eq!(res.succeeded, vec![p1.to_string_lossy().to_string()]);
        assert!(xmp::get_xmp_path(&p1).exists());
        assert!(!xmp::get_xmp_path(&p2).exists());
        assert!(!xmp::get_xmp_path(&p3).exists());

        // 已写完的第 1 张必须提交游标。
        let s1 = xmp::get_xmp_path(&p1).to_string_lossy().to_string();
        assert!(db.lookup_xmp_cursor(&s1).unwrap().is_some());

        let _ = fs::remove_dir_all(&dir);
    }
}
