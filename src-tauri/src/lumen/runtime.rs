//! A 通道常驻运行时：spawn 一次、握手、复用；失败自动降级 B 通道。
//!
//! 线程安全：内部 Mutex；Tauri 命令在 spawn_blocking 内调用（阻塞读）。

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::Value;

use super::capabilities::{detect_ai_flavor, parse_capabilities, LumenCapabilities};
use super::cli::{run_cli, run_lumen};
use super::mcp::McpClient;
use super::status::{lumen_status_from, lumen_status_with_error, query_version, LumenStatus};
use super::tools::{mask_changes, project_masks, tool_to_command_id};
use super::tone::recipe_to_tone;
use super::transport::{ProcessTransport, EXPORT_TIMEOUT, MAX_RESTARTS};
use super::LumenError;

/// A 通道常驻运行时：spawn 一次、握手、复用；失败自动降级 B 通道。
///
/// 线程安全：内部 `Mutex`；Tauri 命令在 `spawn_blocking` 内调用（阻塞读）。
pub struct LumenRuntime {
    // Arc 包裹：命令层需要把运行时搬进 spawn_blocking 线程
    inner: std::sync::Arc<std::sync::Mutex<RuntimeInner>>,
}

#[derive(Default)]
struct RuntimeInner {
    // capabilities 见下方字段
    client: Option<McpClient<ProcessTransport>>,
    version: Option<String>,
    capabilities: Option<LumenCapabilities>,
    failures: u32,
    last_error: Option<String>,
}

impl Default for LumenRuntime {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(RuntimeInner::default())),
        }
    }
}


impl Clone for LumenRuntime {
    fn clone(&self) -> Self {
        Self {
            inner: std::sync::Arc::clone(&self.inner),
        }
    }
}

impl LumenRuntime {
    pub fn new() -> Self {
        Self::default()
    }

    /// 握手状态（零 IO；仅返回缓存）。
    pub fn status(&self, enabled: bool, exe_found: Option<PathBuf>) -> LumenStatus {
        if !enabled {
            return lumen_status_from(false, None, None);
        }
        let (version, last_error) = match self.inner.lock() {
            Ok(g) => (g.version.clone(), g.last_error.clone()),
            Err(_) => (None, None),
        };
        lumen_status_with_error(true, exe_found, version, last_error.as_deref())
    }

    /// 连续失败次数（测试/诊断用）。
    #[cfg(test)]
    pub(crate) fn failure_count(&self) -> u32 {
        self.inner.lock().map(|g| g.failures).unwrap_or(0)
    }

    /// 最近一次失败原因（供状态行展示；成功握手后清空）。
    pub fn last_failure(&self) -> Option<String> {
        self.inner.lock().ok().and_then(|g| g.last_error.clone())
    }

    /// 启动预热：拉起 sidecar 并完成 MCP 握手，让第一次真实操作不必等冷启动。
    ///
    /// 单例语义：整个「检查 → spawn → 握手」都在 `inner` 锁内完成，和
    /// `call_session_tool` / `render_via_mcp` 的按需拉起走同一把锁——因此无论
    /// 预热与用户操作如何并发，**都不可能同时存在两个 sidecar**。
    /// 调用方（`lib.rs` 的 `setup`）把它放在后台线程，首屏不等待；握手本身受
    /// 传输层 `READ_TIMEOUT` 约束，启动阶段只尝试一次，后续按需重连仍由
    /// `MAX_RESTARTS` 封顶。
    pub fn warm_up(&self, exe: &Path) -> Result<(), LumenError> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| LumenError::Io("运行时锁中毒".to_string()))?;
        if guard.client.is_some() {
            return Ok(());
        }
        if guard.failures >= MAX_RESTARTS {
            return Err(LumenError::Timeout);
        }

        let result = (|| {
            let transport = ProcessTransport::spawn(exe, &["mcp", "--headless"])?;
            let mut client = McpClient::new(transport);
            client.handshake()?;
            Ok::<_, LumenError>(client)
        })();

        match result {
            Ok(client) => {
                guard.version = client.server_version().map(str::to_string);
                guard.client = Some(client);
                guard.failures = 0;
                guard.last_error = None;
                Ok(())
            }
            Err(e) => {
                guard.failures = guard.failures.saturating_add(1);
                guard.last_error = Some(e.to_string());
                Err(e)
            }
        }
    }

    /// 显式关闭：丢客户端（Drop 关 stdin → 子进程退出）。
    pub fn shutdown(&self) {
        if let Ok(mut g) = self.inner.lock() {
            g.client = None;
            g.version = None;
            g.failures = 0;
            g.last_error = None;
        }
    }

    /// A 通道渲染预览；失败则**单次 B 通道兜底**（spec B1）。
    pub fn render_preview(&self, exe: &Path, args: &Value) -> Result<Value, LumenError> {
        match self.render_via_mcp(exe, args) {
            Ok(v) => {
                if let Ok(mut g) = self.inner.lock() {
                    g.failures = 0;
                    g.last_error = None;
                }
                Ok(v)
            }
            Err(e) => {
                if let Ok(mut g) = self.inner.lock() {
                    g.failures = g.failures.saturating_add(1);
                    g.last_error = Some(e.to_string());
                    g.client = None; // 坏连接丢弃，下次重连
                    g.version = None;
                }
                // 兜底：单发 B 通道（已被 E2E 验证）
                run_lumen(exe, "render.preview", args)
            }
        }
    }

    /// 应用 recipe（`edit.apply`，最终值语义）。
    ///
    /// **只能走 A 通道**：lumen 的编辑状态是**进程内 session**——headless 单发
    /// `run edit.apply` 会返回 `applied: [...]`，但下一个进程 `edit.get` 读回仍是 0
    /// （实测：不落盘、无 .lumen 工程文件）。所以必须与随后的 `render_preview` 落在
    /// **同一个 sidecar 进程**内。B 通道兜底在这里是假的成功，故不做兜底。
    pub fn apply_recipe(
        &self,
        exe: &Path,
        photo: &str,
        changes: &Value,
    ) -> Result<Value, LumenError> {
        let args = serde_json::json!({ "path": photo, "changes": changes });
        self.call_session_tool(exe, "apply_edits", &args)
    }

    /// 常驻 session 内的工具调用（编辑类命令的唯一可行通道）。
    ///
    /// lumen 的编辑状态是**进程内 session**：headless 单发 `run edit.apply` 会
    /// 返回 `applied: [...]`，但下一个进程 `edit.get` 读回仍是 0（实测不落盘）。
    /// 所以 apply + render 必须落在同一个 sidecar 进程内 —— 这里没有 B 通道兜底，
    /// 兜底会是假的成功。
    fn call_session_tool(&self, exe: &Path, tool: &str, args: &Value) -> Result<Value, LumenError> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| LumenError::Io("锁中毒".to_string()))?;
        if guard.failures >= MAX_RESTARTS {
            return Err(LumenError::Timeout);
        }
        if guard.client.is_none() {
            let transport = ProcessTransport::spawn(exe, &["mcp", "--headless"])?;
            let mut client = McpClient::new(transport);
            client.handshake()?;
            guard.version = client.server_version().map(str::to_string);
            guard.client = Some(client);
        }
        let client = guard.client.as_mut().expect("client 已建立");
        match client.call_tool(tool, args) {
            Ok(v) => {
                guard.failures = 0;
                Ok(v)
            }
            Err(e) => {
                guard.client = None;
                guard.version = None;
                guard.failures = guard.failures.saturating_add(1);
                Err(e)
            }
        }
    }

    /// 落盘工程（`project.save`，工具名 `save_project`）。
    ///
    /// **必须与 `apply_edits` 同进程**：编辑态是 session 态，不落盘。少了这一步，
    /// 调色在下次预览/重启后就消失了（`.lumen` 文件是跨进程唯一可读回的形式）。
    pub fn save_project(&self, exe: &Path, photo: &str) -> Result<String, LumenError> {
        let args = serde_json::json!({ "path": photo });
        let out = self.call_session_tool(exe, "save_project", &args)?;
        out.get("project")
            .and_then(Value::as_str)
            .map(str::to_string)
            .ok_or_else(|| {
                LumenError::Protocol("LUMEN RAW 未返回工程路径（project.save）".to_string())
            })
    }

    /// 读回落盘工程的完整状态（`.lumen` 存在快路径 → A 通道常驻 MCP `get_edits` → B 通道 `edit.get` 兜底）。
    ///
    /// - 同名 `.lumen` 工程不存在时零 MCP、零子进程，直接返回 `None`；
    /// - 存在时优先复用常驻 `McpClient` 调 `"get_edits"`，仅在常驻通道不可用或失败时降级单发 `run_lumen`。
    pub(crate) fn read_project_state(&self, exe: &Path, photo: &str) -> Option<Value> {
        if !Path::new(photo).with_extension("lumen").exists() {
            return None;
        }
        let args = serde_json::json!({ "path": photo, "full": true });
        match self.read_project_state_via_mcp(exe, &args) {
            Ok(v) => Some(v),
            Err(_) => run_lumen(exe, "edit.get", &args).ok(),
        }
    }

    fn read_project_state_via_mcp(&self, exe: &Path, args: &Value) -> Result<Value, LumenError> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| LumenError::Io("运行时锁中毒".to_string()))?;
        if guard.failures >= MAX_RESTARTS {
            return Err(LumenError::Timeout);
        }
        if guard.client.is_none() {
            let spawn_res = (|| {
                let transport = ProcessTransport::spawn(exe, &["mcp", "--headless"])?;
                let mut client = McpClient::new(transport);
                client.handshake()?;
                Ok::<_, LumenError>(client)
            })();
            match spawn_res {
                Ok(client) => {
                    guard.version = client.server_version().map(str::to_string);
                    guard.client = Some(client);
                }
                Err(e) => {
                    guard.failures = guard.failures.saturating_add(1);
                    guard.last_error = Some(e.to_string());
                    return Err(e);
                }
            }
        }
        let client = guard.client.as_mut().expect("client 已建立");
        match client.call_tool("get_edits", args) {
            Ok(v) => {
                guard.failures = 0;
                guard.last_error = None;
                Ok(v)
            }
            Err(e) => {
                guard.client = None;
                guard.version = None;
                guard.failures = guard.failures.saturating_add(1);
                guard.last_error = Some(e.to_string());
                Err(e)
            }
        }
    }

    /// 读回落盘工程的调色（任意进程可读，因为 .lumen 落盘了）。
    /// 读不到返回 None —— 没有工程不是错误。
    pub fn read_project_tone(
        &self,
        exe: &Path,
        photo: &str,
    ) -> Option<crate::models::ToneAdjustments> {
        let out = self.read_project_state(exe, photo)?;
        Some(recipe_to_tone(out.get("state").unwrap_or(&Value::Null)))
    }

    /// 两份真值是否一致（统一管线的分歧检测）。
    pub fn tone_diverges(
        xmp: &crate::models::ToneAdjustments,
        lumen: &crate::models::ToneAdjustments,
    ) -> bool {
        const EPS: f32 = 0.005;
        let d = |a: f32, b: f32| (a - b).abs() > EPS;
        d(xmp.exposure, lumen.exposure)
            || d(xmp.highlights, lumen.highlights)
            || d(xmp.shadows, lumen.shadows)
            || d(xmp.temperature, lumen.temperature)
            || d(xmp.tint, lumen.tint)
            || d(xmp.contrast, lumen.contrast)
    }

    /// 应用 AI 蒙版（`edit.apply` 的 `masks` 段）+ 落盘工程。
    ///
    /// 需要 GPU flavor（模型 + onnxruntime，见 `detect_ai_flavor`）。蒙版检测
    /// 实测约 4s（DirectML 上单次前向反而比 CPU 慢：dispatch 开销占主导）。
    pub fn apply_mask(
        &self,
        exe: &Path,
        photo: &str,
        region: &str,
        adjustments: &crate::models::MaskAdjustments,
    ) -> Result<Value, LumenError> {
        if !detect_ai_flavor(exe) {
            return Err(LumenError::Command(
                "当前 LUMEN RAW 为 CPU 版，不含 AI 蒙版模型（需 GPU 版）".to_string(),
            ));
        }
        let changes = mask_changes(region, adjustments)?;
        let applied = self.apply_recipe(exe, photo, &changes)?;
        // 落盘：不 save_project 蒙版下次就没了
        self.save_project(exe, photo)?;
        Ok(applied)
    }

    /// 读回落盘工程里的蒙版列表（跨进程可读）。
    pub fn list_masks(&self, exe: &Path, photo: &str) -> Vec<Value> {
        self.read_project_state(exe, photo)
            .map(|v| project_masks(v.get("state").unwrap_or(&Value::Null)))
            .unwrap_or_default()
    }

    /// A 通道是否活着（调色等 session 态操作的前提）。
    #[cfg(test)]
    pub(crate) fn has_live_client(&self) -> bool {
        self.inner
            .lock()
            .map(|g| g.client.is_some())
            .unwrap_or(false)
    }

    /// 推送评级到 LUMEN RAW（Step 8）：A 通道工具优先，B 通道兜底。
    ///
    /// 调 `rate_photos` / `flag_photos`（MCP 工具名），失败降级 `run_lumen`。
    pub fn push_rating(
        &self,
        exe: &Path,
        photo: &Path,
        rating: u8,
        flag: &str,
    ) -> Result<(), LumenError> {
        let path_arg = serde_json::json!({ "paths": [photo.to_string_lossy()] });
        // flag 语义映射：reject → 明确的 reject（lumen 与 Lightroom 同款 -1）
        if let Err(e) = self.call_rating_tool(
            exe,
            "rate_photos",
            &serde_json::json!({ "rating": rating as i64, "paths": path_arg["paths"].clone() }),
        ) {
            return self.push_flag(exe, photo, flag).map_err(|_| e);
        }
        if flag != "none" && !flag.is_empty() {
            self.push_flag(exe, photo, flag)?;
        }
        Ok(())
    }

    fn push_flag(&self, exe: &Path, photo: &Path, flag: &str) -> Result<(), LumenError> {
        let args = serde_json::json!({
            "flag": flag,
            "paths": [photo.to_string_lossy()],
        });
        self.call_rating_tool(exe, "flag_photos", &args)
    }

    /// 评级工具调用：A 通道（有客户端时）→ B 通道兜底。
    fn call_rating_tool(&self, exe: &Path, tool: &str, args: &Value) -> Result<(), LumenError> {
        let via_mcp = {
            let mut guard = self
                .inner
                .lock()
                .map_err(|_| LumenError::Io("锁中毒".into()))?;
            if guard.client.is_some() {
                match guard.client.as_mut().unwrap().call_tool(tool, args) {
                    Ok(_) => Ok(()),
                    Err(e) => {
                        guard.client = None;
                        guard.version = None;
                        guard.failures = guard.failures.saturating_add(1);
                        Err(e)
                    }
                }
            } else {
                Err(LumenError::Timeout)
            }
        };
        match via_mcp {
            Ok(()) => Ok(()),
            Err(_) => {
                // B 通道兜底：`run` 收的是**命令 id**（不是 MCP 工具名）。
                let command_id = tool_to_command_id(tool);
                run_lumen(exe, command_id, args).map(|_| ())
            }
        }
    }

    /// 拉取 lumen 侧的评级（catalog 真值）：返回 path → (rating, flag)。
    /// 拉取 lumen 侧（catalog 真值）评级。
    ///
    /// `folder` 是**照片所在目录**；lumen 的查询语言按文件名过滤，
    /// 故取目录下唯一的文件名做 `name:` 查询（宿主一次同步一个目录）。
    pub fn pull_ratings(
        &self,
        exe: &Path,
        folder: &Path,
    ) -> Result<Vec<(String, u8, String)>, LumenError> {
        // lumen 的 `name:` 按**文件名**过滤（不是目录名）。宿主与 lumen 共享同一批
        // 文件，故逐个文件名查询后合并；目录为空则直接返回。
        let mut names: Vec<String> = Vec::new();
        if let Ok(entries) = std::fs::read_dir(folder) {
            for e in entries.flatten() {
                let p = e.path();
                if p.is_file() {
                    if let Some(name) = p.file_name().map(|s| s.to_string_lossy().to_string()) {
                        names.push(name);
                    }
                }
            }
        }
        if names.is_empty() {
            return Ok(Vec::new());
        }

        let mut merged: Vec<(String, u8, String)> = Vec::new();
        for name in names {
            let query = format!("name:{}", name);
            let out = match run_cli(exe, &["list", &query]) {
                Ok(v) => v,
                Err(_) => continue, // 单个文件查不到不算失败
            };
            if let Some(photos) = out.get("photos").and_then(Value::as_array) {
                for p in photos {
                    if let Some(path) = p.get("path").and_then(Value::as_str) {
                        merged.push((
                            path.to_string(),
                            p.get("rating").and_then(Value::as_u64).unwrap_or(0) as u8,
                            p.get("flag")
                                .and_then(Value::as_str)
                                .unwrap_or("none")
                                .to_string(),
                        ));
                    }
                }
            }
        }
        Ok(merged)
    }

    fn render_via_mcp(&self, exe: &Path, args: &Value) -> Result<Value, LumenError> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| LumenError::Io("运行时锁中毒".to_string()))?;
        // 达到重连上限 → 直接走兜底（防无限重启风暴）
        if guard.failures >= MAX_RESTARTS {
            return Err(LumenError::Timeout);
        }
        if guard.client.is_none() {
            // 首次：拉起 + 握手（版本钉死在 handshake 内）
            let transport = ProcessTransport::spawn(exe, &["mcp", "--headless"])?;
            let mut client = McpClient::new(transport);
            client.handshake()?;
            guard.version = client.server_version().map(str::to_string);
            guard.client = Some(client);
        }
        let client = guard.client.as_mut().expect("client 已建立");
        client.call_tool("render_preview", args)
    }
    /// 探测 sidecar 能力（`commands.list` + `edit.presets`），结果缓存在运行��内。
    pub fn capabilities(&self, exe: &Path) -> Result<LumenCapabilities, LumenError> {
        if let Some(caps) = self.inner.lock().ok().and_then(|g| g.capabilities.clone()) {
            return Ok(caps);
        }
        let version = query_version(exe).unwrap_or_default();
        let listing = run_lumen(exe, "commands.list", &serde_json::json!({}))?;
        let mut caps = parse_capabilities(&listing, &version, detect_ai_flavor(exe));
        // 预设清单失败不算能力缺失（老版本可能没有该命令）
        if caps.commands.iter().any(|c| c == "edit.presets") {
            if let Ok(p) = run_lumen(exe, "edit.presets", &serde_json::json!({})) {
                caps.presets = p
                    .get("presets")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.get("name").and_then(Value::as_str))
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
            }
        }
        if let Ok(mut g) = self.inner.lock() {
            g.capabilities = Some(caps.clone());
        }
        Ok(caps)
    }

    /// 应用内置预设（`edit.preset`，**必须走 A 通道**：编辑态是进程内 session）。
    pub fn apply_preset(
        &self,
        exe: &Path,
        photo: &str,
        name: &str,
        amount: u8,
    ) -> Result<Value, LumenError> {
        let args = serde_json::json!({
            "path": photo,
            "name": name,
            // schema: 0..100（不是 0..1，也不是 strength）
            "amount": (amount.min(100)) as i64,
        });
        // 必须走 apply_preset 工具：**不能**复用 apply_recipe —— 后者会把载荷
        // 包进 {"changes": ...}，而 edit.preset 的参数是 {path, name, amount}。
        // 包错了会静默变成 no-op（预设"应用成功"但什么都没变）。
        let applied = self.call_session_tool(exe, "apply_preset", &args)?;
        // 落盘：预设只改常驻 session 的**进程内**编辑态；不 save_project 的话
        // 随后 get_tone_state_cmd（跨进程 edit.get 读 .lumen 工程）读回仍是旧值
        // —— 滑杆不动、重启即丢（2026-10-15 e2e 实测：断言A1=false、
        // 无 .lumen 落盘）。与 apply_mask 同款两步式，缺一不可。
        self.save_project(exe, photo)?;
        Ok(applied)
    }
}

// ---- 成片导出（B 通道单发）----
//
// 刻意**不用**常驻 session 的 `export_photo` 工具：
//  1. `photo.export` 传 `path` 会自动 open，不要求照片先 add 进图库；
//  2. 单发进程不占常驻 MCP 的 `Mutex`，也不会撞上 120s 读超时
//     （一张 4 亿像素的 TIFF 完全可能超过它）；
//  3. 某张渲染卡死只拖慢这一张，不会毒化整批的失败计数。

/// 构造 `photo.export` 的调用参数。
///
/// 抽成纯函数是为了让参数形状能被单测直接锁死（R8），不必 spawn 真进程：
///  - `quality` 夹到 50–100（schema 硬约束，越界会被直接拒）；
///  - `long_edge` 为 `None` 时**必须省略键** —— 发 `null` 会被 schema 拒绝
///    （lumen 侧用「键是否存在」判断是否缩放，而不是判 null）；
///  - `overwrite` 恒为 `false`：目标同名文件在调用前就已被 skipped 拦下，
///    这里再声明一次是让渲染器本身也成为一道保险。
pub(crate) fn build_export_args(
    photo: &str,
    output: &str,
    quality: u8,
    long_edge: Option<u32>,
) -> Value {
    let mut args = serde_json::json!({
        "path": photo,
        "output": output,
        "quality": quality.clamp(50, 100) as i64,
        "overwrite": false,
    });
    if let Some(le) = long_edge {
        // schema: 16..=20000
        args["long_edge"] = serde_json::json!(le.clamp(16, 20_000) as i64);
    }
    args
}

/// 单个导出工作线程的局部重启上限：超出后该线程直接退回 B 通道单发，
/// 既防止死循环重启，也不污染全局 `LumenRuntime.failures`。
const EXPORT_WORKER_MAX_RESPAWNS: u32 = 3;

/// 批次级常驻 MCP 导出会话（每条导出工作线程独享一个实例）。
///
/// 与全局 `LumenRuntime` 完全隔离：
/// - 独立进程与独立生命周期：随工作线程退出 `Drop` 关闭 stdin → 子进程干净退出；
/// - 使用 600s `EXPORT_TIMEOUT`，不撞交互会话的 120s 读超时；
/// - 故障只影响当前线程当前照片，绝不修改 `AppState.lumen` 的失败计数；
/// - 若握手后 `tools/list` 不含 `export_photo` 或局部重启达到上限，自动降级单发 `run_lumen(photo.export)`。
pub(crate) struct ExportWorkerSession {
    exe: PathBuf,
    client: Option<McpClient<ProcessTransport>>,
    mcp_supported: bool,
    respawns: u32,
}

impl ExportWorkerSession {
    pub(crate) fn new(exe: PathBuf) -> Self {
        Self {
            exe,
            client: None,
            mcp_supported: true,
            respawns: 0,
        }
    }

    pub(crate) fn export_photo(
        &mut self,
        photo: &str,
        output: &str,
        quality: u8,
        long_edge: Option<u32>,
    ) -> Result<String, LumenError> {
        let args = build_export_args(photo, output, quality, long_edge);
        if !self.mcp_supported || self.respawns >= EXPORT_WORKER_MAX_RESPAWNS {
            return export_photo_cli(&self.exe, &args);
        }

        if self.client.is_none() {
            let init_res = (|| {
                let transport = ProcessTransport::spawn(&self.exe, &["mcp", "--headless"])?;
                let mut client = McpClient::new(transport);
                client.handshake()?;
                Ok::<_, LumenError>(client)
            })();
            match init_res {
                Ok(client) => {
                    if !client.has_tool("export_photo") {
                        self.mcp_supported = false;
                        drop(client);
                        return export_photo_cli(&self.exe, &args);
                    }
                    self.client = Some(client);
                }
                Err(LumenError::NotInstalled) => return Err(LumenError::NotInstalled),
                Err(_) => {
                    self.respawns = self.respawns.saturating_add(1);
                    return export_photo_cli(&self.exe, &args);
                }
            }
        }

        let client = self.client.as_mut().expect("export worker client 已建立");
        match client.call_tool_with_timeout("export_photo", &args, EXPORT_TIMEOUT) {
            Ok(out) => parse_export_output(&out),
            Err(LumenError::Command(msg)) => {
                // 单张照片的业务错误（如文件损坏）：worker 进程本身仍健康，继续复用。
                Err(LumenError::Command(msg))
            }
            Err(e) => {
                // 传输/进程崩溃/超时：丢弃当前坏连接并计局部重启，下张照片自动拉起干净会话。
                self.client = None;
                self.respawns = self.respawns.saturating_add(1);
                Err(e)
            }
        }
    }
}

fn parse_export_output(out: &Value) -> Result<String, LumenError> {
    out.get("output")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| LumenError::Protocol("photo.export 未返回 output".to_string()))
}

fn export_photo_cli(exe: &Path, args: &Value) -> Result<String, LumenError> {
    let out = run_lumen(exe, "photo.export", args)?;
    parse_export_output(&out)
}

/// 用 B 通道单发渲染一张成片（`photo.export`）。
///
/// 返回渲染器报告的 `output` 路径。调用方**不能**据此认为文件已落盘 ——
/// 必须再 `is_file()` 校验一次（渲染器返回 Ok 却没写盘是真实存在的情况）。
#[allow(dead_code)]
pub(crate) fn export_photo(
    exe: &Path,
    photo: &str,
    output: &str,
    quality: u8,
    long_edge: Option<u32>,
) -> Result<String, LumenError> {
    let args = build_export_args(photo, output, quality, long_edge);
    export_photo_cli(exe, &args)
}

#[cfg(test)]
mod export_args_tests {
    use super::*;

    /// R8：`long_edge=None` 必须**省略键**，而不是发 `null`。
    #[test]
    fn omits_long_edge_when_none() {
        let args = build_export_args("D:/a.CR2", "D:/out/a.jpg", 92, None);
        assert!(
            args.get("long_edge").is_none(),
            "long_edge=None 必须省略键；发 null 会被 lumen schema 拒绝"
        );
        assert_eq!(args["path"], "D:/a.CR2");
        assert_eq!(args["output"], "D:/out/a.jpg");
        assert_eq!(args["quality"], 92);
        assert_eq!(args["overwrite"], false);
    }

    /// R8：quality 夹到 50–100，long_edge 夹到 16–20000。
    #[test]
    fn clamps_quality_and_long_edge() {
        let high = build_export_args("x", "y", 200, Some(1));
        assert_eq!(high["quality"], 100);
        assert_eq!(high["long_edge"], 16);

        let low = build_export_args("x", "y", 10, Some(999_999));
        assert_eq!(low["quality"], 50);
        assert_eq!(low["long_edge"], 20_000);

        // 合法值原样透传，不被无谓改写
        let ok = build_export_args("x", "y", 92, Some(2560));
        assert_eq!(ok["quality"], 92);
        assert_eq!(ok["long_edge"], 2560);
    }
}

#[cfg(test)]
mod autostart_tests {
    use super::*;
    use crate::lumen::test_support::tmp;

    /// 生成一个「读一行、回一行」的 MCP 握手夹具，并把每次 spawn 记到计数文件。
    fn handshake_fixture(tag: &str) -> (PathBuf, PathBuf) {
        let dir = tmp(&format!("warmup_{}", tag));
        std::fs::create_dir_all(&dir).unwrap();
        let count = dir.join("spawns.txt");
        let script = dir.join("mcp_ok.cmd");
        // set /p 逐行消费主机请求，避免「批处理跑太快、stdin 已关」的竞态。
        let body = format!(
            "@echo off\r\n\
             echo x>>\"{}\"\r\n\
             set /p dummy=\r\n\
             echo {{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{{\"serverInfo\":{{\"version\":\"{}\"}}}}}}\r\n\
             set /p dummy=\r\n\
             echo {{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{{\"tools\":[]}}}}\r\n",
            count.display(),
            crate::lumen::PINNED_LUMEN_VERSION
        );
        std::fs::write(&script, body).unwrap();
        (script, count)
    }

    /// issue #68：重复预热必须复用同一个 client，不能拉起第二个进程。
    #[test]
    fn warm_up_spawns_at_most_once() {
        let (script, count) = handshake_fixture("once");
        let rt = LumenRuntime::new();

        rt.warm_up(&script).expect("首次预热应握手成功");
        assert!(rt.has_live_client(), "预热成功后应持有常驻 client");
        rt.warm_up(&script).expect("重复预热应直接复用");

        let spawns = std::fs::read_to_string(&count).unwrap_or_default();
        assert_eq!(
            spawns.lines().count(),
            1,
            "重复 warm_up 不应拉起第二个 sidecar"
        );

        rt.shutdown();
        let _ = std::fs::remove_dir_all(script.parent().unwrap());
    }

    /// issue #68：二进制缺失时错误文案必须说清「缺什么 + 下一步」。
    #[test]
    fn warm_up_missing_binary_reports_actionable_text() {
        let rt = LumenRuntime::new();
        let bogus = tmp("warmup_missing").join("lumen-cli-xyz.exe");

        let err = rt.warm_up(&bogus).expect_err("不存在的二进制必须失败");
        let text = err.to_string();
        assert!(
            text.contains("未检测到 LUMEN RAW 引擎"),
            "文案要说明缺什么，实际: {}",
            text
        );
        assert!(
            text.contains("设置中指定"),
            "文案要给出下一步，实际: {}",
            text
        );
        assert!(!rt.has_live_client());
        assert_eq!(rt.failure_count(), 1, "失败必须计入重试上限");
    }

    #[test]
    fn read_project_state_skips_spawn_when_lumen_file_missing() {
        use crate::lumen::test_support::{create_mock_lumen_fixture, MockLumenConfig};

        let fixture = create_mock_lumen_fixture("read_state_miss", MockLumenConfig::default());
        let photo = fixture.dir.join("IMG_0001.CR3");
        std::fs::write(&photo, b"raw").unwrap();

        let rt = LumenRuntime::new();
        assert!(rt
            .read_project_state(&fixture.exe, &photo.to_string_lossy())
            .is_none());
        assert!(rt
            .read_project_tone(&fixture.exe, &photo.to_string_lossy())
            .is_none());
        assert!(rt
            .list_masks(&fixture.exe, &photo.to_string_lossy())
            .is_empty());
        assert!(
            fixture.spawns().is_empty(),
            "无 .lumen 文件时不得 spawn 任何子进程，实际: {:?}",
            fixture.spawns()
        );
    }

    #[test]
    fn read_project_state_reuses_warm_mcp_get_edits() {
        use crate::lumen::test_support::{create_mock_lumen_fixture, MockLumenConfig};

        let fixture = create_mock_lumen_fixture("read_state_warm", MockLumenConfig::default());
        let photo = fixture.dir.join("IMG_0002.CR3");
        std::fs::write(&photo, b"raw").unwrap();
        std::fs::write(photo.with_extension("lumen"), b"{}").unwrap();

        let rt = LumenRuntime::new();
        let photo_str = photo.to_string_lossy().to_string();
        let tone = rt
            .read_project_tone(&fixture.exe, &photo_str)
            .expect("有 .lumen 文件时应通过常驻 MCP 读回调色");
        assert_eq!(tone.exposure, 0.75);

        let masks = rt.list_masks(&fixture.exe, &photo_str);
        assert_eq!(masks.len(), 1);
        assert_eq!(masks[0]["name"], "sky");

        assert_eq!(
            fixture.spawns(),
            vec!["mcp".to_string()],
            "多次读取应复用同一常驻 MCP 进程且不走冷 CLI"
        );
        assert_eq!(
            fixture.calls(),
            vec!["mcp:get_edits".to_string(), "mcp:get_edits".to_string()]
        );

        rt.shutdown();
    }

    #[test]
    fn read_project_state_falls_back_to_cli_on_mcp_error() {
        use crate::lumen::test_support::{create_mock_lumen_fixture, MockLumenConfig};

        let cfg = MockLumenConfig {
            get_edits_mcp_error: true,
            ..Default::default()
        };
        let fixture = create_mock_lumen_fixture("read_state_fallback", cfg);
        let photo = fixture.dir.join("IMG_0003.CR3");
        std::fs::write(&photo, b"raw").unwrap();
        std::fs::write(photo.with_extension("lumen"), b"{}").unwrap();

        let rt = LumenRuntime::new();
        let tone = rt
            .read_project_tone(&fixture.exe, &photo.to_string_lossy())
            .expect("常驻 MCP 报错时应自动降级 edit.get");
        assert_eq!(tone.exposure, 0.75);
        assert_eq!(
            fixture.calls(),
            vec!["mcp:get_edits".to_string(), "cli:edit.get".to_string()]
        );
        assert_eq!(rt.failure_count(), 1);

        rt.shutdown();
    }

    #[test]
    fn export_worker_session_falls_back_to_cli_when_export_photo_tool_absent() {
        use crate::lumen::test_support::{create_mock_lumen_fixture, MockLumenConfig};

        let cfg = MockLumenConfig {
            tools: vec!["get_edits".to_string()],
            ..Default::default()
        };
        let fixture = create_mock_lumen_fixture("export_fallback", cfg);
        let src = fixture.dir.join("IMG_0001.CR3");
        let out1 = fixture.dir.join("out1.jpg");
        let out2 = fixture.dir.join("out2.jpg");
        std::fs::write(&src, b"raw").unwrap();

        let mut session = ExportWorkerSession::new(fixture.exe.clone());
        session
            .export_photo(&src.to_string_lossy(), &out1.to_string_lossy(), 92, None)
            .expect("缺少 export_photo 工具时应降级 CLI");
        session
            .export_photo(&src.to_string_lossy(), &out2.to_string_lossy(), 92, None)
            .expect("后续照片应直接走 CLI，不再重复握手");

        assert!(out1.is_file());
        assert!(out2.is_file());
        assert_eq!(
            fixture.spawns(),
            vec![
                "mcp".to_string(),
                "cli:photo.export".to_string(),
                "cli:photo.export".to_string()
            ]
        );
    }
}
