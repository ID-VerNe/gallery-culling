import { describe, expect, it } from 'vitest';
import {
  applyOrientationToTransform,
  computeRotatedFitScale,
  effectiveOrientation,
  normalizeOrientation,
  relativeOrientationTransform,
  rotateOrientation,
} from './orientation';

/**
 * 在单位正方形 [-1, 1]^2 上直接模拟 EXIF 8 种方向的像素坐标映射，
 * 与 Rust `thumbnail.rs::apply_orientation` 定义逐一对应。
 */
function applyExifPoint(orientation: number, x: number, y: number): [number, number] {
  switch (orientation) {
    case 1: return [x, y];
    case 2: return [-x, y];          // FlipH
    case 3: return [-x, -y];         // Rotate180
    case 4: return [x, -y];          // FlipV = Rotate180 · FlipH
    case 5: return [y, x];           // Transpose = Rotate90(CW) · FlipH? Let's verify: Rotate270 · FlipH: (-x, y) -> (y, x)
    case 6: return [-y, x];          // Rotate90 CW (screen +y down)
    case 7: return [-y, -x];         // Transverse = Rotate90 CW · FlipH: (-x, y) -> (-y, -x)
    case 8: return [y, -x];          // Rotate270 CW (90 CCW)
    default: return [x, y];
  }
}

function applyCssTransformPoint(
  rotationDeg: 0 | 90 | 180 | 270,
  flipX: boolean,
  x: number,
  y: number,
): [number, number] {
  // CSS applies right-to-left: flipX first, then rotate(rotationDeg) CW
  const fx = flipX ? -x : x;
  const fy = y;
  switch (rotationDeg) {
    case 0: return [fx, fy];
    case 90: return [-fy, fx];
    case 180: return [-fx, -fy];
    case 270: return [fy, -fx];
  }
}

describe('orientation — EXIF 8-state Dihedral Group (D4)', () => {
  it('normalizes invalid or missing orientations to 1', () => {
    expect(normalizeOrientation(undefined)).toBe(1);
    expect(normalizeOrientation(null)).toBe(1);
    expect(normalizeOrientation(0)).toBe(1);
    expect(normalizeOrientation(9)).toBe(1);
    expect(normalizeOrientation(6)).toBe(6);
  });

  it('effectiveOrientation prefers group.orientation over exif.orientation', () => {
    expect(effectiveOrientation({ orientation: 8, exif: { orientation: 6 } })).toBe(8);
    expect(effectiveOrientation({ exif: { orientation: 6 } })).toBe(6);
    expect(effectiveOrientation({})).toBe(1);
    expect(effectiveOrientation(null)).toBe(1);
  });

  it('rotates all 8 EXIF states CW and CCW along exact 4-cycles', () => {
    // Non-mirrored 4-cycle CW: 1 -> 6 -> 3 -> 8 -> 1
    expect(rotateOrientation(1, 'cw')).toBe(6);
    expect(rotateOrientation(6, 'cw')).toBe(3);
    expect(rotateOrientation(3, 'cw')).toBe(8);
    expect(rotateOrientation(8, 'cw')).toBe(1);

    // Mirrored 4-cycle CW: 2 -> 7 -> 4 -> 5 -> 2
    expect(rotateOrientation(2, 'cw')).toBe(7);
    expect(rotateOrientation(7, 'cw')).toBe(4);
    expect(rotateOrientation(4, 'cw')).toBe(5);
    expect(rotateOrientation(5, 'cw')).toBe(2);

    // CW followed by CCW (and vice versa) is identity for all 8 states
    for (let o = 1; o <= 8; o++) {
      expect(rotateOrientation(rotateOrientation(o, 'cw'), 'ccw')).toBe(o);
      expect(rotateOrientation(rotateOrientation(o, 'ccw'), 'cw')).toBe(o);
      // 4 CW rotations return to original
      const fullCw = rotateOrientation(
        rotateOrientation(rotateOrientation(rotateOrientation(o, 'cw'), 'cw'), 'cw'),
        'cw',
      );
      expect(fullCw).toBe(o);
    }
  });

  it('relativeOrientationTransform is mathematically exact for all 64 (base, target) pairs', () => {
    const testPoint: [number, number] = [0.3, 0.7];
    for (let base = 1; base <= 8; base++) {
      for (let target = 1; target <= 8; target++) {
        const rel = relativeOrientationTransform(base, target);
        const [bx, by] = applyExifPoint(base, testPoint[0], testPoint[1]);
        const [rx, ry] = applyCssTransformPoint(rel.rotationDeg, rel.flipX, bx, by);
        const [tx, ty] = applyExifPoint(target, testPoint[0], testPoint[1]);
        expect([rx, ry]).toEqual([tx, ty]);
        if (base === target) {
          expect(rel.isIdentity).toBe(true);
          expect(rel.cssTransform).toBe('');
        } else {
          expect(rel.isIdentity).toBe(false);
        }
      }
    }
  });

  it('computeRotatedFitScale shrinks landscape-rotated-to-portrait so it never clips', () => {
    // 1600x900 landscape in 1000x500 wide container:
    // baseScale = min(1000/1600, 500/900) = 500/900 ≈ 0.5556 -> renderW = 888.9, renderH = 500
    // Rotated 90°: visual box is 500x888.9 -> must fit inside 1000x500 -> fitScale = 500 / 888.9 = 0.5625
    const scale = computeRotatedFitScale(1600, 900, 1000, 500, true);
    expect(scale).toBeCloseTo(900 / 1600, 4);
    expect(scale).toBeLessThan(1);

    // Non-quarter-turn returns 1
    expect(computeRotatedFitScale(1600, 900, 1000, 500, false)).toBe(1);
  });

  it('applyOrientationToTransform leaves identity transforms completely unchanged', () => {
    const base = 'translate(12px, -8px) scale(2)';
    const id = relativeOrientationTransform(6, 6);
    expect(applyOrientationToTransform(base, id, 0.5)).toBe(base);

    const rot90 = relativeOrientationTransform(1, 6);
    expect(applyOrientationToTransform(base, rot90, 0.75)).toBe(
      'translate(12px, -8px) scale(2) scale(0.75) rotate(90deg)',
    );
  });
});
