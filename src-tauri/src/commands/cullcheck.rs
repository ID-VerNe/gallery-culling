//! 撤销前的磁盘一致性检查（FR-04 第二步）。
//!
//! 撤销会**无条件覆盖** XMP 里的评级与色标。如果用户在这期间用 Lightroom /
//! Bridge 改过同一张照片，盲目覆盖就是把别人的修改抹掉 —— 这正是报告 §5.3
//! 「成本/风险」里要求先检查 sidecar 的原因。
//!
//! 检查放在后端而不是前端：`Rating=-1` 与「淘汰」的编码规则在 `xmp.rs` 里
//! 是单一真值，前端不该再复制一份。

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::xmp;

/// 调用方**以为**磁盘上是什么（也就是它上一次写成功的状态）。
#[derive(Debug, Clone, Deserialize)]
pub struct ExpectedCullState {
    pub path: String,
    pub rating: u8,
    pub flag: String,
    pub label: String,
}

/// 一张照片的差异说明。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CullStateMismatch {
    pub path: String,
    /// 人类可读的差异，多项用「；」连接，如「星级：磁盘 3，预期 2」。
    pub detail: String,
}

/// 色标比较前先归一：`red` 与 `Red` 是同一个色标（写入层本身也大小写不敏感）。
fn normalize_label(label: &str) -> String {
    match xmp::validate_label(label) {
        Ok(canonical) => canonical.to_string(),
        Err(_) => label.to_string(),
    }
}

fn label_or_none(label: &str) -> &str {
    if label.is_empty() {
        "无"
    } else {
        label
    }
}

/// 比对「预期」与「磁盘」。一致返回 `None`，不一致返回可读差异。
///
/// 星级与淘汰状态是同一份 `xmp:Rating` 的两种解读，所以**互斥比较**：
/// 淘汰态不一致时只说淘汰，不再单独比星级（否则一条改动会报两遍）。
pub fn describe_mismatch(
    expected: &ExpectedCullState,
    disk_rating: u8,
    disk_rejected: bool,
    disk_label: &str,
) -> Option<String> {
    let expect_rejected = expected.flag == "reject";
    let mut diffs: Vec<String> = Vec::new();

    if disk_rejected != expect_rejected {
        diffs.push(
            if disk_rejected {
                "淘汰状态：磁盘已淘汰，预期未淘汰"
            } else {
                "淘汰状态：磁盘未淘汰，预期已淘汰"
            }
            .to_string(),
        );
    } else if !expect_rejected && disk_rating != expected.rating {
        // 淘汰时星级恒为 0，比较没有意义；只在两边都非淘汰时比星级。
        diffs.push(format!(
            "星级：磁盘 {}，预期 {}",
            disk_rating, expected.rating
        ));
    }

    let disk = normalize_label(disk_label);
    let want = normalize_label(&expected.label);
    if disk != want {
        diffs.push(format!(
            "色标：磁盘「{}」，预期「{}」",
            label_or_none(&disk),
            label_or_none(&want)
        ));
    }

    if diffs.is_empty() {
        None
    } else {
        Some(diffs.join("；"))
    }
}

/// 逐张比对。只有真的不一致的才进结果。
pub fn collect_mismatches(items: Vec<ExpectedCullState>) -> Vec<CullStateMismatch> {
    items
        .into_iter()
        .filter_map(|item| {
            let (rating, rejected, label) = xmp::read_disk_state(Path::new(&item.path));
            describe_mismatch(&item, rating, rejected, &label).map(|detail| CullStateMismatch {
                path: item.path,
                detail,
            })
        })
        .collect()
}

/// 撤销/重做前的检查入口。返回空数组 = 磁盘与我们以为什么一致，可以安全覆盖。
#[tauri::command]
pub async fn check_cull_state_cmd(
    items: Vec<ExpectedCullState>,
) -> Result<Vec<CullStateMismatch>, String> {
    super::blocking_value("磁盘状态检查任务异常", move || {
        collect_mismatches(items)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::future::Future;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    fn current_thread_rt() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("建 current_thread 运行时")
    }

    fn expected(over: PartialExpected) -> ExpectedCullState {
        ExpectedCullState {
            path: "D:/shoot/IMG_0001.jpg".to_string(),
            rating: over.rating.unwrap_or(0),
            flag: over.flag.unwrap_or("none").to_string(),
            label: over.label.unwrap_or("").to_string(),
        }
    }

    #[derive(Default)]
    struct PartialExpected {
        rating: Option<u8>,
        flag: Option<&'static str>,
        label: Option<&'static str>,
    }

    fn no_mismatch(over: PartialExpected, disk: (u8, bool, &str)) -> bool {
        describe_mismatch(&expected(over), disk.0, disk.1, disk.2).is_none()
    }

    #[test]
    fn identical_state_has_no_mismatch() {
        assert!(no_mismatch(
            PartialExpected {
                rating: Some(3),
                ..Default::default()
            },
            (3, false, "")
        ));
    }

    #[test]
    fn rating_difference_is_reported() {
        let detail = describe_mismatch(
            &expected(PartialExpected {
                rating: Some(2),
                ..Default::default()
            }),
            3,
            false,
            "",
        )
        .expect("星级不同应报差异");
        assert!(detail.contains("星级"), "detail 缺少星级说明: {detail}");
        assert!(detail.contains('3') && detail.contains('2'), "detail 缺少数值: {detail}");
    }

    #[test]
    fn disk_rejected_but_expected_not_is_reported() {
        let detail = describe_mismatch(
            &expected(PartialExpected {
                rating: Some(0),
                ..Default::default()
            }),
            0,
            true,
            "",
        )
        .expect("淘汰状态不同应报差异");
        assert!(detail.contains("淘汰"), "detail 缺少淘汰说明: {detail}");
    }

    #[test]
    fn expected_rejected_but_disk_not_is_reported() {
        let detail = describe_mismatch(
            &expected(PartialExpected {
                flag: Some("reject"),
                ..Default::default()
            }),
            0,
            false,
            "",
        )
        .expect("淘汰状态不同应报差异");
        assert!(detail.contains("淘汰"), "detail 缺少淘汰说明: {detail}");
    }

    #[test]
    fn rejected_on_both_sides_ignores_rating() {
        // 淘汰时磁盘星级恒为 0，不该因为 expected.rating 非零再报一条。
        assert!(no_mismatch(
            PartialExpected {
                rating: Some(5),
                flag: Some("reject"),
                ..Default::default()
            },
            (0, true, "")
        ));
    }

    #[test]
    fn label_difference_is_reported() {
        let detail = describe_mismatch(
            &expected(PartialExpected {
                label: Some("Red"),
                ..Default::default()
            }),
            0,
            false,
            "Blue",
        )
        .expect("色标不同应报差异");
        assert!(detail.contains("色标"), "detail 缺少色标说明: {detail}");
        assert!(detail.contains("Blue") && detail.contains("Red"), "detail 缺少色名: {detail}");
    }

    #[test]
    fn label_comparison_is_case_insensitive() {
        assert!(no_mismatch(
            PartialExpected {
                label: Some("Red"),
                ..Default::default()
            },
            (0, false, "red")
        ));
    }

    #[test]
    fn multiple_differences_are_joined() {
        let detail = describe_mismatch(
            &expected(PartialExpected {
                rating: Some(1),
                label: Some("Red"),
                ..Default::default()
            }),
            4,
            false,
            "Blue",
        )
        .expect("两项不同应报差异");
        assert!(detail.contains('；'), "多项差异应拼接: {detail}");
    }

    #[test]
    fn missing_sidecar_reads_as_empty_state() {
        // 从未写过侧边栏 = 0 星 / 未淘汰 / 无色标；预期一致时不该报冲突。
        let img = std::env::temp_dir().join(format!(
            "cullcheck_missing_{}.jpg",
            std::process::id()
        ));
        let _ = fs::remove_file(xmp::get_xmp_path(&img));

        let mismatches = collect_mismatches(vec![ExpectedCullState {
            path: img.to_string_lossy().to_string(),
            rating: 0,
            flag: "none".to_string(),
            label: String::new(),
        }]);
        assert!(mismatches.is_empty(), "无侧边栏不该报冲突: {mismatches:?}");
    }

    #[test]
    fn external_change_is_detected_through_a_real_sidecar() {
        let img = std::env::temp_dir().join(format!(
            "cullcheck_external_{}.jpg",
            std::process::id()
        ));
        let xmp_path = xmp::get_xmp_path(&img);
        let _ = fs::remove_file(&xmp_path);

        // 模拟「别的程序」把这张照片改成 3 星 + 蓝标。
        xmp::write_xmp(&img, 3, "none", Some("Blue")).expect("预置侧边栏应成功");

        // 我们以为它还是 2 星 + 红标。
        let mismatches = collect_mismatches(vec![ExpectedCullState {
            path: img.to_string_lossy().to_string(),
            rating: 2,
            flag: "none".to_string(),
            label: "Red".to_string(),
        }]);

        assert_eq!(mismatches.len(), 1, "应报一条冲突: {mismatches:?}");
        assert!(mismatches[0].detail.contains("星级"));
        assert!(mismatches[0].detail.contains("色标"));

        let _ = fs::remove_file(&xmp_path);
    }

    #[test]
    fn blocking_value_runs_on_worker_thread_distinct_from_caller() {
        let rt = current_thread_rt();
        let caller_tid = std::thread::current().id();
        let worker_tid = rt
            .block_on(super::super::blocking_value("线程检查", move || {
                std::thread::current().id()
            }))
            .expect("blocking_value 应成功");
        assert_ne!(worker_tid, caller_tid, "工作闭包应在独立阻塞线程执行");
    }

    #[test]
    fn check_cull_state_cmd_offloads_500_items_without_stalling_caller_thread() {
        let dir = std::env::temp_dir().join(format!("gc_cullcheck_async_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("建临时目录");

        let mut items = Vec::with_capacity(500);
        for i in 0..500usize {
            let img = dir.join(format!("IMG_{i:04}.jpg"));
            // 写 500 个真实 XMP 侧边栏，其中第 0 张制造星级差异
            let disk_rating = if i == 0 { 4 } else { 2 };
            xmp::write_xmp(&img, disk_rating, "none", Some("Red")).expect("写 XMP 应成功");
            items.push(ExpectedCullState {
                path: img.to_string_lossy().to_string(),
                rating: 2,
                flag: "none".to_string(),
                label: "Red".to_string(),
            });
        }

        // 先测同步基线（collect_mismatches），再测异步命令的调用线程阻塞时长
        let sync_start = Instant::now();
        let sync_mismatches = collect_mismatches(items.clone());
        let sync_elapsed = sync_start.elapsed();
        assert_eq!(sync_mismatches.len(), 1);

        let rt = current_thread_rt();
        let sibling_ran = Arc::new(AtomicBool::new(false));
        let sibling_flag = Arc::clone(&sibling_ran);

        let (first_poll_pending, first_poll_elapsed, async_mismatches) = rt.block_on(async {
            let mut fut = std::pin::pin!(check_cull_state_cmd(items));

            let poll_start = Instant::now();
            let pending = std::future::poll_fn(|cx| {
                std::task::Poll::Ready(fut.as_mut().poll(cx).is_pending())
            })
            .await;
            let poll_elapsed = poll_start.elapsed();

            let sibling = tokio::task::spawn(async move {
                sibling_flag.store(true, Ordering::SeqCst);
            });
            sibling.await.expect("兄弟任务应完成");

            let mismatches = fut.await.expect("check_cull_state_cmd 应成功");
            (pending, poll_elapsed, mismatches)
        });

        eprintln!(
            "[cullcheck 500-item timing] sync_baseline={:?}, async_caller_stall={:?}",
            sync_elapsed, first_poll_elapsed
        );

        assert!(
            first_poll_pending,
            "500 项 XMP 读取必须在后台阻塞线程运行，首次 poll 不应同步跑完"
        );
        assert!(
            sibling_ran.load(Ordering::SeqCst),
            "调用线程上的兄弟任务应立即获得调度"
        );
        assert!(
            first_poll_elapsed < Duration::from_millis(50),
            "调用线程首次 poll 阻塞过长: {:?}（同步基线 {:?}）",
            first_poll_elapsed,
            sync_elapsed
        );
        assert_eq!(async_mismatches, sync_mismatches);

        let _ = fs::remove_dir_all(&dir);
    }
}
