import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const LAZY_COMPONENTS = [
  'BeforeAfterViewport',
  'SplitCompareViewport',
  'TonalAdjuster',
  'BatchExportModal',
  'SettingsModal',
  'MetadataEditorModal',
  'ShortcutHelpModal',
  'ConfirmDialog',
  'XmpConflictDialog',
  'AlbumDialog',
  'LrcatDialog',
];

const VENDOR_CHUNKS = [
  'vendor-react',
  'vendor-tanstack',
  'vendor-tauri',
  'vendor-lucide',
];

describe('bundle splitting and lazy feature regression guard', () => {
  it('lazily loads all 11 non-initial components in App.tsx without static value imports', () => {
    const appSource = fs.readFileSync(path.join(REPO_ROOT, 'src/App.tsx'), 'utf8');

    for (const name of LAZY_COMPONENTS) {
      // Must be wrapped in React.lazy(...)
      const lazyDecl = new RegExp(`const\\s+${name}\\s*=\\s*lazy\\(`);
      expect(appSource).toMatch(lazyDecl);

      // Must NOT have a top-level static value import for the component
      const staticImport = new RegExp(
        `^import\\s+(?!type\\s)\\{[^}]*\\b${name}\\b[^}]*\\}\\s+from\\s+['"]\\.\\/components\\/${name}['"]`,
        'm',
      );
      expect(appSource).not.toMatch(staticImport);
    }

    // Dialog mount gating helper must exist so closed dialogs do not mount on startup
    expect(appSource).toContain('useHasOpened(');
    expect(appSource).toContain('<Suspense');
  });

  it('configures manualChunks in vite.config.ts for all 4 vendor groups', () => {
    const viteConfig = fs.readFileSync(path.join(REPO_ROOT, 'vite.config.ts'), 'utf8');
    expect(viteConfig).toContain('manualChunks');
    for (const chunkName of VENDOR_CHUNKS) {
      expect(viteConfig).toContain(`'${chunkName}'`);
    }
  });

  it('keeps production entry chunk under 400 kB and emits lazy/vendor chunks when dist/assets exists', () => {
    const assetsDir = path.join(REPO_ROOT, 'dist', 'assets');
    if (!fs.existsSync(assetsDir)) return;

    const files = fs.readdirSync(assetsDir);
    const entryFile = files.find((f) => /^index-[^.]+\.js$/.test(f));
    expect(entryFile).toBeDefined();

    const entryBytes = fs.statSync(path.join(assetsDir, entryFile)).size;
    expect(entryBytes).toBeLessThan(400 * 1024);

    for (const vendor of VENDOR_CHUNKS) {
      expect(files.some((f) => f.startsWith(`${vendor}-`) && f.endsWith('.js'))).toBe(true);
    }

    for (const feature of LAZY_COMPONENTS) {
      expect(files.some((f) => f.startsWith(`${feature}-`) && f.endsWith('.js'))).toBe(true);
    }
  });
});
