/**
 * 键位目录的单一事实来源契约（issue #51 / #61）。
 *
 * 底栏速查与帮助弹窗曾经各写一份键位文案：#45 把左手别名上线后，帮助弹窗
 * 改了、底栏没改，用户看到 `P 保留` 会以为别名不存在。本用例把「键位字符串
 * 只许在 catalog 出现一次」钉住：底栏只能按 id 取条目，不能另写一份。
 *
 * issue #61 起右手键全部删除，每个动作只保留左手路径；下面用逐 id 的
 * `keys` 精确断言锁住「不能悄悄把右手键加回来」。
 */
import { describe, expect, it } from 'vitest';
import {
  BAR_SHORTCUT_IDS,
  MOUSE_SHORTCUTS,
  SEARCH_SYNTAX_GROUP,
  SHORTCUT_GROUPS,
  findShortcut,
  formatHoldOriginalReleaseHint,
  formatShortcutKeys,
  getShortcutGroups,
  resolveShortcutPreset,
} from './shortcutCatalog';

const allItems = [
  ...SHORTCUT_GROUPS.flatMap((group) => group.items),
  ...SEARCH_SYNTAX_GROUP.items,
  ...MOUSE_SHORTCUTS,
];

describe('键位目录（issue #51 / #61）', () => {
  it('所有条目 id 全局唯一', () => {
    const ids = allItems.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('底栏子集的每个 id 都能解析到条目', () => {
    for (const id of BAR_SHORTCUT_IDS) {
      expect(findShortcut(id), `底栏引用了不存在的 id: ${id}`).toBeDefined();
    }
  });

  it('底栏只用左手键，且不再出现右手旧键写法', () => {
    const barKeys = BAR_SHORTCUT_IDS.map((id) => findShortcut(id)!.keys);

    // 顺序即底栏展示顺序。
    expect(barKeys).toEqual(['1 ~ 5', 'F', 'X', 'Shift + 1 ~ 5', 'T', 'V（按住）']);

    for (const legacy of ['P', 'Y', '0', 'U', '\\', '6~9', '6 ~ 9']) {
      expect(barKeys).not.toContain(legacy);
    }
  });

  it('每个动作的键位与 issue #61 的裁决表逐字一致（右手键不得回流）', () => {
    const expected: Record<string, string> = {
      prev: 'A',
      next: 'D',
      search: 'Ctrl/⌘ + F',
      'open-external': 'W',
      rating: '1 ~ 5',
      clear: 'R',
      pick: 'F',
      reject: 'X',
      'label-left': 'Shift + 1 ~ 5',
      undo: 'Ctrl/⌘ + Z',
      redo: 'Ctrl/⌘ + Shift + Z',
      'batch-export': 'Ctrl/⌘ + E',
      // issue #79：宫格连选（一只手即可，无需鼠标）。
      'grid-extend-rows': 'Shift + ↑ / ↓',
      'grid-extend-steps': 'Shift + A / D',
      compare: 'C',
      survey: 'N',
      'before-after': 'T',
      tone: 'E',
      'zoom-1to1': 'Z',
      'zoom-lock': 'Shift + Z',
      'hold-original': 'V（按住）',
      'clipping-overlay': 'J',
      'focus-peaking': 'K',
      'pair-source': 'Shift + R',
      'base-left': 'Q',
      'base-right': 'Shift + Q',
      'base-toggle': 'B',
      'base-current': '空格',
      swap: 'S',
      'lens-meta': 'G',
      help: 'F1',
    };

    for (const [id, keys] of Object.entries(expected)) {
      expect(findShortcut(id), `缺少条目: ${id}`).toBeDefined();
      expect(findShortcut(id)!.keys, `${id} 的键位漂移`).toBe(keys);
    }
  });

  it('issue #79：宫格连选键位已登记，且不改 #61 定档的既有键', () => {
    expect(findShortcut('grid-extend-rows')?.keys).toBe('Shift + ↑ / ↓');
    expect(findShortcut('grid-extend-steps')?.keys).toBe('Shift + A / D');
    // 既有键位原样保留，连选只加 Shift 分支。
    expect(findShortcut('prev')?.keys).toBe('A');
    expect(findShortcut('next')?.keys).toBe('D');
    expect(findShortcut('grid-rows')?.keys).toBe('↑ / ↓');
  });

  /**
   * issue #89：`Q`（钉左 / 再按取消）与 `B`（切换基准：有基准则取消，否则
   * 钉左）在「右侧已钉」时行为不同，合并成「Q / B」会让用户以为两键等价。
   * 断言瞄准 `base-left` 的 `Q` 子串与全表 `Q / B` 反例，合并写法回潮即红。
   */
  it('issue #89：基准条目按真实绑定拆分，全表不再出现「Q / B」合并串', () => {
    expect(findShortcut('base-left')!.keys).toBe('Q');
    expect(findShortcut('base-right')!.keys).toBe('Shift + Q');
    expect(findShortcut('base-toggle')!.keys).toBe('B');
    for (const item of allItems) {
      expect(item.keys, `${item.id} 又并回了合并写法`).not.toContain('Q / B');
    }
  });

  it('右手旧色标条目已删除', () => {
    expect(findShortcut('label-legacy')).toBeUndefined();
    expect(findShortcut('label-purple')).toBeUndefined();
  });

  it('底栏条目都带短标签，避免把帮助弹窗的长文案塞进 36px 底栏', () => {
    for (const id of BAR_SHORTCUT_IDS) {
      const item = findShortcut(id)!;
      expect(item.barLabel, `${id} 缺少 barLabel`).toBeTruthy();
      expect(item.barLabel!.length).toBeLessThanOrEqual(item.label.length);
    }
  });

  /**
   * issue #80（SH-07 + SH-08）：同字母双语义必须**显式互指**。
   *
   * 评估结论是不重排键位（改动成本高于收益），所以帮助弹窗是唯一能把
   * 「裸 `Z` 不是撤销」「裸 `E` 不是导出」讲清楚的地方。四条互指文案
   * 少一条，用户就又回到「按 `Z` 以为撤销、按 `Ctrl+E` 不知道是导出」的状态。
   * 文案改动只在这里，键位字符串不变。
   */
  it('同字母双语义在 catalog 里显式互指（issue #80）', () => {
    expect(findShortcut('undo')!.label).toContain('裸 Z');
    expect(findShortcut('zoom-1to1')!.label).toContain('不是撤销');
    expect(findShortcut('tone')!.label).toContain('批量导出');
    expect(findShortcut('batch-export')!.label).toContain('裸 E');
    // SH-07：三键 chord 的鼠标兜底要写在协助文案里，否则窄窗用户没有出路。
    expect(findShortcut('redo')!.label).toContain('状态栏');
  });

  it('resolveShortcutPreset 缺键或非法值一律回落 left_hand', () => {
    expect(resolveShortcutPreset(null)).toBe('left_hand');
    expect(resolveShortcutPreset(undefined)).toBe('left_hand');
    expect(resolveShortcutPreset({})).toBe('left_hand');
    expect(resolveShortcutPreset({ shortcutPreset: 'left_hand' })).toBe('left_hand');
    expect(resolveShortcutPreset({ shortcutPreset: 'lightroom_classic' })).toBe('lightroom_classic');
  });

  it('getShortcutGroups 与 findShortcut 在 lightroom_classic 预设下返回恢复的 Lightroom 键位', () => {
    expect(getShortcutGroups('left_hand')).toBe(SHORTCUT_GROUPS);

    const lrGroups = getShortcutGroups('lightroom_classic');
    const lrIds = lrGroups.flatMap((group) => group.items.map((item) => item.id));
    expect(new Set(lrIds).size).toBe(lrIds.length);

    expect(findShortcut('prev', 'lightroom_classic')?.keys).toBe('← / A');
    expect(findShortcut('next', 'lightroom_classic')?.keys).toBe('→ / D');
    expect(findShortcut('pick', 'lightroom_classic')?.keys).toBe('P');
    expect(findShortcut('clear', 'lightroom_classic')?.keys).toBe('U / 0 / R');
    expect(findShortcut('label-left', 'lightroom_classic')?.keys).toBe('6 ~ 9');
    expect(findShortcut('hold-original', 'lightroom_classic')?.keys).toBe('\\（按住）');
    expect(findShortcut('search', 'lightroom_classic')?.keys).toBe('/ 或 Ctrl/⌘ + F');
    expect(findShortcut('grid-extend-steps', 'lightroom_classic')?.keys).toBe('Shift + ← / → / A / D');
    expect(findShortcut('grid-focus-move')?.keys).toBe('Ctrl/⌘ + ↑ / ↓ / ← / →');
    expect(findShortcut('grid-toggle-select')?.keys).toBe('空格');
    expect(findShortcut('help', 'lightroom_classic')?.keys).toBe('?');
    expect(findShortcut('survey', 'left_hand')?.keys).toBe('N');
    expect(findShortcut('survey', 'lightroom_classic')?.keys).toBe('N');
    expect(findShortcut('focus-peaking', 'left_hand')?.keys).toBe('K');
    expect(findShortcut('focus-peaking', 'lightroom_classic')?.keys).toBe('K');

    expect(formatShortcutKeys('prev', 'left_hand')).toBe('A');
    expect(formatShortcutKeys('prev', 'lightroom_classic')).toBe('← / A');
    expect(formatShortcutKeys('next', 'lightroom_classic')).toBe('→ / D');
    expect(formatShortcutKeys('search', 'left_hand')).toBe('Ctrl/⌘ + F');
    expect(formatShortcutKeys('search', 'lightroom_classic')).toBe('/ 或 Ctrl/⌘ + F');
    expect(formatHoldOriginalReleaseHint('left_hand')).toBe('松开 V 键恢复');
    expect(formatHoldOriginalReleaseHint('lightroom_classic')).toBe('松开 \\ 或 V 键恢复');

    const lrBarKeys = BAR_SHORTCUT_IDS.map((id) => findShortcut(id, 'lightroom_classic')!.keys);
    expect(lrBarKeys).toEqual(['1 ~ 5', 'P', 'X', '6 ~ 9', 'T', '\\（按住）']);
  });

  it('SEARCH_SYNTAX_GROUP 独立存放 18 条筛选语法，不混入 SHORTCUT_GROUPS，且 findShortcut 仍向后兼容', () => {
    expect(SEARCH_SYNTAX_GROUP.items).toHaveLength(18);
    expect(SHORTCUT_GROUPS.some((group) => group.title === SEARCH_SYNTAX_GROUP.title)).toBe(false);
    expect(
      getShortcutGroups('lightroom_classic').some((group) => group.title === SEARCH_SYNTAX_GROUP.title),
    ).toBe(false);
    expect(findShortcut('filter-rating')?.keys).toBe('rating>=3');
    expect(findShortcut('filter-rating', 'lightroom_classic')?.keys).toBe('rating>=3');
    expect(findShortcut('filter-keyword')?.keys).toBe('kw:人像 / keyword:人像');
    expect(findShortcut('filter-caption')?.keys).toBe('caption:日落');
  });
});
