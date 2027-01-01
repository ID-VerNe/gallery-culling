import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';
import { zoomAtPoint, zoomToScaleAtPoint, type ZoomPoint } from '../utils/zoom';
import {
  ZOOM_MIN,
  ZOOM_MAX,
  ZOOM_STEP,
  DOUBLE_CLICK_SCALE,
  clampPostZoom,
  clampScale,
  clampToPane,
  dampToPane,
  dragGrab,
  dragTarget,
  isFitScale,
  oneToOneScale,
  paneMaxPan,
  type Vec2,
} from '../utils/viewportZoom';
import { GESTURE, SETTLE } from '../utils/viewportMotion';
import { useInertiaGesture } from './useInertiaGesture';

/** useZoomPan 的全部对外面（单图视口在用；双栏视口用 useDualZoomPan）。 */
export interface ZoomPan {
  scale: number;
  pos: Vec2;
  isDragging: boolean;
  /** 是否开启锁定缩放（默认关闭：换图复位；开启后换图保留 scale/pos 并按新图边界重夹紧）。 */
  zoomLocked: boolean;
  toggleZoomLock: () => void;
  /** 图片加载完成或尺寸变化时按当前容器与图像边界重夹紧平移量。 */
  reclamp: () => void;
  /** 返回最近一次位于视口内的指针坐标（用于键盘 Z / 异步 1:1 细节锚定）。 */
  getLastPointer: () => ZoomPoint | null;
  /** `<img>` 的 transform；三视口同格式（ViewportPanConsistency 按它解析）。 */
  transform: string;
  /**
   * `<img>` 的 `transition`。由**产生这次变化的输入**决定，不由 `isDragging`
   * 决定 —— 滚轮抬手后 isDragging 已是 false，但滚轮仍属手势通道。
   */
  transition: string;
  /** 视口容器 —— 夹紧要量它的 clientWidth/Height。 */
  containerRef: React.RefObject<HTMLDivElement | null>;
  /** 绑到 `<img>`；同时转发给宿主（单图视图的直方图采样）。 */
  imageRef: (el: HTMLImageElement | null) => void;
  zoomBy: (factor: number) => void;
  reset: () => void;
  /**
   * 切到真 1:1（一个图片像素 = 一个屏幕像素）。
   *
   * 比例是 `naturalWidth / offsetWidth` —— `scale` 的语义是「相对适应窗口
   * 的倍数」，所以 1:1 取决于原图尺寸与窗口大小，不能写死。
   * 元素未挂载 / 还没布局（宽度为 0）时算不出来：给了 `fallback` 就落在
   * `fallback` 上并返回它（双击在算不出 1:1 的宿主上仍是一个放大），
   * 没给则返回 null、画面不动（Z 的语义是「到 1:1」，不是「到某个倍数」）。
   * `anchor` 传入时以该坐标为锚点；省略时使用视口内最近指针位置，否则回落画面中心。
   */
  oneToOne: (fallback?: number, anchor?: ZoomPoint | null) => number | null;
  /**
   * 注册「离开 1:1」的回调（PB-10）。除 `oneToOne()` 以外的每一个**真的改变了
   * 画面**的缩放 / 平移 / 复位入口都会触发它 —— 1:1 只在 `oneToOne()` 的落点
   * 上成立，调用方据此维护「当前是不是 1:1」，而不是拿比例去跟一个算出来的数比。
   * 按住不放的单击不触发：它没有改变任何东西，只是「可能开始拖」。
   */
  setOneToOneLeaveListener: (fn: () => void) => void;
  /** 绑到视口容器的全套手势（滚轮 / 拖拽 / 双击 / 指针离开）。 */
  bind: {
    onWheel: (e: React.WheelEvent) => void;
    onPointerDown: (e: React.PointerEvent) => void;
    onPointerMove: (e: React.PointerEvent) => void;
    onPointerUp: (e: React.PointerEvent) => void;
    onPointerLeave: () => void;
    onDoubleClick: (e?: React.MouseEvent) => void;
    /**
     * 双击该落到哪个比例：适应窗口 → `DOUBLE_CLICK_SCALE`，否则 → 1。
     * 读的是当前 `scale`，不是 setState 回调里的旧值。
     */
    doubleClickScale: () => number;
  };
}

/**
 * 单图视口的缩放/平移机器（PreviewViewport）。
 *
 * 收拢的四份不变量：
 *  - **绝对系拖拽**：抓取偏移存 ref，move 由当前客户端坐标反解 —— 不受
 *    React 批处理影响（增量系会丢帧，详见 viewportZoom.ts 的 dragGrab 注释）；
 *  - **命中光标缩放**（M-08）：滚轮 / 双击 / 1:1 改 scale 的同时按光标反算 pos；
 *  - **夹紧**（C8）：照片不露出视口；
 *  - **换图复位 / 锁定缩放**（F-03）：默认换图复位，开启锁定缩放后保留 scale/pos 并重夹紧。
 *
 * `resetKey` 变化即视为换图（传 `group?.id`）。
 */
export function useZoomPan(
  resetKey: string | undefined,
  onImageElement?: (el: HTMLImageElement | null) => void,
): ZoomPan {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [scale, setScale] = useState(1);
  const [pos, setPos] = useState<Vec2>({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [zoomLocked, setZoomLocked] = useState(false);
  // 动效通道（PB-1）：手势通道不补间，跳变通道补间。见 viewportMotion.ts。
  const [transition, setTransition] = useState(SETTLE);
  // 绝对系抓取偏移：拖动期间恒定，故存 ref 而非 state —— 少一次 state
  // 更新，也从结构上排除「读到旧 dragStart」的可能。
  const grabRef = useRef<Vec2>({ x: 0, y: 0 });
  const leaveListenerRef = useRef<(() => void) | null>(null);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const posRef = useRef(pos);
  posRef.current = pos;
  const zoomLockedRef = useRef(zoomLocked);
  zoomLockedRef.current = zoomLocked;
  const lastPointerRef = useRef<ZoomPoint | null>(null);
  // 惯性骨架（issue #123）：单栏注入 clampToPane / setPos / paneMaxPan，抬手
  // 编排在工厂里，两 hook 不再各存一份 samplesRef / inertiaRef。
  const { cancelInertia, clearSamples, clearForNewImage, sampleDrag, finishPointerUp } =
    useInertiaGesture({
      clampPos: (p) => clampToPane(containerRef.current, imgRef.current, p, scale),
      writePos: (p) => setPos(p),
      getMaxPan: () => paneMaxPan(containerRef.current, imgRef.current, scale),
      setTransition,
    });

  const leaveOneToOne = useCallback(() => {
    leaveListenerRef.current?.();
  }, []);

  const setOneToOneLeaveListener = useCallback((fn: () => void) => {
    leaveListenerRef.current = fn;
  }, []);

  const toggleZoomLock = useCallback(() => {
    setZoomLocked((prev) => {
      const next = !prev;
      zoomLockedRef.current = next;
      return next;
    });
  }, []);

  const reclamp = useCallback(() => {
    setPos((prev) => {
      const clamped = clampToPane(containerRef.current, imgRef.current, prev, scaleRef.current);
      if (clamped.x === prev.x && clamped.y === prev.y) return prev;
      posRef.current = clamped;
      return clamped;
    });
  }, []);

  const getLastPointer = useCallback((): ZoomPoint | null => lastPointerRef.current, []);

  // 换图复位（默认）或锁定缩放下保留 scale/pos 并按新图边界重夹紧。
  // zoomLocked 读 ref 而非进依赖，确保切开关本身不会意外复位当前画面。
  useEffect(() => {
    clearForNewImage();
    if (zoomLockedRef.current) {
      setPos((prev) => {
        const clamped = clampToPane(containerRef.current, imgRef.current, prev, scaleRef.current);
        posRef.current = clamped;
        return clamped;
      });
      return;
    }
    leaveOneToOne();
    scaleRef.current = 1;
    posRef.current = { x: 0, y: 0 };
    setScale(1);
    setPos({ x: 0, y: 0 });
  }, [resetKey, leaveOneToOne, clearForNewImage]);

  const zoomBy = useCallback(
    (factor: number) => {
      leaveOneToOne();
      cancelInertia();
      setTransition(SETTLE);
      const nextScale = clampScale(scaleRef.current * factor);
      const nextPos = clampPostZoom(nextScale, posRef.current, {
        kind: 'single',
        pane: containerRef.current,
        img: imgRef.current,
      });
      scaleRef.current = nextScale;
      posRef.current = nextPos;
      setScale(nextScale);
      setPos(nextPos);
    },
    [leaveOneToOne, cancelInertia],
  );

  /**
   * 回适应窗口。
   *
   * 依赖里没有 `leaveOneToOne` 是**故意**的：`setOneToOneLeaveListener` 又
   * 依赖它，调用方每次渲染都会拿到新的监听注册函数；把 `leaveOneToOne` 写进
   * 依赖，`reset` / `oneToOne` 的身份就会跟着每次渲染变化，宿主那边依赖它们
   * 的 effect（结果到达就切 1:1）会被无谓地重跑 —— 跟着重跑的还有上面那个
   * 换图复位。监听器存在 ref 里，读的永远是最新那个，不需要进依赖。
   */
  const reset = useCallback(() => {
    leaveListenerRef.current?.();
    clearForNewImage();
    setTransition(SETTLE);
    scaleRef.current = 1;
    posRef.current = { x: 0, y: 0 };
    setScale(1);
    setPos({ x: 0, y: 0 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const oneToOne = useCallback(
    (fallback?: number, anchor?: ZoomPoint | null): number | null => {
      const img = imgRef.current;
      const s = img ? oneToOneScale(img.naturalWidth, img.offsetWidth) : null;
      const landing = s ?? fallback;
      if (landing === undefined) return null;
      clearForNewImage();
      setTransition(SETTLE);
      const effectiveAnchor = anchor === undefined ? lastPointerRef.current : anchor;
      const container = containerRef.current;
      let nextPos: Vec2 = { x: 0, y: 0 };
      if (effectiveAnchor && container) {
        const rect = container.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const zoomed = zoomToScaleAtPoint(
            effectiveAnchor,
            rect,
            scaleRef.current,
            posRef.current,
            landing,
            { min: ZOOM_MIN, max: ZOOM_MAX },
          );
          nextPos = clampToPane(container, img, zoomed.pos, zoomed.scale);
        }
      }
      scaleRef.current = landing;
      posRef.current = nextPos;
      setScale(landing);
      setPos(nextPos);
      return landing;
    },
    [clearForNewImage],
  );

  const handleWheel = useCallback(
    (e: React.WheelEvent) => {
      e.preventDefault();
      lastPointerRef.current = { clientX: e.clientX, clientY: e.clientY };
      leaveOneToOne();
      cancelInertia();
      setTransition(GESTURE);
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const next = zoomAtPoint(e, rect, scaleRef.current, posRef.current, {
        min: ZOOM_MIN,
        max: ZOOM_MAX,
        step: ZOOM_STEP,
      });
      const clampedPos = clampPostZoom(next.scale, next.pos, {
        kind: 'single',
        pane: containerRef.current,
        img: imgRef.current,
      });
      scaleRef.current = next.scale;
      posRef.current = clampedPos;
      setScale(next.scale);
      setPos(clampedPos);
    },
    [leaveOneToOne, cancelInertia],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      lastPointerRef.current = { clientX: e.clientX, clientY: e.clientY };
      if (e.button !== 0) return;
      // 覆盖层按钮 / EXIF 胶囊等交互元素不进入拖拽，避免抢走点击。
      if (e.target !== e.currentTarget) return;
      // 只按下还什么都没离开 1:1：没有位移的单击（选片、进调色）不该把
      // 1:1 状态打掉。真正的离开判据是 handlePointerMove 里的「真的动了」。
      cancelInertia();
      clearSamples();
      setTransition(GESTURE);
      setIsDragging(true);
      grabRef.current = dragGrab(e.clientX, e.clientY, pos);
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    },
    [pos, cancelInertia, clearSamples],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent) => {
      lastPointerRef.current = { clientX: e.clientX, clientY: e.clientY };
      if (!isDragging) return;
      const target = dragTarget(e.clientX, e.clientY, grabRef.current);
      // PB-8：越界段乘阻尼，手指贴着边推仍然有反馈；抬手后再由 clampToPane 收回。
      const next = dampToPane(containerRef.current, imgRef.current, target, scale);
      // 速度采样：只留最近 100ms，抬手前停一下速度自然归零（不会「一停手还在飞」）。
      sampleDrag(e.clientX, e.clientY);
      // 夹紧之后位置真变了才算离开 1:1：1:1 时平移本就封死在原点，按着不放
      // 不该让「再按 Z」变成「重新进 1:1」而不是「回适应」。
      if (next.x !== pos.x || next.y !== pos.y) leaveOneToOne();
      posRef.current = next;
      setPos(next);
    },
    [isDragging, scale, pos, leaveOneToOne, sampleDrag],
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent) => {
      if (!isDragging) return;
      setIsDragging(false);
      const host = e.currentTarget as HTMLElement;
      if (host.hasPointerCapture(e.pointerId)) host.releasePointerCapture(e.pointerId);

      // 抬手编排在 useInertiaGesture 工厂里（PB-6/PB-8，见工厂注释）。
      finishPointerUp(e.clientX, e.clientY, pos);
    },
    [isDragging, pos, finishPointerUp],
  );

  const handlePointerLeave = useCallback(() => {
    lastPointerRef.current = null;
  }, []);

  /** 双击：一处判「是不是适应」，一处应用落点 —— 三视口共用。 */
  const doubleClickScale = useCallback(() => (isFitScale(scale) ? DOUBLE_CLICK_SCALE : 1), [scale]);

  const handleDoubleClick = useCallback(
    (e?: React.MouseEvent) => {
      leaveOneToOne();
      cancelInertia();
      setTransition(SETTLE);
      const target = doubleClickScale();
      let nextPos: Vec2 = { x: 0, y: 0 };
      if (!isFitScale(target) && e && containerRef.current) {
        const rect = containerRef.current.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const zoomed = zoomToScaleAtPoint(e, rect, scaleRef.current, posRef.current, target, {
            min: ZOOM_MIN,
            max: ZOOM_MAX,
          });
          nextPos = clampToPane(containerRef.current, imgRef.current, zoomed.pos, zoomed.scale);
        }
      }
      scaleRef.current = target;
      posRef.current = nextPos;
      setScale(target);
      setPos(nextPos);
    },
    [leaveOneToOne, doubleClickScale, cancelInertia],
  );

  const imageRef = useCallback(
    (el: HTMLImageElement | null) => {
      imgRef.current = el;
      onImageElement?.(el);
    },
    [onImageElement],
  );

  return {
    scale,
    pos,
    isDragging,
    zoomLocked,
    toggleZoomLock,
    reclamp,
    getLastPointer,
    transition,
    transform: `translate(${pos.x}px, ${pos.y}px) scale(${scale})`,
    containerRef,
    imageRef,
    zoomBy,
    reset,
    oneToOne,
    setOneToOneLeaveListener,
    bind: {
      onWheel: handleWheel,
      onPointerDown: handlePointerDown,
      onPointerMove: handlePointerMove,
      onPointerUp: handlePointerUp,
      onPointerLeave: handlePointerLeave,
      onDoubleClick: handleDoubleClick,
      // 双击的落点由宿主决定：Preview 的落点里可能要先等细节图（Z 同构），
      // 单栏视口自己算不出来，所以只把「该落在哪」暴露出去。
      doubleClickScale,
    },
  };
}
