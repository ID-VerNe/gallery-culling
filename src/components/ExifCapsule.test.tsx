/**
 * ExifCapsule 材质可读性结构不变量（issue #18 · PC-2）。
 *
 * jsdom 测不了「胶囊在照片上读着对不对」,只能钉结构不变量:
 *  - 外层胶囊的底色是 `bg-background-base/85`(不是 /75),
 *    虚化是 `backdrop-blur-lg`(不是 -md),
 *    默认正文色是 `text-white/85`(不是 /80)。
 *
 * 这些是 PC-2 的「令牌类有产出规则」锚点:只要这几条 className 在,
 * `scripts/check-theme-alpha.mjs` 就能保证 Tailwind 产物里有对应规则,
 * 不会重演 issue #15 的「/NN 静默丢弃」。视觉是否真的读得清,待真机回签。
 */
import { describe, it, expect } from 'vitest';
import capsuleSource from './ExifCapsule.tsx?raw';
import { render } from '@testing-library/react';
import { ExifCapsule } from './ExifCapsule';
import type { ExifData } from '../types';

const exif: ExifData = {
  cameraModel: 'Canon EOS R5',
  lensModel: 'RF 24-70mm F2.8',
  focalLength: '50mm',
  aperture: 'f/2.8',
  shutterSpeed: '1/200',
  iso: '400',
  dateTime: '2024:01:01 12:00:00',
};

describe('ExifCapsule —— 材质可读性（issue #18 · PC-2）', () => {
  it('外层胶囊底色用 bg-background-base/85,不再用 /75', () => {
    const { container } = render(<ExifCapsule exif={exif} />);
    const capsule = container.firstElementChild as HTMLElement;
    expect(capsule).not.toBeNull();
    expect(capsule.className).toContain('bg-background-base/85');
    expect(capsule.className).not.toContain('bg-background-base/75');
  });

  it('外层胶囊虚化用 backdrop-blur-lg,不再用 backdrop-blur-md', () => {
    const { container } = render(<ExifCapsule exif={exif} />);
    const capsule = container.firstElementChild as HTMLElement;
    expect(capsule.className).toContain('backdrop-blur-lg');
    expect(capsule.className).not.toContain('backdrop-blur-md');
  });

  it('外层默认正文色提为 text-white/85（不再用 /80）', () => {
    const { container } = render(<ExifCapsule exif={exif} />);
    const capsule = container.firstElementChild as HTMLElement;
    expect(capsule.className).toContain('text-white/85');
    expect(capsule.className).not.toMatch(/text-white\/80\b/);
  });
});

/**
 * 浮层胶囊圆角定档（issue #40 · PA-7）。
 *
 * jsdom 目视不了 6px 与 8px 的差别，这里钉的是**档位**：浮层胶囊是叠在照片上的
 * 小信息条，统一 `rounded-md`（6px）；面板（`Modal.tsx` 的 `rounded-xl` / 12px）
 * 是另一个层级，两者刻意不拍平成一档。
 *
 * 断言瞄的是源文件里胶囊 className 的圆角子串——有人把 `rounded-md` 写回
 * `rounded-lg`（8px）时这条会红，这就是本 issue 的墓碑。
 */
describe('ExifCapsule —— 浮层胶囊圆角定档（issue #40）', () => {
  it('胶囊外层圆角是 rounded-md，不是 rounded-lg', () => {
    // 用「底色 + 虚化 + 内边距」锁定外层胶囊那一行，再取其圆角类。
    const capsule = capsuleSource.match(
      /bg-background-base\/85 backdrop-blur-lg px-3\.5 py-2\.5 (rounded-\S+)/,
    );
    expect(capsule).not.toBeNull();
    expect(capsule?.[1]).toBe('rounded-md');
  });

  it('inline=true 移除 absolute top-3 right-3 并保留材质与 rounded-md；默认保留 absolute', () => {
    const { container, rerender } = render(<ExifCapsule exif={exif} />);
    const defaultCapsule = container.firstElementChild as HTMLElement;
    expect(defaultCapsule.className).toContain('absolute');
    expect(defaultCapsule.className).toContain('top-3');
    expect(defaultCapsule.className).toContain('right-3');

    rerender(<ExifCapsule exif={exif} inline />);
    const inlineCapsule = container.firstElementChild as HTMLElement;
    expect(inlineCapsule.className).not.toContain('absolute');
    expect(inlineCapsule.className).toContain('min-w-0');
    expect(inlineCapsule.className).toContain('bg-background-base/85');
    expect(inlineCapsule.className).toContain('backdrop-blur-lg');
    expect(inlineCapsule.className).toContain('rounded-md');
  });
});

describe('ExifCapsule —— 嵌套子目录路径显示', () => {
  it('传入 relativeDir 时渲染子目录路径，未传时不渲染', () => {
    const { rerender, queryByTestId } = render(<ExifCapsule exif={exif} />);
    expect(queryByTestId('exif-relative-dir')).toBeNull();

    rerender(<ExifCapsule exif={exif} relativeDir="Day1/CardA" />);
    const dirEl = queryByTestId('exif-relative-dir');
    expect(dirEl).not.toBeNull();
    expect(dirEl?.textContent).toContain('Day1/CardA');
  });

  it('无 EXIF 但有 relativeDir 时仍渲染子目录胶囊', () => {
    const { queryByTestId } = render(
      <ExifCapsule exif={undefined} relativeDir="Day2/Ceremony" />,
    );
    expect(queryByTestId('exif-relative-dir')?.textContent).toContain('Day2/Ceremony');
  });
});

describe('ExifCapsule —— Loupe 叠加层三态模式 (off / compact / detailed)', () => {
  const extendedExif = {
    ...exif,
    exposureBias: '+0.7 EV',
    meteringMode: 'Pattern',
    whiteBalance: 'Auto',
    exposureProgram: 'Aperture Priority',
    focalLength35mm: '85mm',
    colorSpace: 'sRGB',
    pixelWidth: 7008,
    pixelHeight: 4672,
    dateTime: '2024:06:15 09:12:00',
  };

  it('mode="off" 时完全隐藏（无遮挡视口）', () => {
    const { container } = render(<ExifCapsule exif={extendedExif} mode="off" />);
    expect(container.firstElementChild).toBeNull();
  });

  it('mode="compact" 显示基础参数但不渲染扩展详情行', () => {
    const { queryByTestId } = render(<ExifCapsule exif={extendedExif} mode="compact" />);
    expect(queryByTestId('exif-capsule-details')).toBeNull();
  });

  it('mode="detailed" 渲染扩展 EXIF 参数与尺寸', () => {
    const { getByTestId, container } = render(<ExifCapsule exif={extendedExif} mode="detailed" />);
    expect(container.textContent).toContain('+0.7 EV');
    const detailed = getByTestId('exif-capsule-details');
    expect(detailed.textContent).toContain('Pattern');
    expect(detailed.textContent).toContain('Aperture Priority');
    expect(detailed.textContent).toContain('sRGB');
  });
});
