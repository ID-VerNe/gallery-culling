/** AI 蒙版可选区域（中文展示，英文 id 落进 .lumen 工程）。 */
export const MASK_REGIONS: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'sky', label: '天空' },
  { id: 'subject', label: '主体' },
  { id: 'person', label: '人像' },
  { id: 'background', label: '背景' },
  { id: 'foreground', label: '前景' },
  { id: 'top', label: '顶部' },
  { id: 'bottom', label: '底部' },
  { id: 'edges', label: '边缘' },
];

/** 将蒙版区域英文 id 转为面板与 toast 共用的中文名称；未知 id 原样回退。 */
export function getMaskRegionLabel(regionId: string): string {
  return MASK_REGIONS.find((r) => r.id === regionId)?.label ?? regionId;
}
