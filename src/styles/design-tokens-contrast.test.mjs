/**
 * WCAG 2.2 AA contrast guardrails for dark theme design tokens.
 *
 * Parses `src/styles/design-tokens.css` (:root defaults) and `src/index.css`
 * (`@media (prefers-contrast: more)` overrides) and verifies:
 *   - Active non-text tokens (--color-border-default, --color-border-control,
 *     --color-track-bg) reach >= 3.0:1 (WCAG 2.2 SC 1.4.11) against all four
 *     dark surfaces (#0A0A0A, #0F0F0F, #111111, #191919).
 *   - Active muted text token (--color-text-muted) reaches >= 4.5:1
 *     (WCAG 2.2 SC 1.4.3) against all four dark surfaces.
 *   - `@media (prefers-contrast: more)` overrides strictly raise alpha above
 *     the defaults while maintaining required contrast.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const DARK_SURFACES = [
  { name: 'base (#0A0A0A)', hex: '#0A0A0A' },
  { name: 'surface (#0F0F0F)', hex: '#0F0F0F' },
  { name: 'header (#111111)', hex: '#111111' },
  { name: 'panel (#191919)', hex: '#191919' },
];

const NON_TEXT_TOKENS = [
  '--color-border-default',
  '--color-border-control',
  '--color-track-bg',
];

const TEXT_TOKENS = ['--color-text-muted'];

function readSrc(rel) {
  return readFileSync(join(ROOT, rel), 'utf8');
}

function parseHex(hex) {
  const clean = hex.replace('#', '');
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

/**
 * Parse a CSS custom property color value in `rgb(R G B / A%)`,
 * `rgb(R G B / A)`, or `#RRGGBB` format into `{ r, g, b, a }`.
 */
function parseCssColor(raw) {
  const value = raw.trim();
  if (value.startsWith('#')) {
    return { ...parseHex(value), a: 1 };
  }
  const rgbMatch = value.match(
    /^rgb\(\s*(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})\s*(?:\/\s*([\d.]+)(%?))?\s*\)$/i,
  );
  if (!rgbMatch) {
    throw new Error(`Unsupported CSS color syntax: ${value}`);
  }
  const [, r, g, b, alphaRaw, pct] = rgbMatch;
  let a = 1;
  if (alphaRaw !== undefined) {
    a = pct === '%' ? parseFloat(alphaRaw) / 100 : parseFloat(alphaRaw);
  }
  return { r: Number(r), g: Number(g), b: Number(b), a };
}

/** Extract `--color-*: value;` declarations from a CSS block string. */
function parseTokenBlock(cssBlock) {
  const tokens = new Map();
  const withoutComments = cssBlock.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const match of withoutComments.matchAll(/(--color-[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    tokens.set(match[1], match[2].trim());
  }
  return tokens;
}

/** 8-bit sRGB alpha compositing of foreground over opaque background. */
function compositeOver(fg, bg) {
  return {
    r: Math.round(fg.r * fg.a + bg.r * (1 - fg.a)),
    g: Math.round(fg.g * fg.a + bg.g * (1 - fg.a)),
    b: Math.round(fg.b * fg.a + bg.b * (1 - fg.a)),
  };
}

/** WCAG 2.2 relative luminance for 8-bit sRGB channels. */
function relativeLuminance({ r, g, b }) {
  const linearize = (channel) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

/** WCAG 2.2 contrast ratio between two opaque 8-bit sRGB colors. */
function contrastRatio(c1, c2) {
  const l1 = relativeLuminance(c1);
  const l2 = relativeLuminance(c2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe('Dark theme design token WCAG 2.2 AA contrast', () => {
  const designTokensCss = readSrc('src/styles/design-tokens.css');
  const rootTokens = parseTokenBlock(designTokensCss);

  it('defines all required non-text and text contrast tokens in design-tokens.css', () => {
    for (const token of [...NON_TEXT_TOKENS, ...TEXT_TOKENS]) {
      expect(rootTokens.has(token), `Missing token ${token} in design-tokens.css`).toBe(true);
    }
  });

  for (const token of NON_TEXT_TOKENS) {
    it(`${token} reaches >= 3.0:1 (WCAG 2.2 SC 1.4.11) on all four dark surfaces`, () => {
      const raw = rootTokens.get(token);
      expect(raw, `${token} is not defined`).toBeDefined();
      const fg = parseCssColor(raw);

      for (const surface of DARK_SURFACES) {
        const bg = parseHex(surface.hex);
        const composited = compositeOver(fg, bg);
        const ratio = contrastRatio(composited, bg);
        expect(
          ratio,
          `${token} (${raw}) on ${surface.name} measured ${ratio.toFixed(2)}:1 (< 3.0:1)`,
        ).toBeGreaterThanOrEqual(3.0);
      }
    });
  }

  for (const token of TEXT_TOKENS) {
    it(`${token} reaches >= 4.5:1 (WCAG 2.2 SC 1.4.3) on all four dark surfaces`, () => {
      const raw = rootTokens.get(token);
      expect(raw, `${token} is not defined`).toBeDefined();
      const fg = parseCssColor(raw);

      for (const surface of DARK_SURFACES) {
        const bg = parseHex(surface.hex);
        const composited = compositeOver(fg, bg);
        const ratio = contrastRatio(composited, bg);
        expect(
          ratio,
          `${token} (${raw}) on ${surface.name} measured ${ratio.toFixed(2)}:1 (< 4.5:1)`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    });
  }

  it('@media (prefers-contrast: more) raises all four tokens above default alphas', () => {
    const indexCss = readSrc('src/index.css');
    const mediaMatch = indexCss.match(
      /@media\s*\(\s*prefers-contrast\s*:\s*more\s*\)\s*\{[\s\S]*?:root\s*\{([\s\S]*?)\}\s*\}/,
    );
    expect(mediaMatch, 'Missing @media (prefers-contrast: more) :root block').not.toBeNull();

    const hcTokens = parseTokenBlock(mediaMatch[1]);
    for (const token of [...NON_TEXT_TOKENS, ...TEXT_TOKENS]) {
      const baseRaw = rootTokens.get(token);
      const hcRaw = hcTokens.get(token);
      expect(hcRaw, `Missing prefers-contrast: more override for ${token}`).toBeDefined();

      const baseColor = parseCssColor(baseRaw);
      const hcColor = parseCssColor(hcRaw);
      expect(
        hcColor.a,
        `prefers-contrast: more ${token} alpha (${hcColor.a}) must exceed default (${baseColor.a})`,
      ).toBeGreaterThan(baseColor.a);

      const minRatio = TEXT_TOKENS.includes(token) ? 4.5 : 3.0;
      for (const surface of DARK_SURFACES) {
        const bg = parseHex(surface.hex);
        const ratio = contrastRatio(compositeOver(hcColor, bg), bg);
        expect(
          ratio,
          `prefers-contrast: more ${token} on ${surface.name} measured ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(minRatio);
      }
    }
  });
});
