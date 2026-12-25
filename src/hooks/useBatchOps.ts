import { useCallback, useMemo, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { api } from '../services/api';
import { useToast } from '../components/Toast';
import { groupPath } from '../utils/groupPath';
import { LABEL_NAMES } from '../utils/labels';
import { FLAG_NAMES, type CullCommand, type CullItem } from '../utils/cullCommand';
import type {
  BatchCullItem,
  BatchCullProgress,
  ColorLabel,
  CullFlag,
  PhotoGroupInfo,
} from '../types';

export type BatchAction =
  | { kind: 'rate'; value: number }
  | { kind: 'flag'; value: CullFlag }
  | { kind: 'label'; value: ColorLabel }
  | { kind: 'clear' };

/**
 * 批量命令的可读摘要（底栏「撤销：淘汰 3 张」与撤销 toast 共用）。
 *
 * 旗标读作「淘汰 3 张」而不是「标记为淘汰（3 张）」：底栏宽度有限，
 * 且旗标动作本身就是动词。
 */
function summarizeBatch(action: BatchAction, count: number): string {
  if (action.kind === 'rate') return `设为 ${action.value} 星（${count} 张）`;
  if (action.kind === 'flag') return `${FLAG_NAMES[action.value]} ${count} 张`;
  if (action.kind === 'label') return `色标设为${LABEL_NAMES[action.value]}（${count} 张）`;
  return `清除 ${count} 张的星级与标记`;
}

/**
 * 批量评分/旗标写盘。
 *
 * 三条约定：
 * - **逐张乐观更新 + 逐张推进度**。用户看着进度条推进，比一个不动的转圈可信。
 * - **单张失败不中断整批**。失败的那张打持久"未同步"角标（toast 会消失，
 *   角标不会），用户可以逐张点重试。
 * - **取消走协作标志**：执行前先读 `batchCancelRef`，而不是靠 `await` 中断。
 *   前端逐张写盘没有后端进度事件，中断点只能自己埋。
 */
export function useBatchOps(opts: {
  filteredGroups: PhotoGroupInfo[];
  selectedIds: Set<string>;
  onGroupPatched: (id: string, patch: Partial<PhotoGroupInfo>) => void;
  markSynced: (id: string) => void;
  markUnsynced: (id: string) => void;
  /**
   * FR-04：整批只压**一条**命令。旧实现逐张 `rememberRating`，200 张批量在
   * 5 步上限里只留下最后 5 张 —— 撤销一次退一张，整批退不回去。
   */
  pushCommand: (command: CullCommand) => void;
  /** 待确认的批量操作。state 归 useRatingFlagSync 持有（它是唯一入口）。 */
  pendingBatch: BatchAction | null;
}) {
  const {
    filteredGroups,
    selectedIds,
    onGroupPatched,
    markSynced,
    markUnsynced,
    pushCommand,
    pendingBatch,
  } = opts;
  const toast = useToast();

  const [batchProgress, setBatchProgress] = useState<{
    processed: number;
    total: number;
  } | null>(null);
  /** 批量执行中"跳过剩余"的协作标志（读取走 ref，避免闭包陈旧）。 */
  const batchCancelRef = useRef(false);
  /**
   * FR-09：重入保护。快捷键可以在批量进行中再次触发（确认框 → 确认），
   * 两批同时写同一批文件会互相覆盖，且共用一条进度条。
   */
  const runningRef = useRef(false);
  const [batchCancelling, setBatchCancelling] = useState(false);
  /**
   * B1：执行批量写盘。逐张乐观更新 + 写 XMP，进度条实时推进；单张失败不中断
   * 整批（失败的那张打持久"未同步"角标），结束时如实汇报成功/失败张数。
   */
  const runBatch = useCallback(
    async (action: BatchAction) => {
      if (runningRef.current) return;
      const targets = filteredGroups.filter((g) => selectedIds.has(g.id));
      if (targets.length === 0) return;

      runningRef.current = true;
      batchCancelRef.current = false;
      setBatchCancelling(false);
      setBatchProgress({ processed: 0, total: targets.length });

      let ok = 0;
      let failed = 0;
      const planned: {
        group: PhotoGroupInfo;
        nextRating: number;
        nextFlag: CullFlag;
        nextLabel: string;
        cullItem: CullItem;
      }[] = [];
      const batchItems: BatchCullItem[] = [];

      for (const g of targets) {
        const targetPath = groupPath(g);
        if (!targetPath) {
          failed++;
          continue;
        }
        const nextRating =
          action.kind === 'rate' ? action.value : action.kind === 'clear' ? 0 : g.rating;
        const nextFlag: CullFlag =
          action.kind === 'flag'
            ? action.value
            : action.kind === 'clear'
              ? 'none'
              : g.flag;
        // 批量色标是"设为"而不是"切换"：20 张里有 3 张已是红标时，
        // 逐张切换会让结果取决于各自原值，用户无法预期。
        const nextLabel = action.kind === 'label' ? action.value : g.label;

        planned.push({
          group: g,
          nextRating,
          nextFlag,
          nextLabel,
          cullItem: {
            id: g.id,
            path: targetPath,
            jpgPath: g.jpg?.path,
            before: { rating: g.rating, flag: g.flag, label: g.label },
            after: { rating: nextRating, flag: nextFlag, label: nextLabel },
          },
        });
        batchItems.push({
          filePath: targetPath,
          rating: nextRating,
          flag: nextFlag,
          label: nextLabel,
          syncXmp: true,
          jpgPath: g.jpg?.path,
        });
      }

      const missingPathCount = failed;
      /**
       * 实际处理过的照片。**只有进入写盘流程的才记**：中途「跳过剩余」时，
       * 没碰过的照片不该出现在撤销命令里 —— 否则撤销会把它们也"恢复"成
       * 一个它们从未改变过的旧值。
       */
      const items: CullItem[] = [];
      let cancelled = false;

      if (batchItems.length > 0) {
        for (const entry of planned) {
          onGroupPatched(entry.group.id, {
            rating: entry.nextRating,
            flag: entry.nextFlag,
            label: entry.nextLabel,
          });
        }
        let unlisten: (() => void) | undefined;
        try {
          unlisten = await listen<BatchCullProgress>('batch-cull-progress', (event) => {
            setBatchProgress({
              processed: missingPathCount + event.payload.processed,
              total: targets.length,
            });
          });
          const report = await api.batchUpdateRatingFlag(batchItems);
          const succeededSet = new Set(report.succeeded);
          const failedSet = new Set(report.failed.map((f) => f.index));
          cancelled = report.cancelled || (batchCancelRef.current && report.processed < batchItems.length);

          for (let idx = 0; idx < planned.length; idx++) {
            const entry = planned[idx];
            const wasSucceeded = succeededSet.has(idx);
            const wasFailed = failedSet.has(idx);
            if (!wasSucceeded && !wasFailed) {
              // 取消跳过、未进入写盘的照片恢复原 UI 状态，且不进撤销栈。
              onGroupPatched(entry.group.id, entry.cullItem.before);
              continue;
            }

            items.push(entry.cullItem);
            if (wasSucceeded) {
              markSynced(entry.group.id);
              ok++;
            } else {
              markUnsynced(entry.group.id);
              failed++;
            }
          }
        } catch (err) {
          console.error('Batch XMP update error:', err);
          for (const entry of planned) {
            items.push(entry.cullItem);
            markUnsynced(entry.group.id);
            failed++;
          }
        } finally {
          unlisten?.();
        }
      }

      // 整批一条命令：撤销一次回到批量之前，而不是退一张。
      if (items.length > 0) {
        pushCommand({ summary: summarizeBatch(action, items.length), items });
      }

      runningRef.current = false;
      setBatchProgress(null);
      setBatchCancelling(false);
      if (failed > 0) {
        toast.error(
          `批量写入完成：${ok} 张成功，${failed} 张未同步到 XMP（格子上有红色角标，可点击重试）。`,
        );
      } else if (cancelled) {
        toast.info(`已停止：${ok} 张已写入 XMP。`);
      } else {
        toast.success(`已批量写入 ${ok} 张的星级/标记/色标到 XMP 侧边栏。`);
      }
    },
    [filteredGroups, selectedIds, onGroupPatched, markSynced, markUnsynced, pushCommand, toast],
  );

  const pendingBatchSummary = useMemo(() => {
    if (!pendingBatch) return '';
    const count = selectedIds.size;
    if (pendingBatch.kind === 'rate') {
      return `将 ${count} 张照片的星级设为 ${pendingBatch.value} 星`;
    }
    if (pendingBatch.kind === 'flag') {
      return `将 ${count} 张照片标记为「${FLAG_NAMES[pendingBatch.value]}」`;
    }
    if (pendingBatch.kind === 'label') {
      return `将 ${count} 张照片的色标设为「${LABEL_NAMES[pendingBatch.value]}」`;
    }
    return `清除 ${count} 张照片的星级与旗标`;
  }, [pendingBatch, selectedIds]);

  return {
    batchProgress,
    batchCancelling,
    pendingBatch,
    pendingBatchSummary,
    runBatch,
    /** 「跳过剩余」：置协作标志并通知后端在下一块边界停止。 */
    skipRemaining: useCallback(() => {
      batchCancelRef.current = true;
      setBatchCancelling(true);
      void api.cancelBatchCull().catch((err) => {
        console.error('cancel_batch_cull_cmd failed:', err);
      });
    }, []),
  };
}