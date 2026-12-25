//! lumen-cli 可执行文件定位。
//!
//! 候选路径优先级：设置里显式指定的路径 > 已校验运行期缓存 > 哈希匹配的随包 sidecar
//! （仅开发/测试态额外允许 cwd 与 PATH 回退）。
//! 全部是纯函数，环境目录由参数或 current_exe 注入，便于测试。

use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};

/// 返回候选路径中第一个真实存在的（顺序即优先级）。
pub fn first_existing(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates.iter().find(|p| p.exists()).cloned()
}

/// 构建 lumen-cli 候选路径列表（纯函数：环境目录由参数注入）。
///
/// 优先级：设置中的显式路径 → 用户目录安装 → 系统目录安装。
pub fn lumen_candidates(
    settings_path: &str,
    local_appdata: &Path,
    program_files: &Path,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if !settings_path.trim().is_empty() {
        candidates.push(PathBuf::from(settings_path));
    }
    candidates.push(
        local_appdata
            .join("Programs")
            .join("LUMEN RAW")
            .join("lumen-cli.exe"),
    );
    candidates.push(program_files.join("LUMEN RAW").join("lumen-cli.exe"));
    candidates
}

/// 在 PATH 中查找可执行文件（仅扫描绝对目录，跳过空段与相对路径，不调用 `where` 以免搜索 cwd）。
pub fn find_in_path(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    find_in_path_in(name, &path_var)
}

fn find_in_path_in(name: &str, path_var: &OsStr) -> Option<PathBuf> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut comps = Path::new(trimmed).components();
    if !matches!(
        (comps.next(), comps.next()),
        (Some(Component::Normal(_)), None)
    ) {
        return None;
    }

    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut names = vec![trimmed.to_string()];
    #[cfg(windows)]
    if Path::new(trimmed).extension().is_none() {
        let pathext =
            std::env::var("PATHEXT").unwrap_or_else(|_| ".EXE;.CMD;.BAT;.COM".to_string());
        for ext in pathext.split(';').map(str::trim).filter(|e| !e.is_empty()) {
            let ext_lower = ext.to_ascii_lowercase();
            let suffix = if ext_lower.starts_with('.') {
                ext_lower
            } else {
                format!(".{}", ext_lower)
            };
            names.push(format!("{}{}", trimmed, suffix));
        }
    }

    for dir in std::env::split_paths(path_var) {
        if dir.as_os_str().is_empty() || !dir.is_absolute() {
            continue;
        }
        for file in &names {
            let candidate = dir.join(file);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn exe_matches_spec(exe: &Path, spec: &super::engine::EngineSpec) -> bool {
    super::engine::sha256_file(exe)
        .map(|sha| sha.eq_ignore_ascii_case(&spec.exe_sha256))
        .unwrap_or(false)
}

/// 查找 lumen-cli：设置显式路径 → 已校验运行期缓存 → 哈希匹配的旧安装目录 → None
/// （开发/测试态额外允许回退到哈希匹配的 PATH 条目）。
///
/// issue #75 起引擎不再随安装包分发，首选位置变成运行期下载后的缓存目录；
/// 旧安装目录（`binaries/lumen-cli/`）保留，兼容 2.0.7 及更早装过带引擎的机器，
/// 但必须通过 `sidecar.lock.json` 的 exe SHA-256 校验，不匹配则交由运行期下载补齐。
pub fn find_lumen_cli(settings_path: &str) -> Option<PathBuf> {
    find_lumen_cli_in(settings_path, &super::engine::cache_root())
}

/// [`find_lumen_cli`] 的可注入版本：缓存根目录显式传入，便于单测。
pub fn find_lumen_cli_in(settings_path: &str, cache_root: &Path) -> Option<PathBuf> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    find_lumen_cli_with_spec_in(
        settings_path,
        cache_root,
        exe_dir.as_deref(),
        Path::new(""),
        super::engine::pinned_engine_spec(),
    )
}

fn find_lumen_cli_with_spec_in(
    settings_path: &str,
    cache_root: &Path,
    exe_dir: Option<&Path>,
    cwd: &Path,
    spec: &super::engine::EngineSpec,
) -> Option<PathBuf> {
    if !settings_path.trim().is_empty() {
        let explicit = PathBuf::from(settings_path);
        if explicit.exists() {
            return Some(explicit);
        }
    }
    if super::engine::cache_ready(cache_root, spec) {
        if let Some(found) = first_existing(&runtime_candidates(cache_root, &spec.version)) {
            return Some(found);
        }
    }
    if let Some(found) = find_bundled_lumen_cli_in(exe_dir, cwd) {
        if exe_matches_spec(&found, spec) {
            return Some(found);
        }
    }
    #[cfg(any(debug_assertions, test))]
    if let Some(found) = find_in_path("lumen-cli") {
        if exe_matches_spec(&found, spec) {
            return Some(found);
        }
    }
    None
}

/// 运行期缓存的候选路径（纯函数）。
///
/// 目录布局与 `lumen::engine_dir` 必须一致：`<cache_root>/lumen-cli-<version>/lumen-cli.exe`。
pub fn runtime_candidates(cache_root: &Path, version: &str) -> Vec<PathBuf> {
    vec![cache_root
        .join(format!("lumen-cli-{}", version))
        .join("lumen-cli.exe")]
}

/// 打包态候选路径（纯函数，顺序即优先级）。
///
/// Windows 的 Tauri v2 把 `bundle.resources` 原样落到**安装目录**（`resource_dir`
/// 与 exe 同目录），所以 `binaries/lumen-cli/**` 实际在
/// `<exe_dir>/binaries/lumen-cli/lumen-cli.exe`（`installer.nsi` 实证）。
/// `resources/` 两条是其它平台的资源目录布局与历史布局回退。
pub fn bundled_candidates(exe_dir: &Path) -> Vec<PathBuf> {
    vec![
        exe_dir
            .join("binaries")
            .join("lumen-cli")
            .join("lumen-cli.exe"),
        exe_dir
            .join("resources")
            .join("lumen-cli")
            .join("lumen-cli.exe"),
        exe_dir
            .join("resources")
            .join("binaries")
            .join("lumen-cli")
            .join("lumen-cli.exe"),
    ]
}

/// 探测随包分发的 sidecar（打包态候选；仅开发/测试态允许回退到 cwd 相对路径）。
#[cfg(test)]
pub(super) fn find_bundled_lumen_cli() -> Option<PathBuf> {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    find_bundled_lumen_cli_in(exe_dir.as_deref(), Path::new(""))
}

fn find_bundled_lumen_cli_in(exe_dir: Option<&Path>, cwd: &Path) -> Option<PathBuf> {
    if let Some(dir) = exe_dir {
        let packaged = bundled_candidates(dir);
        if let Some(found) = first_existing(&packaged) {
            return Some(found);
        }
    }
    #[cfg(any(debug_assertions, test))]
    {
        // 开发态：cargo test 时 cwd = src-tauri
        let dev = cwd.join("binaries").join("lumen-cli").join("lumen-cli.exe");
        if dev.is_file() {
            return Some(dev);
        }
    }
    #[cfg(not(any(debug_assertions, test)))]
    let _ = cwd;
    None
}

#[cfg(test)]
mod tests {
    use crate::lumen::test_support::tmp;
    use std::path::{Path, PathBuf};
    use super::*;
// ---- B1 ----
#[test]
fn first_existing_returns_first_match() {
    let a = tmp("missing_a.lnk");
    let b = tmp("exists_b.lnk");
    let c = tmp("exists_c.lnk");
    std::fs::write(&b, b"x").unwrap();
    std::fs::write(&c, b"x").unwrap();

    let got = first_existing(&[a, b.clone(), c]);
    assert_eq!(got, Some(b.clone()), "应返回首个存在的候选");
    let _ = std::fs::remove_file(&b);
}

#[test]
fn first_existing_none_when_missing() {
    let a = tmp("nope_a.lnk");
    let b = tmp("nope_b.lnk");
    assert_eq!(first_existing(&[a, b]), None);
}

// ---- B2 ----
#[test]
fn lumen_candidates_settings_path_first() {
    let explicit = r"C:\custom\lumen-cli.exe";
    let got = lumen_candidates(explicit, Path::new(r"T:\la"), Path::new(r"T:\pf"));
    assert_eq!(got.len(), 3);
    assert_eq!(got[0], PathBuf::from(explicit), "设置路径必须是第一个候选");
    assert_eq!(
        got[1],
        PathBuf::from(r"T:\la\Programs\LUMEN RAW\lumen-cli.exe")
    );
    assert_eq!(got[2], PathBuf::from(r"T:\pf\LUMEN RAW\lumen-cli.exe"));
}

#[test]
fn lumen_candidates_skips_empty_setting() {
    let got = lumen_candidates("  ", Path::new(r"T:\la"), Path::new(r"T:\pf"));
    assert_eq!(got.len(), 2, "空设置路径不应进候选列表");
    assert_eq!(
        got[0],
        PathBuf::from(r"T:\la\Programs\LUMEN RAW\lumen-cli.exe")
    );
}

// ---- B3 ----
#[test]
fn find_lumen_cli_prefers_existing_explicit_path() {
    // 确定性：显式设置指向真实文件 → 直接返回，不触达 PATH/资源探测
    let fixture = Path::new("tests/fixtures/lumen_fixture_ok.cmd")
        .canonicalize()
        .unwrap();
    assert_eq!(
        find_lumen_cli(&fixture.display().to_string()),
        Some(fixture)
    );
    // 显式路径不存在 → 继续往下找（不因坏设置直接放弃）
    let bogus = find_lumen_cli(r"C:\nope\lumen-cli-xyz.exe");
    assert_ne!(bogus, Some(PathBuf::from(r"C:\nope\lumen-cli-xyz.exe")));
}

#[test]
fn find_bundled_returns_none_without_sidecar() {
    // 本机未安装 sidecar 到 PATH 时应返回 None（不 panic）
    let _ = find_bundled_lumen_cli();
}

#[test]
fn where_lumen_cli_missing_returns_none() {
    assert_eq!(find_in_path("definitely-not-a-real-exe-xyz-987"), None);
}

#[test]
fn where_lumen_cli_parses_real_output() {
    let found = find_in_path("notepad.exe").expect("notepad.exe 应能通过 where 找到");
    assert!(found.exists(), "where 返回的路径应真实存在: {:?}", found);
}

/// issue #68：Windows 安装器把 resources 落到 `<exe_dir>/binaries/lumen-cli/`，
/// 这条必须排第一，否则安装版永远发现不了随包引擎。
#[test]
fn bundled_candidates_prefers_windows_installer_layout() {
    let dir = tmp("pkg_win");
    let exe = dir
        .join("binaries")
        .join("lumen-cli")
        .join("lumen-cli.exe");
    std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
    std::fs::write(&exe, b"x").unwrap();

    let candidates = bundled_candidates(&dir);
    assert_eq!(
        candidates.first(),
        Some(&exe),
        "安装器落点 binaries/lumen-cli 必须是第一候选"
    );
    assert_eq!(first_existing(&candidates), Some(exe));
    let _ = std::fs::remove_dir_all(&dir);
}

/// 没有安装器布局时回退到 `resources/` 布局。
#[test]
fn bundled_candidates_falls_back_to_resources_layout() {
    let dir = tmp("pkg_res");
    let exe = dir
        .join("resources")
        .join("lumen-cli")
        .join("lumen-cli.exe");
    std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
    std::fs::write(&exe, b"x").unwrap();

    let candidates = bundled_candidates(&dir);
    assert_eq!(
        first_existing(&candidates),
        Some(exe),
        "缺安装器布局时应回退 resources/lumen-cli"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// issue #75：运行期缓存优先于旧安装目录，且目录布局与 engine 模块一致。
#[test]
fn find_lumen_cli_prefers_runtime_cache() {
    let cache = tmp("cache_order");
    let spec = super::super::engine::pinned_engine_spec();
    let dir = cache.join(format!("lumen-cli-{}", spec.version));
    std::fs::create_dir_all(dir.join("_internal")).unwrap();
    let exe = dir.join("lumen-cli.exe");
    std::fs::write(&exe, b"x").unwrap();
    let mark = super::super::engine::VerifiedMark {
        version: spec.version.clone(),
        file_count: spec.file_count,
        total_bytes: spec.total_bytes,
        content_sha256: spec.content_sha256.clone(),
        verified_at: "unix:1".to_string(),
    };
    std::fs::write(
        dir.join(super::super::engine::VERIFIED_MARK),
        serde_json::to_string(&mark).unwrap(),
    )
    .unwrap();
    assert_eq!(
        find_lumen_cli_in("", &cache),
        Some(exe),
        "已校验的运行期缓存必须排在旧安装目录之前"
    );
    let _ = std::fs::remove_dir_all(&cache);
}

#[test]
fn find_lumen_cli_rejects_unverified_runtime_cache() {
    let cache = tmp("cache_unverified");
    let spec = super::super::engine::pinned_engine_spec();
    let dir = cache.join(format!("lumen-cli-{}", spec.version));
    std::fs::create_dir_all(&dir).unwrap();
    let exe = dir.join("lumen-cli.exe");
    std::fs::write(&exe, b"INERT_UNVERIFIED_CACHE_BINARY\n").unwrap();
    assert_ne!(
        find_lumen_cli_in("", &cache),
        Some(exe),
        "缺少 verified.json 的运行期缓存不得返回"
    );
    let _ = std::fs::remove_dir_all(&cache);
}

#[test]
fn find_lumen_cli_rejects_tampered_bundled_and_cwd_executables() {
    let root = tmp("tampered_sidecar");
    let empty_cache = root.join("empty_cache");
    let fake_exe_dir = root.join("app_dir");
    let untrusted_cwd = root.join("untrusted_cwd");
    let bundled_exe = fake_exe_dir
        .join("binaries")
        .join("lumen-cli")
        .join("lumen-cli.exe");
    let cwd_exe = untrusted_cwd
        .join("binaries")
        .join("lumen-cli")
        .join("lumen-cli.exe");
    std::fs::create_dir_all(&empty_cache).unwrap();
    std::fs::create_dir_all(bundled_exe.parent().unwrap()).unwrap();
    std::fs::create_dir_all(cwd_exe.parent().unwrap()).unwrap();
    std::fs::write(&bundled_exe, b"INERT_MARKER_TAMPERED_BUNDLED\n").unwrap();
    std::fs::write(&cwd_exe, b"INERT_MARKER_UNTRUSTED_CWD_BINARY\n").unwrap();

    let spec = super::super::engine::pinned_engine_spec();
    assert_eq!(
        find_lumen_cli_with_spec_in("", &empty_cache, Some(&fake_exe_dir), &untrusted_cwd, spec),
        None,
        "SHA-256 不匹配 sidecar.lock.json 的随包/工作目录可执行文件必须被拒绝"
    );
    assert_eq!(
        find_lumen_cli_with_spec_in("", &empty_cache, None, &untrusted_cwd, spec),
        None,
        "工作目录中未通过 SHA-256 校验的 binaries/lumen-cli/lumen-cli.exe 必须被拒绝"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn find_lumen_cli_accepts_bundled_executable_matching_spec_sha256() {
    let root = tmp("verified_bundled");
    let empty_cache = root.join("empty_cache");
    let fake_exe_dir = root.join("app_dir");
    let bundled_exe = fake_exe_dir
        .join("binaries")
        .join("lumen-cli")
        .join("lumen-cli.exe");
    std::fs::create_dir_all(&empty_cache).unwrap();
    std::fs::create_dir_all(bundled_exe.parent().unwrap()).unwrap();
    std::fs::write(&bundled_exe, b"TRUSTED_MATCHING_SIDECAR\n").unwrap();

    let mut spec = super::super::engine::pinned_engine_spec().clone();
    spec.exe_sha256 = super::super::engine::sha256_file(&bundled_exe).unwrap();

    assert_eq!(
        find_lumen_cli_with_spec_in("", &empty_cache, Some(&fake_exe_dir), &root, &spec),
        Some(bundled_exe),
        "SHA-256 与锁文件一致的随包可执行文件应放行"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn find_in_path_skips_relative_and_empty_segments() {
    let root = tmp("path_abs_only");
    let abs_dir = root.join("bin");
    std::fs::create_dir_all(&abs_dir).unwrap();
    let abs_exe = abs_dir.join("lumen-cli.exe");
    std::fs::write(&abs_exe, b"x").unwrap();

    let rel_only = std::env::join_paths([PathBuf::from(""), PathBuf::from(".")]).unwrap();
    assert_eq!(
        find_in_path_in("lumen-cli.exe", &rel_only),
        None,
        "空段与相对路径（如 `.`）必须被跳过"
    );

    let with_abs =
        std::env::join_paths([PathBuf::from(""), PathBuf::from("."), abs_dir.clone()]).unwrap();
    assert_eq!(
        find_in_path_in("lumen-cli.exe", &with_abs),
        Some(abs_exe),
        "绝对目录中的可执行文件应正常命中"
    );
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn runtime_candidates_point_at_versioned_dir() {
    assert_eq!(
        runtime_candidates(Path::new(r"T:\cache"), "1.6.0"),
        vec![PathBuf::from(r"T:\cache\lumen-cli-1.6.0\lumen-cli.exe")]
    );
}

}
