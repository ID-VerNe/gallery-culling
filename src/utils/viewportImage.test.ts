/**
 * `resolveViewportImage` 的口径护栏（三视口图片解析的单一真值，C2/M-02）。
 *
 * 这个纯函数被 PreviewViewport / SplitCompareViewport / BeforeAfterViewport
 * 共用，任何一处口径漂移都会同时破坏三个视图，所以在这里钉死：
 *  - JPG 优先（选片心智：有 JPG 绝不解码 RAW）；
 *  - RAW-only 分组只认 LUMEN 真实解码 —— 引擎没顶上时 src 必须是 null，
 *    而不是回落 .NEF 资产 URL（C2：浏览器解不了 .NEF，会永久破图）；
 *  - `lumenActive` 只在预览 URL 有效且未 latched 失败时为真（调用方据此
 *    决定是否叠加 CSS 调色滤镜 —— LUMEN 已 develop 过一次，再套会两次）。
 */
import { describe, it, expect } from 'vitest';
import { resolveViewportImage } from './viewportImage';
import { jpgFile, makeGroup, rawFile } from '../test/factories';

const jpgOnly = (id: string) => makeGroup(id, { jpg: jpgFile(id, 'D:/shoot') });

const rawPlusJpg = (id: string) =>
  makeGroup(id, {
    status: 'COMPLETE',
    jpg: jpgFile(id, 'D:/shoot'),
    raw: rawFile(id, 'NEF', 'D:/shoot'),
  });

const rawOnly = (id: string) =>
  makeGroup(id, { status: 'RAW_ONLY', raw: rawFile(id, 'NEF', 'D:/shoot'), jpg: undefined });

const NO_LUMEN = { url: null };

describe('resolveViewportImage', () => {
  it('JPG 分组走 jpg 资产 URL', () => {
    const r = resolveViewportImage(jpgOnly('a'), NO_LUMEN, false);
    expect(r.src).toBe('asset://localhost/D:/shoot/a.jpg');
    expect(r.rawOnly).toBe(false);
    expect(r.lumenActive).toBe(false);
  });

  it('RAW+JPG 分组仍然 JPG 优先（选片心智不变）', () => {
    const r = resolveViewportImage(rawPlusJpg('a'), { url: 'asset://localhost/a.preview' }, false);
    expect(r.src).toBe('asset://localhost/D:/shoot/a.jpg');
    expect(r.rawOnly).toBe(false);
  });

  it('RAW-only + LUMEN 预览命中 → 走预览 URL（M-02）', () => {
    const r = resolveViewportImage(rawOnly('a'), { url: 'asset://localhost/a.NEF.preview' }, false);
    expect(r.src).toBe('asset://localhost/a.NEF.preview');
    expect(r.rawOnly).toBe(true);
    expect(r.lumenActive).toBe(true);
  });

  it('RAW-only + LUMEN 未命中 → src 为 null，而不是回落 .NEF（C2 破图修复）', () => {
    const r = resolveViewportImage(rawOnly('a'), NO_LUMEN, false);
    expect(r.src).toBeNull();
    expect(r.rawOnly).toBe(true);
    expect(r.lumenActive).toBe(false);
  });

  it('RAW-only + 预览曾渲染成功但随后加载失败（latch）→ src 为 null（C2）', () => {
    // 陈旧/损坏的缓存预览触发 <img onError> 后 latch：不能回落到 .NEF。
    const r = resolveViewportImage(rawOnly('a'), { url: 'asset://localhost/a.NEF.preview' }, true);
    expect(r.src).toBeNull();
    expect(r.rawOnly).toBe(true);
    // latch 只掐断 src，rawOnly 仍为真 —— 调用方据此渲染「需启用引擎」占位。
    expect(r.lumenActive).toBe(false);
  });

  it('没有分组 → src 为 null 且不是 rawOnly', () => {
    const r = resolveViewportImage(undefined, NO_LUMEN, false);
    expect(r.src).toBeNull();
    expect(r.rawOnly).toBe(false);
    expect(r.lumenActive).toBe(false);
  });

  it('有 JPG 时即使 lumen url 非空也不改 src（JPG 优先于一切）', () => {
    // useLumenPreview 有 JPG 时根本不发请求，url 恒为 null；这里防御性钉住
    // 纯函数口径：legacySrc 的优先级高于 lumen。
    const r = resolveViewportImage(rawPlusJpg('a'), { url: 'asset://localhost/a.preview' }, false);
    expect(r.src).toBe('asset://localhost/D:/shoot/a.jpg');
  });

  it('JPG 或 RAW+JPG 加载失败（broken=true）→ src 为 null', () => {
    const rJpg = resolveViewportImage(jpgOnly('a'), NO_LUMEN, true);
    expect(rJpg.src).toBeNull();
    expect(rJpg.rawOnly).toBe(false);
    expect(rJpg.lumenActive).toBe(false);

    const rPaired = resolveViewportImage(rawPlusJpg('a'), NO_LUMEN, true);
    expect(rPaired.src).toBeNull();
    expect(rPaired.rawOnly).toBe(false);
    expect(rPaired.lumenActive).toBe(false);
  });

  it('retryToken > 0 时追加缓存穿透查询参数，支持原有 ? 查询串', () => {
    const r1 = resolveViewportImage(jpgOnly('a'), NO_LUMEN, false, 1);
    expect(r1.src).toBe('asset://localhost/D:/shoot/a.jpg?retry=1');

    const r2 = resolveViewportImage(
      rawOnly('a'),
      { url: 'asset://localhost/a.NEF.preview?v=2' },
      false,
      3,
    );
    expect(r2.src).toBe('asset://localhost/a.NEF.preview?v=2&retry=3');
  });

  it('RAW+JPG 配对 + preferRaw=true + LUMEN 命中 → 渲染 LUMEN RAW 预览且 lumenActive=true', () => {
    const r = resolveViewportImage(
      rawPlusJpg('a'),
      { url: 'asset://localhost/a.NEF.preview' },
      false,
      0,
      true,
    );
    expect(r.src).toBe('asset://localhost/a.NEF.preview');
    expect(r.rawOnly).toBe(false);
    expect(r.lumenActive).toBe(true);
  });

  it('RAW+JPG 配对 + preferRaw=true + LUMEN 未命中或失败 → 静默回退配对 JPG 且 lumenActive=false', () => {
    const rNull = resolveViewportImage(rawPlusJpg('a'), NO_LUMEN, false, 0, true);
    expect(rNull.src).toBe('asset://localhost/D:/shoot/a.jpg');
    expect(rNull.rawOnly).toBe(false);
    expect(rNull.lumenActive).toBe(false);

    const rLumenBroken = resolveViewportImage(
      rawPlusJpg('a'),
      { url: 'asset://localhost/a.NEF.preview' },
      false,
      0,
      true,
      true,
    );
    expect(rLumenBroken.src).toBe('asset://localhost/D:/shoot/a.jpg');
    expect(rLumenBroken.rawOnly).toBe(false);
    expect(rLumenBroken.lumenActive).toBe(false);
  });

  it('RAW+JPG 配对 + preferRaw=false（默认）即使传入 lumen url 也保持 JPG 且 lumenActive=false', () => {
    const r = resolveViewportImage(
      rawPlusJpg('a'),
      { url: 'asset://localhost/a.NEF.preview' },
      false,
      0,
      false,
    );
    expect(r.src).toBe('asset://localhost/D:/shoot/a.jpg');
    expect(r.lumenActive).toBe(false);
  });
});
