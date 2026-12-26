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
use super::transport::{ProcessCloseHandle, ProcessTransport, MAX_RESTARTS};
use super::LumenError;

/// A 通道常驻运行时：spawn 一次、握手、复用；失败自动降级 B 通道。
///
/// 线程安全：元数据走短生命周期 `state` 锁，长连接 RPC 走 `rpc` 锁；
/// 锁序严格单向（允许持有 `rpc` 时短暂锁 `state`，绝不在持有 `state` 时获取 `rpc` 或 `stdin` 锁）。
pub struct LumenRuntime {
    // 短生命周期元数据锁：只保护内存字段读写，不跨越任何子进程 IO 或 RPC 等待
    state: Arc<Mutex<RuntimeState>>,
    // 长生命周期 RPC 锁：串行化 sidecar 启动、握手与 A 通道工具调用
    rpc: Arc<Mutex<Option<RpcSlot>>>,
}

#[derive(Default)]
struct RuntimeState {
    version: Option<String>,
    capabilities: Option<LumenCapabilities>,
    failures: u32,
    last_error: Option<String>,
    has_client: bool,
    generation: u64,
    close_handle: Option<ProcessCloseHandle>,
}

struct RpcSlot {
    client: McpClient<ProcessTransport>,
    generation: u64,
}

impl Default for LumenRuntime {
    fn default() -> Self {
        Self {
            state: Arc::new(Mutex::new(RuntimeState::default())),
            rpc: Arc::new(Mutex::new(None)),
        }
    }
}

impl Clone for LumenRuntime {
    fn clone(&self) -> Self {
        Self {
            state: Arc::clone(&self.state),
            rpc: Arc::clone(&self.rpc),
        }
    }
}

impl LumenRuntime {
    pub fn new() -> Self {
        Self::default()
    }

    /// 握手状态（零 IO；仅读短锁缓存，不阻塞于在途 RPC）。
    pub fn status(&self, enabled: bool, exe_found: Option<PathBuf>) -> LumenStatus {
        if !enabled {
            return lumen_status_from(false, None, None);
        }
        let (version, last_error) = match self.state.lock() {
            Ok(st) => (st.version.clone(), st.last_error.clone()),
            Err(_) => (None, None),
        };
        lumen_status_with_error(true, exe_found, version, last_error.as_deref())
    }

    /// 连续失败次数（测试/诊断用；仅读短锁）。
    pub fn failure_count(&self) -> u32 {
        self.state.lock().map(|st| st.failures).unwrap_or(0)
    }

    /// 最近一次失败原因（供状态行展示；成功握手后清空；仅读短锁）。
    pub fn last_failure(&self) -> Option<String> {
        self.state.lock().ok().and_then(|st| st.last_error.clone())
    }

    /// 在已持有 `rpc` 锁的前提下，拉起 sidecar、登记旁路关闭句柄并完成 MCP 握手。
    ///
    /// 若期间 `shutdown()` 推进了 `generation`，则丢弃新建连接并返 `ProcessExited`，
    /// 绝不覆盖 shutdown 后的元数据。
    fn spawn_and_handshake(
        &self,
        rpc_guard: &mut Option<RpcSlot>,
        exe: &Path,
        start_gen: u64,
    ) -> Result<(), LumenError> {
        let transport = ProcessTransport::spawn(exe, &["mcp", "--headless"])?;
        let close_handle = transport.close_handle();

        // 握手前即登记关闭句柄：若握手阻塞期间触发 shutdown()，可旁路关 stdin 立即唤醒。
        let stale_before_handshake = match self.state.lock() {
            Ok(mut st) => {
                if st.generation != start_gen {
                    true
                } else {
                    st.close_handle = Some(close_handle.clone());
                    false
                }
            }
            Err(_) => false,
        };
        if stale_before_handshake {
            drop(transport);
            return Err(LumenError::ProcessExited);
        }

        let mut client = McpClient::new(transport);
        if let Err(e) = client.handshake() {
            drop(client);
            if let Ok(mut st) = self.state.lock() {
                if st.generation == start_gen {
                    st.close_handle = None;
                    st.has_client = false;
                    st.version = None;
                }
            }
            return Err(e);
        }

        let version = client.server_version().map(str::to_string);
        let stale_after_handshake = match self.state.lock() {
            Ok(mut st) => {
                if st.generation != start_gen {
                    true
                } else {
                    st.version = version;
                    st.has_client = true;
                    st.close_handle = Some(close_handle);
                    false
                }
            }
            Err(_) => false,
        };
        if stale_after_handshake {
            drop(client);
            return Err(LumenError::ProcessExited);
        }

        *rpc_guard = Some(RpcSlot {
            client,
            generation: start_gen,
        });
        Ok(())
    }

    /// 启动预热：拉起 sidecar 并完成 MCP 握手，让第一次真实操作不必等冷启动。
    ///
    /// 单例语义：整个「检查 → spawn → 握手」都在 `rpc` 锁内完成，和
    /// `call_session_tool` / `render_via_mcp` 的按需拉起走同一把锁——因此无论
    /// 预热与用户操作如何并发，**都不可能同时存在两个 sidecar**。
    /// 调用方（`lib.rs` 的 `setup`）把它放在后台线程，首屏不等待；握手本身受
    /// 传输层 `READ_TIMEOUT` 约束，启动阶段只尝试一次，后续按需重连仍由
    /// `MAX_RESTARTS` 封顶。
    pub fn warm_up(&self, exe: &Path) -> Result<(), LumenError> {
        let mut rpc_guard = self
            .rpc
            .lock()
            .map_err(|_| LumenError::Io("运行时锁中毒".to_string()))?;
        let (start_gen, failures) = self
            .state
            .lock()
            .map(|st| (st.generation, st.failures))
            .map_err(|_| LumenError::Io("运行时锁中毒".to_string()))?;

        if rpc_guard
            .as_ref()
            .is_some_and(|slot| slot.generation != start_gen)
        {
            *rpc_guard = None;
        }
        if rpc_guard.is_some() {
            return Ok(());
        }
        if failures >= MAX_RESTARTS {
            return Err(LumenError::Timeout);
        }

        match self.spawn_and_handshake(&mut rpc_guard, exe, start_gen) {
            Ok(()) => {
                if let Ok(mut st) = self.state.lock() {
                    if st.generation == start_gen {
                        st.failures = 0;
                        st.last_error = None;
                    }
                }
                Ok(())
            }
            Err(e) => {
                if let Ok(mut st) = self.state.lock() {
                    if st.generation == start_gen {
                        st.failures = st.failures.saturating_add(1);
                        st.last_error = Some(e.to_string());
                    }
                }
                Err(e)
            }
        }
    }

    /// 显式关闭：推进 generation 并旁路关闭 stdin（不等待在途 RPC 锁，子进程见 EOF 自行退出）。
    pub fn shutdown(&self) {
        let handle = if let Ok(mut st) = self.state.lock() {
            st.generation = st.generation.wrapping_add(1);
            st.version = None;
            st.failures = 0;
            st.last_error = None;
            st.has_client = false;
            st.close_handle.take()
        } else {
            None
        };
        if let Some(h) = handle {
            h.close();
        }
        if let Ok(mut rpc_guard) = self.rpc.try_lock() {
            *rpc_guard = None;
        }
    }

    /// A 通道渲染预览；失败则**单次 B 通道兜底**（spec B1）。
    pub fn render_preview(&self, exe: &Path, args: &Value) -> Result<Value, LumenError> {
        match self.render_via_mcp(exe, args) {
            Ok(v) => Ok(v),
            Err(_) => {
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
        let mut rpc_guard = self
            .rpc
            .lock()
            .map_err(|_| LumenError::Io("锁中毒".to_string()))?;
        let (start_gen, failures) = self
            .state
            .lock()
            .map(|st| (st.generation, st.failures))
            .map_err(|_| LumenError::Io("锁中毒".to_string()))?;

        if rpc_guard
            .as_ref()
            .is_some_and(|slot| slot.generation != start_gen)
        {
            *rpc_guard = None;
        }
        if failures >= MAX_RESTARTS {
            return Err(LumenError::Timeout);
        }
        if rpc_guard.is_none() {
            self.spawn_and_handshake(&mut rpc_guard, exe, start_gen)?;
        }
        let slot = rpc_guard.as_mut().expect("client 已建立");
        match slot.client.call_tool(tool, args) {
            Ok(v) => {
                if let Ok(mut st) = self.state.lock() {
                    if st.generation == start_gen {
                        st.failures = 0;
                        st.last_error = None;
                    }
                }
                Ok(v)
            }
            Err(e) => {
                *rpc_guard = None;
                if let Ok(mut st) = self.state.lock() {
                    if st.generation == start_gen {
                        st.has_client = false;
                        st.version = None;
                        st.close_handle = None;
                        st.failures = st.failures.saturating_add(1);
                        st.last_error = Some(e.to_string());
                    }
                }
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

    /// 读回落盘工程的调色（任意进程可读，因为 .lumen 落盘了）。
    /// 读不到返回 None —— 没有工程不是错误。
    pub fn read_project_tone(
        &self,
        exe: &Path,
        photo: &str,
    ) -> Option<crate::models::ToneAdjustments> {
        let out = run_lumen(
            exe,
            "edit.get",
            &serde_json::json!({ "path": photo, "full": true }),
        )
        .ok()?;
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
        run_lumen(
            exe,
            "edit.get",
            &serde_json::json!({ "path": photo, "full": true }),
        )
        .map(|v| project_masks(v.get("state").unwrap_or(&Value::Null)))
        .unwrap_or_default()
    }

    /// A 通道是否活着（调色等 session 态操作的前提；仅读短锁）。
    pub fn has_live_client(&self) -> bool {
        self.state.lock().map(|st| st.has_client).unwrap_or(false)
    }

    /// 读回 recipe（`edit.get full=true`）。
    pub fn get_recipe(&self, exe: &Path, photo: &str) -> Result<Value, LumenError> {
        run_lumen(
            exe,
            "edit.get",
            &serde_json::json!({ "path": photo, "full": true }),
        )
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

    /// 评级工具调用：在 `rpc` 锁内串行化执行，A 通道（有客户端时）→ B 通道兜底。
    ///
    /// 绝不用 `try_lock()` 在 A 通道忙碌时回退 B 通道：否则会并发拉起第二个 sidecar
    /// 进程写同一批图库状态，破坏单例写互斥不变量。
    fn call_rating_tool(&self, exe: &Path, tool: &str, args: &Value) -> Result<(), LumenError> {
        let mut rpc_guard = self
            .rpc
            .lock()
            .map_err(|_| LumenError::Io("锁中毒".into()))?;
        let start_gen = self.state.lock().map(|st| st.generation).unwrap_or(0);
        if rpc_guard
            .as_ref()
            .is_some_and(|slot| slot.generation != start_gen)
        {
            *rpc_guard = None;
        }
        if let Some(slot) = rpc_guard.as_mut() {
            match slot.client.call_tool(tool, args) {
                Ok(_) => return Ok(()),
                Err(e) => {
                    *rpc_guard = None;
                    let mut interrupted_by_shutdown = false;
                    if let Ok(mut st) = self.state.lock() {
                        if st.generation == start_gen {
                            st.has_client = false;
                            st.version = None;
                            st.close_handle = None;
                            st.failures = st.failures.saturating_add(1);
                            st.last_error = Some(e.to_string());
                        } else {
                            interrupted_by_shutdown = true;
                        }
                    }
                    if interrupted_by_shutdown {
                        return Err(e);
                    }
                }
            }
        }
        // B 通道兜底：`run` 收的是**命令 id**（不是 MCP 工具名）。
        // 在 `rpc_guard` 仍持有期间执行，避免与其它线程并发拉起第二个 sidecar 写同一状态。
        let command_id = tool_to_command_id(tool);
        run_lumen(exe, command_id, args).map(|_| ())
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
        let mut rpc_guard = self
            .rpc
            .lock()
            .map_err(|_| LumenError::Io("运行时锁中毒".to_string()))?;
        let (start_gen, failures) = self
            .state
            .lock()
            .map(|st| (st.generation, st.failures))
            .map_err(|_| LumenError::Io("运行时锁中毒".to_string()))?;

        if rpc_guard
            .as_ref()
            .is_some_and(|slot| slot.generation != start_gen)
        {
            *rpc_guard = None;
        }
        // 达到重连上限 → 直接走兜底（防无限重启风暴），不再重复累加 failures 或覆盖原始 last_error
        if failures >= MAX_RESTARTS {
            return Err(LumenError::Timeout);
        }
        if rpc_guard.is_none() {
            // 首次：拉起 + 握手（版本钉死在 handshake 内）
            if let Err(e) = self.spawn_and_handshake(&mut rpc_guard, exe, start_gen) {
                if let Ok(mut st) = self.state.lock() {
                    if st.generation == start_gen {
                        st.failures = st.failures.saturating_add(1);
                        st.last_error = Some(e.to_string());
                    }
                }
                return Err(e);
            }
        }
        let slot = rpc_guard.as_mut().expect("client 已建立");
        match slot.client.call_tool("render_preview", args) {
            Ok(v) => {
                if let Ok(mut st) = self.state.lock() {
                    if st.generation == start_gen {
                        st.failures = 0;
                        st.last_error = None;
                    }
                }
                Ok(v)
            }
            Err(e) => {
                *rpc_guard = None; // 坏连接丢弃，下次重连
                if let Ok(mut st) = self.state.lock() {
                    if st.generation == start_gen {
                        st.failures = st.failures.saturating_add(1);
                        st.last_error = Some(e.to_string());
                        st.has_client = false;
                        st.version = None;
                        st.close_handle = None;
                    }
                }
                Err(e)
            }
        }
    }

    /// 探测 sidecar 能力（`commands.list` + `edit.presets`），结果缓存在运行时内。
    pub fn capabilities(&self, exe: &Path) -> Result<LumenCapabilities, LumenError> {
        if let Some(caps) = self
            .state
            .lock()
            .ok()
            .and_then(|st| st.capabilities.clone())
        {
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
        if let Ok(mut st) = self.state.lock() {
            st.capabilities = Some(caps.clone());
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
pub fn build_export_args(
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

/// 用 B 通道单发渲染一张成片（`photo.export`）。
///
/// 返回渲染器报告的 `output` 路径。调用方**不能**据此认为文件已落盘 ——
/// 必须再 `is_file()` 校验一次（渲染器返回 Ok 却没写盘是真实存在的情况）。
pub fn export_photo(
    exe: &Path,
    photo: &str,
    output: &str,
    quality: u8,
    long_edge: Option<u32>,
) -> Result<String, LumenError> {
    let args = build_export_args(photo, output, quality, long_edge);
    let out = run_lumen(exe, "photo.export", &args)?;
    out.get("output")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| LumenError::Protocol("photo.export 未返回 output".to_string()))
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
}

#[cfg(test)]
mod concurrency_tests {
    use std::sync::{Arc, Barrier};
    use std::time::{Duration, Instant};

    use super::*;
    use crate::lumen::test_support::tmp;

    enum RpcBehavior {
        /// 握手后对第 3 条请求（tools/call）休眠 2 秒再返回成功。
        SlowTwoSecs,
        /// 握手后对第 3 条请求休眠约 1 秒返回成功，并继续应答第 4、5 条请求（用于验证评级串行复用单 sidecar）。
        SlowThenTwoFollowups,
        /// 握手后对第 3 条请求（tools/call）阻塞等待 stdin EOF。
        BlockUntilEof,
        /// 仅完成握手（用于并发 warm_up 单例测试）。
        HandshakeOnly,
    }

    struct ScriptedSidecar {
        dir: PathBuf,
        script: PathBuf,
        spawns: PathBuf,
        ready: PathBuf,
        channel_b: PathBuf,
    }

    impl Drop for ScriptedSidecar {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn write_scripted_sidecar(tag: &str, behavior: RpcBehavior) -> ScriptedSidecar {
        let dir = tmp(&format!("concurrency_{}", tag));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let spawns = dir.join("spawns.txt");
        let ready = dir.join("ready.flag");
        let channel_b = dir.join("channel_b.txt");
        let ver = crate::lumen::PINNED_LUMEN_VERSION;

        #[cfg(windows)]
        let script = {
            let script = dir.join("fake_lumen.cmd");
            let rpc_tail = match behavior {
                RpcBehavior::SlowTwoSecs => format!(
                    "set /p dummy=\r\n\
                     echo ready>\"{}\"\r\n\
                     ping -n 3 127.0.0.1 >nul\r\n\
                     echo {{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{{\"content\":[{{\"type\":\"text\",\"text\":\"{{\\\"ok\\\":true}}\"}}]}}}}\r\n",
                    ready.display()
                ),
                RpcBehavior::SlowThenTwoFollowups => format!(
                    "set /p dummy=\r\n\
                     echo ready>\"{}\"\r\n\
                     ping -n 2 127.0.0.1 >nul\r\n\
                     echo {{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{{\"content\":[{{\"type\":\"text\",\"text\":\"{{\\\"ok\\\":true}}\"}}]}}}}\r\n\
                     set /p dummy=\r\n\
                     echo {{\"jsonrpc\":\"2.0\",\"id\":4,\"result\":{{\"content\":[{{\"type\":\"text\",\"text\":\"{{\\\"ok\\\":true}}\"}}]}}}}\r\n\
                     set /p dummy=\r\n\
                     echo {{\"jsonrpc\":\"2.0\",\"id\":5,\"result\":{{\"content\":[{{\"type\":\"text\",\"text\":\"{{\\\"ok\\\":true}}\"}}]}}}}\r\n",
                    ready.display()
                ),
                RpcBehavior::BlockUntilEof => format!(
                    "set /p dummy=\r\n\
                     echo ready>\"{}\"\r\n\
                     set /p dummy=\r\n",
                    ready.display()
                ),
                RpcBehavior::HandshakeOnly => "set /p dummy=\r\n".to_string(),
            };
            let body = format!(
                "@echo off\r\n\
                 if \"%1\"==\"--version\" goto :ver\r\n\
                 if \"%1\"==\"run\" goto :run_cmd\r\n\
                 echo x>>\"{}\"\r\n\
                 set /p dummy=\r\n\
                 echo {{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{{\"serverInfo\":{{\"version\":\"{}\"}}}}}}\r\n\
                 set /p dummy=\r\n\
                 echo {{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{{\"tools\":[]}}}}\r\n\
                 {}\
                 exit /b 0\r\n\
                 :ver\r\n\
                 echo {}\r\n\
                 exit /b 0\r\n\
                 :run_cmd\r\n\
                 echo %2>>\"{}\"\r\n\
                 if \"%2\"==\"commands.list\" (\r\n\
                 echo {{\"commands\":[]}}\r\n\
                 exit /b 0\r\n\
                 )\r\n\
                 echo {{\"ok\":true}}\r\n\
                 exit /b 0\r\n",
                spawns.display(),
                ver,
                rpc_tail,
                ver,
                channel_b.display()
            );
            std::fs::write(&script, body).unwrap();
            script
        };

        #[cfg(unix)]
        let script = {
            use std::os::unix::fs::PermissionsExt;
            let script = dir.join("fake_lumen.sh");
            let rpc_tail = match behavior {
                RpcBehavior::SlowTwoSecs => format!(
                    "read -r dummy || exit 0\n\
                     printf 'ready\\n' > '{}'\n\
                     sleep 2\n\
                     printf '%s\\n' '{{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{{\"content\":[{{\"type\":\"text\",\"text\":\"{{\\\"ok\\\":true}}\"}}]}}}}\'\n",
                    ready.display()
                ),
                RpcBehavior::SlowThenTwoFollowups => format!(
                    "read -r dummy || exit 0\n\
                     printf 'ready\\n' > '{}'\n\
                     sleep 1\n\
                     printf '%s\\n' '{{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{{\"content\":[{{\"type\":\"text\",\"text\":\"{{\\\"ok\\\":true}}\"}}]}}}}\'\n\
                     read -r dummy || exit 0\n\
                     printf '%s\\n' '{{\"jsonrpc\":\"2.0\",\"id\":4,\"result\":{{\"content\":[{{\"type\":\"text\",\"text\":\"{{\\\"ok\\\":true}}\"}}]}}}}\'\n\
                     read -r dummy || exit 0\n\
                     printf '%s\\n' '{{\"jsonrpc\":\"2.0\",\"id\":5,\"result\":{{\"content\":[{{\"type\":\"text\",\"text\":\"{{\\\"ok\\\":true}}\"}}]}}}}\'\n",
                    ready.display()
                ),
                RpcBehavior::BlockUntilEof => format!(
                    "read -r dummy || exit 0\n\
                     printf 'ready\\n' > '{}'\n\
                     read -r dummy || exit 0\n",
                    ready.display()
                ),
                RpcBehavior::HandshakeOnly => "read -r dummy || exit 0\n".to_string(),
            };
            let body = format!(
                "#!/bin/sh\n\
                 if [ \"$1\" = \"--version\" ]; then\n\
                   printf '%s\\n' '{}'\n\
                   exit 0\n\
                 fi\n\
                 if [ \"$1\" = \"run\" ]; then\n\
                   printf '%s\\n' \"$2\" >> '{}'\n\
                   if [ \"$2\" = \"commands.list\" ]; then\n\
                     printf '%s\\n' '{{\"commands\":[]}}'\n\
                     exit 0\n\
                   fi\n\
                   printf '%s\\n' '{{\"ok\":true}}'\n\
                   exit 0\n\
                 fi\n\
                 printf 'x\\n' >> '{}'\n\
                 read -r dummy || exit 0\n\
                 printf '%s\\n' '{{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{{\"serverInfo\":{{\"version\":\"{}\"}}}}}}'\n\
                 read -r dummy || exit 0\n\
                 printf '%s\\n' '{{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{{\"tools\":[]}}}}'\n\
                 {}\n",
                ver,
                channel_b.display(),
                spawns.display(),
                ver,
                rpc_tail
            );
            std::fs::write(&script, body).unwrap();
            let mut perms = std::fs::metadata(&script).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&script, perms).unwrap();
            script
        };

        ScriptedSidecar {
            dir,
            script,
            spawns,
            ready,
            channel_b,
        }
    }

    fn wait_for_file(path: &Path, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if path.exists() {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("超时未等到标记文件: {}", path.display());
    }

    /// 验收 1：2 秒慢 RPC 进行中，元数据读取与缓存 capabilities 必须在 10ms 内返回。
    #[test]
    fn metadata_queries_do_not_block_during_slow_rpc() {
        let fx = write_scripted_sidecar("slow_rpc", RpcBehavior::SlowTwoSecs);
        let rt = LumenRuntime::new();

        // 预先填充 capabilities 缓存，验证在途 RPC 期间缓存读取也不阻塞
        let _ = rt
            .capabilities(&fx.script)
            .expect("首次 capabilities 应成功");

        let rt_bg = rt.clone();
        let script_bg = fx.script.clone();
        let rpc_started = Instant::now();
        let handle = std::thread::spawn(move || {
            rt_bg.apply_recipe(
                &script_bg,
                "photo.ARW",
                &serde_json::json!({ "exposure": 1.0 }),
            )
        });

        wait_for_file(&fx.ready, Duration::from_secs(10));

        let t0 = Instant::now();
        let status = rt.status(true, Some(fx.script.clone()));
        let last_err = rt.last_failure();
        let failures = rt.failure_count();
        let live = rt.has_live_client();
        let caps = rt
            .capabilities(&fx.script)
            .expect("缓存 capabilities 应命中");
        let elapsed = t0.elapsed();

        assert!(
            elapsed < Duration::from_millis(10),
            "元数据查询在慢 RPC 期间不应阻塞，实际耗时: {:?}",
            elapsed
        );
        assert!(status.available, "握手完成后缓存状态应为 available");
        assert!(last_err.is_none());
        assert_eq!(failures, 0);
        assert!(live, "在途 RPC 期间 has_live_client 应为 true");
        assert_eq!(caps.version, crate::lumen::PINNED_LUMEN_VERSION);

        let rpc_res = handle.join().expect("RPC 线程不应 panic");
        assert!(rpc_res.is_ok(), "慢 RPC 最终应成功: {:?}", rpc_res);
        assert!(
            rpc_started.elapsed() >= Duration::from_millis(1500),
            "脚本化慢 RPC 应确实持续了约 2 秒，实际: {:?}",
            rpc_started.elapsed()
        );

        rt.shutdown();
    }

    /// 验收 2：在途阻塞 RPC 期间调用 shutdown，必须在 50ms 内返回、唤醒 RPC 返 ProcessExited 且不累计失败次数。
    #[test]
    fn shutdown_unblocks_in_flight_rpc_without_counting_failure() {
        let fx = write_scripted_sidecar("shutdown_inflight", RpcBehavior::BlockUntilEof);
        let rt = LumenRuntime::new();

        let rt_bg = rt.clone();
        let script_bg = fx.script.clone();
        let handle = std::thread::spawn(move || {
            rt_bg.apply_recipe(
                &script_bg,
                "photo.ARW",
                &serde_json::json!({ "exposure": 0.5 }),
            )
        });

        wait_for_file(&fx.ready, Duration::from_secs(10));
        assert!(rt.has_live_client());

        let t0 = Instant::now();
        rt.shutdown();
        let shutdown_elapsed = t0.elapsed();
        assert!(
            shutdown_elapsed < Duration::from_millis(50),
            "shutdown 不应等待在途 RPC，实际耗时: {:?}",
            shutdown_elapsed
        );

        let rpc_err = handle
            .join()
            .expect("RPC 线程不应 panic")
            .expect_err("被 shutdown 中断的 RPC 必须返回错误");
        assert!(
            matches!(rpc_err, LumenError::ProcessExited),
            "被 shutdown 关 stdin 中断的 RPC 应返回 ProcessExited，实际: {:?}",
            rpc_err
        );
        assert_eq!(
            rt.failure_count(),
            0,
            "shutdown 触发的中断不得累计 failure_count"
        );
        assert!(
            rt.last_failure().is_none(),
            "shutdown 触发的中断不得写入 last_failure"
        );
        assert!(!rt.has_live_client());
    }

    /// 验收 3：A 通道 RPC 忙碌时，push_rating 必须串行等待并复用同一个 sidecar，不并发拉起 B 通道第二个进程。
    #[test]
    fn push_rating_serializes_on_single_sidecar_when_rpc_busy() {
        let fx = write_scripted_sidecar("rating_serialize", RpcBehavior::SlowThenTwoFollowups);
        let rt = LumenRuntime::new();

        let rt_bg = rt.clone();
        let script_bg = fx.script.clone();
        let handle = std::thread::spawn(move || {
            rt_bg.apply_recipe(
                &script_bg,
                "photo.ARW",
                &serde_json::json!({ "contrast": 10 }),
            )
        });

        wait_for_file(&fx.ready, Duration::from_secs(10));

        rt.push_rating(&fx.script, Path::new("photo.ARW"), 5, "pick")
            .expect("RPC 忙碌时 push_rating 应串行复用现有 A 通道 sidecar 成功");

        let rpc_res = handle.join().expect("RPC 线程不应 panic");
        assert!(rpc_res.is_ok(), "在途 apply_recipe 应成功: {:?}", rpc_res);

        let spawns = std::fs::read_to_string(&fx.spawns).unwrap_or_default();
        assert_eq!(
            spawns.lines().count(),
            1,
            "push_rating 不应并发拉起第二个 sidecar，实际 spawn 次数: {}",
            spawns.lines().count()
        );
        assert!(
            !fx.channel_b.exists(),
            "A 通道存活且忙碌时不得回退 B 通道并发写状态"
        );
        assert_eq!(rt.failure_count(), 0, "正常串行复用 A 通道不应累计失败次数");
        assert!(rt.has_live_client());

        rt.shutdown();
    }

    /// 验收 5：达到 MAX_RESTARTS 后，render_preview 走熔断兜底不得重复累加 failures 或覆盖原始 last_failure。
    #[test]
    fn render_preview_does_not_increment_failures_past_max_restarts() {
        let rt = LumenRuntime::new();
        let missing = tmp("max_restarts_missing").join("lumen-cli-missing.exe");

        for _ in 0..(MAX_RESTARTS + 3) {
            let _ = rt.render_preview(&missing, &serde_json::json!({ "path": "x.ARW" }));
        }

        assert_eq!(
            rt.failure_count(),
            MAX_RESTARTS,
            "达到 MAX_RESTARTS 后不应继续重复累加 failures"
        );
        let last_err = rt.last_failure().expect("应保留失败原因");
        assert!(
            !last_err.contains("超时"),
            "熔断后不应以 Timeout 覆盖原始失败原因，实际: {}",
            last_err
        );
    }

    /// 验收 4：并发 warm_up 仍保持单例不变量，最多拉起一个 sidecar 进程。
    #[test]
    fn concurrent_warm_up_spawns_at_most_once() {
        let fx = write_scripted_sidecar("concurrent_warmup", RpcBehavior::HandshakeOnly);
        let rt = LumenRuntime::new();
        let threads = 6;
        let barrier = Arc::new(Barrier::new(threads));

        let handles: Vec<_> = (0..threads)
            .map(|_| {
                let rt = rt.clone();
                let script = fx.script.clone();
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    rt.warm_up(&script)
                })
            })
            .collect();

        for h in handles {
            h.join()
                .expect("warm_up 线程不应 panic")
                .expect("并发 warm_up 应全部成功");
        }

        assert!(rt.has_live_client());
        let spawns = std::fs::read_to_string(&fx.spawns).unwrap_or_default();
        assert_eq!(
            spawns.lines().count(),
            1,
            "并发 warm_up 最多只能 spawn 一个 sidecar，实际: {}",
            spawns.lines().count()
        );

        rt.shutdown();
    }
}
