//! 同目录临时文件 + rename 原子写（唯一真值）。
//!
//! 背景：`xmp.rs`、`album.rs`、`cullstore.rs` 此前各自维护一份 `TMP_SEQ` 计数器，
//! 并重复「校验文件名 → 拼 `<file_name>.tmp<pid>_<seq>` → 写盘 → rename → 失败尽力清理」
//! 流程。收敛到这里后，进程内只保留一份 `TMP_SEQ`，后续针对平台可靠性（如 Windows
//! 替换重试）的加固只需改一处即可覆盖三类用户数据文件。
//!
//! 刻意**不**自动创建父目录：调用方（例如 `album.rs` 的「另存为」）依赖父目录缺失时
//! 明确报错，而不是悄悄在不存在的路径上建目录。

use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// 临时文件名的进程内自增序号：保证并发写同一目标时每个线程持有**各自**的
/// 临时文件（避免互相 clobber）；再拼上 pid，多进程同 target 亦不撞名。
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 原子写失败的结构化原因，供调用方按自身领域文案映射错误提示。
#[derive(Debug)]
pub(crate) enum AtomicWriteError {
    /// 目标路径缺少有效文件名（如空路径、根目录或 `..`）。
    InvalidTarget,
    /// 写入同目录临时文件失败（已尽力清理临时文件）。
    WriteTemp {
        tmp_path: PathBuf,
        source: std::io::Error,
    },
    /// 将临时文件原子替换到目标路径失败（已尽力清理临时文件）。
    Rename {
        tmp_path: PathBuf,
        source: std::io::Error,
    },
}

impl fmt::Display for AtomicWriteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AtomicWriteError::InvalidTarget => write!(f, "invalid target path: missing file name"),
            AtomicWriteError::WriteTemp { tmp_path, source } => {
                write!(
                    f,
                    "failed to write temp file ({}): {}",
                    tmp_path.display(),
                    source
                )
            }
            AtomicWriteError::Rename { tmp_path, source } => {
                write!(
                    f,
                    "failed to rename temp file ({}): {}",
                    tmp_path.display(),
                    source
                )
            }
        }
    }
}

impl std::error::Error for AtomicWriteError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            AtomicWriteError::InvalidTarget => None,
            AtomicWriteError::WriteTemp { source, .. }
            | AtomicWriteError::Rename { source, .. } => Some(source),
        }
    }
}

/// 将 `bytes` 原子写入 `target`：先写同目录 `<file_name>.tmp<pid>_<seq>`，再 `fs::rename` 覆盖。
///
/// 写盘或 rename 任一步失败时，都会尽力删除临时文件，避免半成品残留在用户目录里。
/// 本函数**不**创建父目录；若父目录不存在，写临时文件阶段会返回 [`AtomicWriteError::WriteTemp`]。
pub(crate) fn write_atomic(target: &Path, bytes: &[u8]) -> Result<(), AtomicWriteError> {
    let file_name = target.file_name().ok_or(AtomicWriteError::InvalidTarget)?;
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let mut tmp_name = file_name.to_os_string();
    tmp_name.push(format!(".tmp{}_{}", std::process::id(), seq));
    let tmp = target.with_file_name(tmp_name);

    if let Err(source) = fs::write(&tmp, bytes) {
        let _ = fs::remove_file(&tmp);
        return Err(AtomicWriteError::WriteTemp {
            tmp_path: tmp,
            source,
        });
    }
    if let Err(source) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(AtomicWriteError::Rename {
            tmp_path: tmp,
            source,
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    fn scratch_dir(tag: &str) -> PathBuf {
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "gc_atomicfs_{}_{}_{}",
            tag,
            std::process::id(),
            seq
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("创建临时测试目录");
        dir
    }

    fn temp_leftovers(dir: &Path) -> Vec<PathBuf> {
        fs::read_dir(dir)
            .expect("读取测试目录")
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.contains(".tmp"))
                    .unwrap_or(false)
            })
            .collect()
    }

    #[test]
    fn fresh_write_creates_target_without_temp_leftovers() {
        let dir = scratch_dir("fresh");
        let target = dir.join("sample.xmp");

        write_atomic(&target, b"hello atomic").expect("首次写入应成功");

        assert_eq!(fs::read(&target).expect("读取目标文件"), b"hello atomic");
        assert!(
            temp_leftovers(&dir).is_empty(),
            "写入成功后不应残留临时文件"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn overwrite_replaces_existing_content_atomically() {
        let dir = scratch_dir("overwrite");
        let target = dir.join("state.json");
        fs::write(&target, b"old-content").expect("写入初始内容");

        write_atomic(&target, b"new-content-longer").expect("覆盖写入应成功");

        assert_eq!(
            fs::read(&target).expect("读取覆盖后内容"),
            b"new-content-longer"
        );
        assert!(
            temp_leftovers(&dir).is_empty(),
            "覆盖成功后不应残留临时文件"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn invalid_target_is_rejected() {
        for bad in [Path::new(""), Path::new(".."), Path::new("/")] {
            let err = write_atomic(bad, b"data").expect_err("非法目标路径应被拒绝");
            assert!(
                matches!(err, AtomicWriteError::InvalidTarget),
                "路径 {:?} 应返回 InvalidTarget，实际为 {:?}",
                bad,
                err
            );
        }
    }

    #[test]
    fn missing_parent_directory_fails_without_creating_it() {
        let dir = scratch_dir("missing_parent");
        let missing_parent = dir.join("does_not_exist");
        let target = missing_parent.join("album.galleryalbum");

        let err = write_atomic(&target, b"{}").expect_err("父目录不存在时应失败");
        assert!(
            matches!(err, AtomicWriteError::WriteTemp { .. }),
            "父目录缺失应返回 WriteTemp，实际为 {:?}",
            err
        );
        assert!(!missing_parent.exists(), "不得悄悄创建不存在的父目录");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_rename_cleans_up_temp_file() {
        let dir = scratch_dir("rename_fail");
        // 目标路径是一个非空目录：写同级临时文件会成功，但 rename 覆盖目录必失败。
        let target_as_dir = dir.join("occupied.galleryalbum");
        fs::create_dir_all(&target_as_dir).expect("创建占位目录");
        fs::write(target_as_dir.join("keep"), b"x").expect("写入目录内占位文件");

        let err = write_atomic(&target_as_dir, b"payload").expect_err("目标为目录时 rename 应失败");
        match err {
            AtomicWriteError::Rename { tmp_path, .. } => {
                assert!(
                    !tmp_path.exists(),
                    "rename 失败后应尽力清理临时文件: {}",
                    tmp_path.display()
                );
                let name = tmp_path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .expect("临时文件名应为 UTF-8");
                assert!(
                    name.starts_with(&format!("occupied.galleryalbum.tmp{}_", std::process::id())),
                    "临时文件名应符合 <file_name>.tmp<pid>_<seq> 约定，实际为 {}",
                    name
                );
            }
            other => panic!("期望 Rename 错误，实际为 {:?}", other),
        }
        assert!(
            temp_leftovers(&dir).is_empty(),
            "rename 失败后目录中不应残留临时文件"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_writes_never_interleave_and_leave_no_temp_files() {
        let dir = scratch_dir("concurrent");
        let target = dir.join("concurrent.dat");
        const THREADS: usize = 8;

        let payloads: Vec<Arc<Vec<u8>>> = (0..THREADS)
            .map(|i| {
                let byte = b'A' + (i as u8);
                Arc::new(vec![byte; 32 * 1024])
            })
            .collect();

        for _round in 0..8 {
            let barrier = Arc::new(Barrier::new(THREADS));
            let mut handles = Vec::with_capacity(THREADS);
            for payload in &payloads {
                let payload = Arc::clone(payload);
                let barrier = Arc::clone(&barrier);
                let target = target.clone();
                handles.push(std::thread::spawn(move || {
                    barrier.wait();
                    write_atomic(&target, &payload)
                }));
            }
            for h in handles {
                h.join()
                    .expect("并发写线程不应 panic")
                    .expect("并发原子写应全部成功");
            }
            let actual = fs::read(&target).expect("读取并发写终值");
            assert!(
                payloads.iter().any(|p| p.as_slice() == actual.as_slice()),
                "终值必须完整匹配某一份载荷，不得出现交错或截断"
            );
            assert!(
                temp_leftovers(&dir).is_empty(),
                "并发写完成后不应残留临时文件"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
