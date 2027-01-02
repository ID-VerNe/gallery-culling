//! 评级与旗标写入：评级进 XMP 侧边栏，旗标进本地 `.gallerycull.json`。
//!
//! 两条写入互不依赖（旗标不再借用 `xmp:Label`，见
//! `.plan/adr-001-cull-flag-store.md`），但都失败即报错 —— 界面已乐观更新，
//! 静默吞错会让用户以为标记已落盘。
//!
//! 落盘走 `syncqueue` 的合并队列（FR-03）：先记 pending 意图，再由队列把同一张
//! 照片的连续改动折叠成一次写盘。命令本身仍然**阻塞到真正写完**，所以调用方
//! 拿到的是磁盘上的事实，不是「已排队」。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::{Emitter, State};

use crate::cullstore;
use crate::db::{Database, XmpCursor};
use crate::lumen;
use crate::syncqueue::{Coalescer, Intent, IntentSink, Outcome};
use crate::taskgate::Activity;
use crate::xmp;
use crate::xmp::{
    update_xmp_metadata_with_iptc_returning, write_xmp_with_config, IptcPatch, XmpMetadata,
};

use super::{blocking, lumen_exe, AppState, ProgressThrottle};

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
            let interop = self
                .db
                .load_settings()
                .map(|s| s.xmp_interop)
                .unwrap_or_default();
            write_xmp_with_config(
                path,
                intent.rating,
                &intent.flag,
                Some(&intent.label),
                &interop,
            )?;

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
    // 色标先归一（按当前设置的色标集归一到规范色名），非法值直接拒。
    // `None` 按"无色标"处理：命令契约是**整组状态**，不是增量补丁。
    let label_set = db
        .load_settings()
        .map(|s| s.xmp_interop.color_labels)
        .unwrap_or_default();
    let label =
        xmp::validate_label_with_set(label.as_deref().unwrap_or(""), &label_set)?.to_string();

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

#[allow(clippy::too_many_arguments)]
pub(crate) async fn update_rating_flag_impl(
    db: Database,
    queue: Arc<Coalescer>,
    runtime: lumen::LumenRuntime,
    file_path: String,
    rating: u8,
    flag: String,
    label: Option<String>,
    sync_xmp: bool,
    coalesce: Option<bool>,
    jpg_path: Option<String>,
) -> Result<bool, String> {
    blocking("更新评级任务异常", move || {
        let settings = db.load_settings()?;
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
                    match runtime.push_rating(&exe, &intent.photo_path, intent.rating, &intent.flag)
                    {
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

#[tauri::command]
#[allow(clippy::too_many_arguments)]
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
    update_rating_flag_impl(
        state.db.clone(),
        Arc::clone(&state.sync),
        state.lumen.clone(),
        file_path,
        rating,
        flag,
        label,
        sync_xmp,
        coalesce,
        jpg_path,
    )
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
/// 无游标时直接复用刚写盘的 `XmpMetadata`，避免逐张查库或二次读盘。
fn build_metadata_cursor(
    existing_cursors: &HashMap<String, XmpCursor>,
    photo_path: &Path,
    xmp_path: &Path,
    meta: &XmpMetadata,
) -> Option<XmpCursor> {
    let mtime_ms = crate::db::file_mtime_ms(xmp_path)?;
    let sidecar_path = xmp_path.to_string_lossy().to_string();
    if let Some(existing) = existing_cursors.get(&sidecar_path) {
        let mut updated = existing.clone();
        updated.mtime_ms = mtime_ms;
        return Some(updated);
    }
    let rating = if meta.rejected { 0 } else { meta.rating };
    let flag = xmp::flag_from_xmp(meta);
    let retouched = meta.acr_edited || xmp::is_acr_edited_with_pair(photo_path, None);
    Some(XmpCursor {
        sidecar_path,
        mtime_ms,
        rating,
        flag,
        label: meta.label.clone(),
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
    on_progress: impl FnMut(usize, usize, &str),
) -> BatchMetadataResult {
    batch_update_metadata_with_iptc_inner(
        db,
        file_paths,
        lens_model,
        focal_length,
        aperture,
        None,
        cancel,
        on_progress,
    )
}

/// 批量写入镜头 EXIF 与可选 IPTC 元数据的核心实现。
#[allow(clippy::too_many_arguments)]
pub fn batch_update_metadata_with_iptc_inner(
    db: &Database,
    file_paths: Vec<String>,
    lens_model: Option<&str>,
    focal_length: Option<&str>,
    aperture: Option<&str>,
    iptc: Option<&IptcPatch>,
    cancel: &AtomicBool,
    mut on_progress: impl FnMut(usize, usize, &str),
) -> BatchMetadataResult {
    let total = file_paths.len();
    let mut result = BatchMetadataResult::default();
    let mut cursors: Vec<XmpCursor> = Vec::new();
    let mut processed = 0usize;
    let interop = db
        .load_settings()
        .map(|s| s.xmp_interop)
        .unwrap_or_default();

    let sidecar_paths: Vec<String> = file_paths
        .iter()
        .map(|p| {
            xmp::get_xmp_path(Path::new(p))
                .to_string_lossy()
                .to_string()
        })
        .collect();
    let existing_cursors = db.lookup_xmp_cursors(&sidecar_paths).unwrap_or_default();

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
            match update_xmp_metadata_with_iptc_returning(
                path,
                lens_model,
                focal_length,
                aperture,
                iptc,
                &interop,
            ) {
                Ok((xmp_path, meta)) => {
                    result.succeeded.push(file_path.clone());
                    if let Some(cursor) =
                        build_metadata_cursor(&existing_cursors, path, &xmp_path, &meta)
                    {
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
    iptc: Option<IptcPatch>,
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
        let res = batch_update_metadata_with_iptc_inner(
            &db,
            file_paths,
            lens_model.as_deref(),
            focal_length.as_deref(),
            aperture.as_deref(),
            iptc.as_ref(),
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

/// 单张照片的方向写入请求。
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrientationUpdateItem {
    pub file_path: String,
    pub orientation: u32,
}

/// 批量/单张写入 `tiff:Orientation` 的结构化结果。
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetOrientationResult {
    pub succeeded: Vec<String>,
    pub failed: Vec<MetadataFailure>,
}

fn set_photo_orientation_impl(items: Vec<OrientationUpdateItem>) -> SetOrientationResult {
    let mut result = SetOrientationResult::default();
    for item in items {
        let path = Path::new(&item.file_path);
        match xmp::write_orientation(path, item.orientation) {
            Ok(_) => result.succeeded.push(item.file_path),
            Err(reason) => result.failed.push(MetadataFailure {
                path: item.file_path,
                reason,
            }),
        }
    }
    result
}

/// 将一张或多张照片的非破坏性方向（`tiff:Orientation`，1..=8）写入 XMP 侧边栏。
#[tauri::command]
pub async fn set_photo_orientation_cmd(
    items: Vec<OrientationUpdateItem>,
) -> Result<SetOrientationResult, String> {
    blocking("写入照片方向失败", move || {
        Ok::<_, String>(set_photo_orientation_impl(items))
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

    #[test]
    fn update_rating_flag_yields_caller_thread_while_sqlite_mutex_is_held() {
        use std::future::Future;
        use std::time::{Duration, Instant};

        let dir = temp_dir("rating_nonblock");
        let photo = dir.join("DSC_0401.ARW");
        fs::write(&photo, b"raw").expect("写照片");
        let db = Database::open(&dir.join("test.db")).expect("临时库");
        let queue = Arc::new(queue_for(&db));

        let batch: Vec<XmpCursor> = (0..4000)
            .map(|i| XmpCursor {
                sidecar_path: format!("C:/fake/rate_{i}.xmp"),
                mtime_ms: i as i64,
                rating: 2,
                flag: "none".to_string(),
                label: String::new(),
                retouched: false,
            })
            .collect();

        let started = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));
        let holder_db = db.clone();
        let holder_started = started.clone();
        let holder_stop = stop.clone();
        let holder = std::thread::spawn(move || {
            holder_started.store(true, Ordering::Release);
            while !holder_stop.load(Ordering::Acquire) {
                let _ = holder_db.upsert_xmp_cursors(&batch);
            }
        });

        while !started.load(Ordering::Acquire) {
            std::thread::yield_now();
        }
        std::thread::sleep(Duration::from_millis(5));

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("构建单线程 tokio 运行时");

        rt.block_on(async {
            let t0 = Instant::now();
            let mut fut = Box::pin(update_rating_flag_impl(
                db.clone(),
                queue.clone(),
                lumen::LumenRuntime::new(),
                photo.to_string_lossy().to_string(),
                4,
                "pick".to_string(),
                Some("Red".to_string()),
                true,
                Some(false),
                None,
            ));
            let first_poll_pending = std::future::poll_fn(|cx| {
                std::task::Poll::Ready(fut.as_mut().poll(cx).is_pending())
            })
            .await;
            let first_poll_elapsed = t0.elapsed();

            assert!(
                first_poll_pending,
                "SQLite 锁被占用时首次 poll 必须立即让出"
            );
            assert!(
                first_poll_elapsed < Duration::from_millis(50),
                "首次 poll 不应阻塞调用线程，实际耗时 {:?}",
                first_poll_elapsed
            );

            let sibling = tokio::spawn(async { 99usize });
            assert_eq!(sibling.await.unwrap(), 99, "同线程兄弟任务必须能正常推进");

            stop.store(true, Ordering::Release);
            let written = fut.await.expect("释放锁后评级写入应成功");
            assert!(written);
        });

        holder.join().expect("持锁线程退出");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn batch_metadata_cursor_miss_uses_returned_metadata_and_acr_pair() {
        let dir = temp_dir("batch_meta_acr_miss");
        let photo = dir.join("DSC_0501.ARW");
        fs::write(&photo, b"raw").expect("写照片");
        fs::write(photo.with_extension("acr"), b"acr").expect("写 .acr 旁车");
        xmp::write_xmp(&photo, 4, "none", Some("Green")).expect("预置 XMP");

        let db = Database::open(&dir.join("test.db")).expect("临时库");
        let cancel = AtomicBool::new(false);
        let res = batch_update_metadata_inner(
            &db,
            vec![photo.to_string_lossy().to_string()],
            Some("Summilux 50mm"),
            Some("50mm"),
            Some("f/1.4"),
            &cancel,
            |_, _, _| {},
        );

        assert!(!res.cancelled);
        assert!(res.failed.is_empty());
        assert_eq!(res.succeeded.len(), 1);

        let sidecar = xmp::get_xmp_path(&photo).to_string_lossy().to_string();
        let cursor = db
            .lookup_xmp_cursor(&sidecar)
            .expect("查游标")
            .expect("游标缺失时应基于写回的 XmpMetadata 重建游标");
        assert_eq!(cursor.rating, 4);
        assert_eq!(cursor.flag, "pick");
        assert_eq!(cursor.label, "Green");
        assert!(cursor.retouched, "主路径旁的 .acr 必须保留已修状态");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn batch_metadata_500_photos_updates_all_sidecars_and_cursors() {
        let dir = temp_dir("batch_meta_500");
        let db = Database::open(&dir.join("test.db")).expect("临时库");
        let mut paths = Vec::with_capacity(500);
        let mut pre_cursors = Vec::with_capacity(250);
        let mut all_sidecars = Vec::with_capacity(500);

        for i in 0..500 {
            let p = dir.join(format!("DSC_{i:04}.ARW"));
            fs::write(&p, b"raw").expect("写照片");
            let sidecar = xmp::get_xmp_path(&p).to_string_lossy().to_string();
            all_sidecars.push(sidecar.clone());
            if i < 250 {
                pre_cursors.push(XmpCursor {
                    sidecar_path: sidecar,
                    mtime_ms: 1,
                    rating: 4,
                    flag: "pick".to_string(),
                    label: "Blue".to_string(),
                    retouched: false,
                });
            }
            paths.push(p.to_string_lossy().to_string());
        }
        db.upsert_xmp_cursors(&pre_cursors)
            .expect("预置 250 条游标");

        let cancel = AtomicBool::new(false);
        let t0 = std::time::Instant::now();
        let res = batch_update_metadata_inner(
            &db,
            paths,
            Some("Noctilux 50mm"),
            Some("50mm"),
            Some("f/1.2"),
            &cancel,
            |_, _, _| {},
        );
        let elapsed = t0.elapsed();
        println!(
            "[bench] batch_update_metadata_inner 500 photos: {} ms",
            elapsed.as_millis()
        );

        assert!(!res.cancelled);
        assert!(res.failed.is_empty());
        assert_eq!(res.succeeded.len(), 500);

        let loaded = db.lookup_xmp_cursors(&all_sidecars).expect("批量查回游标");
        assert_eq!(loaded.len(), 500);
        assert_eq!(loaded[&all_sidecars[0]].rating, 4);
        assert_eq!(loaded[&all_sidecars[0]].label, "Blue");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn set_photo_orientation_writes_multiple_and_reports_invalid() {
        let dir = temp_dir("set_ori");
        let p1 = dir.join("DSC_0001.ARW");
        let p2 = dir.join("DSC_0002.JPG");
        let p3 = dir.join("DSC_0003.ARW");

        let res = set_photo_orientation_impl(vec![
            OrientationUpdateItem {
                file_path: p1.to_string_lossy().to_string(),
                orientation: 6,
            },
            OrientationUpdateItem {
                file_path: p2.to_string_lossy().to_string(),
                orientation: 8,
            },
            OrientationUpdateItem {
                file_path: p3.to_string_lossy().to_string(),
                orientation: 9,
            },
        ]);

        assert_eq!(res.succeeded.len(), 2);
        assert_eq!(res.failed.len(), 1);
        assert_eq!(res.failed[0].path, p3.to_string_lossy());
        assert_eq!(
            crate::xmp::read_xmp_full(&crate::xmp::get_xmp_path(&p1))
                .unwrap()
                .orientation,
            Some(6)
        );
        assert_eq!(
            crate::xmp::read_xmp_full(&crate::xmp::get_xmp_path(&p2))
                .unwrap()
                .orientation,
            Some(8)
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
