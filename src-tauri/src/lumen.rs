//! lumen-raw sidecar 桥接层。
//!
//! 顶层只做**门面**：子模块声明 + `pub use` 重导出。调用方（`commands.rs`
//! 与 `tests/lumen_sidecar_e2e.rs`）一律按 `lumen::Xxx` 引用，本文件不新增
//! 任何实现 —— 改模块划分不会波及外部。
//!
//! 模块职责：
//! - `discovery`    定位 lumen-cli 可执行文件
//! - `cli`          一次性调用：argv 拼装、退出码分类、spawn
//! - `transport`    常驻进程的 stdin/stdout 读写边界（trait 即进程边界）
//! - `mcp`          常驻 MCP 客户端：initialize → tools/list → tools/call
//! - `runtime`      LumenRuntime：spawn 一次、握手、复用，失败降级 B 通道
//! - `cache`        预览缓存键、路径与原子落盘
//! - `tone`         宿主调色参数 ↔ lumen recipe 互转与 recipe 哈希
//! - `tools`        MCP 工具名映射与 AI 蒙版载荷
//! - `capabilities` 命令表 + AI 模型是否在盘
//! - `sync`         双向评级同步判定
//! - `status`       版本查询与前端握手状态映射
//! - `error`        LumenError 分类
//! - `engine`       引擎包下载 / 校验 / 缓存（issue #75）

mod cache;
mod capabilities;
mod cli;
mod detail;
mod discovery;
mod engine;
mod error;
mod mcp;
mod runtime;
mod status;
mod sync;
#[cfg(test)]
pub(crate) mod test_support;
mod tone;
mod tools;
mod transport;

// 对外显式导出：仅保留 `tests/lumen_cli_contract.rs` 与 `tests/lumen_sidecar_e2e.rs`
// 依赖的符号，避免通配符 `pub use` 遮蔽未使用的内部辅助函数。
pub use cache::{ensure_preview, preview_cache_path, PreviewCacheInputs};
pub use capabilities::{detect_ai_flavor, LumenCapabilities};
pub use cli::{exec_and_classify, run_lumen};
pub use discovery::{find_in_path, find_lumen_cli};
pub use error::LumenError;
pub use runtime::LumenRuntime;
pub use status::{query_version, LumenStatus};
pub use sync::{decide_sync, should_push_rating, SyncDecision};
pub use tone::tone_to_recipe;

// Crate 内部显式导出：供 `lib.rs`、`commands/` 与子模块间调用。
pub(crate) use cache::{cached_preview, lumen_cache_key_with_recipe};
pub(crate) use detail::{
    ensure_detail, evict_detail_cache, DetailCacheInputs, DETAIL_CACHE_LIMIT_BYTES,
};
pub(crate) use engine::{
    pinned_engine_spec, EngineManager, EnginePhase, EngineStatus, HttpFetcher, ENGINE_STATUS_EVENT,
};
pub(crate) use runtime::ExportWorkerSession;
pub(crate) use status::{lumen_status_from, lumen_status_with_error};
pub(crate) use tone::{recipe_hash, recipe_to_tone};
pub(crate) use tools::project_masks;
pub(crate) use transport::READ_TIMEOUT;

/// 预览变体：Edited = 应用 recipe 后的渲染；Original = 显影原片（未编辑）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreviewVariant {
    Edited,
    Original,
}

pub const PINNED_LUMEN_VERSION: &str = "1.6.0";

/// 启动预热失败时发给前端的 Tauri 事件名。
/// 前端 `useLumenStartupNotice` 里的同名常量必须与此一致。
pub const STARTUP_ERROR_EVENT: &str = "lumen-startup-error";

/// MCP initialize 使用的 legacy 协议版本（宿主永不带 _meta，绕开 modern 分支）。
pub const LEGACY_PROTOCOL_VERSION: &str = "2024-11-05";