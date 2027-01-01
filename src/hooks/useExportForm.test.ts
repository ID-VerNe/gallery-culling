/**
 * 导出表单状态机的契约测试。
 *
 * 这里锁的是**能不能执行**的判断，不是视觉：
 *  - 目标目录 = 源目录必须拦下（`fs::copy` 同路径会截断原片，不可逆）；
 *  - 成片模式不能继承复制模式的「至少勾选一种类型」校验；
 *  - 质量输入允许中间态，但实际值必须落在 50–100；
 *  - 任一输入变化都要让 `resetSignal` 自增（容器靠它清掉上次的结果条）。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { open } from '@tauri-apps/plugin-dialog';
import { useExportForm } from './useExportForm';
import { EXPORT_FILTERS } from '../components/export/exportFilters';
import { makeFile, makeGroup } from '../test/factories';
import type { CullFlag, FilterMode, PhotoGroupInfo } from '../types';
import { parseQuery } from '../utils/queryMatch';

// E-07 守护：`opts.xmp ?? false` 是变异锚点（issue #117 重构后仍需红）。
// 工厂默认 `hasXmp: false`，这里显式透传 opts.xmp 保证
// `mk('X', { xmp: true }) -> 3` 的断言能抓 XMP 分支。
const mk = (
  baseName: string,
  opts: { flag?: CullFlag; rating?: number; dir?: string; raw?: boolean; xmp?: boolean; acr?: boolean } = {},
): PhotoGroupInfo => {
  const dir = opts.dir ?? 'D:/shoot/JPG';
  const hasRaw = opts.raw !== false;
  return makeGroup(baseName, {
    rating: opts.rating ?? 0,
    flag: opts.flag ?? 'none',
    hasXmp: opts.xmp ?? false,
    hasAcr: opts.acr ?? false,
    status: hasRaw ? 'COMPLETE' : 'JPG_ONLY',
    jpg: makeFile(`${dir}/${baseName}.jpg`),
    // raw 是**可选**字段：没有 RAW 的组必须真的不带这个键（而不是 null），
    // 否则 `g.raw ? …` 的判断与真实扫描结果不一致，「仅含 RAW」档会误收。
    ...(hasRaw ? { raw: makeFile(`D:/shoot/RAW/${baseName}.NEF`) } : {}),
  });
};

/**
 * 覆盖四种范围组合 + 一种无 RAW：
 *  - A：pick + 0 星 → pick_or_rated / pick_only / raw_only / all
 *  - B：none + 5 星 → pick_or_rated / star3_plus / raw_only / all
 *  - C：none + 0 星 → raw_only / all
 *  - D：reject + 3 星 → **哪一档都不进**（淘汰是删除意图，任何范围档都不能
 *       把它带出去；rating 与 flag 独立，所以 star3_plus 也必须带淘汰守卫）
 *  - E：none + 0 星 + **无 RAW** → 只在 all（JPG-only 不进「含 RAW」）
 */
const groups: PhotoGroupInfo[] = [
  mk('A', { flag: 'pick' }),
  mk('B', { rating: 5 }),
  mk('C'),
  mk('D', { flag: 'reject', rating: 3 }),
  mk('E', { raw: false }),
];

const setup = (lumenAvailable = true, lumenDetail?: string) =>
  renderHook(() => useExportForm({ groups, lumenAvailable, lumenDetail }));

beforeEach(() => {
  vi.mocked(open).mockReset();
  vi.mocked(open).mockResolvedValue(null);
});

describe('初始值', () => {
  it('默认走原片复制，范围是最保守的非空集合', () => {
    const { result } = setup();
    expect(result.current.mode).toBe('copy');
    expect(result.current.filter).toBe('pick_or_rated');
    expect(result.current.includeRaw).toBe(true);
    expect(result.current.includeJpg).toBe(true);
    expect(result.current.renderFormat).toBe('jpg');
    expect(result.current.renderLongEdge).toBe(0);
    expect(result.current.qualityText).toBe('92');
    expect(result.current.quality).toBe(92);
  });

  it('空目标目录不可执行', () => {
    const { result } = setup();
    expect(result.current.canRun).toBe(false);
    expect(result.current.validation).toBe('请先选择导出目标文件夹。');
  });
});

describe('导出范围', () => {
  it('countsByFilter 与候选集一致，淘汰照片不进任何范围档', () => {
    const { result } = setup();
    expect(result.current.countsByFilter).toEqual({
      pick_or_rated: 2,
      pick_only: 1,
      // D 是 reject + 3 星：星级够但已被淘汰，不得计入
      star3_plus: 1,
      raw_only: 3,
      selected: 0,
      // 无查询、无 chips 时，「当前筛选结果」等价于「全部非淘汰」
      current_query: 4,
      all: 4,
    });
    expect(result.current.candidates.map((g) => g.baseName)).toEqual(['A', 'B']);
  });

  it('切换范围时候选集跟随', () => {
    const { result } = setup();
    act(() => result.current.setFilter('all'));
    expect(result.current.candidates.map((g) => g.baseName)).toEqual(['A', 'B', 'C', 'E']);
    act(() => result.current.setFilter('star3_plus'));
    // D 虽然 3 星，但是淘汰 —— 不得出现
    expect(result.current.candidates.map((g) => g.baseName)).toEqual(['B']);
  });

  it('「含 RAW」排除无 RAW 的组，也排除淘汰', () => {
    const { result } = setup();
    act(() => result.current.setFilter('raw_only'));
    // E 没有 RAW、D 是淘汰，两者都不该出现
    expect(result.current.candidates.map((g) => g.baseName)).toEqual(['A', 'B', 'C']);
  });

  it('jpgOnlyCount 数的是「没有 RAW 的候选」，并随范围变化', () => {
    const { result } = setup();
    // 默认 pick_or_rated：A、B 都有 RAW
    expect(result.current.jpgOnlyCount).toBe(0);
    act(() => result.current.setFilter('all'));
    // all：A B C E —— 只有 E 无 RAW
    expect(result.current.jpgOnlyCount).toBe(1);
    act(() => result.current.setFilter('raw_only'));
    // 「含 RAW」档下 jpgOnlyCount 自然一个都没有
    expect(result.current.jpgOnlyCount).toBe(0);
  });

  it('范围内无照片时不可执行', () => {
    const empty = renderHook(() =>
      useExportForm({ groups: [], lumenAvailable: true }),
    );
    act(() => empty.result.current.setTargetFolder('D:/out'));
    expect(empty.result.current.canRun).toBe(false);
    expect(empty.result.current.validation).toContain('没有照片');
  });
});

describe('目标目录护栏（原片不可被截断）', () => {
  it.each([
    ['D:/shoot/JPG', '正斜杠原样'],
    ['D:/shoot/JPG/', '尾斜杠'],
    ['d:/shoot/jpg', '全小写'],
    ['D:\\shoot\\JPG', '反斜杠'],
    ['D:\\shoot\\jpg\\', '反斜杠 + 尾斜杠 + 小写'],
  ])('目标 = JPG 源目录（%s，%s）→ 拦下', (path) => {
    const { result } = setup();
    act(() => result.current.setTargetFolder(path));
    expect(result.current.targetIsSourceDir).toBe(true);
    expect(result.current.canRun).toBe(false);
    expect(result.current.validation).toContain('不能是源照片所在目录');
  });

  it('目标 = RAW 源目录 → 同样拦下', () => {
    const { result } = setup();
    act(() => result.current.setTargetFolder('D:/shoot/RAW'));
    expect(result.current.targetIsSourceDir).toBe(true);
    expect(result.current.canRun).toBe(false);
  });

  it('目标与源无关 → 放行', () => {
    const { result } = setup();
    act(() => result.current.setTargetFolder('D:/out'));
    expect(result.current.targetIsSourceDir).toBe(false);
    expect(result.current.canRun).toBe(true);
    expect(result.current.validation).toBeNull();
  });

  it('空目标不算「等于源目录」（避免未填就报错）', () => {
    const { result } = setup();
    expect(result.current.targetIsSourceDir).toBe(false);
    expect(result.current.validation).not.toContain('源照片所在目录');
  });
});

describe('模式差异', () => {
  it('复制模式：两种类型都不勾选 → 拦下', () => {
    const { result } = setup();
    act(() => {
      result.current.setTargetFolder('D:/out');
      result.current.setIncludeRaw(false);
      result.current.setIncludeJpg(false);
    });
    expect(result.current.canRun).toBe(false);
    expect(result.current.validation).toContain('至少勾选一种');
  });

  it('成片模式：不继承「至少勾选一种类型」的校验', () => {
    const { result } = setup();
    act(() => {
      result.current.setTargetFolder('D:/out');
      result.current.setIncludeRaw(false);
      result.current.setIncludeJpg(false);
      result.current.setMode('render');
    });
    expect(result.current.canRun).toBe(true);
  });

  it('成片模式：引擎不可用时拦下并透传原因', () => {
    const { result } = setup(false, '未找到 lumen-cli.exe');
    act(() => {
      result.current.setTargetFolder('D:/out');
      result.current.setMode('render');
    });
    expect(result.current.canRun).toBe(false);
    expect(result.current.validation).toBe('LUMEN RAW 引擎不可用：未找到 lumen-cli.exe');
  });

  it('复制模式：引擎不可用不影响执行', () => {
    const { result } = setup(false);
    act(() => result.current.setTargetFolder('D:/out'));
    expect(result.current.canRun).toBe(true);
  });
});

describe('成片质量', () => {
  it.each([
    ['200', 100, '上界夹取'],
    ['10', 50, '下界夹取'],
    ['', 92, '清空回落默认'],
    ['   ', 92, '纯空白回落默认'],
    ['abc', 92, '非数字回落默认'],
    ['92.6', 93, '合法值四舍五入'],
    ['75', 75, '合法值原样'],
  ])('qualityText=%s → quality=%i（%s）', (text, expected) => {
    const { result } = setup();
    act(() => result.current.setQualityText(text));
    expect(result.current.qualityText).toBe(text);
    expect(result.current.quality).toBe(expected);
  });

  it('输入中间态不被立即改写（允许只敲一位数字）', () => {
    const { result } = setup();
    act(() => result.current.setQualityText('9'));
    // 文本保持原样，用户才能继续输入 "92"
    expect(result.current.qualityText).toBe('9');
    // 但实际值已经夹到合法区间
    expect(result.current.quality).toBe(50);
  });

  it.each([
    ['200', '100'],
    ['10', '50'],
    ['', '92'],
  ])('qualityText=%s 失焦后规整为 %s 并给出说明', (text, shown) => {
    const { result } = setup();
    act(() => result.current.setQualityText(text));
    act(() => result.current.commitQuality());
    expect(result.current.qualityText).toBe(shown);
    // 静默改写不可接受：用户得知道是自己输错了还是程序改了
    expect(result.current.qualityNotice).toContain(`已调整为 ${shown}`);
  });

  it('合法值失焦不弹说明（每次都弹等于没弹）', () => {
    const { result } = setup();
    act(() => result.current.setQualityText('88'));
    act(() => result.current.commitQuality());
    expect(result.current.qualityText).toBe('88');
    expect(result.current.qualityNotice).toBeNull();
  });

  it('再次键入即清除上一条规整说明', () => {
    const { result } = setup();
    act(() => result.current.setQualityText('200'));
    act(() => result.current.commitQuality());
    expect(result.current.qualityNotice).not.toBeNull();
    act(() => result.current.setQualityText('9'));
    expect(result.current.qualityNotice).toBeNull();
  });
});

describe('成片水印', () => {
  it('默认关闭：水印要多一次 JPEG 重编码，必须是主动选择', () => {
    const { result } = setup();
    expect(result.current.watermarkEnabled).toBe(false);
    expect(result.current.watermarkPreset).toBe('gallery');
    // 与后端 DEFAULT 一致（后端缺省 14.0）
    expect(result.current.watermarkSize).toBe(14);
  });

  it('三个 setter 写入值并自增 resetSignal（清掉上次结果条）', () => {
    const { result } = setup();
    let signal = result.current.resetSignal;

    act(() => result.current.setWatermarkEnabled(true));
    expect(result.current.watermarkEnabled).toBe(true);
    expect(result.current.resetSignal).toBeGreaterThan(signal);
    signal = result.current.resetSignal;

    act(() => result.current.setWatermarkPreset('sage'));
    expect(result.current.watermarkPreset).toBe('sage');
    expect(result.current.resetSignal).toBeGreaterThan(signal);
    signal = result.current.resetSignal;

    act(() => result.current.setWatermarkSize(28));
    expect(result.current.watermarkSize).toBe(28);
    expect(result.current.resetSignal).toBeGreaterThan(signal);
  });

  it('勾上水印不改变可执行性（它不是阻断条件）', () => {
    const { result } = setup();
    act(() => {
      result.current.setTargetFolder('D:/out');
      result.current.setMode('render');
    });
    expect(result.current.canRun).toBe(true);

    act(() => result.current.setWatermarkEnabled(true));
    expect(result.current.canRun).toBe(true);
    expect(result.current.validation).toBeNull();
  });
});

describe('expectedFileCount（组 ≠ 文件）', () => {
  it('复制模式按勾选类型逐组数文件，与结果条口径一致', () => {
    const { result } = setup();
    // 默认 pick_or_rated → A、B，各含 RAW + JPG → 4 个文件 / 2 组
    expect(result.current.candidates).toHaveLength(2);
    expect(result.current.expectedFileCount).toBe(4);

    act(() => result.current.setIncludeRaw(false));
    expect(result.current.expectedFileCount).toBe(2);

    act(() => result.current.setIncludeJpg(false));
    expect(result.current.expectedFileCount).toBe(0);
  });

  it('无 RAW 的组在只勾 RAW 时不产生文件', () => {
    const { result } = setup();
    act(() => result.current.setFilter('all'));
    // A B C E：E 无 RAW → 勾 RAW 时只算 A/B/C 各 1 个
    act(() => result.current.setIncludeJpg(false));
    expect(result.current.candidates).toHaveLength(4);
    expect(result.current.expectedFileCount).toBe(3);
  });

  it('带 XMP 侧车的组勾上 RAW 时算 3 个文件，取消 RAW 后侧车同步消失', () => {
    // 侧车（.xmp）只在勾 RAW 时才被复制 —— `export_items` 里 XMP 跟着 RAW 走。
    // footer 的「共 N 个文件」必须把第三个文件算进去，否则用户会以为只会多出 1 个。
    const withXmp = [mk('X', { rating: 5, xmp: true })];
    const { result } = renderHook(() =>
      useExportForm({ groups: withXmp, lumenAvailable: true }),
    );

    expect(result.current.candidates).toHaveLength(1);
    expect(result.current.expectedFileCount).toBe(3); // RAW + XMP + JPG

    act(() => result.current.setIncludeRaw(false));
    expect(result.current.expectedFileCount).toBe(1); // 只剩 JPG
  });

  it('成片模式一图一文件，等于候选组数', () => {
    const { result } = setup();
    act(() => result.current.setMode('render'));
    expect(result.current.expectedFileCount).toBe(result.current.candidates.length);
  });
});

describe('expectedFileCount 跨语言契约（#132）', () => {
  // 与后端 export.rs 的 `export_expected_file_count_contract_table` 同一张表，
  // 两边各自断言同一组期望数（不做跨语言代码生成）。 steady 下扫描快照
  // `hasXmp` == 落盘 `exists()` 时，前端预测必须等于后端 `exported`。
  // 期望数 = useExportForm.ts 规则：
  // raw=includeRaw&&hasRaw?1:0, xmp=includeRaw&&hasRaw&&hasXmp?1:0,
  // jpg=includeJpg&&hasJpg?1:0, acr=includeJpg&&hasJpg&&hasAcr?1:0，四者相加。
  // issue #206：`.acr` 只跟 JPG 宿主；不勾 JPG 时 `.acr` 一起消失。
  const cases = [
    { name: '有 XMP、全勾 → 3', xmp: true, acr: false, filter: 'all', includeRaw: true, includeJpg: true, expected: 3 },
    { name: '无 XMP、全勾 → 2', xmp: false, acr: false, filter: 'all', includeRaw: true, includeJpg: true, expected: 2 },
    { name: '不勾 RAW 时 XMP 跟 RAW 一起消失 → 1', xmp: true, acr: false, filter: 'all', includeRaw: false, includeJpg: true, expected: 1 },
    { name: '不勾 JPG → RAW + XMP = 2', xmp: true, acr: false, filter: 'all', includeRaw: true, includeJpg: false, expected: 2 },
    { name: '有 .acr、全勾 → RAW + JPG + .acr = 3', xmp: false, acr: true, filter: 'all', includeRaw: true, includeJpg: true, expected: 3 },
    { name: '无 .acr、全勾 → RAW + JPG = 2', xmp: false, acr: false, filter: 'all', includeRaw: true, includeJpg: true, expected: 2 },
    { name: '不勾 JPG 时 .acr 跟 JPG 一起消失 → RAW + XMP = 2', xmp: true, acr: true, filter: 'all', includeRaw: true, includeJpg: false, expected: 2 },
  ] as const;

  it.each(cases)('$name', ({ xmp, acr, filter, includeRaw, includeJpg, expected }) => {
    const withCase = [mk('K', { rating: 5, xmp, acr })];
    const { result } = renderHook(() =>
      useExportForm({ groups: withCase, lumenAvailable: true }),
    );
    act(() => result.current.setFilter(filter as never));
    act(() => result.current.setIncludeRaw(includeRaw));
    act(() => result.current.setIncludeJpg(includeJpg));
    expect(result.current.expectedFileCount).toBe(expected);
  });

  // 分叉裁决 pin（前端侧）：扫描快照 hasXmp=false 但盘上有 .xmp 时，
  // 前端预测是 2，而后端 export.rs `export_xmp_divergence_prefers_disk_exists`
  // 以 `exists()` 为准导出 3。**以后端为准**，前端少算等重扫收敛。
  // 这行 pin 住分叉已知且已裁决，不是任一侧计数写错。
  it('分叉：快照 hasXmp=false 时前端预测 2（后端以盘为准导出 3）', () => {
    const noXmpSnapshot = [mk('S', { rating: 5, xmp: false })];
    const { result } = renderHook(() =>
      useExportForm({ groups: noXmpSnapshot, lumenAvailable: true }),
    );
    expect(result.current.expectedFileCount).toBe(2);
  });
});

describe('resetSignal（容器据此清空上次结果）', () => {
  it('任一输入变化都自增', () => {
    const { result } = setup();
    const start = result.current.resetSignal;

    act(() => result.current.setTargetFolder('D:/out'));
    const afterTarget = result.current.resetSignal;
    expect(afterTarget).toBeGreaterThan(start);

    act(() => result.current.setIncludeRaw(false));
    expect(result.current.resetSignal).toBeGreaterThan(afterTarget);

    act(() => result.current.setMode('render'));
    expect(result.current.resetSignal).toBeGreaterThan(afterTarget);
  });

  it('写入相同的值也自增（重新确认输入同样要清结果）', () => {
    const { result } = setup();
    const before = result.current.resetSignal;
    act(() => result.current.setTargetFolder(result.current.targetFolder));
    expect(result.current.resetSignal).toBe(before + 1);
  });

  it('纯派生计算不自增', () => {
    const { result } = setup();
    const before = result.current.resetSignal;
    // 触发一次重渲染：读派生值不产生副作用
    act(() => {
      void result.current.candidates;
      void result.current.canRun;
    });
    expect(result.current.resetSignal).toBe(before);
  });
});

describe('browseTarget', () => {
  it('选择目录后写入，并自增 resetSignal', async () => {
    const { result } = setup();
    vi.mocked(open).mockResolvedValueOnce('D:/picked');
    const before = result.current.resetSignal;

    await act(async () => {
      await result.current.browseTarget();
    });

    expect(result.current.targetFolder).toBe('D:/picked');
    expect(result.current.resetSignal).toBeGreaterThan(before);
  });

  it('用户取消选择（null）不覆盖已有输入', async () => {
    const { result } = setup();
    act(() => result.current.setTargetFolder('D:/keep'));
    vi.mocked(open).mockResolvedValueOnce(null);

    await act(async () => {
      await result.current.browseTarget();
    });

    expect(result.current.targetFolder).toBe('D:/keep');
  });
});

/**
 * `current_query` 档 —— 报告 §5.5 第 5 点：导出范围必须复用宫格的谓词，
 * 不能在导出侧再写一套筛选逻辑（两处漂移 = 导出了用户没看到的照片）。
 */
describe('导出范围「当前筛选结果」', () => {
  const setupQuery = (query: string, filterMode: FilterMode = 'all') =>
    renderHook(() =>
      useExportForm({
        groups,
        lumenAvailable: true,
        filterMode,
        queryParse: parseQuery(query),
      }),
    );

  it('无查询、无 chips 时等价于「全部非淘汰」', () => {
    const { result } = setupQuery('');
    act(() => result.current.setFilter('current_query'));

    // A/B/C/E，D 是淘汰
    expect(result.current.candidates.map((g) => g.baseName)).toEqual(['A', 'B', 'C', 'E']);
  });

  it('叠加查询语法后按语法收窄，且仍排除淘汰', () => {
    const { result } = setupQuery('rating>=3');
    act(() => result.current.setFilter('current_query'));

    // B(5★) 命中；D(3★) 被淘汰守卫排除
    expect(result.current.candidates.map((g) => g.baseName)).toEqual(['B']);
  });

  it('chips 与语法是交集（不是后者覆盖前者）', () => {
    const { result } = setupQuery('rating>=3', 'pick');
    act(() => result.current.setFilter('current_query'));

    // Pick 只有 A（0★），语法要求 ≥3★ → 空集
    expect(result.current.candidates).toEqual([]);
  });

  it('语法有错时候选归零，绝不按「放行全部」导出', () => {
    const { result } = setupQuery('ratng:3');
    act(() => result.current.setFilter('current_query'));

    expect(result.current.candidates).toEqual([]);
    expect(result.current.validation).not.toBeNull();
  });

  it('计数与候选来自同一份谓词', () => {
    const { result } = setupQuery('rating>=3');
    expect(result.current.countsByFilter.current_query).toBe(1);
    expect(result.current.countsByFilter.all).toBe(4);
  });
});

describe('enabled 开关（弹窗关闭时跳过派生）', () => {
  it('初始 enabled=false：返回空默认值，且变更 groups/filterMode/queryParse 时零谓词调用', () => {
    const spies = EXPORT_FILTERS.map((f) => vi.spyOn(f, 'test'));
    try {
      const { result, rerender } = renderHook(
        ({
          list,
          filterMode,
          query,
        }: {
          list: PhotoGroupInfo[];
          filterMode: FilterMode;
          query: string;
        }) =>
          useExportForm({
            groups: list,
            lumenAvailable: true,
            filterMode,
            queryParse: parseQuery(query),
            enabled: false,
          }),
        {
          initialProps: { list: groups, filterMode: 'all' as FilterMode, query: '' },
        },
      );

      expect(result.current.candidates).toEqual([]);
      expect(result.current.countsByFilter).toEqual({
        pick_or_rated: 0,
        pick_only: 0,
        star3_plus: 0,
        raw_only: 0,
        selected: 0,
        current_query: 0,
        all: 0,
      });
      expect(result.current.jpgOnlyCount).toBe(0);
      expect(result.current.expectedFileCount).toBe(0);
      expect(result.current.targetIsSourceDir).toBe(false);

      // 模拟关闭弹窗期间持续打星、切筛选、输入搜索词
      rerender({
        list: [...groups, mk('F', { flag: 'pick', rating: 4 })],
        filterMode: 'pick',
        query: 'rating>=3',
      });
      rerender({
        list: [mk('G', { rating: 5, xmp: true })],
        filterMode: 'all',
        query: 'ratng:3',
      });

      const totalCalls = spies.reduce((sum, s) => sum + s.mock.calls.length, 0);
      expect(totalCalls).toBe(0);
      // 依然保持空默认值
      expect(result.current.candidates).toEqual([]);
      expect(result.current.countsByFilter.all).toBe(0);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });

  it('enabled 从 false 变为 true 时立即基于最新 groups/filterMode/queryParse 重算', () => {
    const { result, rerender } = renderHook(
      ({
        list,
        filterMode,
        query,
        enabled,
      }: {
        list: PhotoGroupInfo[];
        filterMode: FilterMode;
        query: string;
        enabled: boolean;
      }) =>
        useExportForm({
          groups: list,
          lumenAvailable: true,
          filterMode,
          queryParse: parseQuery(query),
          enabled,
        }),
      {
        initialProps: {
          list: groups,
          filterMode: 'all' as FilterMode,
          query: '',
          enabled: false,
        },
      },
    );

    // 关闭期间设置目标目录为源目录，并切到 current_query
    act(() => {
      result.current.setTargetFolder('D:/shoot/JPG');
      result.current.setFilter('current_query');
    });
    expect(result.current.targetIsSourceDir).toBe(false);

    // 打开时传入更新后的 groups 与查询（含淘汰守卫与非法查询检验）
    const nextGroups = [
      ...groups,
      mk('F', { rating: 4, raw: false }),
      mk('G', { flag: 'reject', rating: 5 }),
    ];
    rerender({
      list: nextGroups,
      filterMode: 'all',
      query: 'rating>=4',
      enabled: true,
    });

    // B(5★, RAW+JPG) 与 F(4★, JPG-only) 命中；D/G 均被淘汰守卫排除
    expect(result.current.candidates.map((g) => g.baseName)).toEqual(['B', 'F']);
    expect(result.current.countsByFilter).toEqual({
      pick_or_rated: 3, // A, B, F
      pick_only: 1, // A
      star3_plus: 2, // B, F
      raw_only: 3, // A, B, C
      selected: 0,
      current_query: 2, // B, F
      all: 5, // A, B, C, E, F
    });
    expect(result.current.jpgOnlyCount).toBe(1); // F 无 RAW
    expect(result.current.expectedFileCount).toBe(3); // B(RAW+JPG) + F(JPG)
    expect(result.current.targetIsSourceDir).toBe(true);
    expect(result.current.validation).toContain('不能是源照片所在目录');

    // 非法查询守卫在打开后同样生效
    rerender({
      list: nextGroups,
      filterMode: 'all',
      query: 'ratng:4',
      enabled: true,
    });
    expect(result.current.candidates).toEqual([]);
    expect(result.current.countsByFilter.current_query).toBe(0);
  });

  it('enabled 从 true 变为 false：保留上次派生快照且后续变更不触发任何谓词；重开后表单状态完整且计数刷新', () => {
    const spies = EXPORT_FILTERS.map((f) => vi.spyOn(f, 'test'));
    try {
      const { result, rerender } = renderHook(
        ({ list, enabled }: { list: PhotoGroupInfo[]; enabled: boolean }) =>
          useExportForm({
            groups: list,
            lumenAvailable: true,
            enabled,
          }),
        {
          initialProps: { list: groups, enabled: true },
        },
      );

      // 打开时调整多项表单状态
      act(() => {
        result.current.setTargetFolder('D:/out');
        result.current.setMode('render');
        result.current.setFilter('all');
        result.current.setOverwrite(true);
        result.current.setRenderFormat('tif');
        result.current.setRenderLongEdge(2560);
        result.current.setWatermarkEnabled(true);
        result.current.setWatermarkPreset('noir');
        result.current.setWatermarkSize(24);
      });

      const snapshotBeforeClose = {
        candidates: result.current.candidates,
        countsByFilter: result.current.countsByFilter,
        jpgOnlyCount: result.current.jpgOnlyCount,
        expectedFileCount: result.current.expectedFileCount,
        targetIsSourceDir: result.current.targetIsSourceDir,
      };
      expect(snapshotBeforeClose.candidates.map((g) => g.baseName)).toEqual(['A', 'B', 'C', 'E']);
      expect(snapshotBeforeClose.countsByFilter.all).toBe(4);
      expect(snapshotBeforeClose.jpgOnlyCount).toBe(1);
      expect(snapshotBeforeClose.expectedFileCount).toBe(4);

      // 关闭弹窗并清空 spy 计数
      spies.forEach((s) => s.mockClear());
      rerender({ list: groups, enabled: false });

      // 退场期间快照保持不变
      expect(result.current.candidates).toBe(snapshotBeforeClose.candidates);
      expect(result.current.countsByFilter).toBe(snapshotBeforeClose.countsByFilter);
      expect(result.current.jpgOnlyCount).toBe(snapshotBeforeClose.jpgOnlyCount);
      expect(result.current.expectedFileCount).toBe(snapshotBeforeClose.expectedFileCount);
      expect(result.current.targetIsSourceDir).toBe(snapshotBeforeClose.targetIsSourceDir);

      // 关闭期间继续改动照片集合：零谓词调用且快照不闪烁
      const updatedGroups = [...groups, mk('F', { flag: 'pick', rating: 5 })];
      rerender({ list: updatedGroups, enabled: false });
      const closedCalls = spies.reduce((sum, s) => sum + s.mock.calls.length, 0);
      expect(closedCalls).toBe(0);
      expect(result.current.countsByFilter.all).toBe(4);

      // 重新打开：所有表单状态保留，派生计数立即刷新
      rerender({ list: updatedGroups, enabled: true });
      expect(result.current.targetFolder).toBe('D:/out');
      expect(result.current.mode).toBe('render');
      expect(result.current.filter).toBe('all');
      expect(result.current.overwrite).toBe(true);
      expect(result.current.renderFormat).toBe('tif');
      expect(result.current.renderLongEdge).toBe(2560);
      expect(result.current.watermarkEnabled).toBe(true);
      expect(result.current.watermarkPreset).toBe('noir');
      expect(result.current.watermarkSize).toBe(24);
      expect(result.current.countsByFilter.all).toBe(5);
      expect(result.current.candidates.map((g) => g.baseName)).toEqual(['A', 'B', 'C', 'E', 'F']);
      expect(result.current.expectedFileCount).toBe(5);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });
});

describe('当前多选范围、零文件阻断、移动模式与模板校验', () => {
  it('携带非淘汰 selectedIds 打开时自动默认切到 selected 档，并排除淘汰照片', () => {
    const selectedIds = new Set(['C', 'D']); // C 非淘汰，D 为 reject
    const { result } = renderHook(() =>
      useExportForm({
        groups,
        lumenAvailable: true,
        selectedIds,
      }),
    );

    expect(result.current.filter).toBe('selected');
    expect(result.current.countsByFilter.selected).toBe(1);
    expect(result.current.candidates.map((g) => g.baseName)).toEqual(['C']);
  });

  it('仅含 JPG 的候选在只勾选 RAW 时 expectedFileCount === 0 并阻断 copy 与 move', () => {
    const jpgOnly = [mk('E', { flag: 'pick', raw: false })];
    const { result } = renderHook(() =>
      useExportForm({ groups: jpgOnly, lumenAvailable: true }),
    );
    act(() => {
      result.current.setTargetFolder('D:/out');
      result.current.setIncludeRaw(true);
      result.current.setIncludeJpg(false);
    });

    expect(result.current.expectedFileCount).toBe(0);
    expect(result.current.canRun).toBe(false);
    expect(result.current.validation).toContain('预计导出 0 个文件');

    act(() => result.current.setMode('move'));
    expect(result.current.canRun).toBe(false);
    expect(result.current.validation).toContain('预计导出 0 个文件');
  });

  it('非法模板（.. / 绝对路径）阻断提交；合法模板实时产出预览路径', () => {
    const nested = [
      {
        ...mk('A', { flag: 'pick', rating: 5 }),
        relativeDir: 'Day1/CardA',
        label: 'Red',
        exif: { dateTime: '2026:05:10 12:00:00', cameraModel: 'Nikon Z8' },
      },
    ];
    const { result } = renderHook(() =>
      useExportForm({ groups: nested, lumenAvailable: true }),
    );
    act(() => {
      result.current.setTargetFolder('D:/out');
    });
    // 默认保留 relativeDir
    expect(result.current.previewPath).toBe('Day1/CardA/A.nef');

    act(() => {
      result.current.setSubfolderTemplate('../escape');
    });
    expect(result.current.templateError).not.toBeNull();
    expect(result.current.canRun).toBe(false);

    act(() => {
      result.current.setSubfolderTemplate('{date}/{camera}');
      result.current.setFilenameTemplate('{original}_{seq}_{rating}_{label}');
      result.current.setSeqStart(7);
      result.current.setSeqPadding(3);
    });
    expect(result.current.templateError).toBeNull();
    expect(result.current.canRun).toBe(true);
    expect(result.current.previewPath).toBe('2026-05-10/Nikon Z8/A_007_5s_Red.nef');

    // 缺省 EXIF / 星级 / 色标时的回退值必须与 Rust 后端完全一致
    const bare: PhotoGroupInfo[] = [
      {
        ...mk('IMG_0401', { flag: 'pick', rating: 0 }),
        label: '',
        jpg: { name: 'IMG_0401.jpg', extension: 'jpg', path: 'D:/src/IMG_0401.jpg', size: 1, mtime: 1 },
        raw: undefined,
      },
    ];
    const { result: bareResult } = renderHook(() =>
      useExportForm({ groups: bare, lumenAvailable: true }),
    );
    act(() => {
      bareResult.current.setSubfolderTemplate('{date}/{camera}');
      bareResult.current.setFilenameTemplate('{original}_{rating}_{label}');
    });
    expect(bareResult.current.previewPath).toBe('unknown-date/Unknown/IMG_0401_0s_None.jpg');
  });

  it('嵌套相对子目录与目标目录拼接后命中源目录时拦截 targetIsSourceDir', () => {
    const nested: PhotoGroupInfo[] = [
      {
        ...mk('A', { flag: 'pick' }),
        relativeDir: 'JPG',
        jpg: { name: 'A.jpg', extension: 'jpg', path: 'D:/shoot/JPG/A.jpg', size: 1, mtime: 1 },
        raw: undefined,
      },
    ];
    const { result } = renderHook(() =>
      useExportForm({ groups: nested, lumenAvailable: true }),
    );
    act(() => result.current.setTargetFolder('D:/shoot'));
    expect(result.current.targetIsSourceDir).toBe(true);
    expect(result.current.canRun).toBe(false);

    // 指向 D:/shoot/JPG 时实际有效目标是 D:/shoot/JPG/JPG，不应误拦
    act(() => result.current.setTargetFolder('D:/shoot/JPG'));
    expect(result.current.targetIsSourceDir).toBe(false);
    expect(result.current.canRun).toBe(true);
  });

  it('重开弹窗（enabled false -> true）时将移动模式重置回复制模式，同时保留成片模式', () => {
    const groups = [mk('A', { flag: 'pick' })];
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useExportForm({ groups, lumenAvailable: true, enabled }),
      { initialProps: { enabled: true } },
    );

    act(() => result.current.setMode('move'));
    expect(result.current.mode).toBe('move');

    rerender({ enabled: false });
    rerender({ enabled: true });
    expect(result.current.mode).toBe('copy');

    act(() => result.current.setMode('render'));
    rerender({ enabled: false });
    rerender({ enabled: true });
    expect(result.current.mode).toBe('render');
  });

  it('targetIsSourceDir 覆盖静态/{seq}/动态模板（树内与树外）及 enabled=false 快照稳定', () => {
    const groups: PhotoGroupInfo[] = [
      {
        ...mk('A', { flag: 'pick' }),
        jpg: {
          name: 'A.jpg',
          extension: 'jpg',
          path: 'D:\\Shoot\\2026-05-10\\Nikon Z8\\A.jpg',
          size: 1,
          mtime: 1,
        },
        raw: {
          name: 'A.nef',
          extension: 'nef',
          path: 'D:\\Shoot\\0001\\A.nef',
          size: 1,
          mtime: 1,
        },
        exif: { dateTime: '2026:05:10 10:00:00', cameraModel: 'Nikon Z8' },
      },
    ];
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useExportForm({ groups, lumenAvailable: true, enabled }),
      { initialProps: { enabled: true } },
    );

    // 静态 / {seq}-only 模板 O(1) 命中与未命中
    act(() => {
      result.current.setTargetFolder('D:/shoot');
      result.current.setSubfolderTemplate('{seq}');
    });
    expect(result.current.targetIsSourceDir).toBe(true);

    act(() => result.current.setSeqStart(2));
    expect(result.current.targetIsSourceDir).toBe(false);

    // 动态模板树外剪枝与树内精确命中
    act(() => {
      result.current.setTargetFolder('E:/Export');
      result.current.setSubfolderTemplate('{date}/{camera}');
    });
    expect(result.current.targetIsSourceDir).toBe(false);

    act(() => result.current.setTargetFolder('D:/shoot/'));
    expect(result.current.targetIsSourceDir).toBe(true);

    // enabled=false 期间保持上次开启态快照，不因外部输入变化闪烁
    rerender({ enabled: false });
    expect(result.current.targetIsSourceDir).toBe(true);
  });

  it('分别返回 filenameError 与 subfolderError，并保留 templateError 兼容', () => {
    const groups = [mk('A', { flag: 'pick' })];
    const { result } = renderHook(() =>
      useExportForm({ groups, lumenAvailable: true }),
    );

    act(() => {
      result.current.setFilenameTemplate('../bad');
      result.current.setSubfolderTemplate('/abs/dir');
    });
    expect(result.current.filenameError).toMatch(/文件名模板/);
    expect(result.current.subfolderError).toMatch(/子目录模板/);
    expect(result.current.templateError).toBe(result.current.filenameError);

    act(() => result.current.setFilenameTemplate('{original}'));
    expect(result.current.filenameError).toBeNull();
    expect(result.current.subfolderError).toMatch(/子目录模板/);
    expect(result.current.templateError).toBe(result.current.subfolderError);
  });

  it('seqStart 与 seqPadding 接入 useNumericDraft：越界失焦给出规整说明，再次输入即清除', () => {
    const groups = [mk('A', { flag: 'pick' })];
    const { result } = renderHook(() =>
      useExportForm({ groups, lumenAvailable: true }),
    );

    act(() => result.current.setSeqStartText('-5'));
    expect(result.current.seqStartNotice).toBeNull();
    act(() => result.current.commitSeqStart());
    expect(result.current.seqStart).toBe(0);
    expect(result.current.seqStartText).toBe('0');
    expect(result.current.seqStartNotice).toContain('已调整为 0');

    act(() => result.current.setSeqPaddingText('99'));
    act(() => result.current.commitSeqPadding());
    expect(result.current.seqPadding).toBe(8);
    expect(result.current.seqPaddingText).toBe('8');
    expect(result.current.seqPaddingNotice).toContain('已调整为 8');

    act(() => result.current.setSeqPaddingText('4'));
    expect(result.current.seqPaddingNotice).toBeNull();
  });
});
