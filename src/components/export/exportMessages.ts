/**
 * 导出结果的**唯一文案来源**（纯函数，无 React 依赖）。
 *
 * 两条硬约束（来自导出是最高危写入路径）：
 *  1. 部分失败绝不能伪装成成功 —— 标题、`failed` 标记、失败数位置都由这里统一决定；
 *  2. 取消 ≠ 失败，且不能出现「已导出 N 个」这类会被误读为已落盘的措辞。
 *
 * 一次导出有**两个**出口，都在这里产出，容器只负责分发：
 *  - `message` + `failed` → 弹窗内的结果条（`role=status` / `role=alert`）；
 *  - `toast` → 弹窗外层的全局提示（取消时为空，与既有行为一致）。
 * 让两者共用同一批句子，才不会出现「结果条说成功、Toast 说失败」的分裂。
 */
import type { ExportFailure, ExportMode, ExportOutcome } from '../../types';
import { EXPORT_MODES } from './exportConfig';

/** 全局 Toast 的载荷；`kind` 决定用成功态还是错误态呈现。 */
export interface ExportToast {
  kind: 'success' | 'error';
  text: string;
}

export interface ExportResultMessage {
  /** 结果条正文。 */
  message: string;
  /** 结果条是否走警示态。 */
  failed: boolean;
  /**
   * **全量**失败明细。
   *
   * `message` 里只放前 `FAILURE_DETAIL_LIMIT` 条（否则一句话会被撑成一篇），
   * 完整列表交给结果条的展开区渲染 —— 只给 3 条 + 「等」而不给看剩下的入口，
   * 等于把已经算出来的诊断信息丢掉。
   */
  failures: ExportFailure[];
  /**
   * 本次实际写入的目标目录。
   *
   * 结果条的「打开目录」用它而不是表单当前值：用户可能在导出完成后改了输入框，
   * 那时「打开目录」必须指向**真的产生了文件**的那个目录。
   */
  folder: string;
  /** 全局 Toast；取消时为空（取消不弹 Toast，结果条已足够说明）。 */
  toast: ExportToast | null;
}

/** 失败明细最多展示 3 条，超出用「等」收尾，避免结果条正文撑爆。 */
export const FAILURE_DETAIL_LIMIT = 3;

/**
 * 目标目录里的清单文件名 —— 与 Rust 侧 `commands/export.rs` 的
 * `EXPORT_MANIFEST_NAME` 必须一致。它是对账用的持久记录（逐项
 * `copied|rendered|skipped|failed|cancelled` + 错误原因），
 * 结果条在失败明细被截断时把它的位置告诉用户。
 */
export const EXPORT_MANIFEST_NAME = '.gallery-export.json';

/**
 * 把一次导出结果拼成给用户看的一句话。
 *
 * copy 模式的输出必须与既有文案逐字兼容（现有测试锁死了这些句子）：
 *  - `导出完成：已导出 3 个。（目标：D:/out）`
 *  - `导出未完全成功：失败 1 个 · 已导出 2 个 · 跳过 1 个（目标已存在同名文件）。`
 *  - `已取消导出：目标目录未产生任何文件。（目标：D:/out）`
 */
export function buildOutcomeMessage(args: {
  mode: ExportMode;
  outcome: ExportOutcome;
  targetFolder: string;
}): ExportResultMessage {
  const spec = EXPORT_MODES[args.mode];
  const { outcome, targetFolder } = args;

  // 取消优先判定：后端 all-or-nothing，取消即目标目录零成片。
  // 不弹 Toast —— 弹窗里的结果条已经把话说全了，再弹一次是噪音。
  if (outcome.cancelled) {
    return {
      message: `已取消导出：目标目录未产生${spec.cancelObject}。（目标：${targetFolder}）`,
      failed: false,
      failures: [],
      folder: targetFolder,
      toast: null,
    };
  }

  const failedCount = outcome.failed.length;
  const parts: string[] = [];
  // 失败数放最前，让用户第一眼看到这次没完全成功。
  if (failedCount > 0) parts.push(`失败 ${failedCount} ${spec.unit}`);
  parts.push(`${spec.exportedVerb} ${outcome.exported} ${spec.unit}`);
  if (outcome.skipped > 0) {
    parts.push(`跳过 ${outcome.skipped} ${spec.unit}（${spec.skipNote}）`);
  }
  const summary = parts.join(' · ');

  const detail =
    failedCount > 0
      ? ` 失败原因：${outcome.failed
          .slice(0, FAILURE_DETAIL_LIMIT)
          .map((f) => `${f.path}（${f.reason}）`)
          .join('；')}${failedCount > FAILURE_DETAIL_LIMIT ? ' 等' : ''}`
      : '';

  return {
    message: `${failedCount > 0 ? spec.partialTitle : spec.successTitle}：${summary}。${detail}（目标：${targetFolder}）`,
    failed: failedCount > 0,
    failures: outcome.failed,
    folder: targetFolder,
    // 部分失败：措辞只否定「完全」二字，别让用户以为一张都没导出。
    //
    // 全部成功时**不再弹 Toast**：结果条就在弹窗里、和用户视线同一屏，
    // 再弹一条同义句是纯噪音。失败才需要 Toast —— 它是唯一能在用户
    // 关掉弹窗之后仍然留存的那条提示。
    toast:
      failedCount > 0
        ? {
            kind: 'error',
            text: `${spec.partialTitle}：失败 ${failedCount} ${spec.unit}，成功 ${outcome.exported} ${spec.unit}`,
          }
        : null,
  };
}

/**
 * 成片质量提示：候选里有仅含 JPG 的组、又选了 JPEG 输出时，会二次压缩。
 *
 * 为什么是**提示**而不是**禁用**：JPG 调色与成片导出本身完全可用
 * （真窗口 e2e 实证 7 张 JPG 全部渲出），只是动态范围不如 RAW。禁用一个
 * 能工作的能力，代价是「少半个用户群」；用户真正需要知道的是「再压一次
 * 会有损失」——那就把这件事说清楚，而不是替他做决定。
 *
 * 返回 `null` 表示无需提示（没有仅含 JPG 的候选）。
 */
export function buildJpegSourceWarning(jpgOnlyCount: number): string | null {
  if (jpgOnlyCount <= 0) return null;
  return `候选中有 ${jpgOnlyCount} 组仅含 JPG，输出 JPEG 会二次压缩；建议改用 TIFF 或把质量调到 100`;
}

export interface ExportValidationInput {
  mode: ExportMode;
  targetFolder: string;
  targetIsSourceDir: boolean;
  candidateCount: number;
  /** 预计落盘文件数；copy/move 模式下为 0 时阻断提交（如只勾 RAW 但目录全是 JPG）。 */
  expectedFileCount?: number;
  /** 命名或子目录模板的前端校验错误。 */
  templateError?: string | null;
  includeRaw: boolean;
  includeJpg: boolean;
  /** 只有成片模式关心；复制/移动模式传什么都不影响结果。 */
  lumenAvailable: boolean;
  lumenDetail?: string;
}

/**
 * 运行前的单一校验入口。返回 `null` 表示可以执行，否则返回阻断原因。
 *
 * 顺序刻意固定：先目标、再范围、最后模式专属项 —— 用户总是先看到最上游的问题。
 * 注意：LUMEN 不可用虽然在这里返回原因，但 UI 由 `LumenGateNotice` 常驻展示，
 * 不把它塞进结果条（否则 `role=alert` 会与结果区抢同一个语义）。
 */
export function buildValidationMessage(input: ExportValidationInput): string | null {
  if (!input.targetFolder.trim()) return '请先选择导出目标文件夹。';
  if (input.targetIsSourceDir) {
    return '导出目标不能是源照片所在目录，请另选一个目标文件夹';
  }
  if (input.templateError) {
    return input.templateError;
  }
  if (input.candidateCount === 0) {
    return '当前导出范围内没有照片，请先给照片打星或标记保留。';
  }
  if ((input.mode === 'copy' || input.mode === 'move') && !input.includeRaw && !input.includeJpg) {
    return input.mode === 'move'
      ? '请至少勾选一种要移动的文件类型。'
      : '请至少勾选一种要复制的文件类型。';
  }
  if ((input.mode === 'copy' || input.mode === 'move') && input.expectedFileCount === 0) {
    return '当前候选照片不包含所勾选的文件类型，预计导出 0 个文件，请调整勾选或导出范围。';
  }
  if (input.mode === 'render' && !input.lumenAvailable) {
    return `LUMEN RAW 引擎不可用：${
      input.lumenDetail?.trim() || '未检测到可用的 lumen-cli'
    }`;
  }
  return null;
}
