/**
 * 非破坏性 90° 旋转与 EXIF / TIFF Orientation（1..=8）二面体群（D4）运算。
 *
 * 与后端 `src-tauri/src/thumbnail.rs::apply_orientation` 严格对齐：
 * - 非镜像 4-循环（顺时针）：1 → 6 → 3 → 8 → 1
 * - 镜像 4-循环（顺时针）：2 → 7 → 4 → 5 → 2
 *
 * 浏览器 `<img>` 会自动按原图内嵌 EXIF Orientation 渲染（`image-orientation: from-image`）。
 * 因此前端只需要施加「相对于底图基准方向 `baseOrientation`」的差值变换：
 * - 未改过方向（无 XMP 覆写，或 XMP 与 EXIF 一致）时差值为恒等变换，零额外 CSS 变换；
 * - 缩略图若由后端已烘焙生效方向，则以烘焙时的方向为 `baseOrientation`，避免二次旋转。
 */

export type RotateDirection = 'cw' | 'ccw';

interface DihedralState {
  /** 顺时针 90° 步数（0..3），位于水平镜像之后：T(o) = R(cwSteps) · F^mirrored */
  cwSteps: 0 | 1 | 2 | 3;
  mirrored: boolean;
}

const ORIENTATION_TO_DIHEDRAL: Record<number, DihedralState> = {
  1: { cwSteps: 0, mirrored: false },
  6: { cwSteps: 1, mirrored: false },
  3: { cwSteps: 2, mirrored: false },
  8: { cwSteps: 3, mirrored: false },
  2: { cwSteps: 0, mirrored: true },
  7: { cwSteps: 1, mirrored: true },
  4: { cwSteps: 2, mirrored: true },
  5: { cwSteps: 3, mirrored: true },
};

const CW_NEXT: Record<number, number> = {
  1: 6,
  6: 3,
  3: 8,
  8: 1,
  2: 7,
  7: 4,
  4: 5,
  5: 2,
};

const CCW_NEXT: Record<number, number> = {
  1: 8,
  8: 3,
  3: 6,
  6: 1,
  2: 5,
  5: 4,
  4: 7,
  7: 2,
};

/** 归一 EXIF/TIFF Orientation 到合法范围 1..=8；缺省或非法值回退为 1（正向）。 */
export function normalizeOrientation(orientation?: number | null): number {
  if (typeof orientation === 'number' && Number.isInteger(orientation) && orientation >= 1 && orientation <= 8) {
    return orientation;
  }
  return 1;
}

/** 计算照片组的生效方向：优先取 XMP 覆写/扫描汇总的 `group.orientation`，缺省回退内嵌 EXIF。 */
export function effectiveOrientation(
  group?: { orientation?: number; exif?: { orientation?: number } } | null,
): number {
  if (!group) return 1;
  return normalizeOrientation(group.orientation ?? group.exif?.orientation);
}

/** 将当前 EXIF/TIFF 方向（1..=8）顺时针或逆时针旋转 90°。 */
export function rotateOrientation(
  current: number | undefined | null,
  direction: RotateDirection,
): number {
  const norm = normalizeOrientation(current);
  return direction === 'cw' ? CW_NEXT[norm] : CCW_NEXT[norm];
}

export interface RelativeOrientationTransform {
  /** 相对顺时针旋转角度（0 / 90 / 180 / 270） */
  rotationDeg: 0 | 90 | 180 | 270;
  /** 是否需要水平镜像（当 base 与 target 处于不同镜像轨道时） */
  flipX: boolean;
  /** 是否为 90° 或 270° 旋转（宽高互换，需要调整视口适配缩放比与平移边界） */
  isQuarterTurn: boolean;
  /** 恒等变换时为 true */
  isIdentity: boolean;
  /** 可直接拼入 CSS `transform` 的片段；恒等变换时为空串 */
  cssTransform: string;
}

/**
 * 计算从「底图已呈现方向 `baseOrientation`」到「目标生效方向 `targetOrientation`」的相对 CSS 变换。
 *
 * 设 `T(o) = R(k) · F^m`，求解 `Delta · T(base) = T(target)`：
 * - 同轨道（`m_t === m_b`）：`Delta = R((k_t - k_b) mod 4)`
 * - 异轨道（`m_t !== m_b`）：`Delta = R((k_t + k_b) mod 4) · F`
 */
export function relativeOrientationTransform(
  baseOrientation?: number | null,
  targetOrientation?: number | null,
): RelativeOrientationTransform {
  const base = ORIENTATION_TO_DIHEDRAL[normalizeOrientation(baseOrientation)];
  const target = ORIENTATION_TO_DIHEDRAL[normalizeOrientation(targetOrientation)];

  const flipX = base.mirrored !== target.mirrored;
  const steps = (
    flipX
      ? (target.cwSteps + base.cwSteps) % 4
      : (target.cwSteps - base.cwSteps + 4) % 4
  ) as 0 | 1 | 2 | 3;

  const rotationDeg = (steps * 90) as 0 | 90 | 180 | 270;
  const isQuarterTurn = steps === 1 || steps === 3;
  const isIdentity = steps === 0 && !flipX;

  const parts: string[] = [];
  if (rotationDeg !== 0) {
    parts.push(`rotate(${rotationDeg}deg)`);
  }
  if (flipX) {
    parts.push('scaleX(-1)');
  }

  return {
    rotationDeg,
    flipX,
    isQuarterTurn,
    isIdentity,
    cssTransform: parts.join(' '),
  };
}

/**
 * 计算 90°/270° 旋转时的适配缩放系数，防止旋转后的照片被视口裁切，
 * 同时让竖图转横图时能够充分利用视口空间。
 *
 * `naturalWidth / naturalHeight` 是浏览器按内嵌 EXIF 渲染后的 `<img>` 固有宽高；
 * 在未旋转时，`max-w-full max-h-full` 会将其缩放到 `(renderW, renderH)`。
 * 旋转 90°/270° 后视觉包围盒变为 `(renderH, renderW)`，乘以返回系数即可刚好完整落入容器。
 */
export function computeRotatedFitScale(
  naturalWidth: number,
  naturalHeight: number,
  containerWidth: number,
  containerHeight: number,
  isQuarterTurn: boolean,
): number {
  if (
    !isQuarterTurn ||
    naturalWidth <= 0 ||
    naturalHeight <= 0 ||
    containerWidth <= 0 ||
    containerHeight <= 0
  ) {
    return 1;
  }
  const baseScale = Math.min(containerWidth / naturalWidth, containerHeight / naturalHeight);
  const renderW = naturalWidth * baseScale;
  const renderH = naturalHeight * baseScale;
  if (renderW <= 0 || renderH <= 0) return 1;
  return Math.min(containerWidth / renderH, containerHeight / renderW);
}

/**
 * 组合视口平移/缩放与相对方向旋转变换。
 *
 * CSS `transform` 从右向左应用：先按 `orientationTransform` 旋转并按 `fitScale` 适配视口，
 * 再施加用户的缩放（`zoom`）与平移（`pan`），保证平移方向始终与屏幕坐标系一致。
 */
export function composeViewportTransform(
  pan: { x: number; y: number },
  zoom: number,
  orientationTransform: RelativeOrientationTransform,
  fitScale = 1,
): string {
  const effectiveScale = zoom * (orientationTransform.isQuarterTurn ? fitScale : 1);
  const base = `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${effectiveScale})`;
  return orientationTransform.cssTransform
    ? `${base} ${orientationTransform.cssTransform}`
    : base;
}

/**
 * 将相对方向变换与 90°/270° 适配缩放追加到视口既有的 `translate(...) scale(...)` 字符串末尾。
 * 恒等变换时原样返回 `baseTransform`，保持既有视口测试与 EXIF-only 照片零变动。
 */
export function applyOrientationToTransform(
  baseTransform: string,
  orientationTransform: RelativeOrientationTransform,
  fitScale = 1,
): string {
  if (orientationTransform.isIdentity) return baseTransform;
  const parts = [baseTransform];
  if (orientationTransform.isQuarterTurn && Number.isFinite(fitScale) && Math.abs(fitScale - 1) > 0.001) {
    parts.push(`scale(${fitScale})`);
  }
  if (orientationTransform.cssTransform) {
    parts.push(orientationTransform.cssTransform);
  }
  return parts.join(' ');
}
