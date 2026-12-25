import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, screen } from '@testing-library/react';
import { ToolbarRow } from './ToolbarRow';
import { BottomBar, type StatusPane } from './BottomBar';
import { SplitCompareViewport } from './SplitCompareViewport';
import { BeforeAfterViewport } from './BeforeAfterViewport';
import { ThumbnailGrid } from './ThumbnailGrid';
import { LumenSettingsSection } from './SettingsSections';
import { AlbumDialog } from './AlbumDialog';
import { LrcatDialog } from './LrcatDialog';
import { makeGroup, jpgFile, rawFile } from '../test/factories';
import { makeSettings } from '../test/settingsFactory';
import { planLrcatImport } from '../utils/lrcatMatch';
import type { LrcatReadResult } from '../types';

vi.mock('../services/lumenApi', () => ({
  probeLumen: vi.fn(),
}));

import { probeLumen } from '../services/lumenApi';

/** Collapse whitespace so multiline JSX text matches how assistive tech computes names. */
function normalizeText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

/** Collect visible DOM text inside a button, skipping aria-hidden icons/glyphs. */
function visibleTextOf(button: HTMLElement): string {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent ?? '');
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    if (el.getAttribute('aria-hidden') === 'true') return;
    if (el.classList.contains('sr-only')) return;
    for (const child of Array.from(el.childNodes)) {
      walk(child);
    }
  };
  walk(button);
  return normalizeText(parts.join(''));
}

/** Effective accessible name for a button (aria-label overrides visible text). */
function accessibleNameOf(button: HTMLElement): string {
  const ariaLabel = button.getAttribute('aria-label');
  if (ariaLabel !== null) return normalizeText(ariaLabel);
  return visibleTextOf(button);
}

/**
 * WCAG 2.2 SC 2.5.3 (Label in Name, Level A):
 * Every button with visible text must have an accessible name that contains it.
 */
function assertAllButtonsConformLabelInName(container: HTMLElement) {
  const buttons = Array.from(container.querySelectorAll('button'));
  expect(buttons.length).toBeGreaterThan(0);
  for (const btn of buttons) {
    const visible = visibleTextOf(btn);
    const name = accessibleNameOf(btn);
    expect(name, `button must have non-empty accessible name: ${btn.outerHTML}`).not.toBe('');
    if (visible) {
      expect(
        name.toLowerCase(),
        `accessible name "${name}" must contain visible text "${visible}"`,
      ).toContain(visible.toLowerCase());
    }
  }
}

/**
 * Best-practice assertion for the 18 audited buttons (W3C G208 / G211):
 * accessible name must start with the exact normalized visible text.
 */
function assertAuditedButtonStartsWithVisible(button: HTMLElement) {
  const visible = visibleTextOf(button);
  const name = accessibleNameOf(button);
  expect(visible, `expected visible text on audited button: ${button.outerHTML}`).not.toBe('');
  expect(
    name.startsWith(visible),
    `expected accessible name "${name}" to start with visible text "${visible}"`,
  ).toBe(true);
}

function findButtonByVisibleText(container: HTMLElement, visible: string): HTMLButtonElement {
  const match = Array.from(container.querySelectorAll('button')).find(
    (btn) => visibleTextOf(btn) === visible,
  );
  if (!match) {
    const all = Array.from(container.querySelectorAll('button')).map((b) => visibleTextOf(b));
    throw new Error(`No button with visible text "${visible}". Found: ${JSON.stringify(all)}`);
  }
  return match;
}

const sampleGroup = (id = 'IMG_0001') => makeGroup(id, { jpg: jpgFile(id, 'D:/shoot') });

const samplePane = (group = sampleGroup()): StatusPane => ({
  group,
  onRate: vi.fn(),
  onFlag: vi.fn(),
  onLabel: vi.fn(),
});

const sampleLrcatGroups = [
  makeGroup('D:/shoot/IMG_0001', {
    baseName: 'IMG_0001',
    status: 'RAW_ONLY',
    raw: rawFile('IMG_0001', 'ARW', 'D:/shoot'),
    jpg: undefined,
  }),
];

const sampleLrcatReport: LrcatReadResult = {
  catalog: 'D:/LR/Catalog.lrcat',
  photos: [{ path: 'D:/shoot/IMG_0001.ARW', rating: 5, flag: 'pick', label: 'Red' }],
  skippedVirtual: 0,
  total: 1,
  copied: false,
};

const sampleLrcatPlan = planLrcatImport(sampleLrcatGroups, sampleLrcatReport.photos);

beforeEach(() => {
  vi.clearAllMocks();
});

describe('WCAG 2.2 SC 2.5.3 Label in Name — 8 audited components', () => {
  describe('ToolbarRow', () => {
    const baseProps = {
      filterMode: 'all' as const,
      onFilterChange: vi.fn(),
      sortOrder: 'time_filename' as const,
      onSortChange: vi.fn(),
      viewMode: 'single' as const,
      onViewModeChange: vi.fn(),
      onOpenExportModal: vi.fn(),
      onToggleTonalAdjuster: vi.fn(),
      tonalPanelVisible: false,
      onOpenLuminar: vi.fn(),
      onRefreshXmp: vi.fn(),
      onOpenAlbum: vi.fn(),
      onImportLrcat: vi.fn(),
    };

    it('idle state: Luminar AI, 读 XMP, 导入 LR start with visible text', () => {
      const { container } = render(<ToolbarRow {...baseProps} />);
      assertAllButtonsConformLabelInName(container);
      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, 'Luminar AI'));
      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, '读 XMP'));
      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, '导入 LR'));
    });

    it('busy states: 运行中… and 读取中… match visible text and set aria-busy', () => {
      const { container } = render(
        <ToolbarRow {...baseProps} isLuminarRunning isRefreshingXmp />,
      );
      assertAllButtonsConformLabelInName(container);
      const luminarBtn = findButtonByVisibleText(container, '运行中…');
      const xmpBtn = findButtonByVisibleText(container, '读取中…');
      assertAuditedButtonStartsWithVisible(luminarBtn);
      assertAuditedButtonStartsWithVisible(xmpBtn);
      expect(luminarBtn).toHaveAttribute('aria-busy', 'true');
      expect(xmpBtn).toHaveAttribute('aria-busy', 'true');
    });
  });

  describe('BottomBar', () => {
    const group = sampleGroup();
    const baseProps = {
      panes: [samplePane(group)],
      currentGroup: group,
      totalCount: 10,
      currentIndex: 0,
      canUndo: true,
      undoSummary: '打 5 星',
      canRedo: true,
      redoSummary: '标红',
      onUndo: vi.fn(),
      onRedo: vi.fn(),
      onOpenExternal: vi.fn(),
      onOpenShortcutHelp: vi.fn(),
      onOpenMetadataModal: vi.fn(),
      isPinnedCurrent: false,
      onTogglePinCurrent: vi.fn(),
      onHoldOriginalStart: vi.fn(),
      onHoldOriginalEnd: vi.fn(),
    };

    it('idle state: all 5 audited buttons start with visible text and keep explicit aria-label for narrow viewports', () => {
      const { container } = render(<BottomBar {...baseProps} />);
      assertAllButtonsConformLabelInName(container);

      for (const label of ['镜头信息', '设为基准', '撤销', '重做', '外部打开']) {
        const btn = findButtonByVisibleText(container, label);
        assertAuditedButtonStartsWithVisible(btn);
        expect(btn.getAttribute('aria-label')).toBeTruthy();
      }
    });

    it('toggled (pinned) and disabled (no undo/redo) states start with visible text', () => {
      const { container } = render(
        <BottomBar {...baseProps} isPinnedCurrent canUndo={false} canRedo={false} />,
      );
      assertAllButtonsConformLabelInName(container);

      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, '基准参考'));
      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, '撤销：无'));
      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, '重做：无'));
    });
  });

  describe('SplitCompareViewport', () => {
    const baseProps = {
      leftGroup: sampleGroup('left'),
      rightGroup: sampleGroup('right'),
      isLeftPinned: false,
      isRightPinned: false,
      onTogglePinLeft: vi.fn(),
      onTogglePinRight: vi.fn(),
      onSwap: vi.fn(),
    };

    it('idle state: pin buttons, swap button, and sync button start with visible text', () => {
      const { container } = render(<SplitCompareViewport {...baseProps} />);
      assertAllButtonsConformLabelInName(container);

      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, '设为基准 (Q)'));
      assertAuditedButtonStartsWithVisible(
        findButtonByVisibleText(container, '设为基准 (Shift + Q)'),
      );
      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, '左右互换 (S)'));
      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, '联动同步开启'));
    });

    it('toggled state: pinned badge and independent zoom button start with visible text', () => {
      const { container } = render(
        <SplitCompareViewport {...baseProps} isLeftPinned />,
      );
      fireEvent.click(findButtonByVisibleText(container, '联动同步开启'));
      assertAllButtonsConformLabelInName(container);

      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, '基准参考'));
      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, '独立缩放'));
    });
  });

  describe('BeforeAfterViewport', () => {
    it('idle state: Luminar AI 修图 and 联动锁焦 start with visible text', () => {
      const { container } = render(
        <BeforeAfterViewport
          group={sampleGroup()}
          onOpenLuminar={vi.fn()}
          onToggleTonalAdjuster={vi.fn()}
        />,
      );
      assertAllButtonsConformLabelInName(container);

      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, 'Luminar AI 修图'));
      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, '联动锁焦'));
    });

    it('busy and toggled (独立对照) states start with visible text and set aria-busy', () => {
      const { container } = render(
        <BeforeAfterViewport
          group={sampleGroup()}
          isLuminarRunning
          onOpenLuminar={vi.fn()}
          onToggleTonalAdjuster={vi.fn()}
        />,
      );
      fireEvent.click(findButtonByVisibleText(container, '联动锁焦'));
      assertAllButtonsConformLabelInName(container);

      const runningBtn = findButtonByVisibleText(container, '运行中…');
      assertAuditedButtonStartsWithVisible(runningBtn);
      expect(runningBtn).toHaveAttribute('aria-busy', 'true');
      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, '独立对照'));
    });
  });

  describe('ThumbnailGrid', () => {
    const baseProps = {
      groups: [sampleGroup()],
      selectedIndex: 0,
      onSelect: vi.fn(),
      searchQuery: '',
      onSearchQueryChange: vi.fn(),
      searchOpen: false,
      onSearchOpenChange: vi.fn(),
    };

    it('idle and toggled states: 未修 and 已修 start with visible text', () => {
      const { container, rerender } = render(<ThumbnailGrid {...baseProps} />);
      assertAllButtonsConformLabelInName(container);
      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, '未修'));
      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, '已修'));

      rerender(<ThumbnailGrid {...baseProps} searchQuery="-retouched" />);
      assertAllButtonsConformLabelInName(container);
      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, '未修'));
      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, '已修'));

      rerender(<ThumbnailGrid {...baseProps} searchQuery="retouched" />);
      assertAllButtonsConformLabelInName(container);
      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, '未修'));
      assertAuditedButtonStartsWithVisible(findButtonByVisibleText(container, '已修'));
    });
  });

  describe('SettingsSections (LumenSettingsSection)', () => {
    const baseProps = {
      settings: makeSettings({ lumenEnabled: true }),
      onChange: vi.fn(),
      effectiveSavedLumenEnabled: true,
      lumenStatusDisplay: '已就绪',
      showLumenStatusRow: true,
    };

    it('idle and busy (probing) states: 测试连接 / 测试中… start with visible text and set aria-busy', () => {
      vi.mocked(probeLumen).mockImplementation(() => new Promise(() => {}));
      const { container } = render(<LumenSettingsSection {...baseProps} />);
      assertAllButtonsConformLabelInName(container);

      const probeBtn = findButtonByVisibleText(container, '测试连接');
      assertAuditedButtonStartsWithVisible(probeBtn);

      fireEvent.click(probeBtn);
      assertAllButtonsConformLabelInName(container);
      const probingBtn = findButtonByVisibleText(container, '测试中…');
      assertAuditedButtonStartsWithVisible(probingBtn);
      expect(probingBtn).toHaveAttribute('aria-busy', 'true');
    });
  });

  describe('AlbumDialog', () => {
    const baseProps = {
      isOpen: true,
      onClose: vi.fn(),
      totalCount: 50,
      filteredCount: 20,
      selectedCount: 0,
      saveScope: 'filtered' as const,
      albumPath: null,
      saving: false,
      opening: false,
      report: null,
      onSave: vi.fn(),
      onOpen: vi.fn(),
      onDismissReport: vi.fn(),
    };

    it('idle (filtered & selected) and disabled states match visible text without redundant aria-label', () => {
      const { container, rerender } = render(<AlbumDialog {...baseProps} />);
      assertAllButtonsConformLabelInName(container);
      const saveFiltered = findButtonByVisibleText(container, '存为选片集（当前筛选 20 张）');
      const openBtn = findButtonByVisibleText(container, '打开选片集…');
      assertAuditedButtonStartsWithVisible(saveFiltered);
      assertAuditedButtonStartsWithVisible(openBtn);
      expect(saveFiltered.hasAttribute('aria-label')).toBe(false);
      expect(openBtn.hasAttribute('aria-label')).toBe(false);

      rerender(<AlbumDialog {...baseProps} selectedCount={5} saveScope="selected" />);
      assertAllButtonsConformLabelInName(container);
      assertAuditedButtonStartsWithVisible(
        findButtonByVisibleText(container, '存为选片集（选中 5 张）'),
      );

      rerender(<AlbumDialog {...baseProps} filteredCount={0} />);
      assertAllButtonsConformLabelInName(container);
      const disabledSave = findButtonByVisibleText(container, '存为选片集（当前筛选 0 张）');
      expect(disabledSave).toBeDisabled();
      assertAuditedButtonStartsWithVisible(disabledSave);
    });

    it('busy states (saving / opening) match visible text and expose aria-busy', () => {
      const { container, rerender } = render(<AlbumDialog {...baseProps} saving />);
      assertAllButtonsConformLabelInName(container);
      const savingBtn = findButtonByVisibleText(container, '保存中…');
      assertAuditedButtonStartsWithVisible(savingBtn);
      expect(savingBtn).toHaveAttribute('aria-busy', 'true');

      rerender(<AlbumDialog {...baseProps} opening />);
      assertAllButtonsConformLabelInName(container);
      const openingBtn = findButtonByVisibleText(container, '打开中…');
      assertAuditedButtonStartsWithVisible(openingBtn);
      expect(openingBtn).toHaveAttribute('aria-busy', 'true');
    });
  });

  describe('LrcatDialog', () => {
    const baseProps = {
      isOpen: true,
      onClose: vi.fn(),
      report: sampleLrcatReport,
      plan: sampleLrcatPlan,
      reading: false,
      applying: false,
      cancelling: false,
      progress: null,
      failures: null,
      onPick: vi.fn(),
      onApply: vi.fn(),
      onCancel: vi.fn(),
    };

    it('idle and disabled states match visible text without redundant aria-label', () => {
      const { container, rerender } = render(<LrcatDialog {...baseProps} />);
      assertAllButtonsConformLabelInName(container);
      const importBtn = findButtonByVisibleText(container, '导入 1 张');
      assertAuditedButtonStartsWithVisible(importBtn);
      expect(importBtn.hasAttribute('aria-label')).toBe(false);

      rerender(<LrcatDialog {...baseProps} report={null} plan={null} />);
      assertAllButtonsConformLabelInName(container);
      const disabledImport = findButtonByVisibleText(container, '导入 0 张');
      expect(disabledImport).toBeDisabled();
      assertAuditedButtonStartsWithVisible(disabledImport);
    });

    it('busy state (applying) matches visible text 导入中… and sets aria-busy', () => {
      const { container } = render(<LrcatDialog {...baseProps} applying />);
      assertAllButtonsConformLabelInName(container);
      const applyingBtn = findButtonByVisibleText(container, '导入中…');
      assertAuditedButtonStartsWithVisible(applyingBtn);
      expect(applyingBtn).toHaveAttribute('aria-busy', 'true');
      expect(screen.getByRole('button', { name: '导入中…' })).toBeDisabled();
    });
  });
});
