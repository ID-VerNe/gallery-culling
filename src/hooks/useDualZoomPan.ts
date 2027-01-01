import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';
import { zoomAtPoint, zoomToScaleAtPoint } from '../utils/zoom';
import {
  ZOOM_MIN,
  ZOOM_MAX,
  ZOOM_STEP,
  DOUBLE_CLICK_SCALE,
  clampPostZoom,
  clampScale,
  clampToPane,
  clampToPanePair,
  dampToPane,
  dampToPanePair,
  dragGrab,
  dragTarget,
  isFitScale,
  paneMaxPan,
  paneMaxPanPair,
  type Vec2,
} from '../utils/viewportZoom';
import { GESTURE, SETTLE } from '../utils/viewportMotion';
import { useInertiaGesture } from './useInertiaGesture';

const ORIGIN: Vec2 = { x: 0, y: 0 };

interface PaneState {
  scale: number;
  pos: Vec2;
}

const INIT_PANE: PaneState = { scale: 1, pos: ORIGIN };

/** 绑到某一栏容器 div 的手全套 + ref。 */
export interface PaneBind {
  ref: (el: HTMLDivElement | null) => void;
  onWheel: (e: React.WheelEvent) => void;
  onPointerDown: (e: React.PointerEvent) => void;
  onPointerMove: (e: React.PointerEvent) => void;
  onPointerUp: (e: React.PointerEvent) => void;
  onDoubleClick: (e: React.MouseEvent) => void;
}

/** useDualZoomPan 的全部对外面。 */
export interface DualZoomPan<P extends string> {
  scaleOf: (pane: P) => number;
  posOf: (pane: P) => Vec2;
  /** `<img>` 的 transform；与单栏 hook 同格式（pan 测试按它解析）。 */
  transformOf: (pane: P) => string;
  isDragging: boolean;
  /** 两栏共用的 `<img>` transition。语义同单栏 hook（见 viewportMotion.ts）。 */
  transition: string;
  /** 联动开关（Split 的 syncZoom / BeforeAfter 的 syncLock）。 */
  sync: boolean;
  toggleSync: () => void;
  /** 锁定缩放开关（默认关闭：换图复位该栏；开启后换图保留 scale/pos 并按新图边界重夹紧）。 */
  zoomLocked: boolean;
  toggleZoomLock: () => void;
  /** 图片加载完成时重夹紧平移量，避免切换宽高比不同的照片露出空白边。 */
  reclampPane: (pane: P) => void;
  /** 独立模式下手势与 ± 的作用栏。 */
  activePane: P;
  focusPane: (pane: P) => void;
  /** 联动时取第一栏；独立时取聚焦栏（± 禁用态与合并读数用）。 */
  effectiveScale: number;
  zoomBy: (factor: number) => void;
  reset: () => void;
  bindPane: (pane: P) => PaneBind;
  /** 绑到某一栏的 `<img>`（夹紧量测渲染尺寸用）。 */
  imgRef: (pane: P) => (el: HTMLImageElement | null) => void;
}

/**
 * 双栏视口（SplitCompareViewport / BeforeAfterViewport）的缩放/平移机器。
 *
 * 两个组件的这套机器在抽取前逐行同构（只差栏名 left/right 与
 * before/after），连注释都一致。收拢后的不变量：
 *  - **联动**：两栏写同一组 scale/pos；滚轮/双击以悬停栏的 rect 为锚点，
 *    拖拽夹到两栏公共边界；
 *  - **独立**：滚轮/拖拽/双击/± 只作用于 activePane；
 *  - **绝对系拖拽**：抓取偏移存 ref，不受 React 批处理影响；
 *  - **分栏换图复位 / 锁定缩放**（F-03）：Split 传两栏各自的 `[leftId, rightId]`，
 *    切换未钉住的候选图不会把已钉住的基准栏复位；开启锁定缩放后换图保留 scale/pos 并重夹紧。
 *
 * `panes` 必须是模块级常量（如 `['left', 'right'] as const`）—— 第一栏是
 * 联动模式的基准。`resetKey` 支持单键（BeforeAfter 传单栏 id）或双键元组
 * （Split 传 `[leftId, rightId]`）。`initialActivePane` 是独立模式的默认作用栏
 * （BeforeAfter 传第二栏 —— 它的调色结果在右侧）。
 */
export function useDualZoomPan<P extends string>(
  panes: readonly [P, P],
  resetKey: string | undefined | readonly [string | undefined, string | undefined],
  initialActivePane: P = panes[0],
): DualZoomPan<P> {
  const firstResetKey = Array.isArray(resetKey) ? resetKey[0] : resetKey;
  const secondResetKey = Array.isArray(resetKey) ? resetKey[1] : resetKey;

  const [first, setFirst] = useState<PaneState>(INIT_PANE);
  const [second, setSecond] = useState<PaneState>(INIT_PANE);
  const [isDragging, setIsDragging] = useState(false);
  // 动效通道（PB-1）：两栏共用一条 —— 联动变化本就同步，分开只会分叉。
  const [transition, setTransition] = useState(SETTLE);
  const [sync, setSync] = useState(true);
  const [zoomLocked, setZoomLocked] = useState(false);
  const [activePane, setActivePane] = useState<P>(initialActivePane);

  // 绝对系抓取偏移：拖动期间恒定，存 ref（理由同 useZoomPan）。
  const grabRef = useRef<Vec2>({ x: 0, y: 0 });
  const paneEls = useRef<Record<P, HTMLDivElement | null>>({} as Record<P, HTMLDivElement | null>);
  const imgEls = useRef<Record<P, HTMLImageElement | null>>(
    {} as Record<P, HTMLImageElement | null>,
  );
  const firstRef = useRef(first);
  firstRef.current = first;
  const secondRef = useRef(second);
  secondRef.current = second;
  const syncRef = useRef(sync);
  syncRef.current = sync;
  const zoomLockedRef = useRef(zoomLocked);
  zoomLockedRef.current = zoomLocked;
  const activePaneRef = useRef(activePane);
  activePaneRef.current = activePane;
  const prevResetKeysRef = useRef<{
    first: string | undefined;
    second: string | undefined;
  }>({ first: firstResetKey, second: secondResetKey });

  const isFirst = (p: P) => panes[0] === p;
  const get = (p: P): PaneState => (isFirst(p) ? first : second);
  const setPane = useCallback(
    (p: P, next: PaneState | ((prev: PaneState) => PaneState)) => {
      if (panes[0] === p) setFirst(next);
      else setSecond(next);
    },
    [panes],
  );

  // 惯性骨架（issue #123）：双栏注入 sync 分叉（联动写两栏 / 独立写 activePane），
  // 抬手编排在工厂里，口径与单栏一致：数学在 viewportZoom.ts。
  const { cancelInertia, clearSamples, clearForNewImage, sampleDrag, finishPointerUp } =
    useInertiaGesture({
      clampPos: (p) =>
        sync
          ? clampToPanePair(
              paneEls.current[panes[0]],
              imgEls.current[panes[0]],
              first.scale,
              paneEls.current[panes[1]],
              imgEls.current[panes[1]],
              second.scale,
              p,
            )
          : clampToPane(paneEls.current[activePane], imgEls.current[activePane], p, get(activePane).scale),
      writePos: (p) => {
        if (sync) {
          setFirst((prev) => ({ ...prev, pos: p }));
          setSecond((prev) => ({ ...prev, pos: p }));
        } else {
          setPane(activePane, (prev) => ({ ...prev, pos: p }));
        }
      },
      getMaxPan: () =>
        sync
          ? paneMaxPanPair(
              paneEls.current[panes[0]],
              imgEls.current[panes[0]],
              first.scale,
              paneEls.current[panes[1]],
              imgEls.current[panes[1]],
              second.scale,
            )
          : paneMaxPan(paneEls.current[activePane], imgEls.current[activePane], get(activePane).scale),
      setTransition,
    });

  const reclampPane = useCallback(
    (p: P) => {
      const f = firstRef.current;
      const s = secondRef.current;
      if (syncRef.current && Math.abs(f.scale - s.scale) < 0.001) {
        const clampedFirst = clampToPanePair(
          paneEls.current[panes[0]],
          imgEls.current[panes[0]],
          f.scale,
          paneEls.current[panes[1]],
          imgEls.current[panes[1]],
          s.scale,
          f.pos,
        );
        const clampedSecond = clampToPanePair(
          paneEls.current[panes[0]],
          imgEls.current[panes[0]],
          f.scale,
          paneEls.current[panes[1]],
          imgEls.current[panes[1]],
          s.scale,
          s.pos,
        );
        if (clampedFirst.x !== f.pos.x || clampedFirst.y !== f.pos.y) {
          setFirst((prev) => ({ ...prev, pos: clampedFirst }));
        }
        if (clampedSecond.x !== s.pos.x || clampedSecond.y !== s.pos.y) {
          setSecond((prev) => ({ ...prev, pos: clampedSecond }));
        }
        return;
      }
      setPane(p, (prev) => {
        const clamped = clampToPane(paneEls.current[p], imgEls.current[p], prev.pos, prev.scale);
        return clamped.x === prev.pos.x && clamped.y === prev.pos.y
          ? prev
          : { ...prev, pos: clamped };
      });
    },
    [panes, setPane],
  );

  // 分栏换图：
  // - 两栏同时换图：未锁定缩放时两栏一并复位，锁定时按新图边界重夹紧；
  // - 仅一栏换图且 sync=true：继承未变基准栏的 scale/pos 并按公共边界夹紧，
  //   避免两栏比例分叉导致公共平移边界塌缩为 0 或读数失真；
  // - 仅一栏换图且 sync=false：保持原单栏复位（或锁定时重夹紧）。
  useEffect(() => {
    const prev = prevResetKeysRef.current;
    const firstChanged = prev.first !== firstResetKey;
    const secondChanged = prev.second !== secondResetKey;
    prevResetKeysRef.current = { first: firstResetKey, second: secondResetKey };
    if (!firstChanged && !secondChanged) return;

    clearForNewImage();

    if (firstChanged && secondChanged) {
      if (zoomLockedRef.current) {
        reclampPane(panes[0]);
        reclampPane(panes[1]);
        return;
      }
      firstRef.current = INIT_PANE;
      secondRef.current = INIT_PANE;
      setFirst(INIT_PANE);
      setSecond(INIT_PANE);
      return;
    }

    if (syncRef.current) {
      const peer = firstChanged ? secondRef.current : firstRef.current;
      const clampedPos = clampPostZoom(peer.scale, peer.pos, {
        kind: 'pair',
        paneA: paneEls.current[panes[0]],
        imgA: imgEls.current[panes[0]],
        paneB: paneEls.current[panes[1]],
        imgB: imgEls.current[panes[1]],
      });
      const syncedPane: PaneState = { scale: peer.scale, pos: clampedPos };
      firstRef.current = syncedPane;
      secondRef.current = syncedPane;
      setFirst(syncedPane);
      setSecond(syncedPane);
      return;
    }

    const changedPane = firstChanged ? panes[0] : panes[1];
    if (zoomLockedRef.current) {
      reclampPane(changedPane);
      return;
    }
    if (firstChanged) {
      firstRef.current = INIT_PANE;
      setFirst(INIT_PANE);
    } else {
      secondRef.current = INIT_PANE;
      setSecond(INIT_PANE);
    }
  }, [firstResetKey, secondResetKey, clearForNewImage, reclampPane, panes]);

  const zoomBy = useCallback(
    (factor: number) => {
      cancelInertia();
      setTransition(SETTLE);
      if (syncRef.current) {
        // 联动：以第一栏为基准拉齐两图，并按公共边界夹紧平移量
        const nextScale = clampScale(firstRef.current.scale * factor);
        const pairBounds = {
          kind: 'pair' as const,
          paneA: paneEls.current[panes[0]],
          imgA: imgEls.current[panes[0]],
          paneB: paneEls.current[panes[1]],
          imgB: imgEls.current[panes[1]],
        };
        const nextFirst: PaneState = {
          scale: nextScale,
          pos: clampPostZoom(nextScale, firstRef.current.pos, pairBounds),
        };
        const nextSecond: PaneState = {
          scale: nextScale,
          pos: clampPostZoom(nextScale, secondRef.current.pos, pairBounds),
        };
        firstRef.current = nextFirst;
        secondRef.current = nextSecond;
        setFirst(nextFirst);
        setSecond(nextSecond);
      } else {
        const p = activePaneRef.current;
        const prev = p === panes[0] ? firstRef.current : secondRef.current;
        const nextScale = clampScale(prev.scale * factor);
        const nextPane: PaneState = {
          scale: nextScale,
          pos: clampPostZoom(nextScale, prev.pos, {
            kind: 'single',
            pane: paneEls.current[p],
            img: imgEls.current[p],
          }),
        };
        if (p === panes[0]) {
          firstRef.current = nextPane;
          setFirst(nextPane);
        } else {
          secondRef.current = nextPane;
          setSecond(nextPane);
        }
      }
    },
    [panes, cancelInertia],
  );

  const reset = useCallback(() => {
    clearForNewImage();
    setTransition(SETTLE);
    firstRef.current = INIT_PANE;
    secondRef.current = INIT_PANE;
    setFirst(INIT_PANE);
    setSecond(INIT_PANE);
  }, [clearForNewImage]);

  const toggleSync = useCallback(() => {
    // 收尾写哪几栏由抬手那一刻的 sync 决定，中途换模式会让两栏分叉：直接停。
    cancelInertia();
    const next = !syncRef.current;
    syncRef.current = next;
    setSync(next);
    if (next) {
      const active =
        activePaneRef.current === panes[0] ? firstRef.current : secondRef.current;
      const clampedPos = clampPostZoom(active.scale, active.pos, {
        kind: 'pair',
        paneA: paneEls.current[panes[0]],
        imgA: imgEls.current[panes[0]],
        paneB: paneEls.current[panes[1]],
        imgB: imgEls.current[panes[1]],
      });
      const aligned: PaneState = { scale: active.scale, pos: clampedPos };
      firstRef.current = aligned;
      secondRef.current = aligned;
      setFirst(aligned);
      setSecond(aligned);
    }
  }, [cancelInertia, panes]);

  const toggleZoomLock = useCallback(() => {
    setZoomLocked((v) => {
      const next = !v;
      zoomLockedRef.current = next;
      return next;
    });
  }, []);

  const focusPane = useCallback((p: P) => {
    activePaneRef.current = p;
    setActivePane(p);
  }, []);

  const handleWheel = (p: P, e: React.WheelEvent) => {
    e.preventDefault();
    cancelInertia();
    setTransition(GESTURE);
    activePaneRef.current = p;
    setActivePane(p);
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const opts = { min: ZOOM_MIN, max: ZOOM_MAX, step: ZOOM_STEP };
    // 悬停栏即锚点（M-08）：联动时两栏 scale/pos 相同，用悬停栏的值与
    // 悬停栏的 rect 算一次，夹紧后写给两栏。
    const anchor = p === panes[0] ? firstRef.current : secondRef.current;
    const rawNext = zoomAtPoint(e, rect, anchor.scale, anchor.pos, opts);
    if (syncRef.current) {
      const clampedPos = clampPostZoom(rawNext.scale, rawNext.pos, {
        kind: 'pair',
        paneA: paneEls.current[panes[0]],
        imgA: imgEls.current[panes[0]],
        paneB: paneEls.current[panes[1]],
        imgB: imgEls.current[panes[1]],
      });
      const next: PaneState = { scale: rawNext.scale, pos: clampedPos };
      firstRef.current = next;
      secondRef.current = next;
      setFirst(next);
      setSecond(next);
    } else {
      const clampedPos = clampPostZoom(rawNext.scale, rawNext.pos, {
        kind: 'single',
        pane: paneEls.current[p],
        img: imgEls.current[p],
      });
      const next: PaneState = { scale: rawNext.scale, pos: clampedPos };
      if (p === panes[0]) {
        firstRef.current = next;
        setFirst(next);
      } else {
        secondRef.current = next;
        setSecond(next);
      }
    }
  };

  const handlePointerDown = (p: P, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    // 覆盖层交互元素（设为基准、评分等）不进入拖拽。
    if (e.target !== e.currentTarget) return;
    cancelInertia();
    clearSamples();
    setTransition(GESTURE);
    setIsDragging(true);
    setActivePane(p);
    grabRef.current = dragGrab(e.clientX, e.clientY, get(p).pos);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!isDragging) return;
    // 绝对系：由客户端坐标与抓取偏移反解目标平移量，与 grab 是否已提交无关。
    const target = dragTarget(e.clientX, e.clientY, grabRef.current);
    // 速度采样（issue #22）：只留最近 100ms，抬手前停一下速度自然归零。
    sampleDrag(e.clientX, e.clientY);
    if (sync) {
      // 联动平移两栏：越界段按公共边界乘阻尼（PB-8），抬手后再收回界内。
      const damped = dampToPanePair(
        paneEls.current[panes[0]],
        imgEls.current[panes[0]],
        first.scale,
        paneEls.current[panes[1]],
        imgEls.current[panes[1]],
        second.scale,
        target,
      );
      setFirst((prev) => ({ ...prev, pos: damped }));
      setSecond((prev) => ({ ...prev, pos: damped }));
    } else {
      setPane(activePane, (prev) => ({
        ...prev,
        pos: dampToPane(paneEls.current[activePane], imgEls.current[activePane], target, prev.scale),
      }));
    }
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    if (!isDragging) return;
    setIsDragging(false);
    const host = e.currentTarget as HTMLElement;
    if (host.hasPointerCapture(e.pointerId)) host.releasePointerCapture(e.pointerId);

    // 抬手编排在工厂里（PB-6/PB-8，写哪几栏由注入的 sync 分叉决定）。
    const current: Vec2 = sync ? first.pos : get(activePane).pos;
    finishPointerUp(e.clientX, e.clientY, current);
  };

  const handleDoubleClick = (p: P, e: React.MouseEvent) => {
    cancelInertia();
    setTransition(SETTLE);
    setActivePane(p);
    const anchor = get(p);
    const targetScale = isFitScale(anchor.scale) ? DOUBLE_CLICK_SCALE : 1;
    let nextPos: Vec2 = ORIGIN;
    if (!isFitScale(targetScale)) {
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const zoomed = zoomToScaleAtPoint(
          e,
          rect,
          anchor.scale,
          anchor.pos,
          targetScale,
          { min: ZOOM_MIN, max: ZOOM_MAX },
        );
        nextPos = sync
          ? clampToPanePair(
              paneEls.current[panes[0]],
              imgEls.current[panes[0]],
              zoomed.scale,
              paneEls.current[panes[1]],
              imgEls.current[panes[1]],
              zoomed.scale,
              zoomed.pos,
            )
          : clampToPane(paneEls.current[p], imgEls.current[p], zoomed.pos, zoomed.scale);
      }
    }
    const next: PaneState = { scale: targetScale, pos: nextPos };
    if (sync) {
      setFirst(next);
      setSecond(next);
    } else {
      setPane(p, next);
    }
  };

  const bindPane = (p: P): PaneBind => ({
    ref: (el) => {
      paneEls.current[p] = el;
    },
    onWheel: (e) => handleWheel(p, e),
    onPointerDown: (e) => handlePointerDown(p, e),
    onPointerMove: handlePointerMove,
    onPointerUp: handlePointerUp,
    onDoubleClick: (e) => handleDoubleClick(p, e),
  });

  const imgRef = (p: P) => (el: HTMLImageElement | null) => {
    imgEls.current[p] = el;
  };

  return {
    scaleOf: (p) => get(p).scale,
    posOf: (p) => get(p).pos,
    transformOf: (p) => {
      const s = get(p);
      return `translate(${s.pos.x}px, ${s.pos.y}px) scale(${s.scale})`;
    },
    isDragging,
    transition,
    sync,
    toggleSync,
    zoomLocked,
    toggleZoomLock,
    reclampPane,
    activePane,
    focusPane,
    effectiveScale: sync ? first.scale : get(activePane).scale,
    zoomBy,
    reset,
    bindPane,
    imgRef,
  };
}
