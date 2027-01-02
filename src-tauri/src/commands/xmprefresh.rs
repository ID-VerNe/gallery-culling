//! FR-08 命令层：从 XMP 重新读取，以及冲突的三选一裁决。
//!
//! 两条命令共用 `Activity::Refresh` 任务槽：刷新会读、裁决还会写同一批 sidecar，
//! 与扫描 / 导出 / 批量写盘并发会让「谁最后写」不可预测。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::cullstore;
use crate::db::{Database, PendingWrite, XmpCursor};
use crate::syncqueue::{Coalescer, Intent};
use crate::taskgate::Activity;
use crate::xmp;
#[cfg(test)]
use crate::xmprefresh::FsProbe;
use crate::xmprefresh::{
    refresh, CullState, FsProbeWithConfig, RefreshItem, RefreshReport, RefreshTarget, SidecarProbe,
};

use super::{blocking, AppState};

/// 用户在冲突弹窗里的选择。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ConflictAction {
    /// 保留本地：用未落盘的意图重写 XMP
    KeepLocal,
    /// 采用外部：丢弃本地意图，界面改成磁盘值
    UseExternal,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictChoice {
    pub path: String,
    pub action: ConflictAction,
    /// `UseExternal` 时前端回传弹窗里显示的外部值。
    ///
    /// 由前端带回来而不是重读磁盘，是为了避免「弹窗开着的时候外部又改了一次」
    /// 造成二次不一致 —— 用户裁决的是他**看到的**那个值。
    #[serde(default)]
    pub external: Option<CullState>,
    /// 配对 JPG（issue #203）：回传的 `retouched` 要看 JPG 侧的 `.acr`。
    ///
    /// 前端把 `RefreshConflict.jpgPath` 原样带回来。`#[serde(default)]` 意味着
    /// 老前端不带这个键时退化成「只看主路径」—— 与修复前一致，不会更糟。
    #[serde(default)]
    pub jpg_path: Option<String>,
}

/// 一张裁决失败。`path` 单独给出（而不是拼进错误文案）：前端要按路径把
/// 失败的那几条**留在弹窗里**，让用户再选一次。拼成 `"path: msg"` 后
/// Windows 路径里的 `:` 会让解析变成猜。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ResolveFailure {
    pub path: String,
    pub message: String,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct ResolveReport {
    /// 裁决后的最终状态（前端据此更新界面）
    pub applied: Vec<RefreshItem>,
    /// 逐张失败
    pub failed: Vec<ResolveFailure>,
}

/// 从 XMP 增量读取。前端在窗口重新聚焦（防抖后）或手动点「重新读取」时调用。
#[tauri::command]
pub async fn refresh_from_xmp_cmd(
    state: State<'_, AppState>,
    targets: Vec<RefreshTarget>,
) -> Result<RefreshReport, String> {
    let _guard = state
        .tasks
        .try_begin(Activity::Refresh)
        .map_err(|e| e.to_string())?;
    let db = state.db.clone();
    blocking("读取 XMP 任务异常", move || {
        let interop = db
            .load_settings()
            .map(|s| s.xmp_interop)
            .unwrap_or_default();
        Ok::<_, String>(refresh(&db, &FsProbeWithConfig(interop), targets))
    })
    .await
}

/// 裁决冲突。可以一次提交多张（逐张选择走这条），也可以整组一个动作。
#[tauri::command]
pub async fn resolve_xmp_conflicts_cmd(
    state: State<'_, AppState>,
    choices: Vec<ConflictChoice>,
) -> Result<ResolveReport, String> {
    let _guard = state
        .tasks
        .try_begin(Activity::Refresh)
        .map_err(|e| e.to_string())?;
    let db = state.db.clone();
    let queue = Arc::clone(&state.sync);
    blocking("裁决 XMP 冲突任务异常", move || {
        let interop = db
            .load_settings()
            .map(|s| s.xmp_interop)
            .unwrap_or_default();
        Ok::<_, String>(resolve_conflicts(
            &db,
            &FsProbeWithConfig(interop),
            &queue,
            choices,
        ))
    })
    .await
}

/// 裁决的落地逻辑（抽出来是为了能不经过 Tauri 直接测）。
pub fn resolve_conflicts(
    db: &Database,
    probe: &dyn SidecarProbe,
    queue: &Coalescer,
    choices: Vec<ConflictChoice>,
) -> ResolveReport {
    let mut report = ResolveReport::default();
    if choices.is_empty() {
        return report;
    }

    let mut pending_map: HashMap<String, PendingWrite> = match db.list_pending() {
        Ok(rows) => rows
            .into_iter()
            .map(|p| (p.photo_path.clone(), p))
            .collect(),
        Err(e) => {
            for choice in choices {
                report.failed.push(ResolveFailure {
                    path: choice.path,
                    message: e.clone(),
                });
            }
            return report;
        }
    };

    let mut pending_deletes: Vec<PendingWrite> = Vec::new();
    let mut cursor_upserts: Vec<XmpCursor> = Vec::new();
    let mut cursor_deletes: Vec<String> = Vec::new();
    let mut staged_external_paths: Vec<String> = Vec::new();
    let mut staged_external_applied: Vec<RefreshItem> = Vec::new();

    for choice in choices {
        // 没有待裁决的意图：上一次点击已经处理过（双击 / 重放事件 / 同批次重复项）。
        // 幂等跳过比报错好 —— 用户不该为重复点击看到一条红字。
        let Some(pending) = pending_map.remove(&choice.path) else {
            continue;
        };

        // 裁决只改评级/旗标/色标，ACR 状态原样保留 —— 所以「已修」必须在**裁决前**
        // 按磁盘现状取，且与刷新路径同口径：配对 JPG 侧的 `.acr` 也算（issue #203）。
        // 取一次给两条分支复用：`UseExternal` 要写进游标 + 回传，两处必须同一个值。
        let retouched = xmp::is_acr_edited_with_pair(
            Path::new(&choice.path),
            choice.jpg_path.as_deref().map(Path::new),
        );

        match choice.action {
            ConflictAction::KeepLocal => {
                let state = CullState::new(pending.rating, &pending.flag, &pending.label);
                // 记录可能来自旧版本：非法旗标不能进合并队列。
                if let Err(e) = cullstore::validate_flag(&state.flag) {
                    report.failed.push(ResolveFailure {
                        path: choice.path.clone(),
                        message: e,
                    });
                    continue;
                }
                let intent = Intent {
                    photo_path: Path::new(&choice.path).to_path_buf(),
                    rating: state.rating,
                    flag: state.flag.clone(),
                    label: state.label.clone(),
                    sync_xmp: true,
                    jpg_path: choice.jpg_path.as_deref().map(PathBuf::from),
                };
                // coalesce = false：这是用户点下的一次确定裁决，没有「后续改动」
                // 需要等，别让防抖窗口白拖 400ms。
                match queue.submit(intent, false) {
                    Ok(outcome) => match outcome.result {
                        Ok(()) => report.applied.push(RefreshItem {
                            path: choice.path.clone(),
                            state,
                            // 裁决只改评级/旗标/色标，ACR 设置原样保留（issue #200）。
                            retouched,
                            sidecar_removed: false,
                        }),
                        // 写盘失败：DiskSink 不删意图，用户下次刷新还能再裁决一次。
                        Err(e) => report.failed.push(ResolveFailure {
                            path: choice.path.clone(),
                            message: e,
                        }),
                    },
                    Err(e) => report.failed.push(ResolveFailure {
                        path: choice.path.clone(),
                        message: e,
                    }),
                }
            }
            ConflictAction::UseExternal => {
                pending_deletes.push(pending);
                staged_external_paths.push(choice.path.clone());
                let sidecar = xmp::get_xmp_path(Path::new(&choice.path));
                let sidecar_key = sidecar.to_string_lossy().to_string();
                match choice.external {
                    Some(state) => {
                        // 游标推进到外部值：否则下次刷新会把「刚采用的」再报一遍。
                        match probe.mtime_ms(&sidecar) {
                            Some(mtime_ms) => {
                                cursor_upserts.push(XmpCursor {
                                    sidecar_path: sidecar_key,
                                    mtime_ms,
                                    rating: state.rating,
                                    flag: state.flag.clone(),
                                    label: state.label.clone(),
                                    retouched,
                                });
                            }
                            // 文件已不在：清掉游标，下次按「首次见到」重建基线。
                            None => {
                                cursor_deletes.push(sidecar_key);
                            }
                        }
                        staged_external_applied.push(RefreshItem {
                            path: choice.path.clone(),
                            state,
                            retouched,
                            sidecar_removed: false,
                        });
                    }
                    // 没带回外部值：只清记录，界面由前端自己保持不动。
                    None => {
                        cursor_deletes.push(sidecar_key);
                    }
                }
            }
        }
    }

    if !pending_deletes.is_empty() || !cursor_upserts.is_empty() || !cursor_deletes.is_empty() {
        match db.apply_xmp_refresh_batch(&pending_deletes, &cursor_upserts, &cursor_deletes) {
            Ok(()) => {
                report.applied.extend(staged_external_applied);
            }
            Err(e) => {
                for path in staged_external_paths {
                    report.failed.push(ResolveFailure {
                        path,
                        message: e.clone(),
                    });
                }
            }
        }
    }

    report
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::xmprw::DiskSink;
    use crate::xmprefresh::RefreshConflict;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::Mutex;
    use std::time::Duration;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "gc_resolve_{}_{}",
            tag,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("建临时目录");
        dir
    }

    fn queue_for(db: &Database) -> Coalescer {
        Coalescer::with_debounce(
            Arc::new(DiskSink::new(db.clone())),
            Duration::from_millis(10),
        )
    }

    fn choice(path: &str, action: ConflictAction) -> ConflictChoice {
        ConflictChoice {
            path: path.to_string(),
            action,
            external: None,
            jpg_path: None,
        }
    }

    /// issue #203：裁决入参的键是 camelCase，且 `jpgPath` 缺失时退化。
    ///
    /// `#[serde(default)]` 把「漏 rename_all」变成**静默** `None`：行为退回
    /// 「只看主路径」，而全量用例照样绿 —— 上游 `RefreshConflict` 的序列化方向
    /// 钉不住这一环。所以这里专门测反序列化（#202 的教训）。
    #[test]
    fn conflict_choice_deserializes_camel_case_jpg_path() {
        let c: ConflictChoice = serde_json::from_value(serde_json::json!({
            "path": "C:/raw/a.ARW",
            "action": "use-external",
            "external": { "rating": 2, "flag": "none", "label": "" },
            "jpgPath": "C:/jpg/a.JPG",
        }))
        .expect("前端形状必须能反序列化");
        assert_eq!(
            c.jpg_path.as_deref(),
            Some("C:/jpg/a.JPG"),
            "jpgPath 被静默丢掉了（缺 rename_all？）"
        );
        assert_eq!(c.action, ConflictAction::UseExternal);
        assert_eq!(c.external, Some(CullState::new(2, "none", "")));

        // 老前端不带这个键时仍是 None（`#[serde(default)]` 的语义不能被改坏）
        let bare: ConflictChoice = serde_json::from_value(serde_json::json!({
            "path": "C:/raw/b.ARW",
            "action": "keep-local",
        }))
        .unwrap();
        assert!(bare.jpg_path.is_none());
    }

    /// 保留本地：真的写进 XMP、清掉意图、推进游标。
    #[test]
    fn keep_local_writes_xmp_and_clears_pending() {
        let dir = temp_dir("keep");
        let photo = dir.join("a.ARW");
        let photo_str = photo.to_string_lossy().to_string();
        let db = Database::open(&dir.join("t.db")).expect("临时库");
        db.enqueue_pending(&photo_str, 4, "pick", "Red", 100, None)
            .expect("记意图");

        let report = resolve_conflicts(
            &db,
            &FsProbe,
            &queue_for(&db),
            vec![choice(&photo_str, ConflictAction::KeepLocal)],
        );

        assert!(report.failed.is_empty(), "{:?}", report.failed);
        assert_eq!(report.applied.len(), 1);
        assert_eq!(report.applied[0].state, CullState::new(4, "pick", "Red"));

        let meta = xmp::read_xmp_full(&xmp::get_xmp_path(&photo)).expect("侧边栏应已写出");
        assert_eq!(meta.rating, 4, "评级要真的落盘");
        assert_eq!(meta.label, "Red", "色标要一起落盘");

        assert!(
            db.lookup_pending(&photo_str).unwrap().is_none(),
            "写成功后意图要清掉"
        );
        let sidecar = xmp::get_xmp_path(&photo).to_string_lossy().to_string();
        let cursor = db
            .lookup_xmp_cursor(&sidecar)
            .unwrap()
            .expect("写盘后必须推进游标，否则下次刷新会把自己写的当成外部改动");
        assert_eq!(cursor.rating, 4, "游标记的必须是磁盘值");
        assert_eq!(cursor.flag, "pick");
        assert_eq!(cursor.label, "Red");

        let _ = fs::remove_dir_all(&dir);
    }

    /// 采用外部：清掉意图，游标推进到外部值 —— 下一次刷新必须是静默的。
    #[test]
    fn use_external_clears_pending_and_advances_cursor() {
        let dir = temp_dir("external");
        let photo = dir.join("a.ARW");
        let photo_str = photo.to_string_lossy().to_string();
        let db = Database::open(&dir.join("t.db")).expect("临时库");
        // 磁盘上已经是 5 星 + 蓝标（外部写的）
        xmp::write_xmp(&photo, 5, "none", Some("Blue")).expect("预置侧边栏");
        db.enqueue_pending(&photo_str, 4, "pick", "", 100, None)
            .expect("记意图");

        let report = resolve_conflicts(
            &db,
            &FsProbe,
            &queue_for(&db),
            vec![ConflictChoice {
                path: photo_str.clone(),
                action: ConflictAction::UseExternal,
                external: Some(CullState::new(5, "none", "Blue")),
                jpg_path: None,
            }],
        );

        assert!(report.failed.is_empty(), "{:?}", report.failed);
        assert_eq!(report.applied.len(), 1);
        assert_eq!(report.applied[0].state, CullState::new(5, "none", "Blue"));
        assert!(
            db.lookup_pending(&photo_str).unwrap().is_none(),
            "采用外部后本地意图必须丢弃"
        );

        // 闭环：裁决后再刷新一次，什么都不该报。
        let sidecar = xmp::get_xmp_path(&photo).to_string_lossy().to_string();
        let after = crate::xmprefresh::refresh(
            &db,
            &FsProbe,
            vec![RefreshTarget {
                path: photo_str.clone(),
                jpg_path: None,
            }],
        );
        assert!(
            after.adopted.is_empty() && after.conflicts.is_empty(),
            "裁决后不该再报：{after:?}"
        );
        assert_eq!(after.unchanged, 1);
        assert!(db.lookup_xmp_cursor(&sidecar).unwrap().is_some());

        let _ = fs::remove_dir_all(&dir);
    }

    /// 保留本地但写盘失败 → 意图必须留着，用户还能再裁决一次。
    #[test]
    fn keep_local_write_failure_keeps_pending() {
        let dir = temp_dir("keep_fail");
        // 父目录不存在：cullstore 与 XMP 都会写失败
        let missing = dir.join("no_such_subdir").join("a.ARW");
        let photo_str = missing.to_string_lossy().to_string();
        let db = Database::open(&dir.join("t.db")).expect("临时库");
        db.enqueue_pending(&photo_str, 4, "pick", "", 100, None)
            .expect("记意图");

        let report = resolve_conflicts(
            &db,
            &FsProbe,
            &queue_for(&db),
            vec![choice(&photo_str, ConflictAction::KeepLocal)],
        );

        assert_eq!(report.failed.len(), 1, "写盘失败要如实上报");
        assert!(report.applied.is_empty());
        assert!(
            db.lookup_pending(&photo_str).unwrap().is_some(),
            "写盘失败时意图不能被删掉，否则这次改动就永久丢了"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// 没有待裁决意图的路径（重复点击 / 事件重放）→ 静默跳过，不报错。
    #[test]
    fn unknown_path_is_skipped() {
        let dir = temp_dir("unknown");
        let db = Database::open(&dir.join("t.db")).expect("临时库");

        let report = resolve_conflicts(
            &db,
            &FsProbe,
            &queue_for(&db),
            vec![choice("C:/p/none.ARW", ConflictAction::KeepLocal)],
        );

        assert!(report.failed.is_empty(), "重复裁决不该报错");
        assert!(report.applied.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    /// 意图里的旗标非法（旧版本/手改数据库）→ 拒写，且不删意图。
    #[test]
    fn invalid_flag_is_rejected_without_clearing_intent() {
        let dir = temp_dir("badflag");
        let photo = dir.join("a.ARW");
        let photo_str = photo.to_string_lossy().to_string();
        let db = Database::open(&dir.join("t.db")).expect("临时库");
        db.enqueue_pending(&photo_str, 4, "keep", "", 100, None)
            .expect("记意图");

        let report = resolve_conflicts(
            &db,
            &FsProbe,
            &queue_for(&db),
            vec![choice(&photo_str, ConflictAction::KeepLocal)],
        );

        assert_eq!(report.failed.len(), 1);
        assert!(
            report.failed[0].message.contains("未知的旗标值"),
            "错误信息要说明原因: {:?}",
            report.failed
        );
        assert!(db.lookup_pending(&photo_str).unwrap().is_some());
        assert!(
            !xmp::get_xmp_path(&photo).exists(),
            "拒写时不该留下任何副作用"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// 记录队列收到的意图，用来区分「命令层就拒了」与「进了队列才被 DiskSink 拒」。
    ///
    /// 两者最终都不写盘，只有这一步能证明校验发生在**入队之前** ——
    /// 否则一个非法值会白占一次队列往返，而且 `Intent` 里会躺着一条永远写不出去的记录。
    #[derive(Default)]
    struct RecordingSink {
        writes: Mutex<Vec<Intent>>,
    }

    impl crate::syncqueue::IntentSink for RecordingSink {
        fn write(&self, intent: &Intent) -> Result<(), String> {
            self.writes.lock().unwrap().push(intent.clone());
            Ok(())
        }
    }

    /// 非法旗标必须在入队之前被拒。
    #[test]
    fn invalid_flag_is_rejected_before_queueing() {
        let dir = temp_dir("badflag_queue");
        let photo = dir.join("a.ARW");
        let photo_str = photo.to_string_lossy().to_string();
        let db = Database::open(&dir.join("t.db")).expect("临时库");
        db.enqueue_pending(&photo_str, 4, "keep", "", 100, None)
            .expect("记意图");

        let sink = Arc::new(RecordingSink::default());
        let queue = Coalescer::with_debounce(sink.clone(), Duration::from_millis(10));

        let report = resolve_conflicts(
            &db,
            &FsProbe,
            &queue,
            vec![choice(&photo_str, ConflictAction::KeepLocal)],
        );

        assert_eq!(report.failed.len(), 1);
        assert!(
            sink.writes.lock().unwrap().is_empty(),
            "非法旗标不该进入合并队列"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// 前端没带回外部值 → 只清记录，界面由前端自己保持不动。
    #[test]
    fn use_external_without_state_only_clears_records() {
        let dir = temp_dir("external_none");
        let photo = dir.join("a.ARW");
        let photo_str = photo.to_string_lossy().to_string();
        let db = Database::open(&dir.join("t.db")).expect("临时库");
        xmp::write_xmp(&photo, 5, "none", Some("")).expect("预置侧边栏");
        db.enqueue_pending(&photo_str, 4, "pick", "", 100, None)
            .expect("记意图");
        let sidecar = xmp::get_xmp_path(&photo).to_string_lossy().to_string();
        db.upsert_xmp_cursor(&XmpCursor {
            sidecar_path: sidecar.clone(),
            mtime_ms: 1,
            rating: 4,
            flag: "pick".to_string(),
            label: String::new(),
            retouched: false,
        })
        .expect("预置游标");

        let report = resolve_conflicts(
            &db,
            &FsProbe,
            &queue_for(&db),
            vec![choice(&photo_str, ConflictAction::UseExternal)],
        );

        assert!(report.failed.is_empty(), "{:?}", report.failed);
        assert!(report.applied.is_empty(), "没带回外部值就没有可应用的状态");
        assert!(db.lookup_pending(&photo_str).unwrap().is_none());
        assert!(
            db.lookup_xmp_cursor(&sidecar).unwrap().is_none(),
            "游标清掉，下次刷新按首次见到重建基线"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn empty_choices_is_noop() {
        let dir = temp_dir("empty");
        let db = Database::open(&dir.join("t.db")).expect("临时库");
        let report = resolve_conflicts(&db, &FsProbe, &queue_for(&db), Vec::new());
        assert!(report.applied.is_empty());
        assert!(report.failed.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    /// 侧边栏字节不是合法 UTF-8（编码乱的 / 写坏的）时必须报 failed，
    /// 而不是被当成「外部清空」把星级抹成 0。
    ///
    /// issue #200 把 `FsProbe::read_xmp` 的 `.acr` 探测挪走后，这里的
    /// None 语义就完全取决于 `read_xmp_full` 了 —— 值得用真实坏文件钉一次。
    #[test]
    fn unreadable_sidecar_bytes_report_failed_not_empty_state() {
        let dir = temp_dir("badbytes");
        let photo = dir.join("a.ARW");
        let photo_str = photo.to_string_lossy().to_string();
        std::fs::write(&photo, b"raw").unwrap();
        let db = Database::open(&dir.join("t.db")).expect("临时库");

        // 先建立一条「3 星」的基线
        xmp::write_xmp(&photo, 3, "none", Some("")).expect("预置侧边栏");
        crate::xmprefresh::refresh(
            &db,
            &FsProbe,
            vec![RefreshTarget {
                path: photo_str.clone(),
                jpg_path: None,
            }],
        );

        // 再把它写坏（非法 UTF-8，mtime 同时前进）
        std::thread::sleep(Duration::from_millis(20));
        let sidecar = xmp::get_xmp_path(&photo);
        std::fs::write(&sidecar, [0xff, 0xfe, 0x00, 0x41]).expect("写坏字节");

        let report = crate::xmprefresh::refresh(
            &db,
            &FsProbe,
            vec![RefreshTarget {
                path: photo_str.clone(),
                jpg_path: None,
            }],
        );

        assert_eq!(report.failed.len(), 1, "读不出来必须报 failed");
        assert!(report.adopted.is_empty(), "读失败不得当成「外部清空」");
        let cursor = db
            .lookup_xmp_cursor(&sidecar.to_string_lossy())
            .unwrap()
            .expect("游标仍在");
        assert_eq!(cursor.rating, 3, "读失败不得改动游标里的星级");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// issue #200：裁决之后回传的 `RefreshItem.retouched` 必须是真的。
    ///
    /// 三处 `xmp::is_acr_edited_with_pair(...)` 全是「读完就填」，很容易被后来者简化成
    /// 硬编码 `false`（毕竟「裁决不改 ACR」这句话容易被读成「裁决后不需要判」）。
    /// 一旦那样，用户裁决完冲突，界面上的「已修」角标会当场消失，直到下次
    /// 整盘重扫才回来。这条用例把两条裁决路径都钉住。
    #[test]
    fn resolve_reports_retouched_after_both_actions() {
        const HAS_SETTINGS: &str = "<?xpacket begin=\"\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n\
             <x:xmpmeta xmlns:x=\"adobe:ns:meta/\" x:xmptk=\"Adobe XMP Core 7.0\">\n\
             \x20 <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n\
             \x20  <rdf:Description rdf:about=\"\"\n\
             \x20    xmlns:crs=\"http://ns.adobe.com/camera-raw-settings/1.0/\"\n\
             \x20    crs:HasSettings=\"True\" />\n\
             \x20 </rdf:RDF>\n\
             </x:xmpmeta>\n";

        let dir = temp_dir("retouch_resolve");
        let db = Database::open(&dir.join("t.db")).expect("临时库");
        let queue = queue_for(&db);

        // 两张都在 ACR 里修过，各自留下一个「本地未落盘意图」制造冲突
        let mut paths = Vec::new();
        for name in ["keep.ARW", "take.ARW"] {
            let photo = dir.join(name);
            std::fs::write(&photo, b"raw").expect("占位");
            std::fs::write(xmp::get_xmp_path(&photo), HAS_SETTINGS).expect("Adobe 侧边栏");
            let p = photo.to_string_lossy().to_string();
            db.enqueue_pending(&p, 4, "pick", "", 100, None)
                .expect("记意图");
            paths.push(p);
        }

        let report = resolve_conflicts(
            &db,
            &FsProbe,
            &queue,
            vec![
                ConflictChoice {
                    path: paths[0].clone(),
                    action: ConflictAction::KeepLocal,
                    external: None,
                    jpg_path: None,
                },
                ConflictChoice {
                    path: paths[1].clone(),
                    action: ConflictAction::UseExternal,
                    external: Some(crate::xmprefresh::CullState::new(2, "none", "")),
                    jpg_path: None,
                },
            ],
        );

        assert!(
            report.failed.is_empty(),
            "裁决不该失败: {:?}",
            report.failed
        );
        assert_eq!(report.applied.len(), 2, "两条裁决都要回传");
        for item in &report.applied {
            assert!(
                item.retouched,
                "裁决之后「已修」不能丢（{}）—— 判据被写死成 false 了？",
                item.path
            );
        }

        // keep-local 会真的写一遍 XMP：写盘不得抹掉 Adobe 的 ACR 痕迹
        let kept = paths[0].clone();
        let content = std::fs::read_to_string(xmp::get_xmp_path(Path::new(&kept))).unwrap();
        assert!(
            content.contains("HasSettings"),
            "写盘把 Adobe 的 ACR 痕迹删掉了: {}",
            content
        );
        assert!(
            xmp::is_acr_edited_with_pair(Path::new(&kept), None),
            "写盘后仍应算已修"
        );

        // use-external 推进的游标里也要带上
        let sidecar = xmp::get_xmp_path(Path::new(&paths[1]))
            .to_string_lossy()
            .to_string();
        assert!(
            db.lookup_xmp_cursor(&sidecar).unwrap().unwrap().retouched,
            "游标里的 retouched 也要跟上，否则下次刷新会重复报一条"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// issue #203：裁决回传的「已修」必须看**配对 JPG** 侧的 `.acr`。
    ///
    /// 裁决只改评级/旗标/色标，ACR 状态原样保留。这里若只看主路径，前端会拿到
    /// `retouched: false` 把徽章压成未修 —— 而且 `UseExternal` 还会把这个错值
    /// 连同当前 mtime 写进游标，下次刷新因 mtime 未变直接跳过，徽章就一直错下去。
    #[test]
    fn resolve_reads_acr_beside_paired_jpg() {
        let dir = temp_dir("retouch_resolve_pair");
        let db = Database::open(&dir.join("t.db")).expect("临时库");
        let queue = queue_for(&db);
        let raw_dir = dir.join("raw");
        let jpg_dir = dir.join("jpg");
        std::fs::create_dir_all(&raw_dir).expect("RAW 目录");
        std::fs::create_dir_all(&jpg_dir).expect("JPG 目录");

        let mut choices = Vec::new();
        let mut use_external_sidecar = String::new();
        for (name, action) in [
            ("keep", ConflictAction::KeepLocal),
            ("take", ConflictAction::UseExternal),
        ] {
            let raw = raw_dir.join(format!("{name}.ARW"));
            let jpg = jpg_dir.join(format!("{name}.JPG"));
            std::fs::write(&raw, b"raw").expect("占位");
            std::fs::write(&jpg, b"jpg").expect("占位");
            // 侧边栏在 RAW 旁（可读、但没有 HasSettings），`.acr` 只在 JPG 旁。
            xmp::write_xmp(&raw, 4, "none", None).expect("预置侧边栏");
            std::fs::write(jpg.with_extension("acr"), b"ACR\0placeholder").expect("ACR 旁证");
            let p = raw.to_string_lossy().to_string();
            db.enqueue_pending(&p, 5, "pick", "", 100, None)
                .expect("记意图");
            if action == ConflictAction::UseExternal {
                use_external_sidecar = xmp::get_xmp_path(&raw).to_string_lossy().to_string();
            }
            choices.push(ConflictChoice {
                path: p,
                action,
                external: Some(CullState::new(3, "none", "")),
                jpg_path: Some(jpg.to_string_lossy().to_string()),
            });
        }

        let report = resolve_conflicts(&db, &FsProbe, &queue, choices);
        assert!(report.failed.is_empty(), "{:?}", report.failed);
        assert_eq!(report.applied.len(), 2, "两条裁决都要回传");
        for item in &report.applied {
            assert!(
                item.retouched,
                "配对 JPG 旁的 .acr 也是证据（{}）—— 判据又只看主路径了？",
                item.path
            );
        }
        assert!(
            db.lookup_xmp_cursor(&use_external_sidecar)
                .unwrap()
                .unwrap()
                .retouched,
            "游标也要带 true：写成 false + 当前 mtime 之后，刷新会因 mtime 未变跳过，徽章永远修不回来"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 真实文件闭环：建立基线 → 外部改动 → 增量读 → 冲突 → 裁决。
    #[test]
    fn real_files_end_to_end() {
        let dir = temp_dir("e2e");
        let photo = dir.join("a.ARW");
        let photo_str = photo.to_string_lossy().to_string();
        let db = Database::open(&dir.join("t.db")).expect("临时库");

        // 1. 首次：建立基线
        xmp::write_xmp(&photo, 3, "none", Some("")).expect("预置侧边栏");
        let first = crate::xmprefresh::refresh(
            &db,
            &FsProbe,
            vec![RefreshTarget {
                path: photo_str.clone(),
                jpg_path: None,
            }],
        );
        assert_eq!(first.baselined, 1);
        assert!(first.adopted.is_empty());

        // 2. 同一份内容再刷：零读取（unchanged）
        let second = crate::xmprefresh::refresh(
            &db,
            &FsProbe,
            vec![RefreshTarget {
                path: photo_str.clone(),
                jpg_path: None,
            }],
        );
        assert_eq!(second.unchanged, 1);
        assert!(second.adopted.is_empty());

        // 3. 外部改成 5 星（模拟 Lightroom）
        std::thread::sleep(Duration::from_millis(20)); // 保证 mtime 前进
        xmp::write_xmp(&photo, 5, "none", Some("")).expect("外部改写");
        let third = crate::xmprefresh::refresh(
            &db,
            &FsProbe,
            vec![RefreshTarget {
                path: photo_str.clone(),
                jpg_path: None,
            }],
        );
        assert_eq!(third.adopted.len(), 1, "外部改动必须被发现");
        assert_eq!(third.adopted[0].state.rating, 5);

        // 4. 本地又改（写盘失败留下意图）→ 外部再改 → 冲突
        db.enqueue_pending(&photo_str, 2, "pick", "", 200, None)
            .expect("记意图");
        std::thread::sleep(Duration::from_millis(20));
        xmp::write_xmp(&photo, 1, "none", Some("")).expect("外部再改写");
        let fourth = crate::xmprefresh::refresh(
            &db,
            &FsProbe,
            vec![RefreshTarget {
                path: photo_str.clone(),
                jpg_path: None,
            }],
        );
        assert_eq!(fourth.conflicts.len(), 1, "本地有意图 + 外部也改 = 冲突");
        let c: &RefreshConflict = &fourth.conflicts[0];
        assert_eq!(c.local, CullState::new(2, "pick", ""));
        assert_eq!(c.external, CullState::new(1, "none", ""));

        // 5. 裁决「保留本地」→ 磁盘变成 2 星，意图清掉
        let resolved = resolve_conflicts(
            &db,
            &FsProbe,
            &queue_for(&db),
            vec![choice(&photo_str, ConflictAction::KeepLocal)],
        );
        assert!(resolved.failed.is_empty(), "{:?}", resolved.failed);
        assert_eq!(
            xmp::read_disk_state(&photo).0,
            2,
            "保留本地后磁盘必须是本地值"
        );
        assert!(db.lookup_pending(&photo_str).unwrap().is_none());

        // 6. 裁决后再刷：静默
        let fifth = crate::xmprefresh::refresh(
            &db,
            &FsProbe,
            vec![RefreshTarget {
                path: photo_str.clone(),
                jpg_path: None,
            }],
        );
        assert!(
            fifth.adopted.is_empty() && fifth.conflicts.is_empty(),
            "裁决后应归于平静: {fifth:?}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn duplicate_conflict_choices_in_one_call_are_idempotent() {
        let dir = temp_dir("dup_choices");
        let photo = dir.join("a.ARW");
        let photo_str = photo.to_string_lossy().to_string();
        let db = Database::open(&dir.join("t.db")).expect("临时库");
        xmp::write_xmp(&photo, 5, "none", Some("Blue")).expect("预置侧边栏");
        db.enqueue_pending(&photo_str, 4, "pick", "", 100, None)
            .expect("记意图");

        let c = ConflictChoice {
            path: photo_str.clone(),
            action: ConflictAction::UseExternal,
            external: Some(CullState::new(5, "none", "Blue")),
            jpg_path: None,
        };
        let report = resolve_conflicts(&db, &FsProbe, &queue_for(&db), vec![c.clone(), c]);

        assert!(report.failed.is_empty(), "{:?}", report.failed);
        assert_eq!(report.applied.len(), 1, "同一路径重复提交只能生效一次");
        assert!(db.lookup_pending(&photo_str).unwrap().is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn use_external_batch_commit_failure_reports_all_staged_items_and_does_not_mark_applied() {
        let dir = temp_dir("batch_commit_fail");
        let db_path = dir.join("t.db");
        let db = Database::open(&db_path).expect("临时库");

        let mut choices = Vec::new();
        let mut photo_paths = Vec::new();
        for name in ["a.ARW", "b.ARW"] {
            let photo = dir.join(name);
            let photo_str = photo.to_string_lossy().to_string();
            xmp::write_xmp(&photo, 5, "none", Some("Blue")).expect("预置侧边栏");
            db.enqueue_pending(&photo_str, 4, "pick", "", 100, None)
                .expect("记意图");
            photo_paths.push(photo_str.clone());
            choices.push(ConflictChoice {
                path: photo_str,
                action: ConflictAction::UseExternal,
                external: Some(CullState::new(5, "none", "Blue")),
                jpg_path: None,
            });
        }

        // 用第二条连接持有写锁：WAL 模式下 `list_pending()` 读操作可过，
        // 但 `apply_xmp_refresh_batch()` 的写事务必因 SQLITE_BUSY 失败。
        let blocker = rusqlite::Connection::open(&db_path).expect("打开阻断连接");
        blocker
            .execute_batch("BEGIN IMMEDIATE;")
            .expect("占用 SQLite 写锁");

        let report = resolve_conflicts(&db, &FsProbe, &queue_for(&db), choices);

        blocker.execute_batch("ROLLBACK;").expect("释放写锁");

        assert!(
            report.applied.is_empty(),
            "批量提交失败时不得把未落库项报告为 applied"
        );
        assert_eq!(
            report.failed.len(),
            2,
            "所有已暂存的 UseExternal 项都必须上报失败"
        );
        for p in &photo_paths {
            assert!(
                db.lookup_pending(p).unwrap().is_some(),
                "提交失败后本地待写意图不得丢失"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_conflicts_500_use_external_batch_benchmark() {
        let dir = temp_dir("resolve_500");
        let db = Database::open(&dir.join("t.db")).expect("临时库");
        let mut choices = Vec::with_capacity(500);
        let mut sidecars = Vec::with_capacity(500);

        for i in 0..500 {
            let photo = dir.join(format!("IMG_{i:04}.ARW"));
            let photo_str = photo.to_string_lossy().to_string();
            xmp::write_xmp(&photo, 5, "none", Some("Blue")).expect("预置侧边栏");
            db.enqueue_pending(&photo_str, 3, "pick", "", 100, None)
                .expect("记意图");
            sidecars.push(xmp::get_xmp_path(&photo).to_string_lossy().to_string());
            choices.push(ConflictChoice {
                path: photo_str,
                action: ConflictAction::UseExternal,
                external: Some(CullState::new(5, "none", "Blue")),
                jpg_path: None,
            });
        }

        let t0 = std::time::Instant::now();
        let report = resolve_conflicts(&db, &FsProbe, &queue_for(&db), choices);
        let elapsed = t0.elapsed();
        println!(
            "[bench] resolve_conflicts 500 UseExternal: {} ms",
            elapsed.as_millis()
        );

        assert!(report.failed.is_empty(), "{:?}", report.failed);
        assert_eq!(report.applied.len(), 500);
        assert_eq!(db.count_pending().unwrap(), 0);
        assert_eq!(db.lookup_xmp_cursors(&sidecars).unwrap().len(), 500);

        let _ = fs::remove_dir_all(&dir);
    }
}
