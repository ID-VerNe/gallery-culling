/**
 * 查询式筛选：`parseQuery` + `matchesQuery`（FR-06）。
 *
 * 移植 LUMEN 的字段查询语法（`catalog.py:269-336`），并按本项目的 EXIF 模型
 * 扩展六个摄影参数（iso / camera / lens / aperture / shutter / focal）——
 * 那六个字段 LUMEN 没有，属于差异化。
 *
 * 三条设计原则：
 *
 * 1. **裸词是文件名子串**。升级前搜索框就是 `baseName.includes(q)`，老用户
 *    输入 `DSC0` 的肌肉记忆必须继续工作。因此裸词不当作「未知字段」，也不
 *    当作 glob（`DSC0` 的 glob 只匹配完全相等，语义会悄悄变严）。
 *
 * 2. **解析出错不清空宫格**。`matchesParsedQuery` 在有 errors 时直接放行，
 *    错误只作为提示渲染。用户拼错一个字段就整屏变空，比不支持语法更糟。
 *
 * 3. **未完成输入不算错**。敲到 `iso:` 时值是空的，此时既不该报错（用户还
 *    在打字），也不该生效（`iso:` 若按「等于空」求值会筛掉全部）。放进
 *    `pending` 供 UI 显示「输入中」。
 */
import type { PhotoGroupInfo } from '../types';

export type QueryField =
  | 'rating'
  | 'flag'
  | 'label'
  | 'name'
  | 'ext'
  | 'folder'
  | 'edited'
  | 'retouched'
  | 'iso'
  | 'camera'
  | 'lens'
  | 'aperture'
  | 'shutter'
  | 'focal'
  | 'keyword'
  | 'caption'
  | 'date';

export type QueryOp = '=' | '>=' | '<=' | '>' | '<' | 'contains' | 'glob' | 'exact';

/**
 * 依赖 EXIF 的字段。
 *
 * 选片集打开时**读** EXIF，但读的是**配对 JPG**（0.14 ms/张，实测 80 倍于
 * RAW 的 11.1 ms/张）—— 扫描路径也是同一顺序。所以只有「缺配对 JPG 且主路径
 * 也读不出」的那些组没有相机参数，界面必须说出**缺几张**，否则用户会以为
 * 「我真的没拍过 ISO 800」。见 ADR-010 的修订段。
 */
export const EXIF_FIELDS: ReadonlySet<QueryField> = new Set<QueryField>([
  'iso',
  'camera',
  'lens',
  'aperture',
  'shutter',
  'focal',
  'date',
]);

/** 从 EXIF `dateTime`（如 `"2024:06:15 14:30:00"` 或 `"2024-06-15T14:30:00"`）提取归一化的 `YYYY-MM-DD`。 */
export function normalizeExifDate(dateTime?: string): string | null {
  if (!dateTime) return null;
  const m = /^(\d{4})[:\-/](\d{2})[:\-/](\d{2})/.exec(dateTime.trim());
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** 相机显示名称（优先 cameraModel，缺省回落 cameraMake）。 */
export function cameraDisplayName(g: PhotoGroupInfo): string | null {
  const model = g.exif?.cameraModel?.trim();
  if (model) return model;
  const make = g.exif?.cameraMake?.trim();
  return make || null;
}

/** 查询里是否用到了需要 EXIF 的条件。 */
export function usesExifField(parse: QueryParseResult | undefined): boolean {
  if (!parse) return false;
  if (parse.terms.some((t) => EXIF_FIELDS.has(t.field))) return true;
  return (parse.termGroups ?? []).some((grp) => grp.terms.some((t) => EXIF_FIELDS.has(t.field)));
}

export interface QueryTerm {
  field: QueryField;
  op: QueryOp;
  /** 数值字段是 number；枚举/文本是归一化后的小写字符串；edited 是 true。 */
  value: string | number | boolean;
  negated: boolean;
  /** 原始词条（含 `-` 前缀），用于 UI 回显与错误定位。 */
  raw: string;
}

/** 同组内 OR（任一词条命中即通过），不同组之间 AND。 */
export interface QueryTermGroup {
  terms: readonly QueryTerm[];
}

export interface QueryParseResult {
  /** 有效词条；全部满足才通过（AND）。 */
  terms: QueryTerm[];
  /** 分组 OR 词条（如 `label:red|yellow`）；与 `terms` 同为 AND 关系。 */
  termGroups?: QueryTermGroup[];
  /** 人类可读的错误，已带示例。非空时 `matchesParsedQuery` 放行全部。 */
  errors: string[];
  /** 值还空着的词条原文（用户正在输入）。 */
  pending: string[];
}

type FieldKind = 'number' | 'text' | 'enum' | 'bool';

interface FieldSpec {
  kind: FieldKind;
  /** 枚举可选值。 */
  values?: readonly string[];
  /** 报错时展示的可用示例。 */
  example: string;
}

/**
 * 字段表。`ext` 刻意不列枚举值：相机与厂商的扩展名是开放集合
 * （ARW/NEF/CR3/RAF/ORF/RW2/DNG…），列不全反而会拦住合法输入。
 */
const FIELDS: Record<QueryField, FieldSpec> = {
  rating: { kind: 'number', example: 'rating>=3' },
  flag: { kind: 'enum', values: ['pick', 'reject', 'none'], example: 'flag:pick' },
  label: {
    kind: 'enum',
    values: ['red', 'yellow', 'green', 'blue', 'purple', 'none'],
    example: 'label:red',
  },
  name: { kind: 'text', example: 'name:DSC0*' },
  ext: { kind: 'text', example: 'ext:arw' },
  folder: { kind: 'text', example: 'folder:2024' },
  edited: { kind: 'bool', example: 'edited' },
  retouched: { kind: 'bool', example: 'retouched（或 retouched:no）' },
  iso: { kind: 'number', example: 'iso>=3200' },
  camera: { kind: 'text', example: 'camera:sony' },
  lens: { kind: 'text', example: 'lens:85mm' },
  aperture: { kind: 'number', example: 'aperture>=2.8' },
  shutter: { kind: 'number', example: 'shutter<=1/500' },
  focal: { kind: 'number', example: 'focal>=85' },
  keyword: { kind: 'text', example: 'kw:人像（或 keyword:portrait）' },
  caption: { kind: 'text', example: 'caption:日落' },
  date: { kind: 'text', example: 'date:2024-06-15' },
};

/** 字段别名映射：`kw:` 作为 `keyword:` 的快捷前缀。 */
const FIELD_ALIASES: Record<string, QueryField> = {
  kw: 'keyword',
};

/**
 * 布尔字段允许显式写的值：`retouched:no` 等价于 `-retouched`。
 *
 * 用 `Map` 而不是对象字面量：对象会继承原型链，`retouched:constructor` /
 * `__proto__` / `toString` 都能查到真值，于是被静默当成 `yes` 生效 ——
 * 拼错的词条不会报错、而是筛出一屏「都算已修」，比拒绝更难发现。
 */
const BOOL_VALUES = new Map<string, boolean>([
  ['yes', true],
  ['true', true],
  ['1', true],
  ['no', false],
  ['false', false],
  ['0', false],
]);

const FIELD_NAMES = Object.keys(FIELDS) as QueryField[];

/**
 * 首次打开搜索框时展示的示例（点击即填入）。
 *
 * 语法门槛是这条需求的主要风险：摄影师不想学查询语言。三个例子分别演示
 * 「数值比较」「枚举」「取反」——覆盖了最常用的三种形态，而不是把字段表
 * 全列一遍。
 */
export const QUERY_EXAMPLES: readonly string[] = [
  'rating>=3',
  'label:red',
  '-flag:reject',
];

/** 裸词简写：对齐 LUMEN 的 `picked` / `rejected` / `unflagged` / `edited`。 */
const SHORTHANDS: Record<string, QueryField | 'flag-pick' | 'flag-reject' | 'flag-none'> = {
  picked: 'flag-pick',
  rejected: 'flag-reject',
  unflagged: 'flag-none',
  edited: 'edited',
  // `retouched` / `retouch` 是 issue #200 的裸词简写：`-retouched` 才是用户
  // 每天真正要用的那个词（「把还没进 PS 的挑出来」）。
  retouched: 'retouched',
  retouch: 'retouched',
};

/** 字段名 + 比较符 + 值。`:` 与 `=` 都表示「等于」。 */
const TERM_RE = /^([a-zA-Z]+)(>=|<=|>|<|=|:)(.*)$/;

const AVAILABLE_FIELDS = FIELD_NAMES.join(' / ');

function resolveQueryField(name: string): QueryField | null {
  if (Object.prototype.hasOwnProperty.call(FIELDS, name)) {
    return name as QueryField;
  }
  if (Object.prototype.hasOwnProperty.call(FIELD_ALIASES, name)) {
    return FIELD_ALIASES[name];
  }
  return null;
}

/**
 * 数值字段的宽容解析：EXIF 里存的是带单位的字符串（`f/2.8`、`1/1000`、
 * `85mm`、`6400`），用户也未必照抄格式。解析不出数字返回 null，由调用方
 * 决定报错还是当作未命中。
 */
function parseFieldNumber(field: QueryField, raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;

  if (field === 'shutter') {
    // 快门以「秒」为唯一量纲：1/500 → 0.002，这样「更快」就是「数值更小」，
    // 用户输入 `shutter<=1/500` 的直觉才成立。直接写 0.002 也接受。
    const frac = /^1\/(\d+(?:\.\d+)?)$/.exec(s);
    if (frac) return 1 / Number(frac[1]);
    const n = Number(s.replace(/s$/i, ''));
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  // 光圈可能写成 f/2.8 或 f2.8；焦距可能带 mm；ISO 可能带前导 ISO。
  const cleaned = s
    .replace(/^iso\s*/i, '')
    .replace(/^f\/?/i, '')
    .replace(/mm$/i, '')
    .replace(/s$/i, '')
    .trim();
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/** glob → 正则，`*` 任意串、`?` 单字符，其余字符按字面量。 */
function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const body = escaped.replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${body}$`);
}

/**
 * glob 正则缓存。`name:DSC0*` 在 10k 张上会被求值 10k 次，每次新建 RegExp
 * 是这一层最容易踩的性能坑；pattern 数量等于词条数，缓存不会增长。
 */
const globCache = new Map<string, RegExp>();

function cachedGlob(pattern: string): RegExp {
  let re = globCache.get(pattern);
  if (!re) {
    re = globToRegExp(pattern);
    globCache.set(pattern, re);
  }
  return re;
}

/** 解析一条查询串。空串返回空词条（恒真）。支持字段内 `|` 或逻辑（如 `label:red|yellow`）。 */
export function parseQuery(input: string): QueryParseResult {
  const terms: QueryTerm[] = [];
  const termGroups: QueryTermGroup[] = [];
  const errors: string[] = [];
  const pending: string[] = [];

  const parseSingleFieldValue = (
    field: QueryField,
    spec: FieldSpec,
    opToken: string,
    valStr: string,
    negated: boolean,
    raw: string,
  ): QueryTerm | null => {
    if (spec.kind === 'bool') {
      const v = valStr.toLowerCase();
      const asTrue = BOOL_VALUES.get(v);
      if (asTrue === undefined) {
        errors.push(`「${field}」只接受 yes / no（或直接写 ${field} / -${field}）。`);
        return null;
      }
      return {
        field,
        op: '=',
        value: true,
        negated: asTrue ? negated : !negated,
        raw,
      };
    }

    if (spec.kind === 'number') {
      const n = parseFieldNumber(field, valStr);
      if (n === null) {
        errors.push(`「${field}」需要一个数字，例如 ${spec.example}。`);
        return null;
      }
      return {
        field,
        op: opToken === ':' || opToken === '=' ? '=' : (opToken as QueryOp),
        value: n,
        negated,
        raw,
      };
    }

    const value =
      field === 'date'
        ? valStr.toLowerCase().split(':').join('-').split('/').join('-')
        : valStr.toLowerCase();
    if (spec.kind === 'enum') {
      if (spec.values && !spec.values.includes(value)) {
        errors.push(`「${field}」只接受 ${spec.values.join(' / ')}。`);
        return null;
      }
      return { field, op: '=', value, negated, raw };
    }
    if (field === 'name') {
      return { field, op: 'glob', value, negated, raw };
    }
    return { field, op: 'contains', value, negated, raw };
  };

  const tokens = input.trim().split(/\s+/).filter(Boolean);
  for (const raw of tokens) {
    const negated = raw.length > 1 && raw.startsWith('-');
    const body = negated ? raw.slice(1) : raw;
    if (!body) continue;

    const m = TERM_RE.exec(body);
    if (!m) {
      const lower = body.toLowerCase();

      // 简写优先于裸词：`picked` 不该被当成文件名搜索。
      const short = SHORTHANDS[lower];
      if (short) {
        if (short !== 'flag-pick' && short !== 'flag-reject' && short !== 'flag-none') {
          // 布尔字段的裸词一律是「为真」，取反由 `-` 前缀统一处理。
          terms.push({ field: short, op: '=', value: true, negated, raw });
        } else {
          terms.push({
            field: 'flag',
            op: '=',
            value: short.replace('flag-', ''),
            negated,
            raw,
          });
        }
        continue;
      }

      // 已知字段却不带值：`iso` 单独出现是漏了比较符，不是文件名。
      const bareField = resolveQueryField(lower);
      if (bareField) {
        const spec = FIELDS[bareField];
        errors.push(
          spec.kind === 'bool'
            ? `「${lower}」不需要值，直接写 ${lower}。`
            : `「${lower}」需要一个值，例如 ${spec.example}。`,
        );
        continue;
      }

      // 其余一律当文件名子串 —— 兼容升级前的搜索框行为。
      terms.push({ field: 'name', op: 'contains', value: lower, negated, raw });
      continue;
    }

    const fieldName = m[1].toLowerCase();
    const opToken = m[2];
    const rawValue = m[3].trim();

    const field = resolveQueryField(fieldName);
    if (!field) {
      errors.push(`未知字段「${fieldName}」。可用字段：${AVAILABLE_FIELDS}。`);
      continue;
    }
    const spec = FIELDS[field];

    if (!rawValue) {
      pending.push(raw);
      continue;
    }

    // 支持同字段 `|` 或逻辑（如 `label:red|yellow`、`lens:85mm|35mm`）。
    if (rawValue.includes('|')) {
      const parts = rawValue
        .split('|')
        .map((s) => s.trim())
        .filter(Boolean);
      if (parts.length === 0) {
        pending.push(raw);
        continue;
      }
      const groupTerms: QueryTerm[] = [];
      for (const part of parts) {
        const parsed = parseSingleFieldValue(field, spec, opToken, part, negated, raw);
        if (parsed) groupTerms.push(parsed);
      }
      if (groupTerms.length === 1) {
        terms.push(groupTerms[0]);
      } else if (groupTerms.length > 1) {
        if (negated) {
          // 德摩根律：`-label:red|yellow` 等价于 `-label:red AND -label:yellow`
          terms.push(...groupTerms);
        } else {
          termGroups.push({ terms: groupTerms });
        }
      }
      continue;
    }

    const parsed = parseSingleFieldValue(field, spec, opToken, rawValue, negated, raw);
    if (parsed) terms.push(parsed);
  }

  return termGroups.length > 0 ? { terms, termGroups, errors, pending } : { terms, errors, pending };
}

/** 父目录：兼容 `/` 与 `\` 两种分隔符。 */
function parentDir(path: string): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return cut > 0 ? path.slice(0, cut) : '';
}

interface CachedQueryFields {
  baseNameLower?: string;
  labelLower?: string;
  cameraMakeLower?: string;
  cameraModelLower?: string;
  cameraDisplayLower?: string;
  lensModelLower?: string;
  dateNormalized?: string | null;
  extJpgLower?: string;
  extRawLower?: string;
  extEditedLower?: string;
  dirJpgLower?: string;
  dirRawLower?: string;
  dirEditedLower?: string;
  iso?: number | null;
  aperture?: number | null;
  shutter?: number | null;
  focal?: number | null;
  keywordsLower?: string[];
  captionLower?: string;
  headlineLower?: string;
}

/**
 * 按 PhotoGroupInfo 对象引用缓存惰性解析结果（WeakMap 自动随不可变更新回收）。
 * 10k 张照片连续键入 EXIF / folder / ext 查询时，避免每次按键重复跑正则与分配临时数组。
 */
const groupFieldCache = new WeakMap<PhotoGroupInfo, CachedQueryFields>();

function getCachedFields(g: PhotoGroupInfo): CachedQueryFields {
  let cached = groupFieldCache.get(g);
  if (!cached) {
    cached = {};
    groupFieldCache.set(g, cached);
  }
  return cached;
}

function getCachedNumericExif(
  g: PhotoGroupInfo,
  field: 'iso' | 'aperture' | 'shutter' | 'focal',
  raw: string | undefined,
): number | null {
  const cached = getCachedFields(g);
  const existing = cached[field];
  if (existing !== undefined) return existing;
  const parsed = raw ? parseFieldNumber(field, raw) : null;
  cached[field] = parsed;
  return parsed;
}

function compareNumber(actual: number, op: QueryOp, want: number): boolean {
  switch (op) {
    case '=':
      return actual === want;
    case '>=':
      return actual >= want;
    case '<=':
      return actual <= want;
    case '>':
      return actual > want;
    case '<':
      return actual < want;
    default:
      return false;
  }
}

/** EXIF 字符串字段的数值比较；缺字段或解析失败都算不命中（不抛错）。 */
function compareExif(
  g: PhotoGroupInfo,
  field: 'iso' | 'aperture' | 'shutter' | 'focal',
  raw: string | undefined,
  op: QueryOp,
  want: number,
): boolean {
  const n = getCachedNumericExif(g, field, raw);
  return n === null ? false : compareNumber(n, op, want);
}

function matchLowerText(lowerHaystack: string, term: QueryTerm): boolean {
  const v = String(term.value);
  return term.op === 'glob' ? cachedGlob(v).test(lowerHaystack) : lowerHaystack.includes(v);
}

function evalTerm(g: PhotoGroupInfo, term: QueryTerm): boolean {
  switch (term.field) {
    case 'rating':
      return compareNumber(g.rating, term.op, term.value as number);

    case 'flag':
      return g.flag === term.value;

    case 'label': {
      const want = term.value as string;
      const cached = getCachedFields(g);
      if (cached.labelLower === undefined) {
        cached.labelLower = (g.label || '').toLowerCase();
      }
      // `label:none` 是「没有色标」的显式写法：空串本身没法写进查询串。
      return want === 'none' ? cached.labelLower === '' : cached.labelLower === want;
    }

    case 'name': {
      const cached = getCachedFields(g);
      if (cached.baseNameLower === undefined) {
        cached.baseNameLower = g.baseName.toLowerCase();
      }
      return matchLowerText(cached.baseNameLower, term);
    }

    case 'ext': {
      const want = term.value as string;
      const cached = getCachedFields(g);
      if (g.jpg) {
        if (cached.extJpgLower === undefined) {
          cached.extJpgLower = g.jpg.extension.toLowerCase();
        }
        if (cached.extJpgLower === want) return true;
      }
      if (g.raw) {
        if (cached.extRawLower === undefined) {
          cached.extRawLower = g.raw.extension.toLowerCase();
        }
        if (cached.extRawLower === want) return true;
      }
      if (g.edited) {
        if (cached.extEditedLower === undefined) {
          cached.extEditedLower = g.edited.extension.toLowerCase();
        }
        if (cached.extEditedLower === want) return true;
      }
      return false;
    }

    case 'folder': {
      const want = term.value as string;
      const cached = getCachedFields(g);
      if (g.raw?.path) {
        if (cached.dirRawLower === undefined) {
          cached.dirRawLower = parentDir(g.raw.path).toLowerCase();
        }
        if (cached.dirRawLower.includes(want)) return true;
      }
      if (g.jpg?.path) {
        if (cached.dirJpgLower === undefined) {
          cached.dirJpgLower = parentDir(g.jpg.path).toLowerCase();
        }
        if (cached.dirJpgLower.includes(want)) return true;
      }
      if (g.edited?.path) {
        if (cached.dirEditedLower === undefined) {
          cached.dirEditedLower = parentDir(g.edited.path).toLowerCase();
        }
        if (cached.dirEditedLower.includes(want)) return true;
      }
      return false;
    }

    case 'edited':
      return !!g.edited;

    case 'retouched':
      // 已进过 PS/ACR 精修（issue #200）。`-retouched` = 还没修过。
      return !!g.retouched;

    case 'iso':
      return compareExif(g, 'iso', g.exif?.iso, term.op, term.value as number);

    case 'aperture':
      return compareExif(g, 'aperture', g.exif?.aperture, term.op, term.value as number);

    case 'shutter':
      return compareExif(g, 'shutter', g.exif?.shutterSpeed, term.op, term.value as number);

    case 'focal':
      return compareExif(g, 'focal', g.exif?.focalLength, term.op, term.value as number);

    case 'camera': {
      const want = term.value as string;
      const cached = getCachedFields(g);
      if (term.op === 'exact') {
        if (cached.cameraDisplayLower === undefined) {
          cached.cameraDisplayLower = (cameraDisplayName(g) || '').toLowerCase();
        }
        return cached.cameraDisplayLower === want;
      }
      if (cached.cameraMakeLower === undefined) {
        cached.cameraMakeLower = (g.exif?.cameraMake || '').toLowerCase();
      }
      if (cached.cameraMakeLower.includes(want)) return true;
      if (cached.cameraModelLower === undefined) {
        cached.cameraModelLower = (g.exif?.cameraModel || '').toLowerCase();
      }
      return cached.cameraModelLower.includes(want);
    }

    case 'lens': {
      const want = term.value as string;
      const cached = getCachedFields(g);
      if (cached.lensModelLower === undefined) {
        cached.lensModelLower = (g.exif?.lensModel || '').toLowerCase();
      }
      return term.op === 'exact'
        ? cached.lensModelLower === want
        : cached.lensModelLower.includes(want);
    }

    case 'date': {
      const want = term.value as string;
      const cached = getCachedFields(g);
      if (cached.dateNormalized === undefined) {
        cached.dateNormalized = normalizeExifDate(g.exif?.dateTime);
      }
      if (!cached.dateNormalized) return false;
      return term.op === 'exact'
        ? cached.dateNormalized === want
        : cached.dateNormalized.includes(want);
    }

    case 'keyword': {
      const want = term.value as string;
      const cached = getCachedFields(g);
      if (cached.keywordsLower === undefined) {
        cached.keywordsLower = (g.keywords ?? []).map((k) => k.toLowerCase());
      }
      return cached.keywordsLower.some((k) => k.includes(want));
    }

    case 'caption': {
      const want = term.value as string;
      const cached = getCachedFields(g);
      if (cached.captionLower === undefined) {
        cached.captionLower = (g.caption || '').toLowerCase();
      }
      if (cached.captionLower.includes(want)) return true;
      if (cached.headlineLower === undefined) {
        cached.headlineLower = (g.headline || '').toLowerCase();
      }
      return cached.headlineLower.includes(want);
    }

    default:
      return false;
  }
}

/**
 * 全部词条满足才通过（AND）。空词条恒真。
 *
 * 取反写在求值之后：`hit !== negated` 才继续。这样每个字段只需要实现
 * 「正面命中」一种语义，取反自动成立，不会出现「rating 的取反写错但
 * flag 的没写错」这类不一致。
 */
export function matchesQuery(g: PhotoGroupInfo, terms: readonly QueryTerm[]): boolean {
  for (const term of terms) {
    if (evalTerm(g, term) === term.negated) return false;
  }
  return true;
}

/**
 * 分组匹配：组内 OR（任一词条命中即满足），组间 AND（所有非空组必须同时满足）。
 * 供视觉筛选栏与文本 `|` 或语法共用同一求值引擎。
 */
export function matchesTermGroups(
  g: PhotoGroupInfo,
  groups: readonly QueryTermGroup[],
): boolean {
  for (const grp of groups) {
    if (grp.terms.length === 0) continue;
    let groupHit = false;
    for (const term of grp.terms) {
      if (evalTerm(g, term) !== term.negated) {
        groupHit = true;
        break;
      }
    }
    if (!groupHit) return false;
  }
  return true;
}

/**
 * 带错误处理的入口：解析出错时**放行全部**。
 *
 * 这是刻意的产品决策 —— 语法错误是提示，不是拒绝。否则用户少打一个字符，
 * 宫格就整屏清空，还得先想明白哪里错了才能恢复视图。
 */
export function matchesParsedQuery(g: PhotoGroupInfo, parsed: QueryParseResult): boolean {
  if (parsed.errors.length > 0) return true;
  if (!matchesQuery(g, parsed.terms)) return false;
  if (parsed.termGroups && parsed.termGroups.length > 0) {
    return matchesTermGroups(g, parsed.termGroups);
  }
  return true;
}
