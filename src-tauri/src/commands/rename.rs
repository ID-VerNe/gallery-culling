//! 原地事务性批量重命名（含配对 RAW/JPG/编辑副本/XMP/ACR、SQLite 游标与单步撤销）。
//!
//! 关键不变量：
//! - 只在同一目录内调用 `std::fs::rename`，绝不复制文件内容。
//! - 两阶段临时文件名中转（src -> tmp -> dst）：原生支持交换循环（A↔B）与仅改大小写
//!   （`img_01.jpg` → `IMG_01.jpg`，在大小写不敏感文件系统上安全落地）。
//! - 任一阶段（Phase 1 / Phase 2 / SQLite 事务 / `.gallerycull.json` 迁移）失败时，
//!   完整回滚此前已执行的重命名，保证目录零半成品状态。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::cullstore;
use crate::db::Database;
use crate::taskgate::Activity;

use super::{blocking, AppState};

static RENAME_NONCE: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameGroupRequest {
    pub group_id: String,
    pub old_base_name: String,
    pub new_base_name: String,
    #[serde(default)]
    pub jpg_path: Option<String>,
    #[serde(default)]
    pub raw_path: Option<String>,
    #[serde(default)]
    pub edited_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenamedGroupMapping {
    pub old_group_id: String,
    pub new_group_id: String,
    pub old_base_name: String,
    pub new_base_name: String,
    pub jpg_path: Option<String>,
    pub raw_path: Option<String>,
    pub edited_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchRenameResult {
    pub renamed_groups: usize,
    pub renamed_files: usize,
    pub mappings: Vec<RenamedGroupMapping>,
    pub can_undo: bool,
}

/// 单步撤销记录：保存在 `AppState::last_rename` 中，撤销后清空。
#[derive(Debug, Clone)]
pub struct RenameUndoRecord {
    /// 每个已重命名文件的 `(原路径, 新路径)`。
    pub file_pairs: Vec<(PathBuf, PathBuf)>,
    /// 每个目录的 `(原 base_name, 新 base_name)`，用于同步 `.gallerycull.json`。
    pub cullstore_dirs: Vec<(PathBuf, Vec<(String, String)>)>,
    /// 原始 `RenamedGroupMapping`，撤销时反向映射返回给前端做原地状态更新。
    pub forward_mappings: Vec<RenamedGroupMapping>,
    /// 原始路径映射（用于构造撤销后的 `RenamedGroupMapping`）。
    pub original_paths: Vec<(Option<String>, Option<String>, Option<String>)>,
}

/// 校验新文件名主干是否合法（跨平台，阻止路径穿越与 Windows 非法字符）。
pub fn validate_new_base_name(name: &str) -> Result<(), String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("新文件名不能为空".to_string());
    }
    if trimmed != name {
        return Err(format!("文件名「{}」首尾不能包含空白字符", name));
    }
    if name.ends_with('.') {
        return Err(format!("文件名「{}」不能以句点结尾", name));
    }
    if name == "." || name == ".." || name.contains('/') || name.contains('\\') {
        return Err(format!("文件名「{}」不能包含路径分隔符", name));
    }
    const INVALID_CHARS: &[char] = &['<', '>', ':', '"', '|', '?', '*'];
    if let Some(ch) = name
        .chars()
        .find(|c| INVALID_CHARS.contains(c) || c.is_control())
    {
        return Err(format!("文件名「{}」包含非法字符「{}」", name, ch));
    }
    Ok(())
}

/// 大小写不敏感路径键（同一目录下用于碰撞与交换循环判定）。
fn norm_path_key(path: &Path) -> String {
    let parent = path
        .parent()
        .map(|p| p.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    format!("{}\0{}", parent, name)
}

fn replace_stem_same_dir(path: &Path, new_stem: &str) -> Result<PathBuf, String> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| format!("无法确定文件所在目录: {}", path.display()))?;
    let file_name = match path.extension().and_then(|e| e.to_str()) {
        Some(ext) if !ext.is_empty() => format!("{}.{}", new_stem, ext),
        _ => new_stem.to_string(),
    };
    Ok(parent.join(file_name))
}

/// 保留编辑副本后缀（例如 `_LuminarAI-edit` / `_Luminar` / `_edit`）。
fn replace_edited_stem_same_dir(
    path: &Path,
    old_base_name: &str,
    new_base_name: &str,
) -> Result<PathBuf, String> {
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or_else(|| format!("无法解析编辑副本文件名: {}", path.display()))?;
    let lower_stem = stem.to_lowercase();
    let lower_old = old_base_name.to_lowercase();
    let suffix = if lower_stem.starts_with(&lower_old) {
        &stem[old_base_name.len()..]
    } else {
        ""
    };
    let new_stem = format!("{}{}", new_base_name, suffix);
    replace_stem_same_dir(path, &new_stem)
}

fn compute_new_group_id(old_group_id: &str, new_base_name: &str) -> String {
    if let Some((prefix, _)) = old_group_id.rsplit_once('/') {
        format!("{}/{}", prefix, new_base_name)
    } else {
        new_base_name.to_string()
    }
}

/// 收集同一宿主文件旁存在的 `.xmp` / `.acr` 伴随文件。
fn collect_sidecars(
    host_path: &Path,
    new_base_name: &str,
    seen_sources: &mut HashSet<String>,
    file_pairs: &mut Vec<(PathBuf, PathBuf)>,
) -> Result<(), String> {
    for ext in ["xmp", "acr"] {
        let sidecar = host_path.with_extension(ext);
        if sidecar.is_file() {
            let key = norm_path_key(&sidecar);
            if seen_sources.insert(key) {
                let dst = replace_stem_same_dir(&sidecar, new_base_name)?;
                file_pairs.push((sidecar, dst));
            }
        }
    }
    Ok(())
}

/// 规划整批重命名：校验名称、收集配对资产与伴随文件、检测目标碰撞。
fn plan_batch_rename(
    requests: &[RenameGroupRequest],
) -> Result<
    (
        Vec<(PathBuf, PathBuf)>,
        Vec<(PathBuf, Vec<(String, String)>)>,
        Vec<RenamedGroupMapping>,
        Vec<(Option<String>, Option<String>, Option<String>)>,
    ),
    String,
> {
    let mut file_pairs: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut seen_sources: HashSet<String> = HashSet::new();
    let mut cullstore_by_dir: HashMap<PathBuf, Vec<(String, String)>> = HashMap::new();
    let mut mappings: Vec<RenamedGroupMapping> = Vec::new();
    let mut original_paths: Vec<(Option<String>, Option<String>, Option<String>)> = Vec::new();

    for req in requests {
        if req.old_base_name == req.new_base_name {
            continue;
        }
        validate_new_base_name(&req.new_base_name)?;

        let mut new_jpg: Option<String> = None;
        let mut new_raw: Option<String> = None;
        let mut new_edited: Option<String> = None;
        let mut touched_dirs: HashSet<PathBuf> = HashSet::new();

        if let Some(jpg) = req.jpg_path.as_deref() {
            let src = PathBuf::from(jpg);
            if !src.exists() {
                return Err(format!("源文件不存在: {}", jpg));
            }
            let dst = replace_stem_same_dir(&src, &req.new_base_name)?;
            if let Some(parent) = src.parent() {
                touched_dirs.insert(parent.to_path_buf());
            }
            if seen_sources.insert(norm_path_key(&src)) {
                file_pairs.push((src.clone(), dst.clone()));
            }
            collect_sidecars(&src, &req.new_base_name, &mut seen_sources, &mut file_pairs)?;
            new_jpg = Some(dst.to_string_lossy().to_string());
        }

        if let Some(raw) = req.raw_path.as_deref() {
            let src = PathBuf::from(raw);
            if !src.exists() {
                return Err(format!("源文件不存在: {}", raw));
            }
            let dst = replace_stem_same_dir(&src, &req.new_base_name)?;
            if let Some(parent) = src.parent() {
                touched_dirs.insert(parent.to_path_buf());
            }
            if seen_sources.insert(norm_path_key(&src)) {
                file_pairs.push((src.clone(), dst.clone()));
            }
            collect_sidecars(&src, &req.new_base_name, &mut seen_sources, &mut file_pairs)?;
            new_raw = Some(dst.to_string_lossy().to_string());
        }

        if let Some(edited) = req.edited_path.as_deref() {
            let src = PathBuf::from(edited);
            if src.exists() {
                let dst =
                    replace_edited_stem_same_dir(&src, &req.old_base_name, &req.new_base_name)?;
                if seen_sources.insert(norm_path_key(&src)) {
                    file_pairs.push((src, dst.clone()));
                }
                new_edited = Some(dst.to_string_lossy().to_string());
            }
        }

        for dir in touched_dirs {
            cullstore_by_dir
                .entry(dir)
                .or_default()
                .push((req.old_base_name.clone(), req.new_base_name.clone()));
        }

        original_paths.push((
            req.jpg_path.clone(),
            req.raw_path.clone(),
            req.edited_path.clone(),
        ));
        mappings.push(RenamedGroupMapping {
            old_group_id: req.group_id.clone(),
            new_group_id: compute_new_group_id(&req.group_id, &req.new_base_name),
            old_base_name: req.old_base_name.clone(),
            new_base_name: req.new_base_name.clone(),
            jpg_path: new_jpg,
            raw_path: new_raw,
            edited_path: new_edited,
        });
    }

    validate_no_collisions(&file_pairs)?;

    let cullstore_dirs: Vec<(PathBuf, Vec<(String, String)>)> =
        cullstore_by_dir.into_iter().collect();

    Ok((file_pairs, cullstore_dirs, mappings, original_paths))
}

/// 碰撞预检：
/// 1. 同一批次内两个文件不能映射到同一目标（大小写不敏感）。
/// 2. 目标文件若已存在于磁盘且不在本批次源集合内，拒绝执行。
fn validate_no_collisions(file_pairs: &[(PathBuf, PathBuf)]) -> Result<(), String> {
    let source_keys: HashSet<String> = file_pairs
        .iter()
        .map(|(src, _)| norm_path_key(src))
        .collect();
    let mut target_keys: HashSet<String> = HashSet::new();

    for (src, dst) in file_pairs {
        if src.parent() != dst.parent() {
            return Err(format!(
                "不允许跨目录重命名: {} -> {}",
                src.display(),
                dst.display()
            ));
        }
        let dst_key = norm_path_key(dst);
        if !target_keys.insert(dst_key.clone()) {
            let name = dst
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| dst.display().to_string());
            return Err(format!("目标文件名冲突（批内重名）: {}", name));
        }
        if !source_keys.contains(&dst_key) && dst.exists() {
            let name = dst
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| dst.display().to_string());
            return Err(format!("目标文件已存在: {}", name));
        }
    }
    Ok(())
}

/// 两阶段事务重命名 + SQLite 路径迁移 + `.gallerycull.json` 迁移。
///
/// 任一步失败即完整回滚所有已完成的重命名。
fn execute_transactional_rename(
    file_pairs: &[(PathBuf, PathBuf)],
    cullstore_dirs: &[(PathBuf, Vec<(String, String)>)],
    db: &Database,
) -> Result<(), String> {
    if file_pairs.is_empty() {
        return Ok(());
    }

    let pid = std::process::id();
    let nonce = RENAME_NONCE.fetch_add(1, Ordering::Relaxed);

    // 构造同目录临时路径
    let mut staged: Vec<(PathBuf, PathBuf, PathBuf)> = Vec::with_capacity(file_pairs.len());
    for (idx, (src, dst)) in file_pairs.iter().enumerate() {
        let parent = src
            .parent()
            .ok_or_else(|| format!("无法确定目录: {}", src.display()))?;
        let orig_name = src
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "file".to_string());
        let tmp = parent.join(format!(
            ".__gc_rename_{}_{}_{}_{}",
            pid, nonce, idx, orig_name
        ));
        staged.push((src.clone(), tmp, dst.clone()));
    }

    // Phase 1: src -> tmp
    let mut phase1_done: usize = 0;
    for (src, tmp, _) in &staged {
        if let Err(e) = fs::rename(src, tmp) {
            for (rollback_src, rollback_tmp, _) in staged[..phase1_done].iter().rev() {
                let _ = fs::rename(rollback_tmp, rollback_src);
            }
            return Err(format!(
                "重命名暂存失败（已全部回滚）: {} -> {}: {}",
                src.display(),
                tmp.display(),
                e
            ));
        }
        phase1_done += 1;
    }

    // Phase 2: tmp -> dst
    let mut phase2_done: usize = 0;
    for (_, tmp, dst) in &staged {
        if let Err(e) = fs::rename(tmp, dst) {
            // 先把已落地的 dst 退回 tmp，再把全部 tmp 退回 src
            for (_, rollback_tmp, rollback_dst) in staged[..phase2_done].iter().rev() {
                let _ = fs::rename(rollback_dst, rollback_tmp);
            }
            for (rollback_src, rollback_tmp, _) in staged.iter().rev() {
                let _ = fs::rename(rollback_tmp, rollback_src);
            }
            return Err(format!(
                "重命名落盘失败（已全部回滚）: {} -> {}: {}",
                tmp.display(),
                dst.display(),
                e
            ));
        }
        phase2_done += 1;
    }

    // 回滚全部磁盘重命名的辅助闭包（用于 Phase 3 / Phase 4 失败时）
    let rollback_disk = || {
        for (_, tmp, dst) in staged.iter().rev() {
            let _ = fs::rename(dst, tmp);
        }
        for (src, tmp, _) in staged.iter().rev() {
            let _ = fs::rename(tmp, src);
        }
    };

    // Phase 3: 单事务更新 SQLite（rating_sync / pending_xmp / xmp_cursor）
    let db_pairs: Vec<(String, String)> = file_pairs
        .iter()
        .map(|(s, d)| {
            (
                s.to_string_lossy().to_string(),
                d.to_string_lossy().to_string(),
            )
        })
        .collect();
    if let Err(e) = db.remap_paths_in_transaction(&db_pairs) {
        rollback_disk();
        return Err(format!("更新数据库路径失败（已全部回滚）: {}", e));
    }

    // Phase 4: 更新各目录 `.gallerycull.json` 中的键名
    let mut cull_done: Vec<&(PathBuf, Vec<(String, String)>)> = Vec::new();
    for entry in cullstore_dirs {
        let (dir, renames) = entry;
        if let Err(e) = cullstore::rename_entries(dir, renames) {
            for (prev_dir, prev_renames) in cull_done.iter().rev() {
                let reversed: Vec<(String, String)> = prev_renames
                    .iter()
                    .map(|(old, new)| (new.clone(), old.clone()))
                    .collect();
                let _ = cullstore::rename_entries(prev_dir, &reversed);
            }
            let reversed_db: Vec<(String, String)> = db_pairs
                .iter()
                .map(|(old, new)| (new.clone(), old.clone()))
                .collect();
            let _ = db.remap_paths_in_transaction(&reversed_db);
            rollback_disk();
            return Err(format!("更新旗标记录失败（已全部回滚）: {}", e));
        }
        cull_done.push(entry);
    }

    Ok(())
}

/// 批量重命名核心实现（抽离以便单元测试直接调用）。
pub fn batch_rename_inner(
    db: &Database,
    last_rename: &Mutex<Option<RenameUndoRecord>>,
    requests: Vec<RenameGroupRequest>,
) -> Result<BatchRenameResult, String> {
    if requests.is_empty() {
        return Ok(BatchRenameResult {
            renamed_groups: 0,
            renamed_files: 0,
            mappings: Vec::new(),
            can_undo: false,
        });
    }

    let (file_pairs, cullstore_dirs, mappings, original_paths) = plan_batch_rename(&requests)?;
    if mappings.is_empty() {
        return Ok(BatchRenameResult {
            renamed_groups: 0,
            renamed_files: 0,
            mappings: Vec::new(),
            can_undo: false,
        });
    }

    execute_transactional_rename(&file_pairs, &cullstore_dirs, db)?;

    let renamed_groups = mappings.len();
    let renamed_files = file_pairs.len();

    let undo_record = RenameUndoRecord {
        file_pairs,
        cullstore_dirs,
        forward_mappings: mappings.clone(),
        original_paths,
    };
    let mut guard = last_rename.lock().unwrap_or_else(|e| e.into_inner());
    *guard = Some(undo_record);

    Ok(BatchRenameResult {
        renamed_groups,
        renamed_files,
        mappings,
        can_undo: true,
    })
}

/// 单步撤销上一次批量重命名的核心实现。
pub fn undo_batch_rename_inner(
    db: &Database,
    last_rename: &Mutex<Option<RenameUndoRecord>>,
) -> Result<BatchRenameResult, String> {
    let record = {
        let mut guard = last_rename.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .take()
            .ok_or_else(|| "没有可撤销的批量重命名记录".to_string())?
    };

    let reversed_files: Vec<(PathBuf, PathBuf)> = record
        .file_pairs
        .iter()
        .map(|(old, new)| (new.clone(), old.clone()))
        .collect();
    let reversed_cull: Vec<(PathBuf, Vec<(String, String)>)> = record
        .cullstore_dirs
        .iter()
        .map(|(dir, pairs)| {
            (
                dir.clone(),
                pairs
                    .iter()
                    .map(|(old, new)| (new.clone(), old.clone()))
                    .collect(),
            )
        })
        .collect();

    if let Err(e) = validate_no_collisions(&reversed_files)
        .and_then(|()| execute_transactional_rename(&reversed_files, &reversed_cull, db))
    {
        // 撤销失败时放回记录，允许用户解决外部干扰后重试
        let mut guard = last_rename.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(record);
        return Err(e);
    }

    let reversed_mappings: Vec<RenamedGroupMapping> = record
        .forward_mappings
        .into_iter()
        .zip(record.original_paths)
        .map(
            |(m, (orig_jpg, orig_raw, orig_edited))| RenamedGroupMapping {
                old_group_id: m.new_group_id,
                new_group_id: m.old_group_id,
                old_base_name: m.new_base_name,
                new_base_name: m.old_base_name,
                jpg_path: orig_jpg,
                raw_path: orig_raw,
                edited_path: orig_edited,
            },
        )
        .collect();

    Ok(BatchRenameResult {
        renamed_groups: reversed_mappings.len(),
        renamed_files: reversed_files.len(),
        mappings: reversed_mappings,
        can_undo: false,
    })
}

#[tauri::command]
pub async fn batch_rename_cmd(
    state: State<'_, AppState>,
    requests: Vec<RenameGroupRequest>,
) -> Result<BatchRenameResult, String> {
    let _guard = state
        .tasks
        .try_begin(Activity::BatchWrite)
        .map_err(|e| e.to_string())?;
    let db = state.db.clone();
    let last_rename = state.last_rename.clone();
    blocking("批量重命名任务异常", move || {
        batch_rename_inner(&db, &last_rename, requests)
    })
    .await
}

#[tauri::command]
pub async fn undo_batch_rename_cmd(
    state: State<'_, AppState>,
) -> Result<BatchRenameResult, String> {
    let _guard = state
        .tasks
        .try_begin(Activity::BatchWrite)
        .map_err(|e| e.to_string())?;
    let db = state.db.clone();
    let last_rename = state.last_rename.clone();
    blocking("撤销批量重命名任务异常", move || {
        undo_batch_rename_inner(&db, &last_rename)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::XmpCursor;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("gc_rename_{}_{}", tag, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("建临时目录");
        dir
    }

    #[test]
    fn renames_paired_assets_updates_sqlite_and_cullstore_and_undoes() {
        let dir = temp_dir("paired_undo");
        let db = Database::open(&dir.join("test.db")).expect("临时库");
        let last_rename = Mutex::new(None);

        let jpg = dir.join("DSC_0001.JPG");
        let raw = dir.join("DSC_0001.ARW");
        let xmp = dir.join("DSC_0001.xmp");
        let acr = dir.join("DSC_0001.acr");
        let edited = dir.join("DSC_0001_LuminarAI-edit.jpg");
        fs::write(&jpg, b"jpg-bytes").unwrap();
        fs::write(&raw, b"raw-bytes").unwrap();
        fs::write(&xmp, b"<x:xmpmeta/>").unwrap();
        fs::write(&acr, b"acr-bytes").unwrap();
        fs::write(&edited, b"edited-bytes").unwrap();

        cullstore::upsert(&dir, "DSC_0001", "pick").unwrap();
        db.upsert_rating_sync(&raw.to_string_lossy(), 4, "pick", "host", 100)
            .unwrap();
        db.enqueue_pending(
            &raw.to_string_lossy(),
            4,
            "pick",
            "Red",
            100,
            Some(&jpg.to_string_lossy()),
        )
        .unwrap();
        db.upsert_xmp_cursor(&XmpCursor {
            sidecar_path: xmp.to_string_lossy().to_string(),
            mtime_ms: 1234,
            rating: 4,
            flag: "pick".to_string(),
            label: "Red".to_string(),
            retouched: true,
        })
        .unwrap();

        let res = batch_rename_inner(
            &db,
            &last_rename,
            vec![RenameGroupRequest {
                group_id: "DSC_0001".to_string(),
                old_base_name: "DSC_0001".to_string(),
                new_base_name: "20260501_001".to_string(),
                jpg_path: Some(jpg.to_string_lossy().to_string()),
                raw_path: Some(raw.to_string_lossy().to_string()),
                edited_path: Some(edited.to_string_lossy().to_string()),
            }],
        )
        .expect("批量重命名应成功");

        assert_eq!(res.renamed_groups, 1);
        assert_eq!(res.renamed_files, 5);
        assert!(res.can_undo);

        let new_jpg = dir.join("20260501_001.JPG");
        let new_raw = dir.join("20260501_001.ARW");
        let new_xmp = dir.join("20260501_001.xmp");
        let new_acr = dir.join("20260501_001.acr");
        let new_edited = dir.join("20260501_001_LuminarAI-edit.jpg");
        assert!(new_jpg.is_file());
        assert!(new_raw.is_file());
        assert!(new_xmp.is_file());
        assert!(new_acr.is_file());
        assert!(new_edited.is_file());
        assert!(!jpg.exists());
        assert!(!raw.exists());

        // SQLite 路径已迁移
        assert!(db
            .lookup_rating_sync(&raw.to_string_lossy())
            .unwrap()
            .is_none());
        assert!(db
            .lookup_rating_sync(&new_raw.to_string_lossy())
            .unwrap()
            .is_some());
        let pending = db.list_pending().unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].photo_path, new_raw.to_string_lossy());
        assert_eq!(
            pending[0].jpg_path.as_deref(),
            Some(new_jpg.to_string_lossy().as_ref())
        );
        let cursors = db
            .lookup_xmp_cursors(&[new_xmp.to_string_lossy().to_string()])
            .unwrap();
        assert!(cursors.contains_key(&new_xmp.to_string_lossy().to_string()));

        // .gallerycull.json 键名已迁移
        let store = cullstore::load(&dir);
        assert!(store.get("DSC_0001").is_none());
        assert_eq!(
            store.get("20260501_001").map(|e| e.flag.as_str()),
            Some("pick")
        );

        // 单步撤销：全部还原
        let undone = undo_batch_rename_inner(&db, &last_rename).expect("撤销应成功");
        assert_eq!(undone.renamed_groups, 1);
        assert_eq!(undone.renamed_files, 5);
        assert!(!undone.can_undo);
        assert!(
            jpg.is_file() && raw.is_file() && xmp.is_file() && acr.is_file() && edited.is_file()
        );
        assert!(!new_jpg.exists());
        assert!(db
            .lookup_rating_sync(&raw.to_string_lossy())
            .unwrap()
            .is_some());
        let store_after = cullstore::load(&dir);
        assert_eq!(
            store_after.get("DSC_0001").map(|e| e.flag.as_str()),
            Some("pick")
        );

        // 再次撤销应报错（单步）
        assert!(undo_batch_rename_inner(&db, &last_rename).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn supports_swap_cycle_and_case_only_rename() {
        let dir = temp_dir("swap_case");
        let db = Database::open(&dir.join("test.db")).expect("临时库");
        let last_rename = Mutex::new(None);

        let a = dir.join("A.jpg");
        let b = dir.join("B.jpg");
        let c = dir.join("img_01.jpg");
        fs::write(&a, b"content-A").unwrap();
        fs::write(&b, b"content-B").unwrap();
        fs::write(&c, b"content-C").unwrap();

        let res = batch_rename_inner(
            &db,
            &last_rename,
            vec![
                RenameGroupRequest {
                    group_id: "A".to_string(),
                    old_base_name: "A".to_string(),
                    new_base_name: "B".to_string(),
                    jpg_path: Some(a.to_string_lossy().to_string()),
                    raw_path: None,
                    edited_path: None,
                },
                RenameGroupRequest {
                    group_id: "B".to_string(),
                    old_base_name: "B".to_string(),
                    new_base_name: "A".to_string(),
                    jpg_path: Some(b.to_string_lossy().to_string()),
                    raw_path: None,
                    edited_path: None,
                },
                RenameGroupRequest {
                    group_id: "img_01".to_string(),
                    old_base_name: "img_01".to_string(),
                    new_base_name: "IMG_01".to_string(),
                    jpg_path: Some(c.to_string_lossy().to_string()),
                    raw_path: None,
                    edited_path: None,
                },
            ],
        )
        .expect("交换循环与仅改大小写应成功");

        assert_eq!(res.renamed_groups, 3);
        assert_eq!(fs::read(&a).unwrap(), b"content-B");
        assert_eq!(fs::read(&b).unwrap(), b"content-A");
        assert_eq!(fs::read(dir.join("IMG_01.jpg")).unwrap(), b"content-C");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_external_collision_without_modifying_files() {
        let dir = temp_dir("collision");
        let db = Database::open(&dir.join("test.db")).expect("临时库");
        let last_rename = Mutex::new(None);

        let a = dir.join("A.jpg");
        let existing = dir.join("TARGET.jpg");
        fs::write(&a, b"src-A").unwrap();
        fs::write(&existing, b"existing-target").unwrap();

        let err = batch_rename_inner(
            &db,
            &last_rename,
            vec![RenameGroupRequest {
                group_id: "A".to_string(),
                old_base_name: "A".to_string(),
                new_base_name: "TARGET".to_string(),
                jpg_path: Some(a.to_string_lossy().to_string()),
                raw_path: None,
                edited_path: None,
            }],
        )
        .expect_err("存在外部目标文件时必须拒绝");
        assert!(err.contains("已存在"), "错误信息应说明目标已存在: {}", err);
        assert_eq!(fs::read(&a).unwrap(), b"src-A");
        assert_eq!(fs::read(&existing).unwrap(), b"existing-target");

        let _ = fs::remove_dir_all(&dir);
    }
}
