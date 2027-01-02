import { useCallback, useEffect, useRef } from 'react';
import { api } from '../services/api';
import { getSharedLumenPreviewLoader } from '../services/lumenPreviewLoader';
import { useToast } from '../components/Toast';
import { groupPath } from '../utils/groupPath';
import { getMaskRegionLabel } from '../utils/maskRegions';
import type { PhotoGroupInfo, ToneAdjustments } from '../types';

/** 打开调色面板期间快速切图时的稳定防抖窗口（ms），避免连续触发后端读工程。 */
export const TONE_STATE_DEBOUNCE_MS = 120;

/**
 * LUMEN 预设 / 蒙版动作管线（issue #113：自 `useToneEditing` 按管线拆出）。
 *
 * 拥有：打开面板时读回统一状态、应用内置预设、套用 AI 蒙版、读回现有蒙版。
 * 内存编辑态（`toneMap`）与分歧标记的 state 仍由门面持有，这里只经注入的
 * 回调协同——**程序化写入走 `onToneChange`，绝不触发自动保存**（读回即写盘
 * 会在预设套用后再多写一次）。
 */
export function useLumenToneActions(opts: {
  currentGroup: PhotoGroupInfo | undefined;
  showTonalPanel: boolean;
  lumenCapsAiMasks: boolean | undefined;
  /** 用于判断「宿主是否已有本地改动」（读回时不覆盖用户刚拖的滑杆）。 */
  toneMap: Record<string, ToneAdjustments>;
  onToneChange: (tone: ToneAdjustments) => void;
  onGroupsPatched: (id: string, patch: Partial<PhotoGroupInfo>) => void;
  onMasksLoaded: (masks: Array<{ index?: number; name?: string; kind?: string }>) => void;
  onDivergentChange: (divergent: boolean) => void;
}) {
  const {
    currentGroup,
    showTonalPanel,
    lumenCapsAiMasks,
    toneMap,
    onToneChange,
    onGroupsPatched,
    onMasksLoaded,
    onDivergentChange,
  } = opts;
  const toast = useToast();

  /** 当前正在查看的照片 id 与两类异步请求序号：切图后丢弃迟到的 UI 写回。 */
  const currentGroupIdRef = useRef<string | undefined>(currentGroup?.id);
  currentGroupIdRef.current = currentGroup?.id;
  const toneMapRef = useRef(toneMap);
  toneMapRef.current = toneMap;
  const presetSeqRef = useRef(0);
  const maskSeqRef = useRef(0);
  const wasPanelOpenRef = useRef(false);
  const lastLoadedGroupIdRef = useRef<string | undefined>(undefined);

  /**
   * 打开调色面板或切图时，用单次 `getToneState(targetPath, Boolean(lumenCapsAiMasks))`
   * 统一读回生效调色、XMP/LUMEN 真值、分歧标记与 AI 蒙版列表。
   * - 面板关闭或无当前分组时立即清空分歧标记与蒙版；
   * - 面板已打开且切换照片时施加 120ms 稳定防抖，折叠快速翻片请求风暴；
   * - 首次打开面板保持立即读回。
   */
  useEffect(() => {
    if (!showTonalPanel || !currentGroup) {
      wasPanelOpenRef.current = false;
      lastLoadedGroupIdRef.current = undefined;
      onDivergentChange(false);
      onMasksLoaded([]);
      return;
    }
    const targetPath = groupPath(currentGroup);
    if (!targetPath) return;
    const photoId = currentGroup.id;
    const includeMasks = Boolean(lumenCapsAiMasks);
    const isPhotoSwitch =
      wasPanelOpenRef.current &&
      lastLoadedGroupIdRef.current !== undefined &&
      lastLoadedGroupIdRef.current !== photoId;
    wasPanelOpenRef.current = true;
    lastLoadedGroupIdRef.current = photoId;

    let active = true;
    const fetchState = () => {
      api
        .getToneState(targetPath, includeMasks)
        .then((st) => {
          if (!active) return;
          onDivergentChange(st.divergent);
          // 同步磁盘基线，与 handleApplyLumenPreset 口径一致：
          // 未编辑的照片不写入 toneMap（currentTone 自动回落到 currentGroup.tone），
          // 避免产生假的 toneDirty；若飞行中用户已拖动滑杆，toneMapRef 里已有本地编辑，
          // 同样不覆盖用户改动，只更新磁盘基线。
          onGroupsPatched(photoId, { tone: st.tone });
          if (includeMasks) {
            onMasksLoaded(st.masks ?? []);
          } else {
            onMasksLoaded([]);
          }
          void toneMapRef.current[photoId];
        })
        .catch((e) => console.warn('读取调色状态失败:', e));
    };

    if (isPhotoSwitch) {
      const timer = setTimeout(fetchState, TONE_STATE_DEBOUNCE_MS);
      return () => {
        active = false;
        clearTimeout(timer);
      };
    }

    fetchState();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showTonalPanel, currentGroup?.id, lumenCapsAiMasks]);

  /**
   * 应用 LUMEN RAW 内置预设（编辑态是进程内 session，后端保证 apply+save 同进程）。
   * 套完用统一读取把真实值拉回来，滑杆立刻反映。
   * 返回值 = 是否真的成功（early return / catch 均为 false）：TonalAdjuster 的
   * 预设下拉靠它决定要不要把名字标记为「已套用」—— 绝不先于事实显示。
   */
  const handleApplyLumenPreset = useCallback(
    async (name: string): Promise<boolean> => {
      if (!currentGroup) return false;
      const targetPath = groupPath(currentGroup);
      if (!targetPath) return false;
      const photoId = currentGroup.id;
      const seq = ++presetSeqRef.current;
      try {
        await api.applyLumenPreset(targetPath, name, 100);
        getSharedLumenPreviewLoader().invalidateEdited(targetPath);
        const st = await api.getToneState(targetPath);
        // 磁盘基线始终按原照片 id 回写；UI 态仅在仍停留在原照片且未过期时更新。
        onGroupsPatched(photoId, { tone: st.tone });
        const isStillCurrent =
          currentGroupIdRef.current === photoId && presetSeqRef.current === seq;
        if (isStillCurrent) {
          onToneChange(st.tone);
          onDivergentChange(st.divergent);
        }
        toast.success(`已应用预设「${name}」。`);
        return true;
      } catch (err) {
        console.error('Failed to apply preset:', err);
        toast.error(`应用预设失败：${String(err)}`);
        return false;
      }
    },
    [currentGroup, onToneChange, toast, onGroupsPatched, onDivergentChange],
  );

  /** 套用 AI 蒙版（GPU 版实测约 4s，toast 承担进度反馈）。 */
  const handleApplyLumenMask = useCallback(
    async (region: string, dehaze: number) => {
      if (!currentGroup) return;
      const targetPath = groupPath(currentGroup);
      if (!targetPath) return;
      const photoId = currentGroup.id;
      const seq = ++maskSeqRef.current;
      const regionLabel = getMaskRegionLabel(region);
      try {
        const result = await api.applyLumenMask(targetPath, region, {
          exposure: 0,
          highlights: 0,
          shadows: 0,
          dehaze,
          clarity: 0,
          saturation: 0,
          temperature: 0,
        });
        getSharedLumenPreviewLoader().invalidateEdited(targetPath);
        if (currentGroupIdRef.current === photoId && maskSeqRef.current === seq) {
          onMasksLoaded(result.masks);
        }
        toast.success(
          `已套用「${regionLabel}」蒙版（${(result.elapsedMs / 1000).toFixed(1)}s）。`,
        );
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        toast.error(`蒙版应用失败：${reason}。请确认使用 GPU 版 LUMEN RAW。`);
        throw err;
      }
    },
    [currentGroup, toast, onMasksLoaded],
  );

  return { handleApplyLumenPreset, handleApplyLumenMask };
}
