import type { ColorLabel, CullFlag } from '../types';
import type { MetaState } from './cullCommand';

/**
 * 选片三轴的变更动作（单张与批量共用）。
 *
 * 与 `useBatchOps` 的 `BatchAction` 同构：把动作定义收口到纯函数层，
 * 确保单张按键、批量写盘、撤销快照与 Lightroom 导入全部走同一套转移规则。
 */
export type CullAction =
  | { kind: 'rate'; value: number }
  | { kind: 'flag'; value: CullFlag }
  | { kind: 'label'; value: ColorLabel }
  | { kind: 'clear' };

export interface CullTransitionOptions {
  /**
   * 是否启用「同值再按 = 取消」切换（仅单张按键开启，批量固定为 false）。
   *
   * - `rate`：`toggle=true` 且 `value > 0 && value === current.rating` → 归零；
   * - `label`：`toggle=true` 且 `value === current.label` → 清空 `''`。
   */
  toggle?: boolean;
}

/** 把外部来源（如 Lightroom 目录）的旗标字符串收口到合法的 `CullFlag`。 */
export function normalizeCullFlag(flag: string): CullFlag {
  if (flag === 'pick' || flag === 'reject') return flag;
  return 'none';
}

/**
 * 归一化一张照片的选片三轴状态，保证与磁盘 XMP 编码口径一致。
 *
 * XMP 把淘汰编码为 `Rating=-1`（读回即 0 星 + reject），正星级与 `reject`
 * 不能并存；对于外部导入（如 `.lrcat` 里星级与淘汰分列存储）同时带正星级与
 * `reject` 的记录，淘汰优先并把星级归零，避免 UI 与磁盘分裂。
 */
export function normalizeCullState(state: {
  rating: number;
  flag: string;
  label: string;
}): MetaState {
  const flag = normalizeCullFlag(state.flag);
  const rating = flag === 'reject' ? 0 : state.rating;
  return {
    rating,
    flag,
    label: state.label,
  };
}

/**
 * 计算单次选片动作后的新状态（纯函数，单张与批量共用）。
 *
 * 两条核心互斥不变量：
 * 1. 给「已淘汰」照片打正星级（`nextRating > 0`）→ 自动解除淘汰（`flag = 'none'`）；
 *    `pick` 与星级正交，打星时原样保留。
 * 2. 将照片标记为「淘汰」（`flag = 'reject'`）→ 自动清空星级（`rating = 0`），
 *    与 XMP 写 `Rating=-1`、游标记 `disk_rating = 0` 保持一致。
 */
export function transitionCullState(
  current: MetaState,
  action: CullAction,
  opts: CullTransitionOptions = {},
): MetaState {
  const toggle = opts.toggle ?? false;

  switch (action.kind) {
    case 'rate': {
      const nextRating =
        toggle && action.value > 0 && action.value === current.rating ? 0 : action.value;
      const nextFlag: CullFlag =
        current.flag === 'reject' && nextRating > 0 ? 'none' : current.flag;
      return {
        rating: nextRating,
        flag: nextFlag,
        label: current.label,
      };
    }
    case 'flag': {
      const nextFlag = action.value;
      const nextRating = nextFlag === 'reject' ? 0 : current.rating;
      return {
        rating: nextRating,
        flag: nextFlag,
        label: current.label,
      };
    }
    case 'label': {
      const nextLabel = toggle && current.label === action.value ? '' : action.value;
      return normalizeCullState({
        rating: current.rating,
        flag: current.flag,
        label: nextLabel,
      });
    }
    case 'clear':
      return {
        rating: 0,
        flag: 'none',
        label: current.label,
      };
  }
}
