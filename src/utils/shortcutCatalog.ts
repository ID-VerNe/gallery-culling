import type { AppSettings, ShortcutPreset } from '../types';

export const DEFAULT_SHORTCUT_PRESET: ShortcutPreset = 'left_hand';

export const SHORTCUT_PRESET_LABELS: Record<ShortcutPreset, string> = {
  left_hand: '左手单手方案',
  lightroom_classic: 'Lightroom Classic 兼容',
};

export const SHORTCUT_PRESET_SHORT_LABELS: Record<ShortcutPreset, string> = {
  left_hand: '左手方案',
  lightroom_classic: 'LR 方案',
};

/** 归一化快捷键方案：缺键或非法值一律回落左手单手方案，确保升级用户零行为漂移。 */
export function resolveShortcutPreset(
  settings?: Pick<AppSettings, 'shortcutPreset'> | null,
): ShortcutPreset {
  return settings?.shortcutPreset === 'lightroom_classic'
    ? 'lightroom_classic'
    : DEFAULT_SHORTCUT_PRESET;
}

/**
 * 键位目录（issue #51 / #61）—— 快捷键字符串与文案的**单一事实来源**。
 *
 * 背景：帮助弹窗与底栏速查曾各写一份键位表。#45 把左手别名上线后，帮助弹窗
 * 改了、底栏还写着旧键，用户会以为别名不存在。这里把「键位 + 全量文案」收在
 * 一处，两个入口只按 id 引用；底栏用可选的 `barLabel` 拿短标签，避免把帮助
 * 弹窗的长句塞进 36px 高的底栏。
 *
 * issue #61：右手键（`6–9`、`0`、`U`、`P`、`Y`、`O`、`M`、`[`、`]`、`\`、`?`、
 * `/`、`←`/`→`、`Ctrl+Y`）全部删除，每个动作只留左手单键/左半区可达键位。
 * 新增/修改键位只改本文件；`src/utils/shortcutCatalog.test.ts` 会核对底栏
 * 引用的 id 与 `keys` 是否与本表逐字一致。
 */
export interface ShortcutItem {
  /** 全局唯一；底栏通过它引用条目，不得另写一份键位字符串。 */
  id: string;
  keys: string;
  label: string;
  /** 底栏速查用的短标签（36px 高、横向预算紧张）；缺省时用 `label`。 */
  barLabel?: string;
  /** 底栏速查的颜色语义（保留 = 绿、淘汰 = 红）。 */
  tone?: 'emerald' | 'rose';
}

export interface ShortcutGroup {
  title: string;
  items: ShortcutItem[];
  /** 占满两列（字段表这类需要横向空间的组）。 */
  wide?: boolean;
}

export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: '浏览',
    items: [
      { id: 'prev', keys: 'A', label: '上一张' },
      { id: 'next', keys: 'D', label: '下一张' },
      { id: 'search', keys: 'Ctrl/⌘ + F', label: '搜索宫格列表' },
      { id: 'select-all', keys: 'Ctrl/⌘ + A', label: '宫格内全选（多选路径）' },
      { id: 'grid-rows', keys: '↑ / ↓', label: '宫格内跨行移动（±当前列数）' },
      // issue #79：宫格连选。只加 Shift 分支，既有 A/D、↑/↓ 单张语义不变。
      { id: 'grid-extend-rows', keys: 'Shift + ↑ / ↓', label: '宫格内从锚点按行扩展选区' },
      { id: 'grid-extend-steps', keys: 'Shift + A / D', label: '宫格内从锚点逐张扩展选区' },
      { id: 'grid-focus-move', keys: 'Ctrl/⌘ + ↑ / ↓ / ← / →', label: '宫格内移动焦点而不改选区' },
      { id: 'grid-toggle-select', keys: '空格', label: '宫格内切换当前焦点照片选中（宫格外为设为基准）' },
      { id: 'open-external', keys: 'W', label: '在外部编辑器 / 默认程序中打开' },
      { id: 'reveal-in-finder', keys: 'Ctrl/⌘ + R', label: '在文件管理器中显示（Finder / 资源管理器）' },
    ],
  },
  {
    title: '标记',
    items: [
      { id: 'rating', keys: '1 ~ 5', label: '打 1-5 星（再按一次同星取消）', barLabel: '打分' },
      { id: 'clear', keys: 'R', label: '清除星级与标记' },
      { id: 'pick', keys: 'F', label: '标记保留 (Pick)', barLabel: '保留', tone: 'emerald' },
      { id: 'reject', keys: 'X', label: '标记淘汰 (Reject)', barLabel: '淘汰', tone: 'rose' },
      {
        id: 'label-left',
        keys: 'Shift + 1 ~ 5',
        label: '色标：红 / 黄 / 绿 / 蓝 / 紫（依次对应，再按一次取消）',
        barLabel: '色标',
      },
      {
        id: 'undo',
        keys: 'Ctrl/⌘ + Z',
        // issue #80（SH-08）：裸 `Z` 是 1:1 细节，不是撤销；帮助里必须互指。
        label: '撤销上一步（最多 50 步，批量算一步；裸 Z 是 1:1 细节）',
      },
      {
        id: 'redo',
        keys: 'Ctrl/⌘ + Shift + Z',
        // issue #80（SH-07）：三键 chord 不够好按，状态栏按钮是鼠标兜底。
        label: '重做（三键同按；也可点状态栏「重做」按钮）',
      },
      {
        id: 'batch-export',
        keys: 'Ctrl/⌘ + E',
        // issue #80（SH-08）：裸 `E` 是调色面板，必须显式区分。
        label: '打开批量导出（裸 E 是调色面板）',
      },
      {
        id: 'batch-rename',
        keys: 'F2 / Ctrl/⌘ + M',
        label: '原地批量重命名（同步配对 RAW/JPG/XMP）',
      },
    ],
  },
  {
    title: '视图',
    items: [
      { id: 'compare', keys: 'C', label: '切换单图 / 双图对比' },
      { id: 'survey', keys: 'N', label: '切换多图筛选视图（Survey）', barLabel: '多图' },
      { id: 'before-after', keys: 'T', label: '切换前后对照', barLabel: '前后' },
      // issue #80（SH-08）：`E` / `Z` 与 `Ctrl+E` / `Ctrl+Z` 同字母，文案互指。
      { id: 'tone', keys: 'E', label: '打开 / 关闭调色面板（裸 E；批量导出要按 Ctrl/⌘ + E）' },
      {
        id: 'zoom-1to1',
        keys: 'Z',
        label: '1:1 细节（裸 Z，不是撤销；RAW-only 首次需 6–8 秒，再按回适应）',
      },
      {
        id: 'zoom-lock',
        keys: 'Shift + Z',
        label: '锁定 / 解锁缩放（切换照片时保持当前缩放与平移）',
      },
      { id: 'hold-original', keys: 'V（按住）', label: '临时查看原片', barLabel: '看原片' },
      { id: 'clipping-overlay', keys: 'J', label: '切换高光 / 暗部溢出警告叠加层' },
      { id: 'loupe-overlay', keys: 'I', label: '循环切换信息浮层（精简 / 详细 / 隐藏）' },
      { id: 'exif-inspector', keys: 'Shift + I', label: '打开 / 关闭右侧 EXIF 信息面板' },
      { id: 'filter-bar', keys: '\\', label: '显示 / 隐藏顶部筛选栏' },
      { id: 'focus-peaking', keys: 'K', label: '切换实时峰值对焦叠加层', barLabel: '峰值对焦' },
      {
        id: 'pair-source',
        keys: 'Shift + R',
        label: '切换配对照片图像源（JPG / RAW，裸 R 是清除星级与标记）',
      },
      {
        id: 'rotate-ccw',
        keys: 'Ctrl/⌘ + [',
        label: '逆时针旋转 90°（非破坏性写入 XMP 方向，支持多选与撤销）',
      },
      {
        id: 'rotate-cw',
        keys: 'Ctrl/⌘ + ]',
        label: '顺时针旋转 90°（非破坏性写入 XMP 方向，支持多选与撤销）',
      },
      { id: 'help', keys: 'F1', label: '打开 / 关闭快捷键帮助' },
      { id: 'escape', keys: 'Esc', label: '关闭弹窗 / 调色或信息面板，或清空宫格搜索' },
    ],
  },
  {
    title: '对比',
    items: [
      // issue #89：`Q`（钉左 / 再按取消）与 `B`（切换基准：有基准则取消，
      // 否则钉左）在「右侧已钉」时行为不同（useComparePin.ts:46-53 / :98-106），
      // 不能并成「Q / B」。帮助弹窗与底栏都按 id 从本表派生。
      { id: 'base-left', keys: 'Q', label: '将左图设为基准（再按取消）' },
      { id: 'base-right', keys: 'Shift + Q', label: '将右图设为新基准' },
      { id: 'base-toggle', keys: 'B', label: '切换基准（有基准则取消，否则钉左）' },
      { id: 'base-current', keys: '空格', label: '将当前照片设为基准（再按取消；宫格内用于切换多选）' },
      { id: 'swap', keys: 'S', label: '左右互换' },
      { id: 'lens-meta', keys: 'G', label: '手动镜头元数据编辑' },
    ],
  },
];

/** 宫格搜索框筛选语法（独立展示在帮助弹窗的「筛选语法」标签页，与键位表分离）。 */
export const SEARCH_SYNTAX_GROUP: ShortcutGroup = {
  title: '筛选语法（宫格搜索框，与上方档位叠加）',
  wide: true,
  items: [
    { id: 'filter-rating', keys: 'rating>=3', label: '星级：= >= <= > <（rating:3 即等于 3 星）' },
    { id: 'filter-flag', keys: 'flag:pick', label: '旗标：pick / reject / none' },
    { id: 'filter-label', keys: 'label:red', label: '色标：red / yellow / green / blue / purple / none' },
    { id: 'filter-name', keys: 'name:DSC0*', label: '文件名（* 任意串、? 单字符；裸词按子串匹配）' },
    { id: 'filter-ext', keys: 'ext:arw', label: '扩展名（组内任一文件命中即可）' },
    { id: 'filter-folder', keys: 'folder:2024', label: '所在目录包含该文本' },
    { id: 'filter-edited', keys: 'edited', label: '有精修成果' },
    { id: 'filter-iso', keys: 'iso>=3200', label: 'ISO' },
    { id: 'filter-aperture', keys: 'aperture>=2.8', label: '光圈（按 f 值比较）' },
    { id: 'filter-shutter', keys: 'shutter<=1/500', label: '快门（按秒比较，更快 = 数值更小）' },
    { id: 'filter-focal', keys: 'focal>=85', label: '焦距（mm）' },
    { id: 'filter-camera', keys: 'camera:sony', label: '机身（厂商或型号包含）' },
    { id: 'filter-lens', keys: 'lens:85mm', label: '镜头型号包含' },
    { id: 'filter-keyword', keys: 'kw:人像 / keyword:人像', label: 'IPTC 关键词包含（支持 -kw: 取反）' },
    { id: 'filter-caption', keys: 'caption:日落', label: 'IPTC 说明或标题包含' },
    { id: 'filter-date', keys: 'date:2024-06-15', label: '拍摄日期（支持前缀与 | 或匹配）' },
    { id: 'filter-negate', keys: '-flag:reject', label: '任意条件前加 - 取反' },
    { id: 'filter-flag-short', keys: 'picked / rejected / unflagged', label: '旗标简写' },
  ],
};

export const MOUSE_SHORTCUTS: ShortcutItem[] = [
  { id: 'mouse-wheel', keys: '滚轮', label: '以指针为中心缩放' },
  { id: 'mouse-drag', keys: '左键拖拽', label: '平移画面（对比视图下双图联动）' },
  { id: 'mouse-dblclick', keys: '双击', label: '在适应窗口 / 250% 之间切换' },
  {
    id: 'mouse-multi-select',
    keys: 'Ctrl / Shift + 点击',
    label: '宫格多选（Ctrl / ⌘）与从锚点范围选择（Shift）',
  },
];

/**
 * 底栏速查的子集与展示顺序（issue #51）。
 *
 * 36px 高、`md` 以上才显示，右侧还有计数 / 撤销 / 重做 / 外部打开，横向预算
 * 不允许把全量键表铺开。只留「画面上看不到按钮」的打分 / 旗标 / 色标 /
 * 前后对照 / 按住看原片；`A / D`（视口内有箭头按钮）、`C`、`E`（工具栏有
 * 可见按钮，title 带快捷键）交给帮助弹窗与按钮 tooltip。
 */
export const BAR_SHORTCUT_IDS: readonly string[] = [
  'rating',
  'pick',
  'reject',
  'label-left',
  'before-after',
  'hold-original',
];

const LIGHTROOM_CLASSIC_OVERRIDES: Record<string, Partial<Pick<ShortcutItem, 'keys' | 'label'>>> = {
  prev: { keys: '← / A' },
  next: { keys: '→ / D' },
  search: { keys: '/ 或 Ctrl/⌘ + F' },
  'grid-extend-steps': { keys: 'Shift + ← / → / A / D' },
  clear: { keys: 'U / 0 / R' },
  pick: { keys: 'P', label: '标记保留 (Pick)（也支持 F）' },
  'label-left': {
    keys: '6 ~ 9',
    label: '色标：红 / 黄 / 绿 / 蓝（Shift + 1 ~ 5 含紫，再按一次取消）',
  },
  'hold-original': { keys: '\\（按住）', label: '临时查看原片（也支持按住 V）' },
  help: { keys: '?', label: '打开 / 关闭快捷键帮助（也支持 F1）' },
};

const LIGHTROOM_CLASSIC_GROUPS: ShortcutGroup[] = SHORTCUT_GROUPS.map((group) => ({
  ...group,
  items: group.items.map((item) => {
    const override = LIGHTROOM_CLASSIC_OVERRIDES[item.id];
    return override ? { ...item, ...override } : item;
  }),
}));

const GROUPS_BY_PRESET: Record<ShortcutPreset, ShortcutGroup[]> = {
  left_hand: SHORTCUT_GROUPS,
  lightroom_classic: LIGHTROOM_CLASSIC_GROUPS,
};

/** 按快捷键方案获取分组键位表（默认左手单手方案）。 */
export function getShortcutGroups(
  preset: ShortcutPreset = DEFAULT_SHORTCUT_PRESET,
): ShortcutGroup[] {
  return GROUPS_BY_PRESET[preset] ?? SHORTCUT_GROUPS;
}

const SHORTCUT_BY_PRESET: Record<ShortcutPreset, Map<string, ShortcutItem>> = {
  left_hand: new Map(
    [
      ...SHORTCUT_GROUPS.flatMap((group) => group.items),
      ...SEARCH_SYNTAX_GROUP.items,
      ...MOUSE_SHORTCUTS,
    ].map((item) => [item.id, item] as const),
  ),
  lightroom_classic: new Map(
    [
      ...LIGHTROOM_CLASSIC_GROUPS.flatMap((group) => group.items),
      ...SEARCH_SYNTAX_GROUP.items,
      ...MOUSE_SHORTCUTS,
    ].map((item) => [item.id, item] as const),
  ),
};

/** 按 id 与方案取条目；不存在返回 `undefined`（底栏与用例都会在缺失时显式报错）。 */
export function findShortcut(
  id: string,
  preset: ShortcutPreset = DEFAULT_SHORTCUT_PRESET,
): ShortcutItem | undefined {
  return (SHORTCUT_BY_PRESET[preset] ?? SHORTCUT_BY_PRESET.left_hand).get(id);
}

/** 按 id 与方案取当前生效的快捷键文案，供视口/按钮 tooltip 与 aria-label 复用。 */
export function formatShortcutKeys(
  id: string,
  preset: ShortcutPreset = DEFAULT_SHORTCUT_PRESET,
): string {
  return findShortcut(id, preset)?.keys ?? '';
}

/** 格式化「按住查看原片」横幅里的松键提示。 */
export function formatHoldOriginalReleaseHint(
  preset: ShortcutPreset = DEFAULT_SHORTCUT_PRESET,
): string {
  return preset === 'lightroom_classic' ? '松开 \\ 或 V 键恢复' : '松开 V 键恢复';
}
