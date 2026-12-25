import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ColorLabelBadge } from './ColorLabelBadge';
import { GridPhotoCell } from './GridPhotoCell';
import { makeGroup } from '../test/factories';
import type { ThumbnailLoader } from './thumbnailLoader';
import {
  COLOR_LABELS,
  LABEL_FILL_CLASS,
  LABEL_NAMES,
  LABEL_SHAPES,
} from '../utils/labels';

describe('ColorLabelBadge —— 几何形状 + 色相双重编码（WCAG 2.2 SC 1.4.1 / 1.4.11）', () => {
  it('五个色标在 LABEL_SHAPES 中映射为五个互不相同的几何形状', () => {
    expect(LABEL_SHAPES).toEqual({
      Red: 'circle',
      Yellow: 'triangle',
      Green: 'square',
      Blue: 'diamond',
      Purple: 'star',
    });

    const uniqueShapes = new Set(COLOR_LABELS.map((color) => LABEL_SHAPES[color]));
    expect(uniqueShapes.size).toBe(5);
  });

  it('五个色标渲染互不相同的 SVG 几何轮廓，且各自带规范填充色与高对比深色外描边', () => {
    const signatures = new Set<string>();

    for (const color of COLOR_LABELS) {
      const { container, unmount } = render(<ColorLabelBadge label={color} />);
      const svg = container.querySelector('svg');
      expect(svg).not.toBeNull();
      expect(svg).toHaveAttribute('data-label', color);
      expect(svg).toHaveAttribute('data-label-shape', LABEL_SHAPES[color]);
      expect(svg).toHaveAttribute('aria-hidden', 'true');

      const primitive = svg!.firstElementChild;
      expect(primitive).not.toBeNull();
      expect(primitive!.getAttribute('class')).toContain(LABEL_FILL_CLASS[color]);
      expect(primitive!.getAttribute('stroke')).toBe('rgba(0, 0, 0, 0.75)');
      expect(primitive!.getAttribute('paint-order')).toBe('stroke fill');

      // 组合元素标签与几何坐标作为轮廓签名，确保五色在灰度下也可区分
      const signature = [
        primitive!.tagName.toLowerCase(),
        primitive!.getAttribute('points') ?? '',
        primitive!.getAttribute('r') ?? '',
        primitive!.getAttribute('width') ?? '',
      ].join(':');
      signatures.add(signature);

      unmount();
    }

    expect(signatures.size).toBe(5);
  });

  it('支持 xs (10px)、sm (12px)、md (14px) 三档尺寸', () => {
    const expectedClasses = {
      xs: 'w-2.5 h-2.5',
      sm: 'w-3 h-3',
      md: 'w-3.5 h-3.5',
    } as const;

    for (const [size, expected] of Object.entries(expectedClasses)) {
      const { container, unmount } = render(
        <ColorLabelBadge label="Green" size={size as keyof typeof expectedClasses} />,
      );
      const svg = container.querySelector('svg');
      expect(svg?.getAttribute('class')).toContain(expected);
      unmount();
    }
  });

  it('传入 ariaLabel 时由外层 role="img" 承载无障碍名称与 title，内部 SVG 保持 aria-hidden', () => {
    render(
      <ColorLabelBadge
        label="Purple"
        size="sm"
        ariaLabel={`色标：${LABEL_NAMES.Purple}`}
        title={`色标：${LABEL_NAMES.Purple}`}
      />,
    );

    const badge = screen.getByRole('img', { name: '色标：紫' });
    expect(badge).toHaveAttribute('title', '色标：紫');
    const svg = badge.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg).toHaveAttribute('data-label-shape', 'star');
  });
});

describe('GridPhotoCell —— 缩略图色标使用 ColorLabelBadge', () => {
  const noopLoader: ThumbnailLoader = {
    thumbnail: () => new Promise(() => {}),
  };

  it('五色色标在缩略图左上角渲染互不相同的几何形状，同时保留 role="img" 与 option 摘要', () => {
    const renderedShapes = new Set<string>();

    for (const color of COLOR_LABELS) {
      const group = makeGroup(`photo-${color}`, { label: color });
      const { unmount } = render(
        <GridPhotoCell
          group={group}
          index={0}
          total={5}
          columns={4}
          cellHeight={120}
          isSelected={false}
          isPinned={false}
          onClick={vi.fn()}
          loader={noopLoader}
        />,
      );

      const option = screen.getByRole('option');
      expect(option.getAttribute('aria-label')).toContain(`色标${LABEL_NAMES[color]}`);

      const badge = screen.getByRole('img', { name: `色标：${LABEL_NAMES[color]}` });
      const svg = badge.querySelector('svg');
      expect(svg).not.toBeNull();
      expect(svg).toHaveAttribute('aria-hidden', 'true');
      expect(svg).toHaveAttribute('data-label-shape', LABEL_SHAPES[color]);
      renderedShapes.add(svg!.getAttribute('data-label-shape')!);

      unmount();
    }

    expect(renderedShapes.size).toBe(5);
  });
});
