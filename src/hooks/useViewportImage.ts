import { useCallback, useEffect, useState } from 'react';
import type { LumenStatus, PhotoGroupInfo } from '../types';
import { useLumenPreview } from './useLumenPreview';
import { resolveViewportImage } from '../utils/viewportImage';

/** useViewportImage 的返回面（在解析结果上补加载态、broken 状态与重试入口）。 */
export interface ViewportImage {
  /** 最终 `<img src>`；null = 该渲染占位（RAW-only 未解码或图片加载失败）。 */
  src: string | null;
  /** 无 JPG 的 RAW 分组（C2：引擎没顶上时也不回落 .NEF 资产 URL）。 */
  rawOnly: boolean;
  /** LUMEN 预览真实命中（据此不叠加 CSS 调色滤镜，否则 develop 两次）。 */
  lumenActive: boolean;
  /** LUMEN 渲染是否进行中（「正在渲染 RAW…」横幅用）。 */
  loading: boolean;
  /** 当前图片是否已触发加载失败（JPG、RAW+JPG、RAW-only 均适用）。 */
  broken: boolean;
  /**
   * `<img onError>` 入口：任意预览图（JPG / RAW+JPG / LUMEN 预览）加载失败时 latch。
   * latch 期间 src 回落为 null（C2：不回落 .NEF），由恢复占位接手。
   */
  markBroken: () => void;
  /** 重置 broken 状态并递增缓存穿透令牌；RAW-only 同步重新触发 LUMEN 预览解码。 */
  retry: () => void;
}

/**
 * 视口图片源 = LUMEN RAW 预览 + 失败 latch + 缓存穿透重试 + 解析（三视口共用）。
 *
 * 抽取前三个视口各自重复同一套机关：`useLumenPreview` 调用、换图复位
 * latch 的 effect、`hasJpg/hasRaw/rawOnly/lumenActive/legacySrc/src` 六行
 * 解算、onError 里的守卫。收拢后：
 *  - 解析口径单一真值在 `resolveViewportImage`（纯函数，有单测）；
 *  - latch 与重试语义（换图复位 + markBroken + retry）只写一遍；
 *  - 调用方面从「三个平行值 + 两个 state」变成一个对象。
 *
 * SplitCompareViewport 需要两个实例（左右各一），在组件体调两次本 hook
 * 再传进 renderPane —— 守 hook 规则（不在循环/条件里调 hook）。
 */
export function useViewportImage(
  group: PhotoGroupInfo | undefined,
  lumenStatus: LumenStatus,
  width = 1600,
  original = false,
  preferRaw = false,
): ViewportImage {
  const lumen = useLumenPreview(group, lumenStatus, width, original, preferRaw);
  const [broken, setBroken] = useState(false);
  const [lumenBroken, setLumenBroken] = useState(false);
  const [retryToken, setRetryToken] = useState(0);

  const isPaired = Boolean(group?.jpg?.path && group?.raw?.path);

  // 换图、切换原片/成品变体或切换 JPG/RAW 源时复位 latch 与重试令牌：旧失败记录不作数。
  useEffect(() => {
    setBroken(false);
    setLumenBroken(false);
    setRetryToken(0);
  }, [group?.id, original, preferRaw]);

  const resolved = resolveViewportImage(
    group,
    lumen,
    broken,
    retryToken,
    preferRaw,
    lumenBroken,
  );
  const { rawOnly, lumenActive } = resolved;
  const lumenRetry = lumen.retry;

  const markBroken = useCallback(() => {
    // 配对照片在 RAW 模式下若 LUMEN 预览图加载失败，先静默回落到配对 JPG，
    // 只有配对 JPG 自身也加载失败时才进入 broken 占位。
    if (isPaired && preferRaw && lumenActive) {
      setLumenBroken(true);
      return;
    }
    setBroken(true);
  }, [isPaired, preferRaw, lumenActive]);

  const retry = useCallback(() => {
    setBroken(false);
    setLumenBroken(false);
    setRetryToken((n) => n + 1);
    if (rawOnly || (isPaired && preferRaw)) {
      lumenRetry();
    }
  }, [rawOnly, isPaired, preferRaw, lumenRetry]);

  return {
    ...resolved,
    loading: lumen.loading,
    broken,
    markBroken,
    retry,
  };
}
