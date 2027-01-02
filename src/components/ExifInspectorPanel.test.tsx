import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ExifInspectorPanel, formatFileSize } from './ExifInspectorPanel';
import { makeGroup } from '../test/factories';

describe('ExifInspectorPanel', () => {
  const fullGroup = makeGroup('g1', {
    baseName: 'DSC09876',
    status: 'COMPLETE',
    hasXmp: true,
    hasAcr: true,
    retouched: false,
    jpg: {
      name: 'DSC09876.JPG',
      path: 'D:/shoot/JPG/DSC09876.JPG',
      extension: 'JPG',
      size: 4_500_000,
      mtime: 1_718_442_720,
    },
    raw: {
      name: 'DSC09876.ARW',
      path: 'D:/shoot/RAW/DSC09876.ARW',
      extension: 'ARW',
      size: 38_000_000,
      mtime: 1_718_442_720,
    },
    exif: {
      cameraMake: 'SONY',
      cameraModel: 'ILCE-7M4',
      lensModel: 'FE 35mm F1.4 GM',
      focalLength: '35mm',
      focalLength35mm: '35mm',
      aperture: 'f/1.4',
      shutterSpeed: '1/2000s',
      iso: '100',
      exposureBias: '+0.7 EV',
      meteringMode: 'Pattern',
      whiteBalance: 'Auto',
      flash: 'Off',
      exposureProgram: 'Aperture Priority',
      colorSpace: 'sRGB',
      pixelWidth: 7008,
      pixelHeight: 4672,
      orientation: 1,
      dateTime: '2024:06:15 09:12:00',
    },
  });

  it('无当前照片时显示空态提示', () => {
    render(<ExifInspectorPanel group={undefined} onClose={vi.fn()} />);
    expect(screen.getByText('当前没有选中照片')).toBeInTheDocument();
  });

  it('完整渲染分组 EXIF、扩展拍摄参数、PhotoFileInfo 与 RAW/JPG/XMP/ACR 旁车徽标', () => {
    render(<ExifInspectorPanel group={fullGroup} onClose={vi.fn()} />);

    expect(screen.getByText('EXIF 与文件信息')).toBeInTheDocument();
    expect(screen.getByText('相机与镜头')).toBeInTheDocument();
    expect(screen.getByText('曝光与拍摄')).toBeInTheDocument();
    expect(screen.getByText('图像与色彩')).toBeInTheDocument();
    expect(screen.getByText('文件详情')).toBeInTheDocument();

    expect(screen.getByText('SONY')).toBeInTheDocument();
    expect(screen.getByText('ILCE-7M4')).toBeInTheDocument();
    expect(screen.getByText('FE 35mm F1.4 GM')).toBeInTheDocument();
    expect(screen.getByText('+0.7 EV')).toBeInTheDocument();
    expect(screen.getByText('Pattern')).toBeInTheDocument();
    expect(screen.getByText('Aperture Priority')).toBeInTheDocument();
    expect(screen.getByText(/7008 × 4672/)).toBeInTheDocument();
    expect(screen.getByText('sRGB')).toBeInTheDocument();

    // PhotoFileInfo + sidecar badges
    expect(screen.getByText('DSC09876.JPG (4.29 MB)')).toBeInTheDocument();
    expect(screen.getByText('D:/shoot/JPG/DSC09876.JPG')).toBeInTheDocument();
    expect(screen.getByText('DSC09876.ARW')).toBeInTheDocument();
    const badges = screen.getByTestId('exif-sidecar-badges');
    expect(badges.textContent).toContain('RAW · ARW');
    expect(badges.textContent).toContain('JPG · JPG');
    expect(badges.textContent).toContain('XMP');
    expect(badges.textContent).toContain('ACR');
  });

  it('支持复制字段值、打开元数据编辑器 (G) 与关闭面板', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const onClose = vi.fn();
    const onOpenMetadataEditor = vi.fn();
    render(
      <ExifInspectorPanel
        group={fullGroup}
        onClose={onClose}
        onOpenMetadataEditor={onOpenMetadataEditor}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '复制镜头型号' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('FE 35mm F1.4 GM'));

    fireEvent.click(screen.getByRole('button', { name: /编辑镜头元数据/ }));
    expect(onOpenMetadataEditor).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /关闭 EXIF/ }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('formatFileSize 正确格式化 B/KB/MB/GB', () => {
    expect(formatFileSize(512)).toBe('512 B');
    expect(formatFileSize(2048)).toBe('2.0 KB');
    expect(formatFileSize(5 * 1024 * 1024)).toBe('5.00 MB');
  });
});
