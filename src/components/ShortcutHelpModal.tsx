import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Keyboard } from 'lucide-react';
import { Modal, ModalFooterButton } from './Modal';
import type { ShortcutPreset } from '../types';
// 键位表单一归属：帮助弹窗与底栏速查都引用 `src/utils/shortcutCatalog.ts`（issue #51）。
import {
  DEFAULT_SHORTCUT_PRESET,
  MOUSE_SHORTCUTS,
  SEARCH_SYNTAX_GROUP,
  SHORTCUT_PRESET_LABELS,
  getShortcutGroups,
} from '../utils/shortcutCatalog';

interface ShortcutHelpModalProps {
  isOpen: boolean;
  onClose: () => void;
  shortcutPreset?: ShortcutPreset;
  onShortcutPresetChange?: (preset: ShortcutPreset) => void;
}

type HelpTab = 'shortcuts' | 'syntax';

const PRESET_OPTIONS: readonly ShortcutPreset[] = ['left_hand', 'lightroom_classic'];

function isEditableElement(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

/**
 * 快捷键条目是否命中查询。
 *
 * 纯函数，便于单测：中文按 label 匹配，键位按 keys 匹配（大小写与空格不敏感）。
 */
export function matchesShortcut(query: string, item: { keys: string; label: string }): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    item.label.toLowerCase().includes(q) || item.keys.toLowerCase().includes(q)
  );
}

export const ShortcutHelpModal: React.FC<ShortcutHelpModalProps> = ({
  isOpen,
  onClose,
  shortcutPreset = DEFAULT_SHORTCUT_PRESET,
  onShortcutPresetChange,
}) => {
  // UX-18：~20 项快捷键原先只能靠扫描。记不住键位的人打开这个弹窗是为了
  // 找「打星是哪个键」，却必须逐行读 —— 加一个按 label/keys 子串过滤的输入框。
  const [query, setQuery] = useState('');
  const [activeTab, setActiveTab] = useState<HelpTab>('shortcuts');
  const contentRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const shortcutsTabRef = useRef<HTMLButtonElement | null>(null);
  const syntaxTabRef = useRef<HTMLButtonElement | null>(null);
  const tabIdPrefix = useId();
  const shortcutsTabId = `${tabIdPrefix}-tab-shortcuts`;
  const syntaxTabId = `${tabIdPrefix}-tab-syntax`;
  const shortcutsPanelId = `${tabIdPrefix}-panel-shortcuts`;
  const syntaxPanelId = `${tabIdPrefix}-panel-syntax`;

  useEffect(() => {
    setQuery('');
    if (isOpen) {
      setActiveTab('shortcuts');
    }
  }, [isOpen]);

  // Allow F1 (always) and ? (lightroom_classic outside search input) to close ShortcutHelpModal
  // when it is the active top modal dialog, without weakening useKeyboardShortcuts' dialog guard.
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
      const topDialog = dialogs[dialogs.length - 1];
      if (!topDialog || !contentRef.current || !topDialog.contains(contentRef.current)) return;

      if (e.key === 'F1') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }

      if (shortcutPreset === 'lightroom_classic' && e.key === '?') {
        if (
          document.activeElement === searchInputRef.current ||
          isEditableElement(e.target)
        ) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, onClose, shortcutPreset]);

  const groups = useMemo(() => getShortcutGroups(shortcutPreset), [shortcutPreset]);
  const filtered = useMemo(
    () =>
      groups
        .map((g) => ({ ...g, items: g.items.filter((i) => matchesShortcut(query, i)) }))
        .filter((g) => g.items.length > 0),
    [groups, query],
  );
  const mouseFiltered = useMemo(
    () => MOUSE_SHORTCUTS.filter((i) => matchesShortcut(query, i)),
    [query],
  );
  const syntaxFiltered = useMemo(
    () => SEARCH_SYNTAX_GROUP.items.filter((i) => matchesShortcut(query, i)),
    [query],
  );

  const hasQuery = query.trim().length > 0;
  const shortcutsCount = filtered.reduce((n, g) => n + g.items.length, 0) + mouseFiltered.length;
  const shortcutsAllCount = groups.reduce((n, g) => n + g.items.length, 0) + MOUSE_SHORTCUTS.length;
  const syntaxCount = syntaxFiltered.length;
  const syntaxAllCount = SEARCH_SYNTAX_GROUP.items.length;

  const activeCount = activeTab === 'shortcuts' ? shortcutsCount : syntaxCount;
  const activeAllCount = activeTab === 'shortcuts' ? shortcutsAllCount : syntaxAllCount;

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    event.preventDefault();
    const nextTab: HelpTab =
      event.key === 'Home'
        ? 'shortcuts'
        : event.key === 'End'
          ? 'syntax'
          : activeTab === 'shortcuts'
            ? 'syntax'
            : 'shortcuts';
    setActiveTab(nextTab);
    (nextTab === 'shortcuts' ? shortcutsTabRef.current : syntaxTabRef.current)?.focus();
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="键盘与鼠标操作"
      maxWidth="max-w-2xl"
      icon={<Keyboard className="w-4 h-4 text-white/70" aria-hidden="true" />}
      footer={
        <ModalFooterButton variant="primary" onClick={onClose}>
          知道了
        </ModalFooterButton>
      }
    >
      <div ref={contentRef}>
        <div className="mb-3">
          <input
            ref={searchInputRef}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索快捷键或筛选语法，例如「星级」「rating>=3」「撤销」"
            aria-label="搜索快捷键"
            className="focus-ring w-full px-3 py-2 rounded-md bg-background-base border border-border-default text-white text-xs outline-none placeholder:text-white/40"
          />
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <p className="text-[10px] leading-[1.5] text-white/50" role="status" aria-live="polite">
              {hasQuery ? `匹配 ${activeCount} 项` : `共 ${activeAllCount} 项`}
            </p>
            <div
              role="group"
              aria-label="快捷键方案"
              data-shortcut-preset={shortcutPreset}
              className="inline-flex items-center rounded-md border border-border-default bg-background-base p-0.5"
            >
              {PRESET_OPTIONS.map((preset) => {
                const selected = shortcutPreset === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => onShortcutPresetChange?.(preset)}
                    className={`focus-ring tap-target px-2 py-0.5 rounded text-[10px] transition-colors ${
                      selected
                        ? 'bg-white/15 text-white font-medium'
                        : 'text-white/60 hover:text-white/90 hover:bg-white/5'
                    }`}
                  >
                    {SHORTCUT_PRESET_LABELS[preset]}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Accessible two-tab switcher: Keyboard/Mouse Shortcuts vs Search Syntax */}
        <div
          role="tablist"
          aria-label="帮助分类"
          onKeyDown={handleTabKeyDown}
          className="mb-4 flex items-center gap-1 border-b border-border-subtle"
        >
          <button
            ref={shortcutsTabRef}
            id={shortcutsTabId}
            type="button"
            role="tab"
            aria-selected={activeTab === 'shortcuts'}
            aria-controls={shortcutsPanelId}
            tabIndex={activeTab === 'shortcuts' ? 0 : -1}
            onClick={() => setActiveTab('shortcuts')}
            className={`focus-ring tap-target -mb-px px-3 py-1.5 text-xs font-medium border-b-2 transition-colors flex items-center gap-1.5 ${
              activeTab === 'shortcuts'
                ? 'border-white text-white'
                : 'border-transparent text-white/60 hover:text-white/90'
            }`}
          >
            <span>快捷键</span>
            {hasQuery && (
              <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-white/10 text-white/80">
                {shortcutsCount}
              </span>
            )}
          </button>
          <button
            ref={syntaxTabRef}
            id={syntaxTabId}
            type="button"
            role="tab"
            aria-selected={activeTab === 'syntax'}
            aria-controls={syntaxPanelId}
            tabIndex={activeTab === 'syntax' ? 0 : -1}
            onClick={() => setActiveTab('syntax')}
            className={`focus-ring tap-target -mb-px px-3 py-1.5 text-xs font-medium border-b-2 transition-colors flex items-center gap-1.5 ${
              activeTab === 'syntax'
                ? 'border-white text-white'
                : 'border-transparent text-white/60 hover:text-white/90'
            }`}
          >
            <span>筛选语法</span>
            {hasQuery && (
              <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-white/10 text-white/80">
                {syntaxCount}
              </span>
            )}
          </button>
        </div>

        {activeTab === 'shortcuts' ? (
          <div
            id={shortcutsPanelId}
            role="tabpanel"
            aria-labelledby={shortcutsTabId}
          >
            {shortcutsCount === 0 ? (
              <p className="text-center text-xs text-white/60 py-8">
                没有匹配「{query.trim()}」的快捷键，换个词试试
                {hasQuery && syntaxCount > 0 ? `（筛选语法标签页有 ${syntaxCount} 项匹配）` : '。'}
              </p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
                {filtered.map((group) => (
                  <section key={group.title} className={group.wide ? 'sm:col-span-2' : undefined}>
                    <h3 className="text-[11px] font-semibold text-white/60 uppercase tracking-wide mb-2">
                      {group.title}
                    </h3>
                    <dl className="flex flex-col gap-1.5">
                      {group.items.map((item) => (
                        <div
                          key={item.id}
                          className="flex items-baseline justify-between gap-3"
                        >
                          <dt className="shrink-0">
                            <kbd className="bg-white/10 border border-white/15 px-1.5 py-0.5 rounded text-[10px] font-mono text-white/90 whitespace-nowrap">
                              {item.keys}
                            </kbd>
                          </dt>
                          <dd className="text-[11px] leading-snug text-white/80 text-right">
                            {item.label}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </section>
                ))}

                {mouseFiltered.length > 0 && (
                  <section className="sm:col-span-2">
                    <h3 className="text-[11px] font-semibold text-white/60 uppercase tracking-wide mb-2">
                      鼠标
                    </h3>
                    <dl className="flex flex-col gap-1.5 sm:grid sm:grid-cols-3 sm:gap-3">
                      {mouseFiltered.map((item) => (
                        <div key={item.keys} className="flex items-center gap-2">
                          <dt className="shrink-0">
                            <kbd className="bg-white/10 border border-white/15 px-1.5 py-0.5 rounded text-[10px] font-mono text-white/90 whitespace-nowrap">
                              {item.keys}
                            </kbd>
                          </dt>
                          <dd className="text-[11px] text-white/80">{item.label}</dd>
                        </div>
                      ))}
                    </dl>
                  </section>
                )}
              </div>
            )}
          </div>
        ) : (
          <div
            id={syntaxPanelId}
            role="tabpanel"
            aria-labelledby={syntaxTabId}
          >
            {syntaxCount === 0 ? (
              <p className="text-center text-xs text-white/60 py-8">
                没有匹配「{query.trim()}」的筛选语法，换个词试试
                {hasQuery && shortcutsCount > 0 ? `（快捷键标签页有 ${shortcutsCount} 项匹配）` : '。'}
              </p>
            ) : (
              <section>
                <h3 className="text-[11px] font-semibold text-white/60 uppercase tracking-wide mb-2">
                  {SEARCH_SYNTAX_GROUP.title}
                </h3>
                <dl className="flex flex-col gap-1.5">
                  {syntaxFiltered.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-baseline justify-between gap-3"
                    >
                      <dt className="shrink-0">
                        <kbd className="bg-white/10 border border-white/15 px-1.5 py-0.5 rounded text-[10px] font-mono text-white/90 whitespace-nowrap">
                          {item.keys}
                        </kbd>
                      </dt>
                      <dd className="text-[11px] leading-snug text-white/80 text-right">
                        {item.label}
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
};
