//! 缩略图生成。

use std::path::Path;

use crate::models::DEFAULT_THUMBNAIL_WIDTH;
use crate::thumbnail::{
    acquire_thumbnail_permit, get_or_create_thumbnail_admitted, lookup_cached_thumbnail,
};

use super::{blocking, blocking_value};

/// IPC 未传宽时的目标宽度：后端默认（`models::DEFAULT_THUMBNAIL_WIDTH`），与
/// `AppSettings::default` 同口径（issue #133 墓碑：`missing_width_falls_back_to_default_constant`）。
pub(crate) fn thumbnail_target_width(width: Option<u32>) -> u32 {
    width.unwrap_or(DEFAULT_THUMBNAIL_WIDTH)
}

#[tauri::command]
pub async fn get_thumbnail_cmd(file_path: String, width: Option<u32>) -> Result<String, String> {
    let target_width = thumbnail_target_width(width);
    let lookup_path = file_path.clone();
    if let Some(cached) = blocking_value("查询缩略图缓存任务异常", move || {
        lookup_cached_thumbnail(Path::new(&lookup_path), target_width)
    })
    .await?
    {
        return Ok(cached);
    }
    let permit = acquire_thumbnail_permit().await?;
    blocking("生成缩略图任务异常", move || {
        let path = Path::new(&file_path);
        get_or_create_thumbnail_admitted(path, target_width, permit)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// issue #133 墓碑：IPC 未传宽时回落到后端默认常量，与 `Default` 同口径。
    /// 改常量值必红（200→201）。
    #[test]
    fn missing_width_falls_back_to_default_constant() {
        assert_eq!(thumbnail_target_width(None), 200);
    }

    #[test]
    fn explicit_width_passes_through() {
        assert_eq!(thumbnail_target_width(Some(300)), 300);
    }

    #[test]
    fn get_thumbnail_cmd_32_cache_misses_cap_concurrency_and_do_not_starve_blocking() {
        let _lock = crate::thumbnail::THUMB_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        use image::{DynamicImage, RgbImage};
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use std::time::{Duration, Instant};

        let root = std::env::temp_dir().join(format!("gc_cmd_thumb32_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let data_dir = root.join("data");
        let src_dir = root.join("src");
        std::fs::create_dir_all(&src_dir).expect("create src dir");

        let prev = std::env::var_os(crate::db::DATA_DIR_ENV);
        std::env::set_var(crate::db::DATA_DIR_ENV, &data_dir);
        struct EnvGuard(Option<std::ffi::OsString>);
        impl Drop for EnvGuard {
            fn drop(&mut self) {
                match &self.0 {
                    Some(v) => std::env::set_var(crate::db::DATA_DIR_ENV, v),
                    None => std::env::remove_var(crate::db::DATA_DIR_ENV),
                }
            }
        }
        let _guard = EnvGuard(prev);

        let mut paths = Vec::with_capacity(32);
        for i in 0..32 {
            let p = src_dir.join(format!("photo_{i:02}.jpg"));
            let img = DynamicImage::ImageRgb8(RgbImage::from_pixel(
                400,
                300,
                image::Rgb([(i * 7) as u8, 80, 160]),
            ));
            img.save(&p).expect("save temp jpg");
            paths.push(p.to_string_lossy().to_string());
        }

        let rt = tokio::runtime::Builder::new_current_thread()
            .max_blocking_threads(10)
            .build()
            .expect("build constrained tokio runtime");

        rt.block_on(async {
            let max_in_use = Arc::new(AtomicUsize::new(0));
            let sem = crate::thumbnail::thumbnail_semaphore();
            let mut handles = Vec::with_capacity(32);

            for p in paths {
                let s = sem.clone();
                let max_seen = max_in_use.clone();
                handles.push(tokio::spawn(async move {
                    let res = get_thumbnail_cmd(p, Some(200)).await;
                    let in_use = 8usize.saturating_sub(s.available_permits());
                    let mut m = max_seen.load(Ordering::SeqCst);
                    while in_use > m {
                        match max_seen.compare_exchange(
                            m,
                            in_use,
                            Ordering::SeqCst,
                            Ordering::SeqCst,
                        ) {
                            Ok(_) => break,
                            Err(actual) => m = actual,
                        }
                    }
                    res
                }));
            }

            tokio::task::yield_now().await;

            // 并发无关 blocking() 探针不得被 32 个缩略图任务饿死
            let probe_t0 = Instant::now();
            let probe = blocking("probe", || -> Result<&'static str, String> { Ok("ok") })
                .await
                .expect("probe should succeed");
            let probe_elapsed = probe_t0.elapsed();
            assert_eq!(probe, "ok");
            assert!(
                probe_elapsed < Duration::from_millis(200),
                "无关 blocking() 探针不应被缩略图阻塞，实际耗时 {:?}",
                probe_elapsed
            );

            for h in handles {
                let cached = h.await.expect("join").expect("get_thumbnail_cmd ok");
                assert!(
                    Path::new(&cached).exists(),
                    "生成的缩略图文件应存在: {cached}"
                );
            }

            assert!(
                max_in_use.load(Ordering::SeqCst) <= 8,
                "活跃信号量许可不得超过 8"
            );
            assert_eq!(sem.available_permits(), 8, "结束后所有许可必须归还");
        });

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn get_thumbnail_cmd_cache_hit_skips_semaphore_wait() {
        let _lock = crate::thumbnail::THUMB_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        use image::{DynamicImage, RgbImage};

        let root = std::env::temp_dir().join(format!("gc_cmd_thumb_hit_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let data_dir = root.join("data");
        let src_dir = root.join("src");
        std::fs::create_dir_all(&src_dir).expect("create src dir");

        let prev = std::env::var_os(crate::db::DATA_DIR_ENV);
        std::env::set_var(crate::db::DATA_DIR_ENV, &data_dir);
        struct EnvGuard(Option<std::ffi::OsString>);
        impl Drop for EnvGuard {
            fn drop(&mut self) {
                match &self.0 {
                    Some(v) => std::env::set_var(crate::db::DATA_DIR_ENV, v),
                    None => std::env::remove_var(crate::db::DATA_DIR_ENV),
                }
            }
        }
        let _guard = EnvGuard(prev);

        let src = src_dir.join("cached.jpg");
        let img = DynamicImage::ImageRgb8(RgbImage::from_pixel(320, 240, image::Rgb([10, 20, 30])));
        img.save(&src).expect("save temp jpg");
        let src_str = src.to_string_lossy().to_string();

        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("build tokio runtime");

        rt.block_on(async {
            // 首次生成并写入进程内索引
            let first = get_thumbnail_cmd(src_str.clone(), Some(200))
                .await
                .expect("first decode");

            // 占满全部 8 个异步信号量许可
            let mut held = Vec::new();
            for _ in 0..8 {
                held.push(acquire_thumbnail_permit().await.expect("hold permit"));
            }

            // 命中进程内索引时必须立即返回，不得死锁在信号量上
            let second = get_thumbnail_cmd(src_str.clone(), Some(200))
                .await
                .expect("cache hit should bypass semaphore");
            assert_eq!(first, second);

            drop(held);
        });

        let _ = std::fs::remove_dir_all(&root);
    }
}
