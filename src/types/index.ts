export interface PhotoFileInfo {
  name: string;
  extension: string;
  path: string;
  size: number;
  mtime: number;
}

/**
 * 前端默认的缩略图宽度（issue #133 的唯一真值）。
 *
 * 后端真值在 `src-tauri/src/models.rs` 的 `DEFAULT_THUMBNAIL_WIDTH`，数值必须同为 200；
 * 两边一致性由墓碑用例各自锁字面量 200（`api.test.ts`、`models::thumbnail_width_tests`）。
 * 宫格宽度是独立产品值（`ThumbnailGrid` 的 `GRID_THUMB_WIDTH`），数值巧合一致但不引用本常量。
 */
export const DEFAULT_THUMBNAIL_WIDTH = 200;

export interface ExifData {
  shutterSpeed?: string;
  aperture?: string;
  iso?: string;
  focalLength?: string;
  dateTime?: string;
  cameraMake?: string;
  cameraModel?: string;
  lensModel?: string;
  orientation?: number;
  exposureBias?: string;
  meteringMode?: string;
  whiteBalance?: string;
  flash?: string;
  exposureProgram?: string;
  focalLength35mm?: string;
  colorSpace?: string;
  pixelWidth?: number;
  pixelHeight?: number;
}

/** 视口右上角 EXIF 信息浮层的显示档位（快捷键 I 循环切换）。 */
export type LoupeOverlayMode = 'off' | 'compact' | 'detailed';

export type CullFlag = 'none' | 'pick' | 'reject';

/**
 * 五色色标（Lightroom 的 `xmp:Label` 约定）。
 *
 * 只认这五个英文色名：它们是 Lightroom / Bridge / Capture One 互认的取值，
 * 写别的字符串等于把标记藏进没人认识的角落。空串表示无色标。
 */
export type ColorLabel = 'Red' | 'Yellow' | 'Green' | 'Blue' | 'Purple';
export type ViewMode = 'single' | 'split' | 'before_after' | 'survey';
/** 配对照片（RAW+JPG）的视口图像源模式：默认高速 JPG，按需切到 LUMEN 解码 RAW。 */
export type PairSourceMode = 'jpg' | 'raw';
export type SortDirection = 'asc' | 'desc';
export type SortOrder =
  | 'time_filename'
  | 'filename'
  | 'rating'
  | 'flag'
  | 'color_label'
  | 'camera_model';
export type FilterMode =
  | 'all'
  | 'pick'
  | 'reject'
  | 'unmarked'
  | 'star1'
  | 'star2'
  | 'star3'
  | 'star4'
  | 'star5'
  | 'label-red'
  | 'label-yellow'
  | 'label-green'
  | 'label-blue'
  | 'label-purple';

export interface ToneAdjustments {
  exposure: number;     // 曝光补偿 -5.00 .. +5.00 EV
  highlights: number;   // 高光 -100 .. +100
  shadows: number;      // 阴影 -100 .. +100
  temperature: number;  // 色温冷暖 -100 .. +100
  tint: number;         // 色调 (绿/洋红) -100 .. +100
  contrast: number;     // 对比度 -100 .. +100
}

export interface PhotoGroupInfo {
  id: string;
  baseName: string;
  jpg?: PhotoFileInfo;
  raw?: PhotoFileInfo;
  edited?: PhotoFileInfo;
  tone?: ToneAdjustments;
  status: 'COMPLETE' | 'JPG_ONLY' | 'RAW_ONLY';
  rating: number; // 0..5
  flag: CullFlag;
  /** 色标：`''` 表示无色标。唯一真值是 XMP 的 `xmp:Label`。 */
  label: string;
  hasXmp: boolean;
  /**
   * 配对 JPG（或 JPG-only 宿主）旁有没有同名 `.acr` 编辑旁车（issue #206）。
   *
   * 与 `hasXmp` 独立：`.acr` 只跟非 RAW 宿主复制；RAW 旁误放的 `.acr` 不计入。
   * 旧快照 / 旧测试夹具缺键时按 `false` 处理。
   */
  hasAcr?: boolean;
  /**
   * 是否经 ACR / Photoshop 精修过（issue #200）。
   *
   * 判据见后端 `xmp::is_acr_edited`：sidecar 里有 `crs:HasSettings="True"`
   * 或照片旁有同名 `.acr`。**不是**「有 XMP」—— 本应用自己的调色面板也会写
   * `crs:` 元素，拿「含 crs」当判据会把所有调过色的照片误标成已修。
   */
  retouched: boolean;
  exif?: ExifData;
  /** XMP/IPTC 关键词（dc:subject）。 */
  keywords?: string[];
  /** XMP/IPTC 说明/图注（dc:description）。 */
  caption?: string;
  /** XMP/IPTC 标题（photoshop:Headline）。 */
  headline?: string;
  /** XMP/IPTC 创作者（dc:creator）。 */
  creator?: string;
  /** XMP/IPTC 版权（dc:rights）。 */
  copyright?: string;
  /** 生效方向（1..=8）：优先取 XMP `tiff:Orientation`，缺省回退内嵌 EXIF Orientation。 */
  orientation?: number;
  /** 递归扫描时的相对子目录路径（如 `"Day1/CardA"`）；根目录平铺扫描时缺省。 */
  relativeDir?: string;
}

export type ShortcutPreset = 'left_hand' | 'lightroom_classic';
export interface RecentFolderEntry {
  jpgFolder: string;
  rawFolder: string;
  label: string;
  lastOpenedAt: number;
}

export interface ExternalEditorProfile {
  id: string;
  name: string;
  path: string;
  isDefault: boolean;
}

export type XmpLabelSetPreset = 'lightroom_en' | 'lightroom_zh_cn' | 'adobe_bridge' | 'custom';
export type UrgencyReadPrecedence = 'xmp_label' | 'photoshop_urgency';
export type PickHandoffMode = 'local_only' | 'xmp_keyword' | 'fallback_rating';

export interface XmpColorLabelSet {
  red: string;
  yellow: string;
  green: string;
  blue: string;
  purple: string;
}

export interface XmpInteropConfig {
  labelSetPreset: XmpLabelSetPreset;
  colorLabels: XmpColorLabelSet;
  urgencyDualSync: boolean;
  urgencyReadPrecedence: UrgencyReadPrecedence;
  pickHandoffMode: PickHandoffMode;
  pickHandoffKeyword: string;
  pickHandoffRating: number;
}

export interface IptcTemplate {
  id: string;
  name: string;
  keywords: string[];
  caption: string;
  headline: string;
  creator: string;
  copyright: string;
}

export type KeywordMergeMode = 'append' | 'replace';

export interface IptcPatch {
  keywords?: string[];
  keywordMergeMode?: KeywordMergeMode;
  caption?: string;
  headline?: string;
  creator?: string;
  copyright?: string;
}

export interface RenameGroupRequest {
  groupId: string;
  oldBaseName: string;
  newBaseName: string;
  jpgPath?: string;
  rawPath?: string;
  editedPath?: string;
}

export interface RenamedGroupMapping {
  oldGroupId: string;
  newGroupId: string;
  oldBaseName: string;
  newBaseName: string;
  jpgPath?: string | null;
  rawPath?: string | null;
  editedPath?: string | null;
}

export interface BatchRenameResult {
  renamedGroups: number;
  renamedFiles: number;
  mappings: RenamedGroupMapping[];
  canUndo: boolean;
}

export interface AppSettings {
  defaultJpgFolder: string;
  defaultRawFolder: string;
  photoshopPath: string;
  /** 外部编辑器配置列表（多编辑器切换与批量打开）。 */
  externalEditors?: ExternalEditorProfile[];
  thumbnailWidth: number;
  sortOrder: SortOrder;
  sortDirection?: SortDirection;
  /** 是否启用 LUMEN RAW 引擎集成（issue #68 起随包分发，默认 true） */
  lumenEnabled: boolean;
  /** lumen-cli.exe 路径（空 = 自动查找） */
  lumenCliPath: string;
  /** 用户是否期待 AI 能力（GPU 版）。为 true 但指向 CPU 版时设置页会明确警告。 */
  lumenExpectAi: boolean;
  /**
   * 调色自动保存（issue #67）。缺省 = 开启：全新安装与老库都没写过这个键；
   * 只有显式 `false` 才是用户主动关闭。判定口径统一走 `isToneAutoSaveEnabled`。
   */
  toneAutoSave?: boolean;
  /**
   * 快捷键方案预设。缺省 = `'left_hand'`（左手单手方案，保持 issue #61 默认行为）；
   * 选 `'lightroom_classic'` 时恢复标准 Lightroom Classic 选片键位。
   */
  shortcutPreset?: ShortcutPreset;
  /** 是否递归扫描嵌套子目录（默认关闭，保持平铺扫描向后兼容）。 */
  includeSubfolders?: boolean;
  /** 最近打开的文件夹历史（最多 10 条，按最近打开时间倒序）。 */
  recentFolders?: RecentFolderEntry[];
  /** XMP 与 Lightroom/Photo Mechanic 互通配置（色标集、Urgency 双写、Pick 旗标交接）。 */
  xmpInterop?: XmpInteropConfig;
}

/**
 * 一条「常用手动镜头」快捷预设（ADR-013）。
 *
 * 三个字段都是自由文本：镜头型号的大小写各家不统一（`APO-LANTHAR` / `Nokton`），
 * 焦段有 `50mm` 也有 `50`，光圈有 `f/2.0` 也有 `F2`。它们最终直接写进 XMP，
 * 所以这里**不做格式校验**，只做「名字不能为空」这类最低限度的约束。
 */
export interface LensPreset {
  name: string;
  focal: string;
  aperture: string;
}

/** lumen_preview_cmd 返回：previewPath = null 表示引擎不可用（前端静默降级） */
export interface LumenPreviewResult {
  previewPath: string | null;
  width: number;
  original: boolean;
  cached: boolean;
}

/** lumen_detail_cmd 返回：detailPath = null 表示引擎不可用（前端退回 1600 预览） */
export interface LumenDetailResult {
  detailPath: string | null;
  /** 本次是否命中磁盘缓存（true = 没花那 6–8 秒） */
  cached: boolean;
  elapsedMs: number;
}

/** AI 蒙版内的局部调色（lumen masks[].adjustments 子集） */
export interface MaskAdjustments {
  exposure: number;
  highlights: number;
  shadows: number;
  dehaze: number;
  clarity: number;
  saturation: number;
  temperature: number;
}

/** 工程里的一个 AI 蒙版（读回结构，随 lumen 版本可能变宽） */
export interface LumenMask {
  index?: number;
  name?: string;
  kind?: string;
  enabled?: boolean;
  adjustments?: Record<string, number>;
}

/** 应用 AI 蒙版的结果 */
export interface LumenMaskResult {
  /** lumen 回显的变更描述 */
  applied: unknown;
  masks: LumenMask[];
  /** 实测耗时（蒙版检测约 4s，UI 需要进度反馈） */
  elapsedMs: number;
}

/** 统一调色写入的结果：一条命令、两个落点各自成功与否 */
export interface ToneWriteReport {
  /** XMP 侧边栏是否写成功（互操作底线） */
  xmpWritten: boolean;
  /** LUMEN RAW 编辑态是否应用成功 */
  lumenApplied: boolean;
  /** 落盘的 .lumen 工程路径 */
  projectPath: string | null;
  /** 非致命问题（引擎失败原因等） */
  warnings: string[];
}

/** 统一调色读取：XMP（互操作真值）+ lumen 工程（渲染真值） */
export interface ToneState {
  /** 当前生效的调色（引擎可用时优先 lumen） */
  tone: ToneAdjustments;
  xmpTone: ToneAdjustments;
  lumenTone: ToneAdjustments | null;
  /** 两侧不一致 —— UI 必须提示，绝不静默取舍 */
  divergent: boolean;
  lumenAvailable: boolean;
  /** `includeMasks=true` 时随同返回的工程 AI 蒙版列表 */
  masks?: LumenMask[];
}

/** 评级同步结果：写回了什么、跳过什么、哪里冲突（冲突绝不自动覆盖） */
export interface LumenRatingConflict {
  path: string;
  hostRating: number;
  hostFlag: string;
  lumenRating: number;
  lumenFlag: string;
}

export interface LumenRatingSyncResult {
  updated: string[];
  skipped: number;
  conflicts: LumenRatingConflict[];
}

/** LUMEN RAW sidecar 的真实能力（由 commands.list 解析，不靠猜） */
export interface LumenCapabilities {
  commands: string[];
  presets: string[];
  /** AI 蒙版（需要 GPU flavor） */
  aiMasks: boolean;
  /** AI 增强：去噪/超分（需要 GPU flavor） */
  aiEnhance: boolean;
  version: string;
}

/** LUMEN RAW 集成握手状态 */
export interface LumenStatus {
  available: boolean;
  enabled: boolean;
  pinnedVersion: string;
  foundVersion: string | null;
  detail: string;
}

/**
 * LUMEN 引擎包的下载状态（issue #75）。
 *
 * 引擎不再随安装包分发，首次需要时由后台从独立 Release 资产拉取。
 * `detail` 是**面向用户的中文说明**，失败时已包含「下一步怎么办」。
 */
export type LumenEnginePhase =
  | 'missing'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'failed';

export interface LumenEngineStatus {
  phase: LumenEnginePhase;
  version: string;
  detail: string;
  downloadedBytes: number;
  totalBytes: number;
}

export interface ExportItem {
  baseName: string;
  jpgPath?: string;
  rawPath?: string;
  /** 递归扫描时的相对子目录路径（如 `"Day1/CardA"`）；平铺扫描时省略。 */
  relativeDir?: string;
  /** EXIF 拍摄日期时间（用于 `{date}` 模板令牌）。 */
  dateTime?: string;
  /** EXIF 相机型号（用于 `{camera}` 模板令牌）。 */
  cameraModel?: string;
  /** 照片星级 0..5（用于 `{rating}` 模板令牌）。 */
  rating?: number;
  /** 照片色标（用于 `{label}` 模板令牌）。 */
  label?: string;
  /** 扫描阶段已读取的完整 EXIF 数据（供后端模板令牌与 JPEG 水印直接复用，避免重复读盘）。 */
  exif?: ExifData;
}

/**
 * 导出内容模式。
 *
 * - `copy`：复制 RAW / JPG 原文件；
 * - `move`：提交完成后移除源文件（commit-before-delete）；
 * - `render`：由 LUMEN RAW 按每张照片的 `.lumen` 工程渲染成片。
 */
export type ExportMode = 'copy' | 'move' | 'render';

/** 批量导出的命名与子目录模板选项（与 Rust `ExportNamingOptions` 对齐）。 */
export interface ExportNamingOptions {
  /** 文件名主干模板（不含扩展名），为空时沿用原文件名 `baseName`。 */
  filenameTemplate?: string;
  /** 子目录模板（`/` 分隔），为空时沿用 `relativeDir`。 */
  subfolderTemplate?: string;
  /** `{seq}` 起始编号（默认 1）。 */
  seqStart?: number;
  /** `{seq}` 补零位数（1–8，默认 4）。 */
  seqPadding?: number;
}

/** 成片输出格式（对应 LUMEN `photo.export` 支持的扩展名子集）。 */
export type RenderFormat = 'jpg' | 'tif' | 'dng';

/**
 * 水印配色预设名。
 *
 * 与后端 `watermark::PRESET_NAMES` 逐字对齐 —— 后端对未知名整批拒绝
 * （「未知的水印配色」），前端写死这四个名就不会撞上那条错误路径。
 */
export type WatermarkPresetName = 'gallery' | 'noir' | 'travel' | 'sage';

/**
 * `batch_render_export_cmd` 的水印参数（第九个，与格式/长边/质量并列）。
 *
 * 后端只对 JPEG 生效：宿主水印要在 JPEG 上重编码一次贴字，TIFF / DNG 是
 * 渲染器直出，没有这一步。选中它们时前端不展示水印区，但传了也会被安全忽略。
 */
export interface WatermarkOptions {
  enabled: boolean;
  preset: WatermarkPresetName;
  /** 底边高度占短边的百分比，后端夹到 8–35。 */
  size: number;
}

/** 导出中单个失败项（batch_export_cmd 的错误累计，不再静默吞掉 Err） */
export interface ExportFailure {
  path: string;
  reason: string;
}

/**
 * batch_export_cmd 的返回：成功 / 跳过（目标已存在同名文件）/ 失败明细。
 * 与 Rust 侧 `ExportOutcome` 对齐（serde camelCase，字段均为单词故同名）。
 */
export interface ExportOutcome {
  exported: number;
  skipped: number;
  failed: ExportFailure[];
  /**
   * 本次导出是否被用户取消（M-05）。
   *
   * 可选字段：后端契约在批次 C **增量**加入，前端必须能在后端尚未落地时照常
   * 编译与运行，故用可选 + 默认 `false` 处理（`outcome.cancelled === true` 才算取消）。
   * Q4 已拍板「临时目录 + 原子搬迁」= all-or-nothing：取消即目标目录零污染。
   */
  cancelled?: boolean;
  /**
   * 原片移动模式中实际已被删除的源文件路径列表（不含被跳过或删除失败的源文件）。
   *
   * 仅在 `move` 模式且至少删除一个源文件时返回；旧后端或不涉及删除的模式省略此键。
   */
  movedPaths?: string[];
}

/**
 * `scan-progress` 事件的负载（M-05）。
 * 与 Rust 侧 `emit("scan-progress", ...)` 对齐。扫描阶段实际只有：
 * 枚举 → 逐组(EXIF + XMP + 精修探测) → 排序。
 */
export interface ScanProgressPayload {
  /** 当前阶段标识，如 "enumerate" | "exif" | "xmp" | "sort" */
  phase: string;
  processed: number;
  total: number;
}

/**
 * `export-progress` 事件的负载（M-05）。
 * `current` 是正在复制的文件名/路径，用于让用户看到"卡在哪一张"。
 */
export interface ExportProgressPayload {
  processed: number;
  total: number;
  current: string;
}

/** 批量元数据写入中单个失败项的明细（与 Rust `MetadataFailure` 对齐）。 */
export interface MetadataFailure {
  path: string;
  reason: string;
}

/** 批量元数据写入结果（与 Rust `BatchMetadataResult` 对齐）。 */
export interface BatchMetadataResult {
  succeeded: string[];
  failed: MetadataFailure[];
  cancelled: boolean;
}

/** `metadata-batch-progress` 事件的负载。 */
export interface MetadataBatchProgressPayload {
  processed: number;
  total: number;
  current: string;
}

/** 任务类型：扫描、批量导出或批量元数据写入。用于选择取消命令与进度事件名。 */
export type TaskKind = 'scan' | 'export' | 'metadata';

/** 归一化后的进度（两种事件负载的统一形状，供 hook 与进度条消费）。 */
export interface TaskProgress {
  processed: number;
  total: number;
  /** 扫描阶段（仅 scan-progress 提供） */
  phase?: string;
  /** 当前处理项（仅 export-progress 提供） */
  current?: string;
}

/** 单目录识别结果（#66）：只按扩展名分类，不读 EXIF/XMP。 */
export type FolderMode = 'jpg_only' | 'raw_only' | 'mixed' | 'empty';

/** `probe_folder_cmd` 返回：一次 read_dir 的扩展名计数。 */
export interface FolderProbe {
  mode: FolderMode;
  jpgCount: number;
  rawCount: number;
  /** 根层子目录数量；仅用于「根层为空但有子目录」的可操作提示。 */
  subdirCount: number;
}

export interface FolderScanResult {
  groups: PhotoGroupInfo[];
  totalCount: number;
  jpgFolder: string;
  rawFolder: string;
}

/* -------------------------------------------------------------------------- */
/* FR-08：XMP 增量导入与冲突裁决                                                */
/* -------------------------------------------------------------------------- */

/** 一张照片的三项标记状态（与 Rust `CullState` 逐字对齐）。 */
export interface CullStateSnapshot {
  rating: number;
  /** `pick` | `reject` | `none` */
  flag: string;
  /** `''` 表示无色标 */
  label: string;
}

/** 刷新结果里「已采用外部值」的一张。 */
export interface XmpRefreshItem {
  path: string;
  state: CullStateSnapshot;
  /** 是否经 ACR / Photoshop 精修（issue #200）。与 `state` 独立：星级没变也要更。 */
  retouched: boolean;
  /** 侧边栏在磁盘上已不存在（外部删除）—— 界面值被清空，值得单独提示一句。 */
  sidecarRemoved: boolean;
}

/**
 * 待裁决的一张：本地有未落盘的意图，外部也改了。
 *
 * `local` 是那个还没写进磁盘的意图，`external` 是磁盘现值。两者都要摆给用户看，
 * 绝不替用户选。
 */
export interface XmpRefreshConflict {
  path: string;
  local: CullStateSnapshot;
  external: CullStateSnapshot;
  /**
   * 配对 JPG 的绝对路径（issue #203）。
   *
   * 裁决时原样带回后端：回传的「已修」要看 JPG 侧的 `.acr`，否则徽章会被
   * 一句「只看主路径」的判据压成未修。
   */
  jpgPath?: string | null;
}

/** 一次增量刷新的汇总。 */
export interface XmpRefreshReport {
  /** 参与检查的目标数（去重后） */
  checked: number;
  /** 无事发生：mtime 一致 / 内容一致 / 从未见过且文件不存在 */
  unchanged: number;
  /** 首次见到并建立基线（不产生更新） */
  baselined: number;
  adopted: XmpRefreshItem[];
  conflicts: XmpRefreshConflict[];
  /** 读失败的路径（仅指侧边栏文件读取失败） */
  failed: string[];
  /** 本地 SQLite 数据库读写错误（与侧边栏文件读取失败区分） */
  dbError?: string | null;
}

/** 冲突裁决动作。字符串值即后端 `ConflictAction` 的 serde 表示。 */
export type XmpConflictAction = 'keep-local' | 'use-external';

export interface XmpConflictChoice {
  path: string;
  action: XmpConflictAction;
  /** `use-external` 时回传弹窗里显示的外部值（后端据此推进游标，不重读磁盘）。 */
  external?: CullStateSnapshot;
  /** 配对 JPG；与 `XmpRefreshConflict.jpgPath` 同源，回传后按两侧判「已修」（issue #203）。 */
  jpgPath?: string | null;
}

/**
 * 一张裁决失败。`path` 单独给出（不是拼进文案）：弹窗要按路径把失败的那几条
 * **留在列表里**让用户再选一次。拼成 `"path: msg"` 后 Windows 路径里的 `:`
 * 会让解析变成猜。
 */
export interface XmpResolveFailure {
  path: string;
  message: string;
}

export interface XmpResolveReport {
  applied: XmpRefreshItem[];
  failed: XmpResolveFailure[];
}

/* -------------------------------------------------------------------------- */
/* FR-10：选片集（`.galleryalbum`）                                             */
/* -------------------------------------------------------------------------- */

/**
 * 打开选片集后的一条（与 Rust `album::ResolvedDoc` 逐字对齐）。
 *
 * `exists=false` 的条目**也在列表里**：选片集的验收标准是「缺失文件列出」，
 * 从结果里删掉就等于什么都没说。
 */
export interface AlbumResolvedDoc {
  /** 文件里记的原始值（相对或绝对）—— 缺失时只有它能给用户线索。 */
  source: string;
  /** 解析后的绝对路径（不保证存在）。 */
  path: string;
  exists: boolean;
  /** 主路径是不是 RAW。判错会让视口拿 `.ARW` 去当 `<img src>`（C2 破图）。 */
  isRaw: boolean;
  size: number;
  /** 秒级 mtime（与扫描结果同口径）。 */
  mtime: number;
  /** 配对 JPG 的绝对路径；`null` = 保存时就没有，或文件已不在。 */
  jpgPath: string | null;
  jpgExists: boolean;
  /** 配对 JPG 的体积 / 秒级 mtime（不在时为 0）。 */
  jpgSize: number;
  jpgMtime: number;
  hasXmp: boolean;
  /** 宿主旁有没有同名 `.acr` 编辑旁车（issue #206）；缺省 `false`。 */
  hasAcr?: boolean;
  /** 是否经 ACR / Photoshop 精修（issue #200）。判据同 `PhotoGroupInfo.retouched`。 */
  retouched: boolean;
  /** XMP 里的调色基线（调色面板靠它，缺了会把真实调色覆盖成 0）。 */
  tone?: ToneAdjustments | null;
  /**
   * 相机参数。后端**配对 JPG 优先**读（JPG 0.14 ms/张 vs RAW 11.1 ms/张），
   * 没有配对 JPG 时才读主路径；两条都读不出才是 `null`。
   */
  exif?: ExifData | null;
  rating: number;
  flag: string;
  label: string;
}

export interface AlbumOpenResult {
  path: string;
  entries: AlbumResolvedDoc[];
  /** 主文件找不到的条目数（`entries` 里仍然保留）。 */
  missing: number;
}

export interface AlbumSaveResult {
  path: string;
  saved: number;
}

/** 保存时的一条：绝对路径 + 当前状态。 */
export interface AlbumItemInput {
  /** 主路径（RAW 优先，与 `groupPath` 同序）。 */
  path: string;
  /** 配对 JPG；主路径本身就是 JPG 时为 `null`。 */
  jpgPath?: string | null;
  rating: number;
  flag: string;
  label: string;
}

/* -------------------------------------------------------------------------- */
/* FR-11：Lightroom 目录（`.lrcat`）导入                                        */
/* -------------------------------------------------------------------------- */

/**
 * LR 目录里的一张照片（与 Rust `lrcat::LrcatPhoto` 对齐）。
 *
 * `rating` 已经把 LR 的 `-1`（淘汰）归一到 0，淘汰只由 `flag` 表达。
 */
export interface LrcatPhoto {
  /** 拼好的绝对路径（平台分隔符，可能是 UNC `\\server\share\...`）。 */
  path: string;
  rating: number;
  flag: string;
  label: string;
}

export interface LrcatReadResult {
  /** 选中的 `.lrcat` 绝对路径。 */
  catalog: string;
  /** 落在当前集合目录里的照片（`folders` 过滤后）。 */
  photos: LrcatPhoto[];
  /** 跳过的虚拟副本数（同一底片的另一份调色，路径与主图相同）。 */
  skippedVirtual: number;
  /** 库内总条目数（含虚拟副本），用于报告「库里有什么」。 */
  total: number;
  /** 原地读失败、走了复制副本（LR 正在运行）。 */
  copied: boolean;
}

/* -------------------------------------------------------------------------- */
/* 废片回收站清理（TrashRejectedModal）与非破坏性 XMP 方向旋转                     */
/* -------------------------------------------------------------------------- */

export interface TrashFailure {
  path: string;
  error: string;
}

export interface TrashOutcome {
  trashedPaths: string[];
  sidecarsTrashed: number;
  failed: TrashFailure[];
}

export interface OrientationUpdateItem {
  filePath: string;
  orientation: number;
}

export interface SetOrientationResult {
  succeeded: number;
  failed: { path: string; reason: string }[];
}
