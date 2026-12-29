# AGENTS.md — 本项目协作须知

给在本仓库工作的任何 AI agent（以及新加入的人类）的一页式说明。改动前先读完本文，尤其是「迭代流程」与「红线」两节。

---

## 0. 迭代流程（先读这一节）

所有仓库改动（代码、文档、门禁、配置）走五步，缺一步即不合规。细则：发 issue 看 [`doc/ISSUE_GUIDE.md`](doc/ISSUE_GUIDE.md)，开 PR 看 [`doc/PR_GUIDE.md`](doc/PR_GUIDE.md)。

1. **先发 issue（发现即提，不等批准）**：正文四要素齐全——现象（行为类必须带一条可直接粘贴的复现命令）/ 证据链（`文件:行号`）/ 影响面（P0–P2）/ 修复候选。给不出复现命令就贴 `needs-repro`。issue 是执行与验收的唯一依据。
2. **写 plan 追评到 issue 下面**：探索结论（带证据）+ 方案 + **明确不做** + 验证方式，并含一行「用 issue 的复现命令复现：成功 / 失败（贴原始输出）」。复现失败说明描述与现状不符，退回补充，不进实施；定稿后只追加不改口。模板见 [`doc/ISSUE_GUIDE.md`](doc/ISSUE_GUIDE.md)「写 plan：追评到 issue 下面」。
3. **开 worktree 改代码**：`git worktree add ../gallery-flask-<issue> -b type/<issue>-<slug> master`，不在主工作区切分支；分支 / PR 标题 / commit **三处都带 issue 号**。worktree 里没有 `node_modules` 与 `src-tauri/binaries`，见 PR_GUIDE「分支」一节。
4. **开 PR**：正文分段齐全（问题 / 改动 / 测试 / 基线验证 / 门禁改动 / 影响面 / 验收对照）；`Closes` 只给纯文档与纯重构，**行为类用 `Refs`**。**门禁链改动有机器闸门**：diff 触及 `scripts/check-*.mjs` / `scripts/tailwind-gate-lib.mjs` / `scripts/sidecar-lock.mjs` / `scripts/gates.test.mjs` / `gates.json` / `run-gates.mjs` / `.github/workflows/*.yml` / `.githooks/` 时，`## 门禁改动` 段要逐个交代并在**段末**贴独立复核结论（`scripts/check-gate-change-review.mjs` 判定，`<PENDING>` 或结论排在证据前都红；编辑 PR 正文由独立工作流 `.github/workflows/gate-review.yml` 即时复核，合并需 `checks` 与 `gate-review` 均通过）。推之前用 `node scripts/check-pr-parity.mjs --shard static` 证明本地绿在干净检出里也成立。**合并审批权归全新上下文的 subagent**（见 [`doc/PR_GUIDE.md`](doc/PR_GUIDE.md)「合并评审」），提交者不用等维护者人工点头；评审 `APPROVE` 后直接合并（merge commit，不 squash、不 rebase）。
5. **合并后对账与回签**：修复者逐项核对「自述 vs 实际」（`git status`、文件存在性、门禁原始输出），给行为类 issue 贴 `needs-live-verify`；由发现者或**全新上下文**的会话按 PR_GUIDE 的模板回签，**回签通过才关 issue**。修复者不能给自己回签，也不能给自己做合并评审。

### 0.1 门禁清单只有一个事实来源

本地与 CI 跑同一份清单 [`scripts/gates.json`](scripts/gates.json)，执行器是 `scripts/run-gates.mjs`：

```bash
npm run gates                              # 全量（tsc + vitest + cargo test，按清单顺序）
npm run gates:static                       # 只跑最便宜的一档（pre-push 用这个）
node scripts/run-gates.mjs ci --fail-fast  # 本机快速试错：见到红就停
node scripts/run-gates.mjs --list          # 看档位、分片与执行顺序
npm run parity                             # CI 等价复跑：在被推送 sha 的干净检出里跑同一份清单
```

- **新增门禁只改清单**，然后跑 `node scripts/check-gates-manifest.mjs --write` 重写下面这段；手改会被元门禁打红（磁盘脚本、清单、本节、`ci.yml` 分片矩阵四者必须一致）。
- 片内**串行**执行：并发跑会让 App 级集成用例在 5s 超时上假红（见 §0.2）。
- 真窗口 e2e（`npm run e2e:render` / `e2e:preset` 等，统一由 `e2e/run-inapp.mjs` 驱动；废弃的 Playwright/CDP 套件已在 PR #246 移除）在 `manual` 档，CI 跑不了（WebView2 CDP 只服务第一个请求）。
- `check-pr-parity.mjs` 在 `support` 档**不进 CI**：它要在仓库里再开一个临时 worktree，在 CI job 里属于嵌套 worktree，风险大于收益——CI 本身就是那个干净环境。
- 钩子靠本地配置生效：`git config core.hooksPath .githooks`（换机器后重设一次）。`commit-msg` 拦文案格式与 `Co-Authored-By:`，`pre-push` 跑 static 分片再跑 parity（`SKIP_GATES=1` / `SKIP_PARITY=1` 可分别跳过并留痕）。

<!-- gates:ci:begin -->
> 本节由 `node scripts/check-gates-manifest.mjs --write` 从 `scripts/gates.json` 生成，**不要手改**；顺序即本机全量执行顺序，`分片` 列即 CI matrix 分片（同片串行、片间并行）。

| # | 分片 | 门禁 | 防什么 |
|---|---|---|---|
| 1 | `static` | `check-gates-manifest.mjs` | 元门禁：磁盘 check-*.mjs、本清单、AGENTS.md 生成段、ci.yml 分片矩阵四者零漂移 |
| 2 | `static` | `check-gate-change-review.mjs` | PR 改动触及门禁链时，正文必须有 `## 门禁改动` 段逐个交代 + 段末独立复核结论（issue #8）；无 PR 上下文 SKIP，显式声明改动却无 base 时 fail-closed |
| 3 | `static` | `check-fmt-baseline.mjs` | `cargo fmt --check` 差异处数不得超过 gates.json 的 fmtBaseline（防裸跑 fmt 重排整个 crate） |
| 4 | `static` | `tsc --noEmit` | TypeScript 类型检查（tsconfig 只覆盖 src，scripts 是纯 JS 不参与）。直指包内入口而非 `npx tsc`：本地缺席时 npx 会装同名包 `tsc@2.0.4`，它打印提示后 exit 0，门禁假绿（issue #24） |
| 5 | `static` | `check-theme-alpha.mjs` | 扫 src 里实际用到的「主题色+透明度」组合，逐个去 Tailwind 产物里核对有没有规则（issue #15）。配色写成 var(--color-*) 时 /NN 会被**静默丢弃**，不报错不警告，只有这条能盯住 |
| 6 | `static` | `check-version-sync.mjs` | `package.json`、`src-tauri/tauri.conf.json`、`package-lock.json` 的两处根版本必须一致（issue #23）。2.0.4 那次 bump 漏了 lock，`npm ci` 不报错、也没有门禁拦，不一致躺了一个版本 |
| 7 | `static` | `check-borders-emitted.mjs` | 扫 src 里所有描边颜色类，逐个去 Tailwind 产物里核对有没有规则（issue #18 · PD-1）。`border.default` 生成的是 `border-border-default`，写成 `border-default` 时一条规则都不产出、回落 currentColor（body 为 text-white，看起来是 100% 白线），只有这条能盯住 |
| 8 | `static` | `check-sidecar-lock.mjs` | sidecar 锁文件与磁盘产物一致（issue #73）：锁文件字段齐全、`version` 与 `PINNED_LUMEN_VERSION` 一致；产物在盘时再核 exe 哈希、目录文件数与 contentSha256。锁文件入库而 181.6MB 产物不入库，换产物没人报警只能靠这条。干净检出恒无产物，此时打印「未取回」并放行——CI 上固定红就失去意义 |
| 9 | `static` | `check-export-names.mjs` | 三处手写导出名一致性（issue #124）：解析 Rust 的 EXPORT_MANIFEST_NAME/EXPORT_TMP_PREFIX，与 TS exportMessages.ts 及 e2e 字面量逐个比对；改任一处后只有这条能变红 |
| 10 | `static` | `check-lens-parity.mjs` | 出厂镜头预设前后端一致（issue #125）：解析 TS 的 BUILTIN_LENS_PRESETS 与 Rust 的 builtin_lens_presets() 渲染成有序三元组逐条比对；改后端默认值而前端未同步时兜底/恢复默认会把旧表写回 DB，只有这条能变红 |
| 11 | `static` | `check-watermark.mjs` | 水印预设名四份一致 + 尺寸 8/35/14（issue #126）：解析 Rust 的 PRESET_NAMES/parse 臂/SIZE_MIN·MAX，与 TS 的 WATERMARK_PRESETS/WatermarkPresetName/三尺寸常量逐字比对；前端多加一名后端未改即整批拒绝，只有这条能提前变红 |
| 12 | `unit` | `vitest` | 前端全量用例；--pool=vmForks 见 vitest.config.ts 的 pool 说明（Windows 上的既定跑法）。直指包内入口而非 `npx vitest`：本地缺席时 npx 会去 registry 装 vitest@5（另一个大版本，可能真报绿），绕过了 package-lock（issue #24） |
| 13 | `rust` | `cargo test` | 后端全量测试与构建校验：执行 lib 单测与集成契约测试（真 tmpdir，不 mock fs），同时编译 ignored e2e 用例与二进制入口（不执行 ignored 用例） |

共 13 个 CI 门禁，分 3 个分片（static 11、unit 1、rust 1）；manual 2、support 1 见 `scripts/gates.json`。
<!-- gates:ci:end -->

### 0.2 证据与验证纪律

- **无证据不修复**：任何 finding 必须带可直接粘贴的 `文件:行号` 证据才进入修复；没有证据的视为虚构。
- **完成声明以磁盘为准**：任何「已完成」都要独立用 `git status`、文件存在性、门禁原始输出复核，不采信转述。
- **门禁安静窗口 solo 执行**：测试按序单独跑，不在并发写窗口内跑。红了先判断是代码问题还是环境问题——用 pristine HEAD 的 worktree 对照跑一遍；同族失败即既有抖动，记录在案，不要盲目「修复」。
- 已知抖动：满负荷跑全量时 `App.scanProgress` / `App.taskMutex` / `App.toneSave` 曾因默认 5s 超时假红（master 基线同条件复跑同样失败，单独复跑全绿）。2026-11-01 起 `vitest.config.ts` 的 `testTimeout` 放宽到 15s，只影响「卡住多久算挂」，不放松断言。
- 已知抖动（异步 DOM 断言等不到，非用例超时）：原 `MetadataEditorModal.presets.test.tsx` 的「显示的是库里的预设，不是写死的常量」（issue #114 后纯 CRUD 用例已随 `LensPresetPanel` 迁至 `src/components/LensPresetPanel.test.tsx`）在**满负荷整跑** `npm run gates` 的 unit 分片时曾偶发红——`findByRole('button', { name: /套用预设 Voigtlander VM 21mm F3.5/ })` 撞 Testing Library 默认 1000ms 等待窗口，而弹窗已经打开（失败快照的 `<body>` 里已有 `fixed inset-0 z-50` 遮罩）。已观测 **1 次 / 2 次满负荷全量**（2026-11-05，issue #60）；隔离复跑与整分片复跑均全绿。
  - **判定方式**：同 SHA 单独复跑该文件通过，或用 pristine HEAD 的 worktree 同条件对照跑一遍；两者都绿即按抖动记录，不动实现。
  - **取舍**：不改全局 `testTimeout`（这次红的不是用例超时，调它无效，还会连带放宽全部前端用例的「卡住多久算挂」）；也不给这一条加显式等待窗口（只有 1 次观测、隔离复现不出来，等于在没复现的情况下改测试时序，会把真回归一起放走，违反红线 6「先让用例能红，再改实现」）。后续拿到「同 SHA、同机器、多次满负荷全量」样本再判断是否与 `useLensPresets` 的 IO 路径有关。
- **变异验证**：见红线 6。

---

## 1. 项目身份

| 项 | 值 |
|---|---|
| 产品名 | 摄影挑选/导出桌面应用（RAW 照片批量筛选 + 导出） |
| 包名（Cargo/tauri） | `gallery-culling` |
| 目录名 | `gallery-flask`（**与包名不一致，别被目录名误导**） |
| 技术栈 | Tauri 2.x + React 19 + TypeScript + Tailwind CSS |
| 包管理器 | **npm**（已从 pnpm 迁移，仓库里没有 pnpm-lock.yaml） |
| 主开发线 | `master`（改动走 issue → worktree → PR → 合并，见 §0；不再直接提交） |
| 平台 | 仅 Windows（WebView2），发版只出 NSIS setup.exe |

## 2. 红线（违反任何一条都不算完成任务）

1. **不留红 commit**。每一步改动完成即跑 `npm run gates`（= 清单里的 tsc + vitest + cargo test，见 §0.1）；涉及渲染/端到端行为时另跑 `npm run e2e:render`。
2. **`cargo fmt` 不裸跑**。基线里刻意保留 121 处格式差异（`scripts/gates.json` 的 `fmtBaseline`，会随新代码增长），裸跑会重排整个 crate、污染 diff。要格式化只针对自己新写的段落手工对齐；**新文件可以单独 `rustfmt --edition 2021 <file>`**（只碰它自己）。这条已由 `check-fmt-baseline.mjs` 门禁执行：差异处数超过基线即红。
3. **不动 `stash@{0}`**（历史遗留，内容未知）。
4. **不新建仓库内 CLAUDE.md**（本文件 AGENTS.md 是唯一协作说明）。
5. **批量删 Rust 顶层 item 的方法**：一次性读全文 → 切两段 → 拼回写盘。不要做两次独立的字符串切片，会撕破文件。
6. **测试方法论（先写测试，后改代码）**：
   - 先写测试 → 故意改坏关键逻辑（**变异**）验证测试网能抓到 → 还原 → 才准动实现；
   - **变异必须替换断言瞄准的子串**，在前面加无意义前缀是无效变异，测试不红不代表网有效；
   - E-07 教训：注释里描述的口径 ≠ 测试锁住的口径。`expectedFileCount` 注释写了「RAW + XMP + JPG」，但 fixture 全 `hasXmp: false`，XMP 分支零覆盖、变异存活。前端已在 1dc6373 补 XMP 用例（hasXmp: opts.xmp ?? false + useExportForm.test.ts XMP 分支用例），后端 XMP 覆盖已在 #132 补齐（export_copies_xmp_sidecar_alongside_raw + 跨语言契约表）。凡新增分支，必配能被变异打红的用例；
   - **变异还原不许用 `git checkout --`**（2026-10-19 事故）：对**未提交的跟踪文件** checkout 会把本轮全部接线冲回 HEAD，且 `git diff --stat` 输出为空、看不出异常。协议：先 `cp file /tmp/x.bak` 再变异，还原用 `cp` 回写；untracked 新文件 checkout 会直接报错（反而安全）。

## 3. 架构现状（SRP remediation 之后，别再往门面里塞东西）

- `src-tauri/src/lumen.rs`：3101 行 → **68 行门面 + 14 个运行时子模块**（`cache` / `capabilities` / `cli` / `detail` / `discovery` / `engine` / `error` / `mcp` / `runtime` / `status` / `sync` / `tone` / `tools` / `transport`，另含 `#[cfg(test)] test_support.rs`）；未使用的 LUMEN recipe 桥接（`lumen_get_recipe_cmd` / `lumen_apply_recipe_cmd`、`LumenRuntime::get_recipe`、前端 `toneToRecipe.ts` 与 `api.getLumenRecipe` / `applyLumenRecipe`）已在 PR #271 移除，保留活跃的 Rust `lumen::tone_to_recipe` / `recipe_to_tone` 与 `LumenRuntime::apply_recipe` 路径。
- `src-tauri/src/commands.rs`：1673 行 → **122 行门面 + 13 个子模块**（`apps` / `export` / `lumencmds` / `tone` / `scanner` / `settings` / `state` / `thumbnail` / `cullcheck` / `albumcmds` / `lrcatcmds` / `xmprw` / `xmprefresh`）。`AppState` / `ProgressThrottle` / `blocking` / `blocking_value` 等基础设施已在 #143 迁入 `commands/state.rs`；`check_cull_state_cmd`（`commands/cullcheck.rs`）与 `commands/settings.rs` 全部 6 个设置/会话命令已转为 `pub async fn`，通过 `blocking` / `blocking_value` 移入阻塞线程池（PR #292）。
- 后端数据与管线模块：
  - `src-tauri/src/scanner.rs`（含 `scanner/metadata.rs`、`scanner/real_smoke.rs`）—— 支持递归扫描子目录与 `include_subfolders` 持久化开关（PR #305）；单/双目录扫描阶段直接构建 O(1) stem 哈希索引解析 12 级成片变体优先级，`assemble_group` 零磁盘探测（PR #300）。
  - `src-tauri/src/lrcat.rs` —— `.lrcat` 导入在传入非空目录列表时将过滤下推至 SQLite（匹配 `AgLibraryFolder.id_local` 后按每批 500 分片 `IN (...)` 查询），避免全库扫描（PR #304）。
  - `src-tauri/src/thumbnail.rs`（含 `thumbnail/cache.rs`）+ `src-tauri/src/commands/thumbnail.rs` —— 内存索引快路径 + Tokio 异步信号量（`OwnedSemaphorePermit`）限流后再进 `spawn_blocking`（PR #303）。
  - `src-tauri/src/xmp.rs` —— 共享 XMP 序列化器通过 `escape_xml` / `unescape_xml` 转义 XML 实体并剔除 XML 1.0 非法控制字符，防注入且无双重转义（PR #283）。
  - `src-tauri/src/xmprefresh.rs` + `src-tauri/src/db.rs` —— 焦点刷新前按 500 分片批量预取游标（`lookup_xmp_cursors`），收尾单事务提交（`apply_xmp_refresh_batch`），安全比对删除并如实汇报失败（PR #299）。
  - `src-tauri/src/commands/xmprw.rs` + `src-tauri/src/taskgate.rs` —— `batch_update_metadata_cmd` 返回结构化 `BatchMetadataResult`（`succeeded` / `failed` / `cancelled`），成功项单事务推进 SQLite `xmp_cursor`（`upsert_xmp_cursors`），受 `TaskGate`（`Activity::BatchWrite`）互斥保护并支持 `cancel_metadata_batch_cmd` 取消与失败项重试（PR #276）；`update_rating_flag_cmd` 入口拒绝矛盾载荷 `(rating > 0, flag == "reject")`（PR #272）。
  - `src-tauri/src/watermark.rs` —— 边框水印（ADR-012）：宿主自绘、只对 JPEG、挂点在导出临时文件上；4 预设 + 字号 8–35；运行时读系统字体链（msyh.ttc 优先，**不打包**）。
- `src/App.tsx`：**1350 行 + 43 个自定义 hook**（含 #112 抽出的 `useScanSessionPolicy`、`useHistogramAnalysis`、`useRatingFlagSync` 等）；三个视口合计 **1265 行**（`PreviewViewport.tsx` 594 / `SplitCompareViewport.tsx` 344 / `BeforeAfterViewport.tsx` 327）。
- 前端共享层与交互架构：
  - `src/utils/viewportZoom.ts` —— 缩放几何**单一真值**；`src/utils/previewZoomStore.ts` 将预览缩放态移出 `App.tsx`（`createPreviewZoomStore` + `useSyncExternalStore` 由 `BottomBarZoomControls` 独占订阅），配合 `React.memo` 化的 `ThumbnailGrid` / `GridPhotoCell` 隔离高频缩放与调色重渲染（PR #287）。
  - `src/components/thumbnailLoader.ts` —— 缩略图前端 LIFO 队列（IPC 并发上限 8）+ `AbortSignal` 卸载取消（PR #303）。
  - `src/utils/viewportImage.ts` —— C2 RAW-only 规则：无 JPG 的 RAW 分组 `src` 必须为 `null`，**不回落 `.NEF`**。
  - `src/hooks/useZoomPan.ts` / `useDualZoomPan.ts` —— 绝对系拖拽，抓取偏移存 ref；`src/hooks/useViewportImage.ts`。
  - `src/utils/cullTransition.ts` —— 统一的星级/旗标互斥转换与 Lightroom 导入归一化规则，配合 `api.updateRatingFlag` 结构化参数强制显式传入配对 `jpgPath`（PR #272）。
  - `src/utils/sortPhotoGroups.ts` —— 内存排序与持久化升降序（`SortDirection`）及扩展元数据排序键（`flag` / `color_label` / `camera_model`），切排序不再重扫磁盘且保留选区与撤销栈（PR #286）。
  - `src/utils/recentFolders.ts` + `App.tsx`（`onDragDropEvent`）+ `SourceRow.tsx` / `ViewportEmptyState.tsx` —— 窗口拖放打开文件夹与最多 10 条最近文件夹历史（SQLite 持久化、Windows 路径大小写/斜杠不敏感 LRU 去重，PR #302）。
  - `src/utils/imageAnalysis.ts` + `src/hooks/useHistogramAnalysis.ts` + `src/components/HistogramPanel.tsx` + `PreviewViewport.tsx` —— 右侧栏实时 RGB/亮度直方图（60ms 滑杆防抖）与缩放同步的高光/暗部溢出叠加层（`J` 键切换，PR #298）。
  - `src/utils/shortcutCatalog.ts` + `src/hooks/useKeyboardShortcuts.ts` —— 快捷键方案预设切换（`left_hand` / `lightroom_classic`，持久化于 `AppSettings`/SQLite），`shortcutCatalog` 为唯一事实来源（PR #295）。
  - `src/utils/lensPresets.ts` + `src/hooks/useLensPresets.ts` —— 镜头快捷预设（ADR-013）：**纯逻辑与 IO 分开**；`sanitizeLensPresets([])` 返回空数组，删空后**不复种**出厂 6 条。
  - `src/index.css`（`.focus-ring-within` / `.focus-ring-within-input`）+ `src/styles/focus-ring-within.test.mjs` —— `<label>` 包裹原生 radio/checkbox 及输入容器的共享焦点环工具类（PR #279）。
- hooks 内部直接调 `useToast()` 是既定模式，不要往上传回调。
- 测试规模（2026-12 `master`）：Rust 约 621 个测试函数（含 34 例真机/外部依赖 `#[ignore]` 用例）/ 前端 147+ 测试文件、1657+ 用例。

### 导出域规则（2026-10 UX 审计后固化，见 `.plan/export-ux-audit-2026-10-17.md`）

- **两条硬约束**：部分失败绝不伪装成功（`role="alert"` vs `role="status"` 是语义分工）；**取消 ≠ 失败**。
- **live region 独占**：进度条独占 `[aria-live="polite"]`；静态说明用 `aria-describedby`，不要再声明 `aria-live`。
- **disabled 按钮不可聚焦**：挂在它身上的 `title` / `aria-describedby` 键盘与读屏都拿不到。给禁用按钮的解释必须**常驻画在屏幕上**（footer 状态区），不能只放 title。
- **组 ≠ 文件**：`candidates` 数照片组；`exported` 按文件 +1（`src-tauri/src/commands/export.rs`）。复制模式 1 组 = RAW + XMP + JPG 最多 3 个文件。前端口径真值是 `useExportForm` 的 `expectedFileCount`，改后端复制逻辑时必须同步。
- **导出弹窗关闭态跳过派生计算（PR #290）**：`BatchExportModal` 向 `useExportForm` 传 `enabled: isOpen`；弹窗关闭时跳过全量 `filter` / `reduce` 计算，同时通过 `useLayoutEffect` 保留最近一次开启态快照，保证退场淡出计数稳定不归零。
- **`flag` 与 `rating` 是独立字段**（`CullFlag = 'none'|'pick'|'reject'`）。任何按 rating/类型筛的范围档都必须带 `flag !== 'reject'` 守卫——淘汰是删除意图，绝不能换个档位被导出。
- **原子覆盖与路径安全**：`fs::rename` 在 Unix 是 `rename(2)`、Windows 是 `MOVEFILE_REPLACE_EXISTING`，都原子替换已存在目标，无空窗。覆盖开关默认 `false`；Rust 命令用 `overwrite: Option<bool>` + `unwrap_or(false)`，老前端不传保持旧行为。成片导出在拼接目标/临时路径前通过 `validate_export_base_name`（`src-tauri/src/commands/export.rs`）校验 `base_name` 为单段普通文件名，拒绝 `..`、路径分隔符、盘符/UNC 与 NUL 字节（PR #289）。
- **清单兼容**：`ExportManifest`（`src-tauri/src/commands/export.rs`）新增字段一律配 `skip_serializing_if`（bool 用自写的 `is_false`，`std::ops::Not::not` 收值不收引用会类型不匹配）。`EXPORT_MANIFEST_NAME = ".gallery-export.json"` 前后端两处定义必须一致。
- **水印契约（ADR-012，2026-10-19）**：水印只对 JPEG 生效（`formatUsesWatermark`）；manifest 的 `watermark: Option<bool>` + `warning: Option<String>` 是**可省字段**——没要求水印的批次两个键整个不出现，`Some(false)` 才是「要求了但没加上」，**刻意不复用 `error`**（那意味着导出失败，而水印只是装饰）；`api.batchRenderExport` 的 `watermark` 参数（TS 第 7 参 / Rust 第 9 参）没勾 / `enabled:false` 都**不传键**（「键不存在」正是清单要记录的状态，`src/services/api.test.ts` 锁着）；水印 EXIF 走 `read_exif_preferring_jpg`（`src-tauri/src/scanner/metadata.rs`，配对 JPG 优先，0.14ms vs RAW 11.1ms，全项目唯一顺序）。
- **打开目录用 `open_folder_cmd`（opener 插件）**，不要走 `cmd /c start "" <path>`——路径含 `&` / `^` 会被 cmd 重新解析。

### 单一归属（新增代码的落脚点）

复制粘贴前先查下表；新代码收敛到既有归属，而不是再造副本（同 IdleJot 的 §2.5，本仓版）：

| 关注点 | 唯一归属 |
|---|---|
| 视口缩放几何 | `src/utils/viewportZoom.ts` |
| 预览缩放外部状态 | `src/utils/previewZoomStore.ts`（`useSyncExternalStore` 隔离高频缩放，不塞回 `App.tsx`） |
| RAW-only 的 `src` 规则 | `src/utils/viewportImage.ts`（无 JPG 的 RAW 分组 `src` 必须为 `null`，不回落 `.NEF`） |
| 拖拽 / 缩放交互 | `src/hooks/useZoomPan.ts` / `src/hooks/useDualZoomPan.ts` |
| 缩略图调度与限流 | `src/components/thumbnailLoader.ts`（前端 LIFO + `AbortSignal`）+ `src-tauri/src/commands/thumbnail.rs`（后端信号量） |
| 星级/旗标互斥转换 | `src/utils/cullTransition.ts`（前端）+ `src-tauri/src/commands/xmprw.rs`（后端边界守卫） |
| 照片分组内存排序 | `src/utils/sortPhotoGroups.ts`（排序键与升降序） |
| 最近文件夹历史 | `src/utils/recentFolders.ts`（Windows 路径不敏感 LRU） |
| 像素分析与直方图 | `src/utils/imageAnalysis.ts` + `src/hooks/useHistogramAnalysis.ts` |
| 快捷键目录与方案预设 | `src/utils/shortcutCatalog.ts`（`left_hand` / `lightroom_classic` 单一事实来源） |
| 焦点环工具类（容器/标签） | `src/index.css`（`.focus-ring-within` / `.focus-ring-within-input`）+ `src/styles/focus-ring-within.test.mjs` |
| XMP XML 读写与实体转义 | `src-tauri/src/xmp.rs`（`escape_xml` / `unescape_xml`） |
| 导出文件数口径与开关门控 | `src/hooks/useExportForm.ts` 的 `expectedFileCount` / `enabled`（后端 `src-tauri/src/commands/export.rs` 的 `exported` 必须同口径） |
| 导出清单兼容与文件名校验 | `src-tauri/src/commands/export.rs` 的 `ExportManifest`（新字段一律 `skip_serializing_if`）与 `validate_export_base_name` |
| 边框水印 | `src-tauri/src/watermark.rs`（ADR-012，只对 JPEG） |
| 镜头快捷预设 | `src/utils/lensPresets.ts`（纯逻辑）+ `src/hooks/useLensPresets.ts`（IO） |
| 门禁清单 / 执行器 | `scripts/gates.json` + `scripts/run-gates.mjs`（**不要在别处再写一份命令数组**） |
| 迭代流程细则 | `doc/ISSUE_GUIDE.md` / `doc/PR_GUIDE.md` |

## 4. 环境坑（每个都真实踩过）

- **WebView2 崩溃红线（踩过两次：10-15、10-17）**：`main.rs` 只在 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` **未设置**时才写 `--in-process-gpu`。任何地方裸 set 这个变量都会把它抹掉 → GPU 子进程 STATIC_INIT 连崩 → 浏览器进程自杀 → 白屏 + `msedgewebview2 has stopped working`。加参数**必须**走 `e2e/lib/app.mjs` 的 `webviewArgs()`（显式前置 `--in-process-gpu`）。
- **e2e 只有应用内驱动这条路能跑**：本机 WebView2 CDP 只服务第一个请求，废弃的 Playwright/CDP 套件（`e2e/run.mjs`、`e2e/lib/harness.mjs`、`e2e/suites/`）已在 PR #246 移除。真窗口用例统一走 `e2e/run-inapp.mjs` + `src/devtools/e2eRunner.ts` + Vite `/__e2e_log`（`npm run e2e:render` / `e2e:preset` / `e2e:detail` / `e2e:ui` / `e2e:external` / `e2e:engine` / `e2e:session` / `e2e:thumb`）。
- **vitest Windows pool 竞态**：必须 `--pool=vmForks`（`vitest.config.ts` 有注释）。
- **shebang + CRLF 会让 vitest 炸出无栈 SyntaxError（2026-11-01 首次 CI 实证）**：`autocrlf` 检出的 `.mjs` 若首行是 `#!...`，vitest 模块管线吐 `SyntaxError: Invalid or unexpected token`（不带任何栈），而 `node --check`、esbuild、原生 import 全都能过——极易误判为文件损坏。对策两条：`scripts/*.mjs` 一律不带 shebang（调用点全是显式 `node`）；`.gitattributes` 强制 `*.mjs text eol=lf`。用例锁在 `scripts/gates.test.mjs`。
- **clippy 的 "error deleting lock file 拒绝访问 (os error 5)" 是 incremental 锁环境噪音**，不是 lint。判断干净要先 grep 掉它，再看有无源码告警。
- **性能结论必须 release 口径**：`image` crate 内置 JPEG 编码器对优化级别极敏感——同一条 24MP 水印路径 debug 10.9s vs release **616ms**（差 18 倍）。任何写进文档的耗时数字都要 `cargo test --release` 实测，debug 数字只在调试时看。
- **`cargo test` 并发全量时 `syncqueue::burst_writes_once_with_latest_value`（400ms 合并窗口计时）会假红**，单独重跑即过。判断测试真假先隔离复跑，别急着改实现。
- **Rust `#[tauri::command]` 宏不随 glob 导入传递**：`lib.rs` 的 `generate_handler` 必须写 `commands::xxx_cmd` 限定路径；子模块宏要在 `commands.rs` 逐个显式转发（含 `__cmd__` 与 `__tauri_command_name_` 符号）。
- **子模块命名避让**：`xmprw`（不叫 xmp）、`lumencmds`（不叫 lumen）。
- **Tauri v2 ACL**：`core:window:default` 的 28 项权限**不含** `allow-destroy` / `allow-close`。前端 `preventDefault()` 后调 `appWindow.destroy()` 必须在 capabilities 里显式授 `core:window:allow-destroy`，否则窗口被拦住且永远关不掉。jsdom mock 抓不到这类问题，只能真窗口验。
- **Tauri 命令参数即 IPC 契约**：参数多了触发 `too_many_arguments` 时加 `#[allow]` + 注释，不要为闭嘴去拆结构体（会连带改前端调用形状）。
- **Tauri 同步命令会阻塞 UI 主线程（PR #292）**：涉及磁盘 IO、SQLite 锁等待或 `LumenRuntime` 锁竞争的命令一律写为 `pub async fn` 并通过 `commands::blocking` / `blocking_value` 移入阻塞线程池，避免卡顿 WebView2 主线程。
- **sidecar 产物不在版本库、锁文件在（issue #73 / #75）**：`src-tauri/binaries/lumen-cli/`（1150 个文件 / 190,420,760 字节）被 `.gitignore` 忽略，干净检出里**没有**它；入库的是 `src-tauri/sidecar.lock.json`，钉住版本、exe 哈希、目录文件数与 `contentSha256`。自 issue #75 起引擎不再随主安装包分发，改为应用运行时从独立 prerelease 资产下载校验；因此 `beforeBuildCommand` 里的 `scripts/prepare-sidecar.mjs` 在本地**无**产物时正常打印提示并放行（exit 0），仅在本地**存在**产物时 fail-closed 逐项校验。本地调试需要放一份时：
  ```bash
  $env:LUMEN_SIDECAR_SRC="<产物目录>"; node scripts/prepare-sidecar.mjs   # 复制 + 校验
  node scripts/prepare-sidecar.mjs --fetch                                  # 查看运行时拉取与本地放置说明
  ```
  只有**有意更换产物**才允许 `node scripts/prepare-sidecar.mjs --update-lock`，且必须核对来源并说明理由；门禁 `check-sidecar-lock.mjs` 会在产物在盘时逐项比对，不一致即红。

## 5. Commit 与发布

### Commit message

- 格式 `type(scope): 中文摘要（issue #NN）` + 正文。**三处带 issue 号**：分支名、PR 标题、commit。正文实际沿用仓库习惯：中文要点列表（`- ` 起头），说清**为什么这么改**与实测数字，不要只列改了哪些文件；参考 `git log` 里 `feat(album)` / `docs(album)` 那几篇。
- **逐个 `git add <file>`**，禁止 `git add .` / `-A` / 目录批量；提交前跑 `npm run gates`（见红线 1），push 前确认 `git status` 干净。
- Commit message 里**禁止** `Co-Authored-By:` 行——`.githooks/commit-msg` 会直接拦下；同一钩子也校验首行格式。

### 发布流程（issue #314 / #328：push master 自动计算时间戳版本并发布）

> **自动发版（主路径，学 abdm-rs）**：合并 PR 到 `master`（或直接 push master）即触发 `.github/workflows/release.yml`；**不再手工 bump 版本号，也不再推 `v*` tag 触发**。
>
> - **版本号格式**：UTC+8 时间戳 `yyyy.MMdd.HHmm`，三段都**去前导零**（如 `2026.1229.1205` / `2026.105.905` / `2026.101.0`）；`v<version>` tag 已存在则按分钟 +1 直到空闲。不要改成 abdm-rs 的零填充秒级 `yyyy.MMdd.HHmmss`：Tauri 用 `semver::Version` 解析 `tauri.conf.json` 与 `updater.json`（禁止前导零），且 Windows PE 版本资源每段仅 16 位（`patch > 65535` 会溢出），所以这里用分钟精度（每段 ≤ 65535、严格 semver、整数值随时间单调，旧版本 `2.0.21` → 时间戳版本仍可升级）。
> - **workflow 步骤**：`npm ci` 后运行 `node scripts/release-version.mjs --apply --github-output $env:GITHUB_OUTPUT` 计算并写入 `package.json`、`package-lock.json`（两处根版本）、`src-tauri/tauri.conf.json`（**只写 runner 工作区，不提交回 master**；仓库保留上次时间戳基线供本地构建与 `check-version-sync`，`Cargo.toml` lib 版本恒 `1.0.0` 不跟随）；随后复用 `node scripts/release.mjs --publish`：真窗口 e2e → 签名构建（私钥来自仓库 secret `TAURI_SIGNING_PRIVATE_KEY` = 本地 `updater.key` 的内容）→ 幂等 tag / REST draft Release / **只传 NSIS setup.exe** / digest 与 latest 复核 → **最后**提交并 push `updater.json` 到 master（老客户端读 master 的 raw 地址，先发 Release 再推清单以消除 404 空窗）。`GITHUB_TOKEN` 推送的 `updater.json` 提交不会再次触发本 workflow。
> - **发版说明**：`workflow_dispatch` 的 `notes` 优先；否则由 `git log <上个 tag>..HEAD`（排除 merge 与 updater 回写提交）自动生成 `## 更新内容`；再空用 `release.mjs` 默认文案。
> - **手动触发**：`gh workflow run release.yml` 可手动跑同一链路（`-f dry_run=true` 只演练 e2e+构建+签名、不发布不推清单；`-f notes="..."` 覆盖文案；`SKIP_E2E=1` 只允许在明确留痕时用，CI 工作流不设置）。
>
> 本地只构建不发布：`node scripts/release.mjs`（不带 `--publish`）；本地 `node scripts/release.mjs --publish` 仍可用（优先读 env `TAURI_SIGNING_PRIVATE_KEY`，否则读本地 `updater.key`），但要求目标版本提交已在 `origin/master`——而 push master 本身已触发 CI，所以优先看 Actions 结果，不要在本地与 CI 抢着发同一版本。

> **发版前 sidecar 校验（issue #75）**：主安装包已不再打包 `lumen-cli`（改为运行时下载）；若本地 `src-tauri/binaries/lumen-cli/` 存在产物，`node scripts/prepare-sidecar.mjs` 必须打印「与锁文件一致」，不一致时**禁止发版**（避免把旧引擎误带入本地对照）；若本地无产物则脚本自动跳过放行。

**发布脚本细节**：

- **发版前必跑真窗口 e2e**：`scripts/release.mjs` 会先跑 `npm run e2e:ui`（ui-contract），**红则中止**、不产出 `updater.json`；确需跳过只能用 `SKIP_E2E=1` 并在发布输出留痕。
- 签名构建 + 发布后半段（thin LTO 首编约 12 分钟）：自动发版/workflow 已封装；手工执行时先 `node scripts/release-version.mjs --apply` 写入时间戳版本并提交 push，再在 master 上跑 `node scripts/release.mjs --publish`（`RELEASE_NOTES` 会写进 `updater.json` 的 `notes`，缺省为「🚀 应用有新版本发布啦！」；不带 `--publish` 只构建）。
- 构建之后自动接续：校验 `master` 分支与 `updater.json` 版本/远端签名 → 确认目标提交已在 `origin/master` 并打 annotated tag 推送 → REST 建 draft Release（`gh release create` 在本项目的 GraphQL 会返回 EOF）→ **只传 NSIS setup.exe**（MSI 不传）→ 置为已发布（`draft=false`）→ 核对资产 digest 与 `releases/latest` → **最后**提交 `updater.json`（仓库根，tracked）并 push `origin/master`。末尾打印结构化终态：
  ```
  version=<timestamp> / tag=v<timestamp> -> <sha> / release=<url> / asset=<name> size=<bytes>
  digest=sha256:<hex> match=yes|no / latest=v<timestamp> match=yes|no / status=PUBLISHED|FAILED
  ```
  **失败即非 0 退出**并打印 `stage=<步骤>`（`release` / `asset` / `publish` / `verify` 任一阶段失败都不会把 `updater.json` 推到 `origin/master`）；**只允许在 `master` 分支执行**（tag 打在 HEAD、清单必须进 master，其它分支直接中止）。幂等——重跑会按既有 tag / Release / 资产 digest / `origin/master` 清单签名跳过已完成步骤（清单除 `pub_date` 外没变化时沿用旧 `pub_date`）。但构建产物不可逐字节复现：**重建产物的签名或 digest 与已发布版本不一致时，脚本在推送 `updater.json` 前即中止、不 push 任何东西**——这种情况请用新的时间戳版本重发（`release-version.mjs` 会避开已占用分钟），而不是硬重跑。
- 手工退路（Actions 不可用）：签名私钥 `updater.key` 为 gitignored；手工建 Release 时 tag/文件名必须与当次时间戳版本一致（`v<version>`、`gallery-culling_<version>_x64-setup.exe`），**务必先发 Release 再推 `updater.json`**；发布后核对 `releases/latest` 指向与资产 digest。

## 6. 文档索引

| 文件 | 内容 |
|---|---|
| `doc/ISSUE_GUIDE.md` | 怎么发 issue：正文四要素、复现命令与 `needs-repro`、关闭方式、模板 |
| `doc/PR_GUIDE.md` | 怎么开 PR：拆分命名、正文分段、基线验证、门禁改动与独立复核、合并条件、对账与回签 |
| `scripts/gates.json` | 门禁清单**唯一事实来源**（§0.1 的生成段由它渲染） |
| `scripts/check-gate-change-review.mjs` | 门禁链改动披露闸门：PR 改动命中门禁链时，正文必须有 `## 门禁改动` 段 + 段末独立复核结论（issue #8） |
| `scripts/check-pr-parity.mjs` | CI 等价复跑：在被推送 sha 的干净检出里跑同一份清单（issue #8） |
| `.plan/iteration-workflow-2026-11-01.md` | issue #6 的实施方案（移植对照表、门禁契约、测试计划） |
| `.plan/iteration-workflow-gates-2026-11-01.md` | issue #8 的实施方案（披露闸门、parity、时点边界） |
| `.plan/export-ux-audit-2026-10-17.md` | 导出 UX 审计：14 条 finding、评分 6/10、修复依据 |
| `.plan/execution-log-2026-10-14.md` | 16-18 节是 FE-03b/FE-06/FE-07 全程记录 |
| `.plan/remediation-verification-ledger-2026-10-13.md` | 62 项逐条裁决台账 |
| `.plan/adr-001` – `adr-013` | 十三份 ADR（旗标存储 / 写盘合并 / 色标 / 撤销栈 / 查询筛选 / 套用调色 / 任务互斥 / XMP 增量 / RAW 1:1 / 选片集 / LR 导入 / 宿主水印 / 镜头预设自定义），每份含「代价与风险」 |
| `.plan/lens-presets-custom-2026-11-01.md` | issue #4 的实施方案（存储选型对比、契约、测试计划） |
| `.plan/rendered-export-design-2026-10-17.md`、`rendered-export-ux-ui-plan-2026-10-17.md` | 成片导出设计与 UX 方案 |
| `docs/PIPELINE.md` | 协作管线规范指针（权威源见 `PIPELINE_HOME/PIPELINE.md`） |
| `docs/lumen-benchmark-2026-10-18.md` | 与 LUMEN 的 26 项能力对照矩阵（含「读法」与 10-19 更新行） |
| `src-tauri/sidecar.lock.json` | `lumen-cli` 运行时下载引擎包与本地对照产物的版本/哈希锁文件（issue #73 / #75） |
| `scripts/release-version.mjs` | 自动发版时间戳版本号（UTC+8 `yyyy.MMdd.HHmm` 去前导零；issue #328）的计算与三份 JSON 四处版本写入 |
| `.handoffs/` | 交接文档 |
| `e2e/README.md` | 真窗口 e2e 应用内驱动说明（`e2e/run-inapp.mjs` 全场景与断言期望表） |

## 7. 工作习惯

- 改前先读相关文件的现状与注释——本项目注释密度高，多数「为什么」都写在代码旁边，别靠猜。
- 修 bug 前先确认测试网：没有能红的用例就先补，再修。
- 新增行为同时更新四档测试里对应的那几档；Rust 侧新命令至少一条集成式单测（真文件系统 tmpdir，不用 mock fs）。
- 语义化中文文案：错误提示要给「下一步怎么办」，不要只报状态码。

<!-- pipeline:begin -->
规范等级: L1
PIPELINE_HOME: $env:PIPELINE_HOME
检查命令: pwsh "$env:PIPELINE_HOME\scripts\pipeline-check.ps1" -Repo . -Level L1
三条红线: 先开 issue 再动手（PIPE-ISSUE-001）；一个 PR 必须有一个不同会话的 Reviewer 书面 approve（PIPE-ROLE-003）；回签通过才能关单（PIPE-MERGE-005）。
规则正文以 PIPELINE_HOME/PIPELINE.md 为唯一权威源（PIPE-GOV-001）；本仓库操作细则见 §0 与 doc/。
<!-- pipeline:end -->
