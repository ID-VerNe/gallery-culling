//! 全局设置与会话持久化。

use tauri::State;

use crate::db::Database;
use crate::lumen::LumenRuntime;
use crate::models::{AppSettings, IptcTemplate, LensPreset};

use super::AppState;

async fn get_settings_impl(db: Database) -> Result<AppSettings, String> {
    super::blocking("读取设置任务异常", move || db.load_settings()).await
}

#[tauri::command]
pub async fn get_settings_cmd(state: State<'_, AppState>) -> Result<AppSettings, String> {
    get_settings_impl(state.db.clone()).await
}

async fn get_lens_presets_impl(db: Database) -> Result<Vec<LensPreset>, String> {
    super::blocking("读取镜头预设任务异常", move || {
        db.load_lens_presets()
    })
    .await
}

/// 读用户自定义的镜头快捷预设（ADR-013）。缺键时返回出厂 6 条。
#[tauri::command]
pub async fn get_lens_presets_cmd(state: State<'_, AppState>) -> Result<Vec<LensPreset>, String> {
    get_lens_presets_impl(state.db.clone()).await
}

async fn save_lens_presets_impl(presets: Vec<LensPreset>, db: Database) -> Result<bool, String> {
    super::blocking("保存镜头预设任务异常", move || {
        db.save_lens_presets(&presets)?;
        Ok::<_, String>(true)
    })
    .await
}

/// 覆盖写入镜头快捷预设。空数组是合法输入（= 用户主动删空），不当错误。
#[tauri::command]
pub async fn save_lens_presets_cmd(
    presets: Vec<LensPreset>,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    save_lens_presets_impl(presets, state.db.clone()).await
}

async fn get_iptc_templates_impl(db: Database) -> Result<Vec<IptcTemplate>, String> {
    super::blocking("读取 IPTC 模板任务异常", move || {
        db.load_iptc_templates()
    })
    .await
}

/// 读取用户自定义的 IPTC 元数据模板。
#[tauri::command]
pub async fn get_iptc_templates_cmd(
    state: State<'_, AppState>,
) -> Result<Vec<IptcTemplate>, String> {
    get_iptc_templates_impl(state.db.clone()).await
}

async fn save_iptc_templates_impl(
    templates: Vec<IptcTemplate>,
    db: Database,
) -> Result<bool, String> {
    super::blocking("保存 IPTC 模板任务异常", move || {
        db.save_iptc_templates(&templates)?;
        Ok::<_, String>(true)
    })
    .await
}

/// 覆盖写入用户自定义的 IPTC 元数据模板。
#[tauri::command]
pub async fn save_iptc_templates_cmd(
    templates: Vec<IptcTemplate>,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    save_iptc_templates_impl(templates, state.db.clone()).await
}

async fn save_settings_impl(
    settings: AppSettings,
    db: Database,
    lumen: LumenRuntime,
) -> Result<bool, String> {
    super::blocking("保存设置任务异常", move || {
        settings.xmp_interop.color_labels.validate()?;
        // 换了 lumen-cli 路径 = 指向了另一个 catalog，旧的同步游标不再有意义
        // （否则冲突判定会拿旧引擎的值做基准）。清空是安全方向：最坏情况是
        // 下次同步时按"首次见到"处理，不会误覆盖。
        if let Ok(old) = db.load_settings() {
            if old.lumen_cli_path.trim() != settings.lumen_cli_path.trim() {
                let _ = db.clear_rating_sync();
                lumen.shutdown();
            }
        }
        db.save_settings(&settings)?;
        Ok::<_, String>(true)
    })
    .await
}

#[tauri::command]
pub async fn save_settings_cmd(
    settings: AppSettings,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    save_settings_impl(settings, state.db.clone(), state.lumen.clone()).await
}

async fn save_session_impl(
    jpg_folder: String,
    raw_folder: String,
    last_index: usize,
    sort_order: String,
    db: Database,
) -> Result<bool, String> {
    super::blocking("保存会话任务异常", move || {
        db.save_session(&jpg_folder, &raw_folder, last_index, &sort_order)?;
        Ok::<_, String>(true)
    })
    .await
}

#[tauri::command]
pub async fn save_session_cmd(
    jpg_folder: String,
    raw_folder: String,
    last_index: usize,
    sort_order: String,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    save_session_impl(
        jpg_folder,
        raw_folder,
        last_index,
        sort_order,
        state.db.clone(),
    )
    .await
}

async fn load_session_impl(
    jpg_folder: String,
    db: Database,
) -> Result<Option<(usize, String)>, String> {
    super::blocking("读取会话任务异常", move || {
        db.load_session(&jpg_folder)
    })
    .await
}

#[tauri::command]
pub async fn load_session_cmd(
    jpg_folder: String,
    state: State<'_, AppState>,
) -> Result<Option<(usize, String)>, String> {
    load_session_impl(jpg_folder, state.db.clone()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::Future;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    fn current_thread_rt() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("建 current_thread 运行时")
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("gc_settings_async_{}_{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("建临时目录");
        dir
    }

    /// 编译期断言：6 个 Tauri 命令都必须返回 Future。任一退回同步 `pub fn` 即编译失败。
    #[allow(dead_code)]
    fn assert_all_six_settings_commands_are_async(
        s1: State<'_, AppState>,
        s2: State<'_, AppState>,
        s3: State<'_, AppState>,
        s4: State<'_, AppState>,
        s5: State<'_, AppState>,
        s6: State<'_, AppState>,
    ) {
        fn is_future<F: Future>(_: F) {}
        is_future(get_settings_cmd(s1));
        is_future(get_lens_presets_cmd(s2));
        is_future(save_lens_presets_cmd(Vec::new(), s3));
        is_future(save_settings_cmd(AppSettings::default(), s4));
        is_future(save_session_cmd(
            String::new(),
            String::new(),
            0,
            String::new(),
            s5,
        ));
        is_future(load_session_cmd(String::new(), s6));
    }

    #[test]
    fn blocking_helper_runs_on_worker_thread_distinct_from_caller() {
        let rt = current_thread_rt();
        let caller_tid = std::thread::current().id();
        let worker_tid = rt
            .block_on(super::super::blocking("线程检查", move || {
                Ok::<_, String>(std::thread::current().id())
            }))
            .expect("blocking 应成功");
        assert_ne!(worker_tid, caller_tid, "工作闭包应在独立阻塞线程执行");
    }

    #[test]
    fn all_six_settings_and_session_async_handlers_round_trip() {
        let dir = temp_dir("roundtrip");
        let db = Database::open(&dir.join("test.db")).expect("开临时库");
        let lumen = LumenRuntime::new();
        let rt = current_thread_rt();

        rt.block_on(async {
            // 1. get_settings + save_settings
            let initial = get_settings_impl(db.clone()).await.expect("读取默认设置");
            assert_eq!(initial.lumen_cli_path, "");

            db.upsert_rating_sync("D:/a.nef", 4, "pick", "host", 100)
                .expect("写入同步游标");

            // 仅空白差异不清空 rating_sync
            let mut same_path = initial.clone();
            same_path.lumen_cli_path = "   ".to_string();
            assert!(save_settings_impl(same_path, db.clone(), lumen.clone())
                .await
                .expect("保存同路径设置"));
            assert!(
                db.lookup_rating_sync("D:/a.nef").expect("查游标").is_some(),
                "lumen_cli_path 未实质变化不应清空 rating_sync"
            );

            // 变更 lumen_cli_path 必须清空 rating_sync 并持久化新设置
            let mut changed = initial.clone();
            changed.lumen_cli_path = "C:/lumen/lumen-cli.exe".to_string();
            changed.thumbnail_width = 512;
            assert!(save_settings_impl(changed, db.clone(), lumen.clone())
                .await
                .expect("保存新路径设置"));
            assert!(
                db.lookup_rating_sync("D:/a.nef").expect("查游标").is_none(),
                "lumen_cli_path 变化必须清空 rating_sync"
            );
            let reloaded = get_settings_impl(db.clone()).await.expect("重读设置");
            assert_eq!(reloaded.lumen_cli_path, "C:/lumen/lumen-cli.exe");
            assert_eq!(reloaded.thumbnail_width, 512);

            // 2. get_lens_presets + save_lens_presets
            let presets = vec![LensPreset {
                name: "Test 35mm".to_string(),
                focal: "35".to_string(),
                aperture: "1.4".to_string(),
            }];
            assert!(save_lens_presets_impl(presets.clone(), db.clone())
                .await
                .expect("保存镜头预设"));
            let loaded_presets = get_lens_presets_impl(db.clone())
                .await
                .expect("读取镜头预设");
            assert_eq!(loaded_presets, presets);

            // 3. save_session + load_session
            assert!(save_session_impl(
                "D:/shoot/jpg".to_string(),
                "D:/shoot/raw".to_string(),
                42,
                "name_desc".to_string(),
                db.clone(),
            )
            .await
            .expect("保存会话"));
            let session = load_session_impl("D:/shoot/jpg".to_string(), db.clone())
                .await
                .expect("读取会话");
            assert_eq!(session, Some((42, "name_desc".to_string())));
        });

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn write_slow_sidecar_script(dir: &PathBuf, marker: &PathBuf) -> PathBuf {
        #[cfg(windows)]
        {
            let script = dir.join("slow_lumen.cmd");
            let body = format!(
                "@echo off\r\necho ready>\"{}\"\r\nping -n 2 127.0.0.1 >nul\r\n",
                marker.display()
            );
            std::fs::write(&script, body).expect("写测试 cmd");
            script
        }
        #[cfg(not(windows))]
        {
            use std::os::unix::fs::PermissionsExt;
            let script = dir.join("slow_lumen.sh");
            let body = format!(
                "#!/bin/sh\necho ready > \"{}\"\nsleep 0.35\n",
                marker.display()
            );
            std::fs::write(&script, body).expect("写测试 sh");
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755))
                .expect("设置可执行权限");
            script
        }
    }

    #[test]
    fn save_settings_yields_caller_thread_while_lumen_lock_is_held() {
        let dir = temp_dir("contended");
        let db = Database::open(&dir.join("test.db")).expect("开临时库");
        let lumen = LumenRuntime::new();
        let marker = dir.join("lock_held.txt");
        let script = write_slow_sidecar_script(&dir, &marker);

        db.upsert_rating_sync("D:/b.nef", 3, "none", "host", 200)
            .expect("写入同步游标");

        // 后台线程持有 LumenRuntime::inner 锁（模拟 sidecar 正在执行长耗时 RPC）
        let bg_lumen = lumen.clone();
        let bg_script = script.clone();
        let holder = std::thread::spawn(move || {
            let _ = bg_lumen.warm_up(&bg_script);
        });

        let wait_start = Instant::now();
        while !marker.exists() {
            assert!(
                wait_start.elapsed() < Duration::from_secs(5),
                "等待 fake sidecar 持锁超时"
            );
            std::thread::sleep(Duration::from_millis(5));
        }

        let mut next = AppSettings::default();
        next.lumen_cli_path = "C:/new/lumen-cli.exe".to_string();

        let rt = current_thread_rt();
        let sibling_ran_while_contended = Arc::new(AtomicBool::new(false));
        let sibling_flag = Arc::clone(&sibling_ran_while_contended);

        let (first_poll_pending, first_poll_elapsed, total_elapsed, saved) = rt.block_on(async {
            let start = Instant::now();
            let mut fut = std::pin::pin!(save_settings_impl(next, db.clone(), lumen.clone()));

            // 首次 poll 必须立即把阻塞任务派给 Tokio blocking 池并让出调用线程
            let poll_start = Instant::now();
            let pending = std::future::poll_fn(|cx| {
                std::task::Poll::Ready(fut.as_mut().poll(cx).is_pending())
            })
            .await;
            let poll_elapsed = poll_start.elapsed();

            // 同一个 current_thread 运行时上的兄弟任务必须在锁释放前就能执行
            let sibling = tokio::task::spawn(async move {
                sibling_flag.store(true, Ordering::SeqCst);
            });
            sibling.await.expect("兄弟任务应完成");

            let saved = fut.await.expect("锁释放后 save_settings 应完成");
            (pending, poll_elapsed, start.elapsed(), saved)
        });

        holder.join().expect("持锁后台线程应退出");

        eprintln!(
            "[save_settings contended timing] lock_wait_total={:?}, async_caller_stall={:?}",
            total_elapsed, first_poll_elapsed
        );

        assert!(
            first_poll_pending,
            "锁被占用时首次 poll 必须返回 Pending（不得在调用线程同步阻塞）"
        );
        assert!(
            sibling_ran_while_contended.load(Ordering::SeqCst),
            "调用线程上的兄弟任务必须在锁竞争期间获得调度"
        );
        assert!(
            first_poll_elapsed < Duration::from_millis(50),
            "调用线程首次 poll 阻塞过长: {:?}（总等待 {:?}）",
            first_poll_elapsed,
            total_elapsed
        );
        assert!(saved);
        assert!(
            db.lookup_rating_sync("D:/b.nef").expect("查游标").is_none(),
            "lumen_cli_path 变化后应清空 rating_sync"
        );
        assert_eq!(
            db.load_settings().expect("重读设置").lumen_cli_path,
            "C:/new/lumen-cli.exe"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_settings_rejects_duplicate_or_empty_color_labels_and_iptc_templates_roundtrip() {
        let dir = temp_dir("xmp_iptc");
        let db = Database::open(&dir.join("test.db")).expect("开临时库");
        let lumen = LumenRuntime::new();
        let rt = current_thread_rt();

        rt.block_on(async {
            let mut bad = AppSettings::default();
            bad.xmp_interop.color_labels.red = "   ".to_string();
            assert!(
                save_settings_impl(bad, db.clone(), lumen.clone())
                    .await
                    .is_err(),
                "空色标槽位必须拒绝保存"
            );

            let mut dup = AppSettings::default();
            dup.xmp_interop.color_labels.yellow = "red".to_string();
            assert!(
                save_settings_impl(dup, db.clone(), lumen.clone())
                    .await
                    .is_err(),
                "重复色标槽位必须拒绝保存"
            );

            let mut zh = AppSettings::default();
            zh.xmp_interop.color_labels = crate::models::XmpColorLabelSet::lightroom_zh_cn();
            zh.xmp_interop.urgency_dual_sync = true;
            assert!(save_settings_impl(zh, db.clone(), lumen.clone())
                .await
                .expect("中文色标集应可保存"));
            let loaded = get_settings_impl(db.clone()).await.unwrap();
            assert_eq!(loaded.xmp_interop.color_labels.red, "红色");
            assert!(loaded.xmp_interop.urgency_dual_sync);

            let templates = vec![IptcTemplate {
                id: "t1".to_string(),
                name: "商业人像".to_string(),
                keywords: vec!["Portrait".to_string(), "Editorial".to_string()],
                caption: "Studio shoot".to_string(),
                headline: "Autumn 2026".to_string(),
                creator: "Jane Doe".to_string(),
                copyright: "© 2026 Jane Doe".to_string(),
            }];
            assert!(save_iptc_templates_impl(templates.clone(), db.clone())
                .await
                .expect("保存 IPTC 模板"));
            let loaded_tpls = get_iptc_templates_impl(db.clone())
                .await
                .expect("读取 IPTC 模板");
            assert_eq!(loaded_tpls, templates);
        });

        let _ = std::fs::remove_dir_all(&dir);
    }
}
