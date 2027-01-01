import React from 'react';
import { ArrowRight, Camera, Folder, FolderOpen } from 'lucide-react';
import type { ViewportEmptyState } from './PreviewViewport';
import { isSameDir } from '../utils/pathNormalize';

interface ViewportEmptyStateProps {
  /** Copy + optional action, decided by the shell (shared with all three viewports). */
  emptyState: ViewportEmptyState;
  /**
   * `full` = single/ before-after viewport (full width, icon + title + description + optional CTA).
   * `pane` = one half of the split compare viewport (short copy, no CTA — the pane has no
   * "open the grid" handle).
   */
  variant?: 'full' | 'pane';
}

/**
 * The one empty state all three viewports render, so "nothing selected" reads identically
 * everywhere (M-03). The type itself lives in PreviewViewport and is reused verbatim.
 */
export const ViewportEmptyStateView: React.FC<ViewportEmptyStateProps> = ({
  emptyState,
  variant = 'full',
}) => {
  if (variant === 'pane') {
    // Half width: short description + optional retry/recovery CTA when provided.
    return (
      <div className="flex-1 flex flex-col items-center justify-center bg-background-surface-hover text-white/60 p-4 text-center">
        <div className="w-10 h-10 rounded-xl bg-background-surface-hover border border-border-default flex items-center justify-center mb-3">
          <Camera className="w-5 h-5 text-white stroke-[1.5]" aria-hidden="true" />
        </div>
        <h3 className="text-sm font-medium text-white mb-1">{emptyState.title}</h3>
        <p className="text-[11px] text-white/60 leading-snug">{emptyState.description}</p>
        {(emptyState.onAction || emptyState.onSecondaryAction) && (
          <div className="mt-3 flex items-center justify-center gap-2 flex-wrap">
            {emptyState.onAction && (
              <button
                type="button"
                onClick={emptyState.onAction}
                className="focus-ring px-3 py-1.5 bg-white hover:bg-white/90 text-black active:scale-[0.96] rounded-md text-[11px] font-semibold transition-transform"
                aria-label={emptyState.actionLabel ?? '重试'}
              >
                {emptyState.actionLabel ?? '重试'}
              </button>
            )}
            {emptyState.onSecondaryAction && (
              <button
                type="button"
                onClick={emptyState.onSecondaryAction}
                className="focus-ring px-3 py-1.5 bg-background-base hover:bg-white/10 text-white border border-border-default active:scale-[0.96] rounded-md text-[11px] font-medium transition-transform"
                aria-label={emptyState.secondaryActionLabel ?? '重置筛选'}
              >
                {emptyState.secondaryActionLabel ?? '重置筛选'}
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  const recentFolders = emptyState.recentFolders ?? [];
  const showRecent = recentFolders.length > 0 && !!emptyState.onSelectRecentFolder;

  const content = (
    <>
      <div className="w-12 h-12 rounded-xl bg-background-panel border border-border-default flex items-center justify-center mb-4">
        <Camera className="w-6 h-6 text-white/80 stroke-[1.5]" aria-hidden="true" />
      </div>
      <h3 className="text-base font-semibold text-white mb-1.5">{emptyState.title}</h3>
      <p className="text-xs text-white/60 max-w-sm mb-5 leading-relaxed">
        {emptyState.description}
      </p>
      {(emptyState.onAction || emptyState.onSecondaryAction) && (
        <div className="flex items-center justify-center gap-2 flex-wrap">
          {emptyState.onAction && (
            <button
              type="button"
              onClick={emptyState.onAction}
              className="focus-ring flex items-center gap-1.5 px-4 py-2 bg-white hover:bg-white/90 text-black active:scale-[0.96] rounded-lg text-xs font-semibold transition-transform"
              aria-label={emptyState.actionLabel}
            >
              {emptyState.dropHint && <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />}
              <span>{emptyState.actionLabel ?? '继续'}</span>
            </button>
          )}
          {emptyState.onSecondaryAction && (
            <button
              type="button"
              onClick={emptyState.onSecondaryAction}
              className="focus-ring flex items-center gap-1.5 px-4 py-2 bg-background-surface-hover hover:bg-white/10 text-white border border-border-default active:scale-[0.96] rounded-lg text-xs font-medium transition-transform"
              aria-label={emptyState.secondaryActionLabel}
            >
              <span>{emptyState.secondaryActionLabel ?? '重置筛选'}</span>
            </button>
          )}
        </div>
      )}
      {showRecent && (
        <>
          <div className="w-full h-px bg-white/10 my-6" />
          <div className="w-full text-left" data-testid="empty-state-recent-folders">
            <div className="text-[11px] text-white/50 mb-2 px-1">最近打开</div>
            <div className="flex flex-col gap-1">
              {recentFolders.slice(0, 5).map((entry) => {
                const hasSeparateRaw =
                  Boolean(entry.rawFolder) && !isSameDir(entry.jpgFolder, entry.rawFolder);
                return (
                  <button
                    key={`${entry.jpgFolder}|${entry.rawFolder}`}
                    type="button"
                    onClick={() => emptyState.onSelectRecentFolder?.(entry)}
                    title={
                      hasSeparateRaw
                        ? `JPG: ${entry.jpgFolder}\nRAW: ${entry.rawFolder}`
                        : entry.jpgFolder
                    }
                    className="focus-ring w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg hover:bg-background-surface-hover text-left transition-colors group"
                  >
                    <div className="flex items-start gap-2.5 min-w-0 flex-1">
                      <Folder
                        className="w-4 h-4 text-white/50 group-hover:text-white mt-0.5 shrink-0 transition-colors"
                        aria-hidden="true"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="text-xs text-white/85 group-hover:text-white font-medium truncate">
                          {entry.label}
                        </div>
                        <div className="text-[11px] font-mono text-white/50 truncate">
                          {entry.jpgFolder}
                        </div>
                        {hasSeparateRaw && (
                          <div className="text-[10px] font-mono text-white/40 truncate">
                            RAW: {entry.rawFolder}
                          </div>
                        )}
                      </div>
                    </div>
                    <ArrowRight
                      className="w-3.5 h-3.5 text-white/40 group-hover:text-white shrink-0 transition-colors"
                      aria-hidden="true"
                    />
                  </button>
                );
              })}
            </div>
          </div>
        </>
      )}
    </>
  );

  return (
    <div className="flex-1 flex flex-col items-center justify-center bg-background-base text-white/60 p-6 text-center">
      {emptyState.dropHint ? (
        <div
          data-testid="viewport-drop-hint-card"
          className="w-full max-w-[460px] border border-dashed border-border-default rounded-xl bg-background-surface px-8 py-10 flex flex-col items-center text-center"
        >
          {content}
        </div>
      ) : (
        content
      )}
    </div>
  );
};
