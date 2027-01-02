import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Pencil,
  Pin,
  RotateCcw,
  Sliders,
  Star,
  X,
} from 'lucide-react';
import type { ColorLabel, ExternalEditorProfile, PhotoGroupInfo } from '../types';
import { useShortcutPreset } from '../contexts/ShortcutPresetContext';
import { findShortcut } from '../utils/shortcutCatalog';
import { COLOR_LABELS, LABEL_DOT_CLASS, LABEL_NAMES, getLabelShortcut } from '../utils/labels';
import {
  getConfiguredExternalEditors,
  getDefaultExternalEditor,
} from '../utils/externalEditors';
import { getMenuItems, handleMenuNavigationKey } from '../utils/menuKeyboard';

export interface PhotoContextMenuProps {
  /** 是否打开菜单。 */
  isOpen: boolean;
  /** 指针视口坐标 X（clientX）。 */
  x: number;
  /** 指针视口坐标 Y（clientY）。 */
  y: number;
  /** 目标照片分组列表（1 张为单选，>1 张为批量操作）。 */
  targetGroups: PhotoGroupInfo[];
  /** 主目标照片（通常为右键点击的那张）。 */
  primaryGroup: PhotoGroupInfo | null;
  /** 当前对比基准 ID，用于显示「设为/取消对比基准」。 */
  pinnedId?: string | null;
  /** 已配置的外部编辑器列表。 */
  externalEditors?: ExternalEditorProfile[];
  /** 关闭菜单。 */
  onClose: () => void;
  /** 星级打分（0..5）。 */
  onRate: (rating: number) => void;
  /** 旗标设置。 */
  onFlag: (flag: 'pick' | 'reject' | 'none') => void;
  /** 清除星级与旗标。 */
  onClear: () => void;
  /** 色标设置（点击已选色标由宿主切换取消）。 */
  onLabel: (label: ColorLabel) => void;
  /** 设为/取消对比基准（批量时省略或按主图执行）。 */
  onTogglePin?: () => void;
  /** 打开镜头元数据编辑弹窗。 */
  onEditMetadata?: () => void;
  /** 使用默认外部编辑器打开。 */
  onOpenExternal: () => void;
  /** 使用指定外部编辑器打开。 */
  onOpenWithEditor?: (editor: ExternalEditorProfile) => void;
  /** 在系统文件管理器中显示。 */
  onRevealInFileManager?: () => void;
  /** 复制文件路径。 */
  onCopyFilePaths?: () => void;
  /** 打开原地批量重命名弹窗。 */
  onBatchRename?: () => void;
  /** 打开批量导出弹窗。 */
  onExport?: () => void;
}

const VIEWPORT_MARGIN = 8;

export const PhotoContextMenu: React.FC<PhotoContextMenuProps> = ({
  isOpen,
  x,
  y,
  targetGroups,
  primaryGroup,
  pinnedId,
  externalEditors,
  onClose,
  onRate,
  onFlag,
  onClear,
  onLabel,
  onTogglePin,
  onEditMetadata,
  onOpenExternal,
  onOpenWithEditor,
  onRevealInFileManager,
  onCopyFilePaths,
  onBatchRename,
  onExport,
}) => {
  const preset = useShortcutPreset();
  const menuRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const openWithTriggerRef = useRef<HTMLButtonElement | null>(null);
  const openWithSubmenuRef = useRef<HTMLDivElement | null>(null);
  const focusSubmenuOnOpenRef = useRef(false);
  const openWithSubmenuId = useId();
  const [position, setPosition] = useState<{ left: number; top: number }>({ left: x, top: y });
  const [openWithExpanded, setOpenWithExpanded] = useState(false);
  const openWithExpandedRef = useRef(false);
  openWithExpandedRef.current = openWithExpanded;

  const targetCount = targetGroups.length;
  const isBatch = targetCount > 1;
  const effectivePrimary = primaryGroup ?? targetGroups[0] ?? null;
  const currentRating = !isBatch && effectivePrimary ? effectivePrimary.rating : 0;
  const currentFlag = !isBatch && effectivePrimary ? effectivePrimary.flag : 'none';
  const currentLabel = !isBatch && effectivePrimary ? effectivePrimary.label : '';
  const isPinned = Boolean(effectivePrimary && pinnedId && pinnedId === effectivePrimary.id);

  const configuredEditors = getConfiguredExternalEditors(externalEditors);
  const defaultEditor = getDefaultExternalEditor(externalEditors);

  const ratingKeys = findShortcut('rating', preset)?.keys ?? '1 ~ 5';
  const pickKeys = findShortcut('pick', preset)?.keys ?? 'F';
  const rejectKeys = findShortcut('reject', preset)?.keys ?? 'X';
  const clearKeys = findShortcut('clear', preset)?.keys ?? 'R';
  const labelKeys = findShortcut('label-left', preset)?.keys ?? 'Shift + 1 ~ 5';
  const pinKeys = findShortcut('base-current', preset)?.keys ?? '空格';
  const metaKeys = findShortcut('lens-meta', preset)?.keys ?? 'G';
  const openKeys = findShortcut('open-external', preset)?.keys ?? 'W';
  const revealKeys = findShortcut('reveal-in-finder', preset)?.keys ?? 'Ctrl/⌘ + R';
  const renameKeys = findShortcut('batch-rename', preset)?.keys ?? 'F2 / Ctrl/⌘ + M';
  const exportKeys = findShortcut('batch-export', preset)?.keys ?? 'Ctrl/⌘ + E';

  // Reset submenu state whenever menu opens or target changes.
  useEffect(() => {
    if (isOpen) {
      setOpenWithExpanded(false);
      focusSubmenuOnOpenRef.current = false;
    }
  }, [isOpen, x, y]);

  // Capture trigger focus on open and focus the first enabled menuitem immediately.
  useEffect(() => {
    if (!isOpen) return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    const firstItem = getMenuItems(menuRef.current)[0];
    if (firstItem) {
      firstItem.focus({ preventScroll: true });
    } else {
      menuRef.current?.focus({ preventScroll: true });
    }
  }, [isOpen]);

  // Move focus into the Open With submenu when expanded via ArrowRight.
  useEffect(() => {
    if (!openWithExpanded || !focusSubmenuOnOpenRef.current) return;
    focusSubmenuOnOpenRef.current = false;
    getMenuItems(openWithSubmenuRef.current)[0]?.focus({ preventScroll: true });
  }, [openWithExpanded]);

  // Clamp coordinates to viewport boundaries after layout.
  useLayoutEffect(() => {
    if (!isOpen) return;
    const el = menuRef.current;
    if (!el) {
      setPosition({ left: x, top: y });
      return;
    }
    const rect = el.getBoundingClientRect();
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - rect.width - VIEWPORT_MARGIN);
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.height - VIEWPORT_MARGIN);
    setPosition({
      left: Math.min(Math.max(VIEWPORT_MARGIN, x), maxLeft),
      top: Math.min(Math.max(VIEWPORT_MARGIN, y), maxTop),
    });
  }, [isOpen, x, y, openWithExpanded, targetCount]);

  // Global dismissal: outside pointerdown, Escape, scroll, resize.
  useEffect(() => {
    if (!isOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        onClose();
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (
          openWithExpandedRef.current &&
          openWithSubmenuRef.current?.contains(document.activeElement)
        ) {
          setOpenWithExpanded(false);
          openWithTriggerRef.current?.focus();
          return;
        }
        onClose();
        previousFocusRef.current?.focus?.();
      }
    };

    const handleScrollOrResize = () => {
      onClose();
    };

    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('scroll', handleScrollOrResize, true);
    window.addEventListener('resize', handleScrollOrResize);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('scroll', handleScrollOrResize, true);
      window.removeEventListener('resize', handleScrollOrResize);
    };
  }, [isOpen, onClose]);

  if (!isOpen || !effectivePrimary) return null;

  const runAndClose = (action: () => void, options?: { restoreFocus?: boolean }) => {
    action();
    onClose();
    if (options?.restoreFocus !== false) {
      previousFocusRef.current?.focus?.();
    }
  };

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      previousFocusRef.current?.focus?.();
      return;
    }

    if (event.key === 'ArrowRight') {
      if (
        document.activeElement === openWithTriggerRef.current &&
        configuredEditors.length > 1 &&
        onOpenWithEditor
      ) {
        event.preventDefault();
        if (openWithExpanded) {
          getMenuItems(openWithSubmenuRef.current)[0]?.focus({ preventScroll: true });
        } else {
          focusSubmenuOnOpenRef.current = true;
          setOpenWithExpanded(true);
        }
      }
      return;
    }

    if (event.key === 'ArrowLeft') {
      if (
        openWithExpanded &&
        (document.activeElement === openWithTriggerRef.current ||
          openWithSubmenuRef.current?.contains(document.activeElement))
      ) {
        event.preventDefault();
        setOpenWithExpanded(false);
        openWithTriggerRef.current?.focus();
      }
      return;
    }

    handleMenuNavigationKey(event, menuRef.current);
  };

  const openPrimaryLabel = defaultEditor
    ? `在 ${defaultEditor.name} 中打开`
    : '在外部程序中打开';

  const menuNode = (
    <div
      ref={menuRef}
      role="menu"
      aria-label={isBatch ? `批量照片操作菜单（已选 ${targetCount} 张）` : '照片操作菜单'}
      tabIndex={-1}
      onKeyDown={handleMenuKeyDown}
      onContextMenu={(e) => e.preventDefault()}
      style={{ left: `${position.left}px`, top: `${position.top}px` }}
      className="fixed z-[120] min-w-[244px] rounded-lg border border-border-default bg-background-panel py-1.5 shadow-2xl text-xs text-white/90 select-none outline-none"
      data-testid="photo-context-menu"
    >
      {/* Batch header */}
      {isBatch && (
        <div
          data-testid="photo-context-menu-batch-header"
          className="px-3 py-1.5 mb-1 border-b border-border-subtle flex items-center justify-between text-[11px] font-medium text-white/75"
        >
          <span>已选 {targetCount} 张</span>
          <span className="text-[10px] text-white/45">批量操作</span>
        </div>
      )}

      {/* Rating row (inline 1-5 stars) */}
      <div
        className="px-3 py-1.5 flex items-center justify-between gap-2"
        role="group"
        aria-label="星级打分"
      >
        <div className="flex items-center gap-0.5">
          {[1, 2, 3, 4, 5].map((star) => {
            const active = star <= currentRating;
            return (
              <button
                key={star}
                type="button"
                role="menuitemradio"
                aria-checked={!isBatch && star === currentRating}
                onClick={() =>
                  runAndClose(() => onRate(!isBatch && star === currentRating ? 0 : star))
                }
                aria-label={`评 ${star} 星`}
                title={`${star} 星`}
                className="focus-ring tap-target flex items-center justify-center p-1 rounded hover:bg-white/10 transition-colors"
              >
                <Star
                  className={`w-3.5 h-3.5 ${
                    active ? 'fill-amber-400 text-amber-400' : 'text-white/45 hover:text-amber-300'
                  }`}
                  aria-hidden="true"
                />
              </button>
            );
          })}
        </div>
        <span className="font-mono text-[10px] text-white/45 shrink-0">{ratingKeys}</span>
      </div>

      <div role="separator" className="my-1 border-t border-border-subtle" />

      {/* Flag actions */}
      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={!isBatch && currentFlag === 'pick'}
        onClick={() =>
          runAndClose(() => onFlag(!isBatch && currentFlag === 'pick' ? 'none' : 'pick'))
        }
        className={`focus-ring w-full px-3 py-1.5 text-left flex items-center justify-between gap-3 hover:bg-white/10 transition-colors ${
          currentFlag === 'pick' ? 'text-emerald-300' : ''
        }`}
      >
        <span className="flex items-center gap-2">
          <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" aria-hidden="true" />
          <span>标记保留 (Pick)</span>
        </span>
        <span className="font-mono text-[10px] text-white/45 shrink-0">{pickKeys}</span>
      </button>

      <button
        type="button"
        role="menuitemcheckbox"
        aria-checked={!isBatch && currentFlag === 'reject'}
        onClick={() =>
          runAndClose(() => onFlag(!isBatch && currentFlag === 'reject' ? 'none' : 'reject'))
        }
        className={`focus-ring w-full px-3 py-1.5 text-left flex items-center justify-between gap-3 hover:bg-white/10 transition-colors ${
          currentFlag === 'reject' ? 'text-rose-300' : ''
        }`}
      >
        <span className="flex items-center gap-2">
          <X className="w-3.5 h-3.5 text-rose-400 shrink-0" aria-hidden="true" />
          <span>标记淘汰 (Reject)</span>
        </span>
        <span className="font-mono text-[10px] text-white/45 shrink-0">{rejectKeys}</span>
      </button>

      <button
        type="button"
        role="menuitem"
        onClick={() => runAndClose(onClear)}
        className="focus-ring w-full px-3 py-1.5 text-left flex items-center justify-between gap-3 hover:bg-white/10 transition-colors"
      >
        <span className="flex items-center gap-2">
          <RotateCcw className="w-3.5 h-3.5 text-white/60 shrink-0" aria-hidden="true" />
          <span>清除评级与旗标</span>
        </span>
        <span className="font-mono text-[10px] text-white/45 shrink-0">{clearKeys}</span>
      </button>

      <div role="separator" className="my-1 border-t border-border-subtle" />

      {/* Color label row */}
      <div
        className="px-3 py-1.5 flex items-center justify-between gap-2"
        role="group"
        aria-label="色标"
      >
        <div className="flex items-center gap-2">
          <span className="text-white/70">色标</span>
          <div className="flex items-center gap-1">
            {COLOR_LABELS.map((color) => {
              const active = !isBatch && currentLabel === color;
              const shortcut = getLabelShortcut(color, preset);
              return (
                <button
                  key={color}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  onClick={() => runAndClose(() => onLabel(color))}
                  aria-label={`色标：${LABEL_NAMES[color]}`}
                  title={`${LABEL_NAMES[color]}（${shortcut}）`}
                  className={`focus-ring tap-target rounded-full flex items-center justify-center transition-transform hover:scale-110 ${
                    active ? 'ring-2 ring-white ring-offset-1 ring-offset-background-panel' : ''
                  }`}
                >
                  <span className={`w-2.5 h-2.5 rounded-full ${LABEL_DOT_CLASS[color]}`} />
                </button>
              );
            })}
          </div>
        </div>
        <span className="font-mono text-[10px] text-white/45 shrink-0">{labelKeys}</span>
      </div>

      {/* Compare & Metadata */}
      {(onTogglePin || onEditMetadata) && (
        <>
          <div role="separator" className="my-1 border-t border-border-subtle" />
          {onTogglePin && !isBatch && (
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={isPinned}
              onClick={() => runAndClose(onTogglePin)}
              className={`focus-ring w-full px-3 py-1.5 text-left flex items-center justify-between gap-3 hover:bg-white/10 transition-colors ${
                isPinned ? 'text-amber-300' : ''
              }`}
            >
              <span className="flex items-center gap-2">
                <Pin className="w-3.5 h-3.5 text-white/60 shrink-0" aria-hidden="true" />
                <span>{isPinned ? '取消对比基准' : '设为对比基准'}</span>
              </span>
              <span className="font-mono text-[10px] text-white/45 shrink-0">{pinKeys}</span>
            </button>
          )}
          {onEditMetadata && (
            <button
              type="button"
              role="menuitem"
              onClick={() => runAndClose(onEditMetadata, { restoreFocus: false })}
              className="focus-ring w-full px-3 py-1.5 text-left flex items-center justify-between gap-3 hover:bg-white/10 transition-colors"
            >
              <span className="flex items-center gap-2">
                <Sliders className="w-3.5 h-3.5 text-white/60 shrink-0" aria-hidden="true" />
                <span>编辑镜头元数据</span>
              </span>
              <span className="font-mono text-[10px] text-white/45 shrink-0">{metaKeys}</span>
            </button>
          )}
        </>
      )}

      <div role="separator" className="my-1 border-t border-border-subtle" />

      {/* External Editor / Open With / OS Reveal / Copy Path */}
      <button
        type="button"
        role="menuitem"
        onClick={() => runAndClose(onOpenExternal)}
        className="focus-ring w-full px-3 py-1.5 text-left flex items-center justify-between gap-3 hover:bg-white/10 transition-colors"
      >
        <span className="flex items-center gap-2 min-w-0 truncate">
          <ExternalLink className="w-3.5 h-3.5 text-white/60 shrink-0" aria-hidden="true" />
          <span className="truncate">
            {openPrimaryLabel}
            {isBatch ? ` (${targetCount} 张)` : ''}
          </span>
        </span>
        <span className="font-mono text-[10px] text-white/45 shrink-0">{openKeys}</span>
      </button>

      {configuredEditors.length > 1 && onOpenWithEditor && (
        <div className="flex flex-col">
          <button
            ref={openWithTriggerRef}
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={openWithExpanded}
            aria-controls={openWithSubmenuId}
            onClick={() => setOpenWithExpanded((prev) => !prev)}
            className="focus-ring w-full px-3 py-1.5 text-left flex items-center justify-between gap-3 hover:bg-white/10 transition-colors text-white/80"
          >
            <span className="flex items-center gap-2">
              <ExternalLink className="w-3.5 h-3.5 text-white/45 shrink-0" aria-hidden="true" />
              <span>打开方式</span>
            </span>
            <ChevronRight
              className={`w-3.5 h-3.5 text-white/45 transition-transform ${
                openWithExpanded ? 'rotate-90' : ''
              }`}
              aria-hidden="true"
            />
          </button>
          {openWithExpanded && (
            <div
              ref={openWithSubmenuRef}
              id={openWithSubmenuId}
              role="menu"
              aria-label="打开方式"
              className="pl-5 pr-2 py-0.5 flex flex-col gap-0.5 bg-background-base/80"
            >
              {configuredEditors.map((editor) => (
                <button
                  key={editor.id}
                  type="button"
                  role="menuitem"
                  onClick={() => runAndClose(() => onOpenWithEditor(editor))}
                  className="focus-ring w-full px-2.5 py-1 rounded text-left flex items-center justify-between gap-2 hover:bg-white/10 transition-colors text-white/85"
                >
                  <span className="truncate">{editor.name}</span>
                  {editor.isDefault && (
                    <span className="px-1 py-0.5 rounded bg-white/10 text-[9px] text-white/65 shrink-0">
                      默认
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {onRevealInFileManager && (
        <button
          type="button"
          role="menuitem"
          onClick={() => runAndClose(onRevealInFileManager)}
          className="focus-ring w-full px-3 py-1.5 text-left flex items-center justify-between gap-3 hover:bg-white/10 transition-colors"
        >
          <span className="flex items-center gap-2">
            <FolderOpen className="w-3.5 h-3.5 text-white/60 shrink-0" aria-hidden="true" />
            <span>在文件管理器中显示</span>
          </span>
          <span className="font-mono text-[10px] text-white/45 shrink-0">{revealKeys}</span>
        </button>
      )}

      {onCopyFilePaths && (
        <button
          type="button"
          role="menuitem"
          onClick={() => runAndClose(onCopyFilePaths)}
          className="focus-ring w-full px-3 py-1.5 text-left flex items-center justify-between gap-3 hover:bg-white/10 transition-colors"
        >
          <span className="flex items-center gap-2">
            <Copy className="w-3.5 h-3.5 text-white/60 shrink-0" aria-hidden="true" />
            <span>{isBatch ? `复制 ${targetCount} 个文件路径` : '复制文件路径'}</span>
          </span>
        </button>
      )}

      {(onBatchRename || onExport) && (
        <>
          <div role="separator" className="my-1 border-t border-border-subtle" />
          {onBatchRename && (
            <button
              type="button"
              role="menuitem"
              onClick={() => runAndClose(onBatchRename, { restoreFocus: false })}
              className="focus-ring w-full px-3 py-1.5 text-left flex items-center justify-between gap-3 hover:bg-white/10 transition-colors"
            >
              <span className="flex items-center gap-2">
                <Pencil className="w-3.5 h-3.5 text-white/60 shrink-0" aria-hidden="true" />
                <span>{isBatch ? `批量重命名 ${targetCount} 张…` : '重命名 / 批量重命名…'}</span>
              </span>
              <span className="font-mono text-[10px] text-white/45 shrink-0">{renameKeys}</span>
            </button>
          )}
          {onExport && (
            <button
              type="button"
              role="menuitem"
              onClick={() => runAndClose(onExport, { restoreFocus: false })}
              className="focus-ring w-full px-3 py-1.5 text-left flex items-center justify-between gap-3 hover:bg-white/10 transition-colors"
            >
              <span className="flex items-center gap-2">
                <Download className="w-3.5 h-3.5 text-white/60 shrink-0" aria-hidden="true" />
                <span>{isBatch ? `导出已选 ${targetCount} 张…` : '批量导出…'}</span>
              </span>
              <span className="font-mono text-[10px] text-white/45 shrink-0">{exportKeys}</span>
            </button>
          )}
        </>
      )}
    </div>
  );

  return createPortal(menuNode, document.body);
};
