//! 仅供 `#[cfg(test)]` 使用的共享测试夹具。
//!
//! 随模块拆分，这些小helper 被多个子模块的测试共用（临时文件名必须跨模块
//! 唯一，否则并行测试互相删对方文件）。放在正式模块里会变成 prod 可见的死代码，
//! 因此单独成文件并整体 `#[cfg(test)]`。

use std::cell::Cell;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// 测试用临时文件名（进程内唯一，避开并行测试互相踩）。
pub fn tmp(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!("lumen_test_{}_{}", std::process::id(), name))
}

/// 相对 UNIX_EPOCH 后若干秒的时间戳（缓存键测试用）。
pub fn t_plus(secs: u64) -> SystemTime {
    UNIX_EPOCH + Duration::from_secs(secs)
}
/// 预览缓存输入的测试默认值。
pub fn ep_inputs(src_mtime: Option<SystemTime>) -> crate::lumen::cache::PreviewCacheInputs {
    crate::lumen::cache::PreviewCacheInputs {
        width: 1600,
        variant: crate::lumen::PreviewVariant::Edited,
        lumen_version: crate::lumen::PINNED_LUMEN_VERSION,
        src_mtime,
        project_mtime: None,
        recipe: None,
    }
}

// ---- issue #136：ensure_preview / ensure_detail 参数化 harness ----
//
// 四个行为（命中/成功/缺失/透传）与 tmp 命名无关，所以收敛到这里；
// 各域差异（tmp 后缀、args 检查、missing_msg）由调用方以参数传入，
// detail 的 `.jpg` 哨兵作为 `check_args` 参数保留，不在 harness 里写死。

use serde_json::Value;

use crate::lumen::LumenError;

type RenderBox = Box<dyn FnOnce(&Path, &Value) -> Result<(), LumenError>>;

/// 命中分支：`out` 已存在 → 不得调用 render，直接返回 `out`。
pub fn assert_cache_hit_skips_render(
    out: PathBuf,
    ensure: impl FnOnce(RenderBox) -> Result<PathBuf, LumenError>,
) {
    let called = Rc::new(Cell::new(false));
    let flag = Rc::clone(&called);
    let render: RenderBox = Box::new(move |_, _| {
        flag.set(true);
        Err(LumenError::Command("不应被调用".into()))
    });
    let got = ensure(render).expect("命中应直接 Ok");
    assert!(!called.get(), "缓存命中不得调用渲染边界");
    assert_eq!(got, out);
}

/// 成功分支：render 写 `expected_tmp` → `rename`，`tmp` 不残留。
/// `check_args` 负责域特化断言（如 preview 的 `size` / detail 的 `.jpg` 哨兵）。
pub fn assert_cache_success_renames(
    out: PathBuf,
    expected_tmp: PathBuf,
    check_args: impl FnOnce(&Value) + 'static,
    ensure: impl FnOnce(RenderBox) -> Result<PathBuf, LumenError>,
) {
    // 保证未命中：PID 复用 / 并行重跑可能留下上轮产物，否则命中短路会让
    // render 内的断言（尤其 detail `.jpg` 哨兵）根本不执行，变异假绿。
    let _ = std::fs::remove_file(&out);
    let _ = std::fs::remove_file(&expected_tmp);
    let expected_tmp_in_render = expected_tmp.clone();
    let render: RenderBox = Box::new(move |tmp: &Path, args: &Value| {
        assert_eq!(tmp, expected_tmp_in_render.as_path());
        check_args(args);
        std::fs::write(tmp, b"rendered").unwrap();
        Ok(())
    });
    let got = ensure(render).expect("渲染成功应 Ok");
    assert_eq!(got, out);
    assert!(out.is_file(), "最终产物应存在");
    assert!(!expected_tmp.exists(), "rename 后不得残留 tmp");
}

/// 缺失分支：render 返回 `Ok` 但不写文件 → `Protocol` 错误且带域特化文案。
/// 文案由参数传入（preview `未生成预览输出文件` / detail `未生成细节输出文件`），
/// 保证 `ensure_cached_render` 的 `missing_msg` 参数真的透传到错误里。
pub fn assert_cache_missing_output_is_protocol_error(
    expected_msg: &str,
    ensure: impl FnOnce(RenderBox) -> Result<PathBuf, LumenError>,
) {
    let render: RenderBox = Box::new(|_, _| Ok(()));
    let err = ensure(render).expect_err("输出缺失应 Err");
    assert!(matches!(err, LumenError::Protocol(_)), "实际: {:?}", err);
    assert!(
        err.to_string().contains(expected_msg),
        "错误文案应含 `{expected_msg}`，实际: {err:?}"
    );
}

/// 透传分支：render 返回 `Command` 错误 → 原样透传，最终路径不得存在。
pub fn assert_cache_propagates_error(
    out: PathBuf,
    ensure: impl FnOnce(RenderBox) -> Result<PathBuf, LumenError>,
) {
    let render: RenderBox = Box::new(|_, _| Err(LumenError::Command("lumen 炸了".into())));
    let err = ensure(render).expect_err("渲染错误应透传");
    assert!(matches!(err, LumenError::Command(_)));
    assert!(!out.exists(), "失败时最终路径不得存在");
}

/// 跨平台（Windows `.cmd` + PowerShell / Unix `sh` + Python3）假 `lumen-cli` 夹具配置。
pub struct MockLumenConfig {
    pub tools: Vec<String>,
    pub get_edits_payload: Value,
    pub get_edits_mcp_error: bool,
    pub crash_on_photo: Option<String>,
    pub export_delay_ms: u64,
}

impl Default for MockLumenConfig {
    fn default() -> Self {
        Self {
            tools: vec!["get_edits".to_string(), "export_photo".to_string()],
            get_edits_payload: serde_json::json!({
                "state": {
                    "adjustments": {
                        "exposure": 0.75,
                        "highlights": -15.0,
                        "shadows": 25.0,
                        "temperature": 10.0,
                        "tint": 2.0,
                        "contrast": 8.0
                    },
                    "masks": [
                        { "index": 0, "name": "sky", "kind": "sky" }
                    ]
                }
            }),
            get_edits_mcp_error: false,
            crash_on_photo: None,
            export_delay_ms: 0,
        }
    }
}

pub struct MockLumenFixture {
    pub dir: PathBuf,
    pub exe: PathBuf,
    pub spawns_log: PathBuf,
    pub calls_log: PathBuf,
    pub eof_log: PathBuf,
}

impl MockLumenFixture {
    pub fn spawns(&self) -> Vec<String> {
        std::fs::read_to_string(&self.spawns_log)
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    pub fn calls(&self) -> Vec<String> {
        std::fs::read_to_string(&self.calls_log)
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    pub fn eof_count(&self) -> usize {
        std::fs::read_to_string(&self.eof_log)
            .unwrap_or_default()
            .lines()
            .count()
    }
}

impl Drop for MockLumenFixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

pub fn create_mock_lumen_fixture(tag: &str, cfg: MockLumenConfig) -> MockLumenFixture {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = tmp(&format!("mock_{}_{}", tag, nanos));
    std::fs::create_dir_all(&dir).unwrap();
    let spawns_log = dir.join("spawns.log");
    let calls_log = dir.join("calls.log");
    let eof_log = dir.join("eof.log");
    let cfg_path = dir.join("config.json");
    let cfg_json = serde_json::json!({
        "version": crate::lumen::PINNED_LUMEN_VERSION,
        "tools": cfg.tools,
        "get_edits_payload": cfg.get_edits_payload,
        "get_edits_mcp_error": cfg.get_edits_mcp_error,
        "crash_on_photo": cfg.crash_on_photo,
        "export_delay_ms": cfg.export_delay_ms,
        "spawns_log": spawns_log.to_string_lossy(),
        "calls_log": calls_log.to_string_lossy(),
        "eof_log": eof_log.to_string_lossy(),
    });
    std::fs::write(&cfg_path, serde_json::to_string(&cfg_json).unwrap()).unwrap();

    #[cfg(windows)]
    let exe = {
        let ps1 = dir.join("mock_lumen.ps1");
        let ps_body = r#"param([Parameter(ValueFromRemainingArguments=$true)][string[]]$CliArgs)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$cfgPath = Join-Path $PSScriptRoot "config.json"
$cfg = Get-Content -Raw -Encoding UTF8 $cfgPath | ConvertFrom-Json

function Append-Line([string]$p, [string]$line) {
    for ($i = 0; $i -lt 50; $i++) {
        try {
            [System.IO.File]::AppendAllText($p, "$line`n")
            return
        } catch {
            Start-Sleep -Milliseconds 10
        }
    }
}

function Ensure-WriteJpeg([string]$outPath) {
    $parentDir = [System.IO.Path]::GetDirectoryName($outPath)
    if (-not [string]::IsNullOrEmpty($parentDir) -and -not (Test-Path -LiteralPath $parentDir)) {
        New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
    }
    [System.IO.File]::WriteAllBytes($outPath, [byte[]]@(0xFF, 0xD8, 0xFF, 0xD9))
}

function Extract-ExportOutputPath([string[]]$cliArgs) {
    if ($cliArgs.Length -ge 3) {
        try {
            $parsed = $cliArgs[2] | ConvertFrom-Json
            if ($parsed -and -not [string]::IsNullOrWhiteSpace([string]$parsed.output)) {
                return [System.IO.Path]::GetFullPath([string]$parsed.output)
            }
        } catch {}
    }

    $candidates = @()
    $rawCmd = [System.Environment]::CommandLine
    if (-not [string]::IsNullOrEmpty($rawCmd)) {
        $idx = $rawCmd.IndexOf("photo.export", [System.StringComparison]::OrdinalIgnoreCase)
        if ($idx -ge 0) {
            $tail = $rawCmd.Substring($idx + "photo.export".Length)
            $openIdx = $tail.IndexOf("{")
            $closeIdx = $tail.LastIndexOf("}")
            if ($openIdx -ge 0 -and $closeIdx -gt $openIdx) {
                $candidates += $tail.Substring($openIdx, $closeIdx - $openIdx + 1)
            }
        }
    }
    if ($cliArgs.Length -ge 3) {
        $candidates += ($cliArgs[2..($cliArgs.Length - 1)] -join " ")
    }

    foreach ($cand in $candidates) {
        $normalized = $cand.Replace('\"', '"')
        foreach ($attempt in @($cand, $normalized)) {
            try {
                $parsed = $attempt | ConvertFrom-Json
                if ($parsed -and -not [string]::IsNullOrWhiteSpace([string]$parsed.output)) {
                    return [System.IO.Path]::GetFullPath([string]$parsed.output)
                }
            } catch {}
        }
        $m = [System.Text.RegularExpressions.Regex]::Match($normalized, '["'']?output["'']?\s*:\s*["'']?([^"'',\}]+)["'']?')
        if ($m.Success) {
            $val = $m.Groups[1].Value.Trim().Replace('\\', '\')
            if (-not [string]::IsNullOrWhiteSpace($val)) {
                return [System.IO.Path]::GetFullPath($val)
            }
        }
    }
    return $null
}

if ($CliArgs.Length -ge 1 -and $CliArgs[0] -eq "mcp") {
    Append-Line $cfg.spawns_log "mcp"
    while ($true) {
        $line = [Console]::In.ReadLine()
        if ($null -eq $line) {
            Append-Line $cfg.eof_log "eof"
            exit 0
        }
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $req = $line | ConvertFrom-Json
        $id = $req.id
        $method = $req.method
        if ($method -eq "initialize") {
            $resp = @{ jsonrpc = "2.0"; id = $id; result = @{ serverInfo = @{ version = $cfg.version } } } | ConvertTo-Json -Compress -Depth 10
            [Console]::Out.WriteLine($resp)
            [Console]::Out.Flush()
        } elseif ($method -eq "tools/list") {
            $toolItems = @()
            foreach ($t in @($cfg.tools)) {
                if ($null -ne $t) {
                    $toolItems += (@{ name = [string]$t } | ConvertTo-Json -Compress)
                }
            }
            $toolsJson = "[" + ($toolItems -join ",") + "]"
            $idJson = $id | ConvertTo-Json -Compress
            $resp = '{"jsonrpc":"2.0","id":' + $idJson + ',"result":{"tools":' + $toolsJson + '}}'
            [Console]::Out.WriteLine($resp)
            [Console]::Out.Flush()
        } elseif ($method -eq "tools/call") {
            $toolName = $req.params.name
            $toolArgs = $req.params.arguments
            Append-Line $cfg.calls_log "mcp:$toolName"
            if ($toolName -eq "get_edits") {
                if ($cfg.get_edits_mcp_error) {
                    $resp = @{ jsonrpc = "2.0"; id = $id; result = @{ isError = $true; content = [object[]]@(@{ type = "text"; text = "mock get_edits error" }) } } | ConvertTo-Json -Compress -Depth 10
                } else {
                    $payloadText = $cfg.get_edits_payload | ConvertTo-Json -Compress -Depth 10
                    $resp = @{ jsonrpc = "2.0"; id = $id; result = @{ content = [object[]]@(@{ type = "text"; text = $payloadText }) } } | ConvertTo-Json -Compress -Depth 10
                }
                [Console]::Out.WriteLine($resp)
                [Console]::Out.Flush()
            } elseif ($toolName -eq "export_photo") {
                if ($cfg.export_delay_ms -gt 0) {
                    Start-Sleep -Milliseconds ([int]$cfg.export_delay_ms)
                }
                $srcPath = [string]$toolArgs.path
                if ($cfg.crash_on_photo -and $srcPath.Contains([string]$cfg.crash_on_photo)) {
                    exit 1
                }
                $outPath = [string]$toolArgs.output
                Ensure-WriteJpeg $outPath
                $payloadText = (@{ output = $outPath } | ConvertTo-Json -Compress)
                $resp = @{ jsonrpc = "2.0"; id = $id; result = @{ content = [object[]]@(@{ type = "text"; text = $payloadText }) } } | ConvertTo-Json -Compress -Depth 10
                [Console]::Out.WriteLine($resp)
                [Console]::Out.Flush()
            }
        }
    }
} elseif ($CliArgs.Length -ge 2 -and $CliArgs[0] -eq "run") {
    $cmdId = $CliArgs[1]
    Append-Line $cfg.spawns_log "cli:$cmdId"
    Append-Line $cfg.calls_log "cli:$cmdId"
    if ($cmdId -eq "edit.get") {
        $out = $cfg.get_edits_payload | ConvertTo-Json -Compress -Depth 10
        [Console]::Out.WriteLine($out)
        [Console]::Out.Flush()
        exit 0
    } elseif ($cmdId -eq "photo.export") {
        $outPath = Extract-ExportOutputPath $CliArgs
        if ([string]::IsNullOrWhiteSpace($outPath)) {
            [Console]::Error.WriteLine("mock_lumen: failed to extract output path from raw cmd: $([System.Environment]::CommandLine)")
            exit 1
        }
        Ensure-WriteJpeg $outPath
        $out = (@{ output = $outPath } | ConvertTo-Json -Compress)
        [Console]::Out.WriteLine($out)
        [Console]::Out.Flush()
        exit 0
    }
    exit 1
}
exit 1
"#;
        std::fs::write(&ps1, ps_body).unwrap();
        let cmd = dir.join("mock_lumen.cmd");
        let cmd_body = format!(
            "@echo off\r\npowershell -NoProfile -ExecutionPolicy Bypass -File \"{}\" %*\r\n",
            ps1.display()
        );
        std::fs::write(&cmd, cmd_body).unwrap();
        cmd
    };

    #[cfg(not(windows))]
    let exe = {
        use std::os::unix::fs::PermissionsExt;
        let py = dir.join("mock_lumen.py");
        let py_body = r#"import json, os, sys, time

cfg_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json")
with open(cfg_path, "r", encoding="utf-8") as f:
    cfg = json.load(f)

def append_line(path, line):
    with open(path, "a", encoding="utf-8") as f:
        f.write(line + "\n")

args = sys.argv[1:]
if len(args) >= 1 and args[0] == "mcp":
    append_line(cfg["spawns_log"], "mcp")
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        req = json.loads(line)
        rid = req.get("id")
        method = req.get("method")
        if method == "initialize":
            resp = {"jsonrpc": "2.0", "id": rid, "result": {"serverInfo": {"version": cfg["version"]}}}
            sys.stdout.write(json.dumps(resp, separators=(",", ":")) + "\n")
            sys.stdout.flush()
        elif method == "tools/list":
            resp = {"jsonrpc": "2.0", "id": rid, "result": {"tools": [{"name": t} for t in cfg["tools"]]}}
            sys.stdout.write(json.dumps(resp, separators=(",", ":")) + "\n")
            sys.stdout.flush()
        elif method == "tools/call":
            params = req.get("params", {})
            tool = params.get("name")
            targs = params.get("arguments", {})
            append_line(cfg["calls_log"], f"mcp:{tool}")
            if tool == "get_edits":
                if cfg.get("get_edits_mcp_error"):
                    resp = {"jsonrpc": "2.0", "id": rid, "result": {"isError": True, "content": [{"type": "text", "text": "mock get_edits error"}]}}
                else:
                    resp = {"jsonrpc": "2.0", "id": rid, "result": {"content": [{"type": "text", "text": json.dumps(cfg["get_edits_payload"], separators=(",", ":"))}]}}
                sys.stdout.write(json.dumps(resp, separators=(",", ":")) + "\n")
                sys.stdout.flush()
            elif tool == "export_photo":
                delay = cfg.get("export_delay_ms", 0)
                if delay > 0:
                    time.sleep(delay / 1000.0)
                crash = cfg.get("crash_on_photo")
                if crash and crash in str(targs.get("path", "")):
                    sys.exit(1)
                out_path = str(targs.get("output", ""))
                with open(out_path, "wb") as out_f:
                    out_f.write(b"\xff\xd8\xff\xd9")
                resp = {"jsonrpc": "2.0", "id": rid, "result": {"content": [{"type": "text", "text": json.dumps({"output": out_path}, separators=(",", ":"))}]}}
                sys.stdout.write(json.dumps(resp, separators=(",", ":")) + "\n")
                sys.stdout.flush()
    append_line(cfg["eof_log"], "eof")
    sys.exit(0)
elif len(args) >= 2 and args[0] == "run":
    cmd_id = args[1]
    append_line(cfg["spawns_log"], f"cli:{cmd_id}")
    append_line(cfg["calls_log"], f"cli:{cmd_id}")
    args_json = args[2] if len(args) >= 3 else "{}"
    if cmd_id == "edit.get":
        sys.stdout.write(json.dumps(cfg["get_edits_payload"], separators=(",", ":")) + "\n")
        sys.stdout.flush()
        sys.exit(0)
    elif cmd_id == "photo.export":
        parsed = json.loads(args_json)
        out_path = str(parsed.get("output", ""))
        with open(out_path, "wb") as out_f:
            out_f.write(b"\xff\xd8\xff\xd9")
        sys.stdout.write(json.dumps({"output": out_path}, separators=(",", ":")) + "\n")
        sys.stdout.flush()
        sys.exit(0)
    sys.exit(1)
sys.exit(1)
"#;
        std::fs::write(&py, py_body).unwrap();
        let sh = dir.join("mock_lumen.sh");
        let sh_body = format!("#!/bin/sh\nexec python3 \"{}\" \"$@\"\n", py.display());
        std::fs::write(&sh, sh_body).unwrap();
        let mut perms = std::fs::metadata(&sh).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&sh, perms).unwrap();
        sh
    };

    MockLumenFixture {
        dir,
        exe,
        spawns_log,
        calls_log,
        eof_log,
    }
}
