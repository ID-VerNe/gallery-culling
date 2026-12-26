[English Version](README.md)

# 快速选图工具 (Gallery Culling) — Tauri 2.0 原生极速版

一个基于 **Tauri 2.0 + Rust + React 19 + TypeScript** 构建的高性能 Windows 桌面选片应用。专为摄影师与图像资产管理工作流打造，可毫秒级加载数千至上万张照片，自动配对浏览 JPG 与相机 RAW 原片，支持 1–5 星级打分、保留/淘汰旗标、五色色标、实时 RGB 直方图与高光/暗部溢出警告、双图并排联动对比、无损调色面板，并与 Adobe Lightroom / Capture One 的 `.xmp` 侧边栏及 `.lrcat` 目录无缝互通。

---

## 核心特性

### 文件夹加载与照片配对
*   **一键自动识别与双源目录：** 点击「打开文件夹」即可自动识别纯 JPG、纯 RAW 或混合目录并填入扫描源，也支持手动分别指定 JPG 与 RAW 目录。
*   **窗口拖放与最近文件夹历史：** 直接将文件夹拖入应用窗口即可立即打开并扫描；顶栏与空状态均提供**最近文件夹**快捷入口（最多保存 10 条历史记录，支持单条移除与清空，持久化存储于本地 SQLite）。
*   **递归扫描子目录：** 顶栏提供**包含子目录**开关（设置持久化），开启后可递归遍历最多 8 层嵌套子文件夹，并自动跳过隐藏目录。
*   **RAW 与 JPG 智能配对：** 忽略大小写自动将同名 `JPG` / `JPEG` / `PNG` / `WEBP` 与主流相机 RAW（`ARW`、`CR2`、`CR3`、`NEF`、`DNG`、`ORF`、`RW2`、`RAF`、`PEF`、`SR2`、`SRF`、`X3F`）配对关联。
*   **智能直立方向渲染：** 自动解析 EXIF Orientation 方向信息并无损校正，竖拍人像始终保持直立显示。

### 高密度宫格、筛选、排序与检索
*   **右侧 3 / 4 列虚拟化宫格：** 基于 `@tanstack/react-virtual` 虚拟化渲染，万张照片 60 FPS 丝滑滚动；支持多种宫格多选方式（`Ctrl/⌘ + 点击`、`Shift + 点击`、`Ctrl/⌘ + A`、`Shift + ↑/↓`、`Shift + A/D`）。
*   **内存即时排序与方向切换：** 支持按**拍摄时间**、**文件名**、**星级**、**标记状态**、**色标**、**相机型号** 6 种维度内存即时排序，并提供可持久化的**升序 / 降序**一键切换，无需重扫目录。
*   **带实时计数的筛选档位：** 支持按全部照片、仅已保留 (Pick)、已淘汰 (Reject)、未标记、★3 星以上、★5 星精选以及 5 种色标（红 / 黄 / 绿 / 蓝 / 紫）筛选，实时展示各档数量。
*   **宫格结构化筛选语法：** 在宫格搜索框（`Ctrl/⌘ + F`）中可与顶部档位叠加使用高级筛选条件：
    *   `rating>=3`、`flag:pick`、`label:red`、`picked` / `rejected` / `unflagged`、`edited`
    *   `name:DSC0*`、`ext:arw`、`folder:2024`
    *   EXIF 条件：`iso>=3200`、`aperture>=2.8`、`shutter<=1/500`、`focal>=85`、`camera:sony`、`lens:85mm`
    *   任意条件前加 `-` 取反（如 `-flag:reject`）。

### 多模式检视与对比
*   **单图、双图对比 (A/B) 与前后对照视图：**
    *   **双图对比 (`C`)：** 同屏对比对焦清晰度与面部表情；鼠标左键拖拽自由平移并保持双图像素级同步；双击在适应窗口与 250% 放大之间切换；支持锁定基准图（`Q` / `Shift+Q` / `B` / `空格`）及左右互换（`S`）。
    *   **前后对照 (`T`) 与按住看原片 (`V`)：** 直观对照调色/精修前后效果，或按住 `V`（LR 方案下支持 `\`）临时查看原片。
    *   **RAW 1:1 细节检视 (`Z`)：** 一键切换 1:1 像素级细节放大（纯 RAW 照片按需调用 LUMEN RAW 真实解码）。
*   **多步撤销与重做：** 支持最多 50 步撤销（`Ctrl/⌘ + Z`）与重做（`Ctrl/⌘ + Shift + Z`），覆盖星级、旗标与色标改动，批量操作合并计为一步。

### 调色面板、直方图与 LUMEN RAW 引擎
*   **右侧栏实时 RGB / 亮度直方图与溢出叠加层：** 调色面板顶部展示实时 R / G / B 及 Rec. 709 亮度直方图，支持独立切换**暗部溢出（蓝色）**与**高光溢出（红色）**警告百分比与视口叠加层（快捷键 `J`）。
*   **无损调色面板 (`E`)：** 提供曝光、阴影、高光、色温、色调、对比度 6 项滑杆与一键**自动调色**；支持开启**调色自动保存**（停止拖动约 400ms 自动落盘至 `.xmp` 及 `.lumen`），并可将当前调色批量套用到多选照片。
*   **LUMEN RAW 引擎与 Luminar AI 联动：** 可选接入 `lumen-cli` 引擎（支持按需自动下载与 SHA-256 锁校验，或手动指定本地路径），提供 RAW 真实解码预览、内置预设、GPU / AI 区域蒙版（天空、主体、人像、背景、前景、顶部、底部、边缘）以及与 LUMEN RAW 的评级同步；同时支持 **Luminar AI** 精修往返与 **Photoshop** 外部打开（`W`）。

### XMP 互通、Lightroom 导入、选片集与导出
*   **XMP 双向与增量刷新：** 星级、保留/淘汰旗标、色标与调色参数实时写入标准 `.xmp` 侧边栏。切回应用窗口时自动触发（或点击「读 XMP」手动触发）基于 mtime 预筛的增量读取；若外部与本地改动冲突，弹出冲突裁决对话框交由用户决定。
*   **Lightroom Classic 目录导入 (`.lrcat`，只读)：** 直接从 `.lrcat` 目录将评级、旗标与色标对齐导入当前文件夹，绝不修改原库文件（自动跳过虚拟副本；LR 运行中自动连同 `-wal`/`-shm` 复制副本读取；默认关闭覆盖以保护本地新标记）。
*   **跨目录选片集 (`.galleryalbum`)：** 将当前筛选或多选的跨目录照片保存为便携的 `.galleryalbum` 清单（相对路径优先，单本最多 2,000 张，原子写入，打开时自动生成缺失文件报告）。
*   **手动镜头元数据录入与自定义预设 (`G`)：** 为无触点手动/转接镜头快速录入镜头型号、焦距与光圈，内置并支持自定义持久化镜头预设，一键批量同步至 `.xmp`（当前照片 / 当前筛选集 / 全部扫描照片）。
*   **批量导出 (`Ctrl/⌘ + E`)：**
    *   **原片复制模式：** 一键将保留、指定星级或当前筛选结果的 RAW、JPG 与 XMP 侧边栏复制到目标目录，支持原子覆盖开关并生成 `.gallery-export.json` 导出清单。
    *   **调色成片模式：** 通过 LUMEN RAW 渲染输出 **JPEG**、**TIFF** 或 **DNG** 成片，支持长边档位（`原始`、`4096 px`、`2560 px`、`1600 px`）与 JPEG 质量（50–100）配置。
    *   **JPEG 边框水印：** 宿主自绘 EXIF 边框水印（仅 JPEG），提供 4 套配色预设（**画廊白**、**暗夜黑**、**暖旅卡其**、**鼠尾草绿**）与 8%–35% 边框高度调节。

### 性能与架构亮点
*   **缩略图 LIFO 队列与后端异步信号量：** 前端采用 LIFO 优先队列（并发上限 8，快速滚动卸载格子时通过 `AbortSignal` 自动取消离屏排队请求），配合后端 `tokio::sync::Semaphore`（8 并发许可）、EXIF/RAW 内嵌预览极速提取、`fast_image_resize` SIMD 下采样与持久化磁盘缓存。
*   **扫描期单遍精修变体索引：** 目录扫描阶段单遍建立精修成果（如 Luminar AI / Photoshop 导出图）的确定性优先级索引。
*   **SQLite 下推过滤 `.lrcat` 导入：** 导入 Lightroom 目录时先解析目标 `AgLibraryFolder` ID 并下推至 SQLite `IN (...)` 查询，避免全库扫描。
*   **批量化 XMP 增量刷新：** 批量预取游标并在单事务内提交刷新结果，大目录刷新耗时极低。
*   **本地会话记忆与应用内自动更新：** 内嵌 SQLite (`rusqlite`) 持久化目录会话、最近文件夹、自定义镜头预设与全部设置；内置 `tauri-plugin-updater` 支持签名自动更新。

---

## 快捷键说明

应用默认采用**左手单手方案**，选片全程右手无需离开鼠标；同时在**设置**中提供 **Lightroom Classic 兼容方案** 一键切换（保存后立即生效，底栏速查与 `F1` / `?` 快捷键帮助弹窗同步更新）。

### 默认左手单手方案 (`left_hand`)

| 分组 | 按键 | 功能 |
|---|---|---|
| **浏览** | `A` / `D` | 上一张 / 下一张 |
| | `↑` / `↓` | 宫格内跨行移动 |
| | `Shift + ↑/↓` 或 `Shift + A/D` | 宫格内按行 / 逐张扩展多选区域 |
| | `Ctrl/⌘ + F` | 聚焦宫格搜索框 |
| | `Ctrl/⌘ + A` | 宫格内全选 |
| | `W` | 使用 Photoshop 或系统默认程序打开当前照片/RAW |
| **标记** | `1` ~ `5` | 打 1–5 星（再按一次同星取消） |
| | `R` | 清除星级与旗标 |
| | `F` | 标记保留 (Pick，绿标) |
| | `X` | 标记淘汰 (Reject，红标) |
| | `Shift + 1` ~ `5` | 色标：红 / 黄 / 绿 / 蓝 / 紫（再按一次取消） |
| | `Ctrl/⌘ + Z` | 撤销上一步（最多 50 步，批量操作算一步） |
| | `Ctrl/⌘ + Shift + Z` | 重做 |
| | `Ctrl/⌘ + E` | 打开批量导出弹窗 |
| **视图** | `C` | 切换单图 / 双图对比模式 |
| | `T` | 切换前后对照视图 |
| | `E` | 打开 / 关闭调色面板 |
| | `Z` | 切换 1:1 细节放大 |
| | `V`（按住） | 临时查看原片 |
| | `J` | 切换高光 / 暗部溢出警告叠加层 |
| | `F1` | 打开 / 关闭快捷键帮助 |
| | `Esc` | 关闭弹窗 / 调色面板，或清空宫格搜索 |
| **对比与元数据** | `Q` | 将左图设为对比基准（再按取消） |
| | `Shift + Q` | 将右图设为新基准 |
| | `B` | 切换基准（有基准则取消，否则钉左） |
| | `空格` | 将当前照片设为对比基准（再按取消） |
| | `S` | 左右对比照片互换 |
| | `G` | 打开手动镜头元数据编辑器 |

### Lightroom Classic 兼容方案 (`lightroom_classic`)

在设置中切换为 **Lightroom Classic 兼容** 后，在保留左手键位的基础上额外启用以下 Lightroom 习惯键位：

*   `←` / `→`：上一张 / 下一张
*   `P`：标记保留 (Pick)
*   `U` / `0`：清除星级与旗标
*   `6` ~ `9`：色标：红 / 黄 / 绿 / 蓝（`Shift + 1` ~ `5` 仍可用，含紫色）
*   `\`（按住）：临时查看原片
*   `/`：聚焦宫格搜索框
*   `?`：打开 / 关闭快捷键帮助

### 鼠标手势
*   **滚轮：** 以指针为中心缩放
*   **左键拖拽：** 平移画面（双图对比模式下左右联动）
*   **双击：** 在适应窗口与 250% 缩放之间切换
*   **`Ctrl/⌘ + 点击` / `Shift + 点击`：** 宫格多选与范围连选

---

## 设置项一览

点击顶栏右上角齿轮按钮进入**设置**，可配置以下选项：
*   **快捷键方案：** 左手单手方案（默认）/ Lightroom Classic 兼容。
*   **Photoshop 可执行程序路径：** 配置 `W` / 外部打开使用的 Photoshop 路径（留空则使用系统默认程序）。
*   **缩略图默认生成尺寸：** 100–600 px（默认 `200` px）。
*   **调色自动保存：** 开启后拖动调色滑杆停止约 0.4 秒自动写入 `.xmp`（引擎可用时同时写 `.lumen`）。
*   **LUMEN RAW 引擎：** 开关引擎、指定 `lumen-cli.exe` 路径、实时测试连接、开启 GPU / AI 蒙版选项以及从 LUMEN RAW 同步评级。
*   **关于与更新：** 查看当前版本号、手动检查更新或恢复已跳过版本的更新提示。

---

## 架构技术栈

*   **目标平台：** Windows（WebView2，NSIS 安装包）
*   **桌面框架：** Tauri 2.0（`tauri` 含 `protocol-asset`、`plugin-dialog`、`plugin-opener`、`plugin-process`、`plugin-updater`）
*   **后端核心：** Rust（`image`、`tiff`、`fast_image_resize`、`ab_glyph`、`kamadak-exif`、`rusqlite`、`trash`、`rayon`、`tokio`、`sha2`、`uuid`、`reqwest`、`zip`）
*   **前端框架：** React 19、TypeScript 5.7、Vite 6、Tailwind CSS 3、`@tanstack/react-virtual`、`lucide-react`
*   **测试体系：** Vitest 4（`jsdom` + Testing Library）、Cargo 单测与集成测试、应用内 WebView2 E2E 驱动
*   **包管理器：** `npm`

---

## 开发、测试与构建

### 先决条件
*   **Node.js** >= 18（推荐 v20+ / v22）
*   **npm** >= 10（随 Node.js v20+ 附带）
*   **Rust** >= 1.77.2（`rustc` 与 `cargo`）

### 快速启动

1.  克隆仓库：
    ```bash
    git clone https://github.com/ID-VerNe/gallery-culling.git
    cd gallery-culling
    ```
2.  安装前端依赖：
    ```bash
    npm install
    ```
3.  启动 Tauri 开发环境：
    ```bash
    npm run tauri dev
    ```

### 测试与门禁校验

本地与 CI 共用同一份门禁清单（`scripts/gates.json`）：

```bash
npm run gates                 # 全量门禁：静态检查 + Vitest + cargo test
npm run gates:static          # 快速静态门禁（tsc、样式/版本/一致性/fmt 基线校验）
npm run parity                # CI 等价复跑（在临时干净 worktree 中执行门禁）
npm test                      # 前端单元与组件测试（Vitest）
cd src-tauri && cargo test    # Rust 后端单测与集成测试
```

Windows 真窗口应用内 E2E 场景（需在桌面 WebView2 环境下运行）：
```bash
npm run e2e:ui                # UI 契约检查
npm run e2e:render            # 调色成片导出场景
npm run e2e:preset            # LUMEN 预设场景
```

### 编译打包 (Release Build)

```bash
npm run tauri build
```
编译生成的便携版 `.exe` 与 NSIS 安装程序将输出在 `src-tauri/target/release/`。

如需产出带签名并生成自动更新元数据（`updater.json`）的正式发版包：
```bash
npm run release                      # 签名构建（等价于 node scripts/release.mjs）
node scripts/release.mjs --publish   # 签名构建、创建 GitHub Release、上传 NSIS 安装包并更新 updater.json
```

---

## 许可证

本项目采用 MIT 许可证 — 详情请参阅 [LICENSE](LICENSE) 文件。
