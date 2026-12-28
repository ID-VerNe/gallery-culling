//! 选片集（`.galleryalbum`）的读写命令（FR-10）。
//!
//! 命令层只做三件事：参数校验（路径必须是绝对路径）、把输入转成
//! `album::AlbumDoc`、把结果整理成前端要的形状。格式与原子写都在
//! `crate::album` 里，那里是单一真值。

use std::path::Path;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use super::blocking;
use crate::album;

/// 保存时的一条输入：路径由前端给（扫描结果里的绝对路径）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlbumItemInput {
    /// 主路径（RAW 优先）。写 XMP、打开原片都以它为准。
    pub path: String,
    /// 配对 JPG。分目录摆放是常态，所以单独给一条而不是从前面的路径猜。
    #[serde(default)]
    pub jpg_path: Option<String>,
    #[serde(default)]
    pub rating: u8,
    #[serde(default)]
    pub flag: String,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AlbumSaveResult {
    pub path: String,
    pub saved: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AlbumOpenResult {
    pub path: String,
    pub entries: Vec<album::ResolvedDoc>,
    /// 缺失张数（`entries` 里仍保留，UI 负责列出来）。
    pub missing: usize,
}

/// 把输入转成文档。相对路径直接拒绝 —— 相对「谁」是歧义的，
/// 前端手上永远有绝对路径（扫描结果），没有理由放宽。
pub fn build_documents(
    album_path: &Path,
    items: &[AlbumItemInput],
) -> Result<Vec<album::AlbumDoc>, String> {
    let mut pairs: Vec<album::AlbumEntryInput> = Vec::with_capacity(items.len());
    for it in items {
        let p = PathBuf::from(&it.path);
        if !p.is_absolute() {
            return Err(format!("选片集只接受绝对路径，收到: {}", it.path));
        }
        // 配对 JPG 与主路径同一条规矩：相对路径在这里就是错误数据，
        // 悄悄丢掉会让「打开后黑框」变成一个没有线索的谜。
        let jpg = match it.jpg_path.as_deref() {
            Some(s) if !s.trim().is_empty() => {
                let q = PathBuf::from(s);
                if !q.is_absolute() {
                    return Err(format!("选片集只接受绝对路径，收到: {s}"));
                }
                Some(q)
            }
            _ => None,
        };
        pairs.push(album::AlbumEntryInput {
            path: p,
            jpg,
            rating: it.rating,
            flag: it.flag.clone(),
            label: it.label.clone(),
        });
    }
    Ok(album::to_documents(album_path, &pairs))
}

pub(crate) fn save_album_impl(
    path: &str,
    items: &[AlbumItemInput],
) -> Result<AlbumSaveResult, String> {
    let target = PathBuf::from(path);
    if path.trim().is_empty() {
        return Err("未指定选片集路径".to_string());
    }
    let docs = build_documents(&target, items)?;
    album::write_album(&target, &docs)?;
    Ok(AlbumSaveResult {
        path: target.to_string_lossy().to_string(),
        saved: docs.len(),
    })
}

pub(crate) fn open_album_impl(path: &str) -> Result<AlbumOpenResult, String> {
    let target = PathBuf::from(path);
    if path.trim().is_empty() {
        return Err("未指定选片集路径".to_string());
    }
    let docs = album::read_album(&target)?;
    let mut entries = album::resolve_documents(&target, &docs);
    apply_disk_state(&mut entries);
    let missing = entries.iter().filter(|e| !e.exists).count();
    Ok(AlbumOpenResult {
        path: target.to_string_lossy().to_string(),
        entries,
        missing,
    })
}

/// 用**磁盘状态**覆盖存在的那些条目。
///
/// 为什么不用文件里记的快照：本应用的评级/旗标/色标唯一真值是 XMP +
/// `.gallerycull.json`（ADR-001/003）。显示 album 里的旧快照会让界面和文件
/// 互相矛盾 —— 用户看到 3 星、XMP 里是 1 星，接着改一次就把「3 星」当真。
///
/// 快照仍然有用：缺失的文件没有磁盘状态可读，保留快照才能报告「它原来是几星」。
/// 另外按目录缓存 `cullstore`，2000 张散在几个目录时不会重复读 JSON。
///
/// **刻意不读 EXIF**：实测 `exif` crate 对 ARW 是**整文件读取**（9.4 ms/张 ≈
/// 读 25 MB，156 张 1.5 s、2000 张 19 s，见 `real_album_open_smoke`）。选片集
/// 的验收标准是「相对路径 / 换机可开 / 缺失列出 / ≤2000 / 原子写」，不含相机
/// 参数；为它把打开时间拉长两个数量级不值得。
/// 代价（必须在界面上说出来，不能静默）：底栏不显示 ISO/快门，查询语法里的
/// `iso:` / `camera:` 等条件不会命中 —— 前端 `ThumbnailGrid` 的
/// `queryExifUnavailable` 会明确提示。要补的话见 ADR-010「后续」。
fn apply_disk_state(entries: &mut [album::ResolvedDoc]) {
    use rayon::prelude::*;
    use std::collections::HashMap;

    let mut stores: HashMap<PathBuf, crate::cullstore::Store> = HashMap::new();
    for e in entries.iter().filter(|e| e.exists) {
        let p = Path::new(&e.path);
        let dir = p.parent().unwrap_or(Path::new("."));
        if !stores.contains_key(dir) {
            stores.insert(dir.to_path_buf(), crate::cullstore::load(dir));
        }
    }

    let hydrate = |e: &mut album::ResolvedDoc| {
        let p = Path::new(&e.path);
        let dir = p.parent().unwrap_or(Path::new("."));
        let entry = stores.get(dir).and_then(|s| {
            p.file_stem()
                .and_then(|st| st.to_str())
                .and_then(|b| s.get(b))
        });
        let xmp_path = crate::xmp::get_xmp_path(p);
        // 侧边栏**存在**与**读得出**是两件事：`read_xmp_full` 对空文件/坏 XML
        // 也返回 None，但文件确实在，导出时的文件计数与宫格角标都按「在不在」算。
        //
        // issue #206：存在性按宿主类型拆分 —— RAW 主路径只认 `.xmp`；非 RAW 主路径
        // 认 `.xmp` 与 `.acr`；配对 JPG 旁的 `.xmp` / `.acr` 纳入。RAW 旁误放的
        // `.acr` 不点亮 `has_xmp`，也不计入 `has_acr`（防冒充）。
        let jpg = e.jpg_path.as_deref().map(Path::new);
        let primary_xmp = xmp_path.is_file();
        let primary_acr = !e.is_raw && p.with_extension("acr").is_file();
        let jpg_xmp = jpg
            .map(|j| crate::xmp::get_xmp_path(j).is_file())
            .unwrap_or(false);
        let jpg_acr = jpg
            .map(|j| j.with_extension("acr").is_file())
            .unwrap_or(false);
        e.has_xmp = primary_xmp || primary_acr || jpg_xmp || jpg_acr;
        e.has_acr = jpg_acr || primary_acr;
        // issue #200 / #203：`.acr` 旁证覆盖主路径 + 配对 JPG 两侧，每条路径至多 stat 一次；
        // RAW 侧 `.acr` 仅在 jpg_acr 为假时探测，且只作用到 retouched（不点亮 has_xmp / has_acr）。
        let has_acr_file = if e.is_raw {
            jpg_acr || p.with_extension("acr").is_file()
        } else {
            primary_acr || jpg_acr
        };

        let xmp_meta = if primary_xmp {
            crate::xmp::read_xmp_full(&xmp_path)
        } else {
            None
        };

        match xmp_meta {
            Some(m) => {
                e.rating = m.rating;
                e.flag = crate::cullstore::resolve_flag(
                    m.rejected,
                    crate::xmp::legacy_flag_from_label(&m.label),
                    entry,
                );
                e.label = m.label.clone();
                e.retouched = m.acr_edited || has_acr_file;
                // 调色基线必须一起带回来：面板显示全 0 时用户点保存就会把
                // 真实调色覆盖成 0。与扫描路径共用同一份提取逻辑。
                e.tone = crate::scanner::extract_tone_from_xmp(&m);
            }
            None => {
                e.rating = 0;
                e.flag = crate::cullstore::resolve_flag(false, "none", entry);
                e.label = String::new();
                e.tone = None;
                // 侧边栏读不出来不等于没修过：`.acr` 还在就能证明进过 ACR。
                e.retouched = has_acr_file;
            }
        }
    };

    match album::exif_pool() {
        Some(pool) => pool.install(|| {
            entries
                .par_iter_mut()
                .filter(|e| e.exists)
                .for_each(hydrate);
        }),
        None => {
            entries.iter_mut().filter(|e| e.exists).for_each(hydrate);
        }
    }
}

#[tauri::command]
pub async fn save_album_cmd(
    path: String,
    items: Vec<AlbumItemInput>,
) -> Result<AlbumSaveResult, String> {
    blocking("保存选片集任务异常", move || {
        save_album_impl(&path, &items)
    })
    .await
}

#[tauri::command]
pub async fn open_album_cmd(path: String) -> Result<AlbumOpenResult, String> {
    blocking("打开选片集任务异常", move || open_album_impl(&path)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn scratch(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "gallery_albumcmd_{}_{}_{}",
            tag,
            std::process::id(),
            nanos
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn item(p: &Path, rating: u8, flag: &str, label: &str) -> AlbumItemInput {
        AlbumItemInput {
            path: p.to_string_lossy().to_string(),
            jpg_path: None,
            rating,
            flag: flag.to_string(),
            label: label.to_string(),
        }
    }

    fn pair(raw: &Path, jpg: &Path, rating: u8) -> AlbumItemInput {
        AlbumItemInput {
            path: raw.to_string_lossy().to_string(),
            jpg_path: Some(jpg.to_string_lossy().to_string()),
            rating,
            flag: "pick".to_string(),
            label: String::new(),
        }
    }

    #[test]
    fn save_then_open_round_trips() {
        let dir = scratch("rt");
        let album_path = dir.join("pick.galleryalbum");
        let photo = dir.join("a.ARW");
        std::fs::write(&photo, b"x").unwrap();

        let saved = save_album_impl(
            &album_path.to_string_lossy(),
            &[item(&photo, 5, "pick", "Red")],
        )
        .expect("保存应成功");
        assert_eq!(saved.saved, 1);

        // 文件里记的是**快照**（保存那一刻的状态）
        let snapshot = crate::album::read_album(&album_path).unwrap();
        assert_eq!(snapshot[0].rating, 5);
        assert_eq!(snapshot[0].flag, "pick");
        assert_eq!(snapshot[0].label, "Red");
        assert_eq!(snapshot[0].source, "a.ARW", "同子树必须存相对路径");

        // 打开时显示的是**磁盘状态**（没有 XMP → 0 / none / 空）
        let opened = open_album_impl(&album_path.to_string_lossy()).expect("打开应成功");
        assert_eq!(opened.entries.len(), 1);
        assert!(opened.entries[0].exists);
        assert_eq!(opened.entries[0].rating, 0, "磁盘没有评级就该是 0");
        assert_eq!(opened.entries[0].flag, "none");
        assert_eq!(opened.entries[0].label, "");
        assert_eq!(opened.missing, 0);
        assert!(opened.entries[0].size > 0, "存在的文件必须带上 size");
    }

    #[test]
    fn open_prefers_disk_state_over_snapshot() {
        let dir = scratch("disk");
        let album_path = dir.join("a.galleryalbum");
        let photo = dir.join("b.ARW");
        std::fs::write(&photo, b"x").unwrap();
        // 磁盘上真实状态：4 星 + 蓝标；album 里记的是 1 星 + 无标
        crate::xmp::write_xmp(&photo, 4, "none", Some("Blue")).unwrap();

        save_album_impl(
            &album_path.to_string_lossy(),
            &[item(&photo, 1, "pick", "")],
        )
        .unwrap();

        let opened = open_album_impl(&album_path.to_string_lossy()).unwrap();
        assert_eq!(opened.entries[0].rating, 4, "显示必须以 XMP 为准");
        assert_eq!(opened.entries[0].label, "Blue");
    }

    #[test]
    fn missing_entries_keep_their_snapshot() {
        let dir = scratch("snapshot");
        let album_path = dir.join("a.galleryalbum");
        let gone = dir.join("gone.ARW");
        save_album_impl(
            &album_path.to_string_lossy(),
            &[item(&gone, 3, "pick", "Green")],
        )
        .unwrap();

        let opened = open_album_impl(&album_path.to_string_lossy()).unwrap();
        assert!(!opened.entries[0].exists);
        // 没有磁盘可读 → 报告里还能说「它原来是 3 星 / 已标」
        assert_eq!(opened.entries[0].rating, 3);
        assert_eq!(opened.entries[0].flag, "pick");
        assert_eq!(opened.entries[0].label, "Green");
    }

    #[test]
    fn open_counts_missing_but_keeps_them() {
        let dir = scratch("missing");
        let album_path = dir.join("a.galleryalbum");
        let here = dir.join("here.ARW");
        std::fs::write(&here, b"x").unwrap();
        let gone = dir.join("gone.ARW");
        save_album_impl(
            &album_path.to_string_lossy(),
            &[item(&here, 1, "pick", ""), item(&gone, 0, "none", "")],
        )
        .unwrap();

        let opened = open_album_impl(&album_path.to_string_lossy()).unwrap();
        assert_eq!(opened.entries.len(), 2, "缺失项也要列出来");
        assert_eq!(opened.missing, 1);
    }

    #[test]
    fn relative_input_path_is_rejected() {
        let dir = scratch("rel");
        let album_path = dir.join("a.galleryalbum");
        let err = save_album_impl(
            &album_path.to_string_lossy(),
            &[AlbumItemInput {
                path: "a.ARW".to_string(),
                jpg_path: None,
                rating: 0,
                flag: "none".to_string(),
                label: String::new(),
            }],
        )
        .expect_err("相对路径必须拒绝");
        assert!(err.contains("只接受绝对路径"), "实际: {err}");
    }

    #[test]
    fn relative_paired_jpg_is_rejected_too() {
        let dir = scratch("reljpg");
        let album_path = dir.join("a.galleryalbum");
        let raw = dir.join("a.ARW");
        std::fs::write(&raw, b"x").unwrap();
        let err = save_album_impl(
            &album_path.to_string_lossy(),
            &[AlbumItemInput {
                path: raw.to_string_lossy().to_string(),
                jpg_path: Some("a.JPG".to_string()),
                rating: 0,
                flag: "none".to_string(),
                label: String::new(),
            }],
        )
        .expect_err("配对 JPG 的相对路径同样必须拒绝");
        assert!(err.contains("只接受绝对路径"), "实际: {err}");
    }

    #[test]
    fn reopened_album_keeps_the_jpg_pairing() {
        let dir = scratch("pairing");
        let album_path = dir.join("a.galleryalbum");
        // JPG / RAW 分目录：本应用的常规摆放
        let raw_dir = dir.join("raw");
        let jpg_dir = dir.join("jpg");
        std::fs::create_dir_all(&raw_dir).unwrap();
        std::fs::create_dir_all(&jpg_dir).unwrap();
        let raw = raw_dir.join("DSC1.ARW");
        let jpg = jpg_dir.join("DSC1.JPG");
        std::fs::write(&raw, b"r").unwrap();
        std::fs::write(&jpg, b"j").unwrap();

        save_album_impl(&album_path.to_string_lossy(), &[pair(&raw, &jpg, 2)]).unwrap();
        let opened = open_album_impl(&album_path.to_string_lossy()).unwrap();

        let e = &opened.entries[0];
        assert!(e.is_raw);
        assert_eq!(e.jpg_path.as_deref(), Some(jpg.to_string_lossy().as_ref()));
        assert!(e.jpg_exists, "打开后必须能重建 COMPLETE 组，否则 LUMEN 关掉时整屏黑框");
    }

    #[test]
    fn open_carries_the_tone_baseline_from_xmp() {
        let dir = scratch("tone");
        let album_path = dir.join("a.galleryalbum");
        let photo = dir.join("t.ARW");
        std::fs::write(&photo, b"x").unwrap();
        crate::xmp::update_xmp_tone(
            &photo,
            Some(0.65),
            Some(-20.0),
            None,
            None,
            None,
            Some(15.0),
        )
        .unwrap();

        save_album_impl(&album_path.to_string_lossy(), &[item(&photo, 0, "none", "")]).unwrap();
        let opened = open_album_impl(&album_path.to_string_lossy()).unwrap();

        // 没有基线时调色面板显示全 0，用户一点保存就把真实调色覆盖成 0
        let tone = opened.entries[0].tone.as_ref().expect("调色必须随选片集一起回来");
        assert_eq!(tone.exposure, 0.65);
        assert_eq!(tone.contrast, 15.0);
        assert_eq!(tone.tint, 0.0, "没写的参数仍是 0");
    }

    #[test]
    fn open_reports_has_xmp_from_disk() {
        let dir = scratch("hasxmp");
        let album_path = dir.join("a.galleryalbum");
        let with = dir.join("with.ARW");
        let without = dir.join("without.ARW");
        std::fs::write(&with, b"x").unwrap();
        std::fs::write(&without, b"x").unwrap();
        crate::xmp::write_xmp(&with, 3, "none", None).unwrap();

        save_album_impl(
            &album_path.to_string_lossy(),
            &[item(&with, 0, "none", ""), item(&without, 0, "none", "")],
        )
        .unwrap();
        let opened = open_album_impl(&album_path.to_string_lossy()).unwrap();
        assert!(opened.entries[0].has_xmp, "有侧边栏就该标出来（宫格角标与导出计数都靠它）");
        assert!(!opened.entries[1].has_xmp);
    }

    /// issue #200：选片集打开时也必须带出「已精修」。
    ///
    /// 这条守的是**第二条入口**：扫描路径（scanner.rs）已经有自己的接线测试，
    /// 但选片集走 `apply_disk_state`，两条路各写一遍判据。少了这条，
    /// 同一个目录用「扫描」和用「打开选片集」会出现两套标记。
    #[test]
    fn open_reports_retouched_from_disk() {
        let dir = scratch("retouch");
        let album_path = dir.join("a.galleryalbum");
        // 三条互相独立的情形：Adobe 写了设置 / 只有 .acr / 本应用只调了色
        let has_settings = dir.join("settings.ARW");
        let acr_only = dir.join("acronly.ARW");
        let our_tone = dir.join("ourtone.ARW");
        for p in [&has_settings, &acr_only, &our_tone] {
            std::fs::write(p, b"x").unwrap();
        }
        std::fs::write(
            crate::xmp::get_xmp_path(&has_settings),
            "<?xpacket begin=\"\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n\
             <x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\n\
             \x20 <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n\
             \x20  <rdf:Description rdf:about=\"\"\n\
             \x20    xmlns:crs=\"http://ns.adobe.com/camera-raw-settings/1.0/\"\n\
             \x20    crs:HasSettings=\"True\" />\n\
             \x20 </rdf:RDF>\n\
             </x:xmpmeta>\n",
        )
        .unwrap();
        std::fs::write(acr_only.with_extension("acr"), b"ACR\0placeholder").unwrap();
        crate::xmp::update_xmp_tone(&our_tone, Some(0.5), None, None, None, None, None).unwrap();

        save_album_impl(
            &album_path.to_string_lossy(),
            &[
                item(&has_settings, 0, "none", ""),
                item(&acr_only, 0, "none", ""),
                item(&our_tone, 0, "none", ""),
            ],
        )
        .unwrap();
        let opened = open_album_impl(&album_path.to_string_lossy()).unwrap();
        let flags: Vec<bool> = opened.entries.iter().map(|e| e.retouched).collect();
        assert_eq!(
            flags,
            vec![true, true, false],
            "选片集入口的「已修」判据必须与扫描入口同口径（第三条是本应用自己的调色，不算）"
        );
    }

    /// issue #203：`.acr` 的检查范围必须覆盖**配对 JPG**，与扫描 / 刷新同口径。
    ///
    /// 分目录摆放（`RAW/` 与 `JPG/`）是常态，而 Adobe 把 `.acr` 写在图片旁边。
    /// 只在主路径上 stat，就会出现「同一组照片：扫描说有已修、选片集说没有」。
    ///
    /// 三条互相独立的输入，缺一条就漏一条分支：
    /// - `A`：没有可读 sidecar（走 `None` 分支），`.acr` 只在 JPG 旁 → true；
    /// - `B`：两侧都没有 → false（负对照，防「一律 true」）；
    /// - `C`：有可读 sidecar（走 `Some` 分支），`.acr` 只在 JPG 旁 → true。
    #[test]
    fn open_reports_retouched_from_acr_beside_paired_jpg() {
        let dir = scratch("retouchpair");
        let raw_dir = dir.join("raw");
        let jpg_dir = dir.join("jpg");
        std::fs::create_dir_all(&raw_dir).unwrap();
        std::fs::create_dir_all(&jpg_dir).unwrap();
        let album_path = dir.join("a.galleryalbum");
        let raw = raw_dir.join("A.ARW");
        let jpg = jpg_dir.join("A.JPG");
        let raw_plain = raw_dir.join("B.ARW");
        let jpg_plain = jpg_dir.join("B.JPG");
        let raw_with_xmp = raw_dir.join("C.ARW");
        let jpg_with_xmp = jpg_dir.join("C.JPG");
        for p in [
            &raw,
            &jpg,
            &raw_plain,
            &jpg_plain,
            &raw_with_xmp,
            &jpg_with_xmp,
        ] {
            std::fs::write(p, b"x").unwrap();
        }
        // `A` 的 `.acr` 只落在 JPG 旁；`B` 两侧都没有；`C` 有一份可读 sidecar
        // （会走 `Some` 分支），`.acr` 同样只在 JPG 旁。
        std::fs::write(jpg.with_extension("acr"), b"ACR\0placeholder").unwrap();
        std::fs::write(jpg_with_xmp.with_extension("acr"), b"ACR\0placeholder").unwrap();
        crate::xmp::write_xmp(&raw_with_xmp, 3, "none", None).unwrap();

        save_album_impl(
            &album_path.to_string_lossy(),
            &[
                pair(&raw, &jpg, 0),
                pair(&raw_plain, &jpg_plain, 0),
                pair(&raw_with_xmp, &jpg_with_xmp, 0),
            ],
        )
        .unwrap();
        let opened = open_album_impl(&album_path.to_string_lossy()).unwrap();
        assert_eq!(
            opened.entries[0].jpg_path.as_deref(),
            Some(jpg.to_string_lossy().as_ref()),
            "前提：配对 JPG 确实解析出来了"
        );
        let flags: Vec<bool> = opened.entries.iter().map(|e| e.retouched).collect();
        assert_eq!(
            flags,
            vec![true, false, true],
            "配对 JPG 旁的 .acr 也算已修（有/无 sidecar 两条分支都要算）；两侧都没有时仍为 false"
        );
    }

    /// issue #206：选片集入口的 `has_xmp` / `has_acr` 与扫描同口径 —— 配对 JPG
    /// 旁的同名 `.acr` 算 JPG 宿主旁车；主路径（RAW）旁有没有 `.acr` 不影响这条。
    #[test]
    fn open_reports_has_acr_beside_paired_jpg() {
        let dir = scratch("hasacr_pair");
        let raw_dir = dir.join("raw");
        let jpg_dir = dir.join("jpg");
        std::fs::create_dir_all(&raw_dir).unwrap();
        std::fs::create_dir_all(&jpg_dir).unwrap();
        let album_path = dir.join("a.galleryalbum");
        let raw = raw_dir.join("D.ARW");
        let jpg = jpg_dir.join("D.JPG");
        std::fs::write(&raw, b"x").unwrap();
        std::fs::write(&jpg, b"x").unwrap();
        std::fs::write(jpg.with_extension("acr"), b"ACR\0placeholder").unwrap();

        save_album_impl(&album_path.to_string_lossy(), &[pair(&raw, &jpg, 0)]).unwrap();
        let opened = open_album_impl(&album_path.to_string_lossy()).unwrap();
        assert!(
            opened.entries[0].has_xmp,
            "配对 JPG 旁的 .acr 要点亮 has_xmp"
        );
        assert!(
            opened.entries[0].has_acr,
            "配对 JPG 旁的 .acr 要点亮 has_acr"
        );
    }

    /// issue #206：RAW 自己旁误放的 `.acr` 不进 `has_xmp` / `has_acr`（防冒充）。
    #[test]
    fn open_raw_side_acr_not_has_xmp() {
        let dir = scratch("hasacr_raw");
        let album_path = dir.join("a.galleryalbum");
        let raw = dir.join("E.ARW");
        std::fs::write(&raw, b"x").unwrap();
        std::fs::write(raw.with_extension("acr"), b"ACR\0placeholder").unwrap();

        save_album_impl(&album_path.to_string_lossy(), &[item(&raw, 0, "none", "")]).unwrap();
        let opened = open_album_impl(&album_path.to_string_lossy()).unwrap();
        assert!(
            !opened.entries[0].has_xmp,
            "RAW 自己旁的 .acr 不得冒充 sidecar"
        );
        assert!(
            !opened.entries[0].has_acr,
            "RAW 不认 .acr，has_acr 必须为假"
        );
    }

    #[test]
    fn opening_a_foreign_file_reports_a_readable_error() {
        let dir = scratch("foreign");
        let p = dir.join("x.json");
        std::fs::write(&p, r#"{"application":"Other","version":1,"documents":[]}"#).unwrap();
        let err = open_album_impl(&p.to_string_lossy()).expect_err("必须拒绝");
        assert!(err.contains("不是本应用的选片集"), "实际: {err}");
    }

    #[test]
    fn empty_path_is_rejected() {
        assert!(save_album_impl("", &[]).is_err());
        assert!(open_album_impl("   ").is_err());
    }

    #[test]
    fn apply_disk_state_parallel_preserves_order_and_parity_across_dirs_and_sidecars() {
        let dir = scratch("par_hydrate");
        let dir_a_raw = dir.join("shoot_a").join("raw");
        let dir_a_jpg = dir.join("shoot_a").join("jpg");
        let dir_b_raw = dir.join("shoot_b").join("raw");
        let dir_b_jpg = dir.join("shoot_b").join("jpg");
        let dir_c = dir.join("shoot_c");
        for d in [&dir_a_raw, &dir_a_jpg, &dir_b_raw, &dir_b_jpg, &dir_c] {
            std::fs::create_dir_all(d).unwrap();
        }
        let album_path = dir.join("multi.galleryalbum");

        // 0: paired RAW+JPG with XMP rating=4, paired JPG .acr, and cullstore pick
        let a_raw = dir_a_raw.join("A001.ARW");
        let a_jpg = dir_a_jpg.join("A001.JPG");
        std::fs::write(&a_raw, b"raw").unwrap();
        std::fs::write(&a_jpg, b"jpg").unwrap();
        crate::xmp::write_xmp(&a_raw, 4, "none", None).unwrap();
        std::fs::write(a_jpg.with_extension("acr"), b"ACR\0").unwrap();
        crate::cullstore::upsert(&dir_a_raw, "A001", "pick").unwrap();

        // 1: RAW-only with RAW-side .acr (retouched=true, has_xmp=false, has_acr=false) + cullstore reject
        let b_raw = dir_b_raw.join("B002.ARW");
        std::fs::write(&b_raw, b"raw").unwrap();
        std::fs::write(b_raw.with_extension("acr"), b"ACR\0").unwrap();
        crate::cullstore::upsert(&dir_b_raw, "B002", "reject").unwrap();

        // 2: missing entry — must preserve album snapshot (rating=5, flag="pick", label="Red")
        let missing_raw = dir_b_raw.join("M003.ARW");
        std::fs::write(&missing_raw, b"temp").unwrap();

        // 3: JPG-only with primary .acr + cullstore pick
        let c_jpg = dir_c.join("C004.JPG");
        std::fs::write(&c_jpg, b"jpg").unwrap();
        std::fs::write(c_jpg.with_extension("acr"), b"ACR\0").unwrap();
        crate::cullstore::upsert(&dir_c, "C004", "pick").unwrap();

        // 4..15: additional entries across directories to exercise parallel rayon workers
        let mut inputs = vec![
            pair(&a_raw, &a_jpg, 1),
            item(&b_raw, 2, "none", ""),
            item(&missing_raw, 5, "pick", "Red"),
            item(&c_jpg, 0, "none", ""),
        ];
        for i in 0..12 {
            let p_raw = dir_b_raw.join(format!("X_{:02}.ARW", i));
            let p_jpg = dir_b_jpg.join(format!("X_{:02}.JPG", i));
            std::fs::write(&p_raw, b"raw").unwrap();
            std::fs::write(&p_jpg, b"jpg").unwrap();
            if i % 2 == 0 {
                crate::xmp::write_xmp(&p_raw, (i % 5) as u8, "none", None).unwrap();
            }
            inputs.push(pair(&p_raw, &p_jpg, 0));
        }

        save_album_impl(&album_path.to_string_lossy(), &inputs).unwrap();
        // Delete missing_raw after save so it becomes a missing entry with preserved snapshot
        std::fs::remove_file(&missing_raw).unwrap();

        let opened = open_album_impl(&album_path.to_string_lossy()).unwrap();
        assert_eq!(opened.entries.len(), inputs.len());
        assert_eq!(opened.missing, 1);

        // Verify order preserved
        assert!(opened.entries[0].path.ends_with("A001.ARW"));
        assert!(opened.entries[1].path.ends_with("B002.ARW"));
        assert!(opened.entries[2].path.ends_with("M003.ARW"));
        assert!(opened.entries[3].path.ends_with("C004.JPG"));
        for i in 0..12 {
            assert!(opened.entries[4 + i]
                .path
                .ends_with(&format!("X_{:02}.ARW", i)));
        }

        // 0: paired RAW+JPG with XMP + paired JPG .acr + cullstore pick
        let e0 = &opened.entries[0];
        assert!(e0.exists);
        assert_eq!(e0.rating, 4);
        assert_eq!(e0.flag, "pick");
        assert!(e0.has_xmp);
        assert!(e0.has_acr);
        assert!(e0.retouched);

        // 1: RAW-side .acr sets retouched only, NOT has_xmp / has_acr
        let e1 = &opened.entries[1];
        assert!(e1.exists);
        assert_eq!(e1.rating, 0);
        assert_eq!(e1.flag, "reject");
        assert!(!e1.has_xmp);
        assert!(!e1.has_acr);
        assert!(e1.retouched);

        // 2: missing entry preserves snapshot
        let e2 = &opened.entries[2];
        assert!(!e2.exists);
        assert_eq!(e2.rating, 5);
        assert_eq!(e2.flag, "pick");
        assert_eq!(e2.label, "Red");

        // 3: JPG-only with primary .acr
        let e3 = &opened.entries[3];
        assert!(e3.exists);
        assert_eq!(e3.flag, "pick");
        assert!(e3.has_xmp);
        assert!(e3.has_acr);
        assert!(e3.retouched);

        // 4..15: XMP ratings hydrated accurately in order
        for i in 0..12 {
            let expected_rating = if i % 2 == 0 { (i % 5) as u8 } else { 0 };
            assert_eq!(opened.entries[4 + i].rating, expected_rating);
            assert_eq!(opened.entries[4 + i].has_xmp, i % 2 == 0);
        }
    }

    /// 真实素材冒烟：**打开一整本选片集要多久**。
    ///
    /// 为什么值得留：打开路径要为每一条读 XMP、读 EXIF、stat 配对 JPG ——
    /// 这些在合成测试里全是零成本，只有真文件才量得出「2000 张的上限下会不会
    /// 卡住界面」。EXIF 是其中最贵的一项（要开文件、解析 TIFF IFD），
    /// 而它不能省：查询语法里的 `iso:` / `camera:` 全读它。
    #[test]
    #[ignore = "需要真实素材：设置 GALLERY_REAL_RAW_DIR 后加 --ignored 运行"]
    fn real_album_open_smoke() {
        // 两种素材都收：沙箱（`<root>/pairs`）与整本真实相册（只读）。
        let pairs = match (
            std::env::var("GALLERY_REAL_RAW_DIR"),
            std::env::var("GALLERY_REAL_ALBUM_DIR"),
        ) {
            (Ok(root), _) => std::path::PathBuf::from(root).join("pairs"),
            (Err(_), Ok(album)) => std::path::PathBuf::from(album),
            _ => {
                println!("[real_album_open] 未设置 GALLERY_REAL_RAW_DIR / GALLERY_REAL_ALBUM_DIR，跳过");
                return;
            }
        };
        assert!(pairs.is_dir(), "素材目录不存在: {}", pairs.display());

        // 用真实扫描结果造一本选片集（不自己拼路径：配对该由扫描器说了算）
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let scanned = crate::scanner::scan_folders(
            pairs.to_str().unwrap(),
            Some(pairs.to_str().unwrap()),
            "filename",
            &cancel,
            |_, _, _| {},
        )
        .expect("扫描应成功");
        assert!(scanned.total_count >= 5, "素材太少，量不出什么");

        let items: Vec<AlbumItemInput> = scanned
            .groups
            .iter()
            .map(|g| AlbumItemInput {
                path: g
                    .raw
                    .as_ref()
                    .map(|f| f.path.clone())
                    .or_else(|| g.jpg.as_ref().map(|f| f.path.clone()))
                    .expect("每组至少一个文件"),
                jpg_path: g.jpg.as_ref().map(|f| f.path.clone()),
                rating: g.rating,
                flag: g.flag.clone(),
                label: g.label.clone(),
            })
            .collect();

        let dir = scratch("real_open");
        let album_path = dir.join("real.galleryalbum");
        save_album_impl(&album_path.to_string_lossy(), &items).expect("保存应成功");

        let t0 = std::time::Instant::now();
        let opened = open_album_impl(&album_path.to_string_lossy()).expect("打开应成功");
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        let n = opened.entries.len().max(1);
        println!(
            "[real_album_open] {} 张 / {:.0} ms（{:.2} ms/张）/ 缺失 {}",
            opened.entries.len(),
            ms,
            ms / n as f64,
            opened.missing
        );

        assert_eq!(opened.missing, 0, "刚保存的选片集不该有缺失");
        for e in &opened.entries {
            assert!(e.exists);
            assert!(e.is_raw, "素材是 ARW，主路径必须判成 RAW");
        }
        // 出口标准：一本 156 张的选片集要能在「一次点击」的时间量级内打开。
        // 超过 1 秒就该考虑分片或后台加载。
        assert!(ms < 1000.0, "打开 156 张耗时 {ms:.0} ms，超过 1 秒");
    }
}

