import React, { useState } from 'react';
import { Flag, Minimize2, Moon, Star, Sun, X } from 'lucide-react';
import type { PhotoGroupInfo } from '../types';

export type LightsOutMode = 'normal' | 'dim' | 'black';

const LIGHTS_OUT_LABELS: Record<LightsOutMode, string> = {
  normal: '关灯模式 (L)',
  dim: '柔和暗场 (L)',
  black: '纯黑暗房 (L)',
};

export interface FullscreenLoupeOverlayProps {
  currentGroup?: PhotoGroupInfo;
  currentIndex: number;
  totalCount: number;
  lightsOutMode: LightsOutMode;
  topRevealed: boolean;
  bottomRevealed: boolean;
  onCycleLightsOut: () => void;
  onExitFullscreen: () => void;
  onRate: (rating: number) => void;
  onFlag: (flag: 'pick' | 'reject' | 'none') => void;
}

/**
 * Fullscreen loupe hover-reveal floating controls.
 *
 * Adapted from the approved Stitch design (node af8baee11d7c40d5a06b0b5dfcd9d464):
 * - Top-right translucent pill: Lights Out cycle (L) + Exit Fullscreen (Esc).
 * - Bottom centered translucent pill: filename, EXIF summary, 5-star rating,
 *   Pick/Reject toggles, and tabular index counter.
 * Both bars stay hidden until the pointer moves near the top/bottom edge,
 * hovers the pill, or focuses a control inside it.
 */
export const FullscreenLoupeOverlay: React.FC<FullscreenLoupeOverlayProps> = ({
  currentGroup,
  currentIndex,
  totalCount,
  lightsOutMode,
  topRevealed,
  bottomRevealed,
  onCycleLightsOut,
  onExitFullscreen,
  onRate,
  onFlag,
}) => {
  const [topHovered, setTopHovered] = useState(false);
  const [bottomHovered, setBottomHovered] = useState(false);

  const showTop = topRevealed || topHovered;
  const showBottom = bottomRevealed || bottomHovered;

  const exif = currentGroup?.exif;
  const exifParts = exif
    ? [
        exif.focalLength,
        exif.aperture,
        exif.shutterSpeed,
        exif.iso ? `ISO ${exif.iso}` : null,
      ].filter(Boolean)
    : [];

  const counterText = totalCount > 0 ? `${currentIndex + 1} / ${totalCount}` : '0 / 0';
  const fileLabel = currentGroup
    ? currentGroup.raw?.name ?? currentGroup.jpg?.name ?? currentGroup.baseName
    : '未加载照片';

  return (
    <>
      {/* Top-Right Floating Control Pill */}
      <div
        data-testid="fullscreen-top-bar"
        data-revealed={showTop ? 'true' : 'false'}
        onMouseEnter={() => setTopHovered(true)}
        onMouseLeave={() => setTopHovered(false)}
        className={`fixed top-4 right-4 z-30 transition-opacity duration-200 focus-within:opacity-100 focus-within:pointer-events-auto ${
          showTop ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
        }`}
      >
        <div className="flex items-center gap-1 px-2 py-1 rounded-full bg-background-base/80 backdrop-blur-md border border-border-default shadow-lg text-xs">
          <button
            type="button"
            onClick={onCycleLightsOut}
            className={`focus-ring flex items-center gap-1.5 px-2.5 py-1 rounded-full active:scale-[0.96] press font-medium whitespace-nowrap ${
              lightsOutMode !== 'normal'
                ? 'bg-white/15 text-white'
                : 'text-white/80 hover:bg-white/10 hover:text-white'
            }`}
            title="切换关灯模式：正常 / 柔和暗场 / 纯黑暗房 (L)"
            aria-label={`关灯模式：${LIGHTS_OUT_LABELS[lightsOutMode]}`}
            aria-pressed={lightsOutMode !== 'normal'}
          >
            {lightsOutMode === 'black' ? (
              <Moon className="w-3.5 h-3.5 text-amber-300" aria-hidden="true" />
            ) : (
              <Sun className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{LIGHTS_OUT_LABELS[lightsOutMode]}</span>
          </button>

          <span className="w-px h-3.5 bg-white/15" aria-hidden="true" />

          <button
            type="button"
            onClick={onExitFullscreen}
            className="focus-ring flex items-center gap-1.5 px-2.5 py-1 rounded-full text-white/80 hover:bg-white/10 hover:text-white active:scale-[0.96] press font-medium whitespace-nowrap"
            title="退出全屏 (Esc / F11 / Shift+F)"
            aria-label="退出全屏"
          >
            <Minimize2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span>退出全屏 (Esc)</span>
          </button>
        </div>
      </div>

      {/* Bottom Centered Floating Inspection & Rating Bar */}
      <div
        data-testid="fullscreen-bottom-bar"
        data-revealed={showBottom ? 'true' : 'false'}
        onMouseEnter={() => setBottomHovered(true)}
        onMouseLeave={() => setBottomHovered(false)}
        className={`fixed bottom-4 left-1/2 -translate-x-1/2 z-30 max-w-[calc(100vw-2rem)] transition-opacity duration-200 focus-within:opacity-100 focus-within:pointer-events-auto ${
          showBottom ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
        }`}
      >
        <div
          role="region"
          aria-label="全屏浮层：照片信息与快速评级"
          className="flex items-center gap-3 px-4 py-2 rounded-full bg-background-base/80 backdrop-blur-md border border-border-default shadow-lg text-xs whitespace-nowrap"
        >
          {/* Filename */}
          <span
            data-testid="fullscreen-filename"
            className="font-medium text-white tracking-wide tabular-nums truncate max-w-[14rem]"
            title={fileLabel}
          >
            {fileLabel}
          </span>

          {/* EXIF Metadata */}
          {exifParts.length > 0 && (
            <>
              <span className="w-px h-3.5 bg-white/15 shrink-0" aria-hidden="true" />
              <span className="text-white/65 tabular-nums hidden sm:inline">
                {exifParts.join(' · ')}
              </span>
            </>
          )}

          {/* Five-Star Rating */}
          {currentGroup && (
            <>
              <span className="w-px h-3.5 bg-white/15 shrink-0" aria-hidden="true" />
              <div
                className="flex items-center gap-0.5 shrink-0"
                role="group"
                aria-label="全屏照片星级打分"
              >
                {[1, 2, 3, 4, 5].map((star) => {
                  const active = star <= currentGroup.rating;
                  return (
                    <button
                      key={star}
                      type="button"
                      onClick={() => onRate(star === currentGroup.rating ? 0 : star)}
                      className="focus-ring tap-target flex items-center justify-center p-0.5 rounded hover:scale-110 transition-transform"
                      aria-label={`评 ${star} 星`}
                      aria-pressed={active}
                      title={`${star} 星（再点当前星级 = 清零）`}
                    >
                      <Star
                        className={`w-3.5 h-3.5 ${
                          active ? 'fill-amber-400 text-amber-400' : 'text-white/35'
                        }`}
                        aria-hidden="true"
                      />
                    </button>
                  );
                })}
              </div>

              {/* Pick / Reject Controls */}
              <span className="w-px h-3.5 bg-white/15 shrink-0" aria-hidden="true" />
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => onFlag(currentGroup.flag === 'pick' ? 'none' : 'pick')}
                  className={`focus-ring flex items-center gap-1 px-2.5 py-0.5 rounded-full active:scale-[0.96] press font-medium ${
                    currentGroup.flag === 'pick'
                      ? 'bg-emerald-500/20 border border-emerald-400/40 text-emerald-300'
                      : 'text-white/70 hover:bg-white/10 hover:text-white border border-transparent'
                  }`}
                  aria-label="标记保留 (Pick)"
                  aria-pressed={currentGroup.flag === 'pick'}
                  title="标记保留 (F)"
                >
                  <Flag className="w-3 h-3" aria-hidden="true" />
                  <span>保留</span>
                </button>
                <button
                  type="button"
                  onClick={() => onFlag(currentGroup.flag === 'reject' ? 'none' : 'reject')}
                  className={`focus-ring flex items-center gap-1 px-2.5 py-0.5 rounded-full active:scale-[0.96] press font-medium ${
                    currentGroup.flag === 'reject'
                      ? 'bg-rose-500/20 border border-rose-400/40 text-rose-300'
                      : 'text-white/70 hover:bg-white/10 hover:text-white border border-transparent'
                  }`}
                  aria-label="标记淘汰 (Reject)"
                  aria-pressed={currentGroup.flag === 'reject'}
                  title="标记淘汰 (X)"
                >
                  <X className="w-3 h-3" aria-hidden="true" />
                  <span>淘汰</span>
                </button>
              </div>
            </>
          )}

          {/* Counter */}
          <span className="w-px h-3.5 bg-white/15 shrink-0" aria-hidden="true" />
          <span className="font-mono text-white/70 tabular-nums shrink-0">{counterText}</span>
        </div>
      </div>
    </>
  );
};
