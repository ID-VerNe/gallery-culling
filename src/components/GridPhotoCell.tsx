import React, { useEffect, useState } from 'react';
import { Star, Check, X, Pin, Target, Wand2 } from 'lucide-react';
import { PhotoGroupInfo } from '../types';
import { LABEL_DOT_CLASS, LABEL_NAMES, isColorLabel } from '../utils/labels';
import { effectiveOrientation, relativeOrientationTransform } from '../utils/orientation';
import { GRID_THUMB_WIDTH, type ThumbnailLoader } from './thumbnailLoader';

/** Stable, valid HTML id for a grid option, derived from the group id. */
export function makeOptionId(groupId: string): string {
  return `grid-opt-${groupId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

export interface GridPhotoCellProps {
  group: PhotoGroupInfo;
  index: number;
  total: number;
  columns: 3 | 4;
  /**
   * 子格子高度（px）：由 `ThumbnailGrid` 的 `GRID_CELL_HEIGHT[columns]` 传入。
   * 与 `gridRowHeight` 同源（父侧一张表算两处），保持强绑定不靠子回引父文件
   * 的静态常量导入，避免 `ThumbnailGrid ↔ GridPhotoCell` 循环依赖。
   */
  cellHeight: number;
  isSelected: boolean;
  /** 当前键盘焦点游标所在格（与多选选中态解耦，WCAG 2.2 SC 2.4.7）。 */
  isFocused?: boolean;
  isPinned: boolean;
  /** 该格是否是对比候选（钉左基准时的右视口照片）。 */
  isCandidate?: boolean;
  /** B1：点击回调，携带事件与索引以便识别 Ctrl/Shift 修饰键并避免每格新建闭包。 */
  onClick: (e: React.MouseEvent, index: number) => void;
  /** 右键菜单回调，携带事件与索引。 */
  onContextMenu?: (e: React.MouseEvent, index: number) => void;
  /** B6：该格写盘失败、尚未同步到 XMP。 */
  isUnsynced?: boolean;
  /** B6：点击"未同步"角标重试。 */
  onRetrySync?: (group: PhotoGroupInfo) => void;
  /** 缩略图加载器（去重 + 缓存），模块级单例（issue #107）。 */
  loader: ThumbnailLoader;
}

export const GridPhotoCell: React.FC<GridPhotoCellProps> = React.memo(({
  group,
  index,
  total,
  columns,
  cellHeight,
  isSelected,
  isFocused = false,
  isPinned,
  isCandidate = false,
  onClick,
  onContextMenu,
  isUnsynced = false,
  onRetrySync,
  loader,
}) => {
  // 三态：`null` 加载中 · `undefined` 读取失败 · 字符串 有图。
  // 之前用 null 同时表示"加载中"和"失败"，两条路都失败时格子会永远显示加载中。
  const [thumbSrc, setThumbSrc] = useState<string | null | undefined>(null);
  const [retryToken, setRetryToken] = useState(0);
  // 后端缩略图生成时会把加载时刻的生效方向烘焙进 JPEG；记录加载时的方向，
  // 会话内继续旋转只施加相对差值，重新扫描加载新缩略图后差值归零，绝不二次旋转。
  const currentOrientation = effectiveOrientation(group);
  const [loadedOrientation, setLoadedOrientation] = useState<number>(currentOrientation);
  const currentOrientationRef = React.useRef(currentOrientation);
  currentOrientationRef.current = currentOrientation;
  // PB-3：按下即时反馈。原实现只有 onMouseDown preventDefault + onClick 选中，
  // 按住期间零响应（用户感知「点了没反应」）。onPointerDown 立即加 pressed 态，
  // pointerUp/Leave 复位 —— 选中态仍在 onClick 落定，避免与点击解耦。
  const [pressed, setPressed] = useState(false);

  const targetPath = group.jpg?.path || group.raw?.path;

  useEffect(() => {
    let active = true;
    if (!targetPath) {
      setThumbSrc(undefined);
      return;
    }
    setThumbSrc(null);
    const requestOrientation = currentOrientationRef.current;

    const controller = new AbortController();

    // 宫格缩略图**恒走相机内嵌图**（issue #192）：LUMEN 真实解码那张要 1.2s/张，
    // 且引擎侧单实例互斥，宫格只能一张一张排队；内嵌图 8–18ms，够「看个大概」。
    // 走带去重/缓存的 loader：并发与滚动回来的重复请求共享同一 Promise，不再重复 IPC。
    // 兜住失败的错误：磁盘/权限问题会让读取失败，没有 catch 的话格子会永远停在
    // "加载中"（这正是本模块要避免的整屏空洞）。失败态用 undefined。
    loader
      .thumbnail(targetPath, GRID_THUMB_WIDTH, controller.signal)
      .then((url) => {
        if (active) {
          setLoadedOrientation(requestOrientation);
          setThumbSrc(url);
        }
      })
      .catch(() => {
        if (active) setThumbSrc(undefined);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [targetPath, loader, retryToken]);

  const orientationTransform = relativeOrientationTransform(loadedOrientation, currentOrientation);

  const flagBorder =
    group.flag === 'pick'
      ? 'border-emerald-500/40'
      : group.flag === 'reject'
      ? 'border-rose-500/40'
      : 'border-border-default';

  // One sentence that tells a screen-reader user everything the cell shows.
  const description = [
    `第 ${index + 1} / ${total} 张`,
    group.baseName,
    group.rating > 0 ? `${group.rating} 星` : '未打分',
    group.flag === 'pick' ? '已保留' : group.flag === 'reject' ? '已淘汰' : null,
    isColorLabel(group.label) ? `色标${LABEL_NAMES[group.label]}` : null,
    group.raw ? '含 RAW' : null,
    group.hasXmp ? '含 XMP' : null,
    group.retouched ? '已 PS 精修' : null,
    group.tone ? '已调色' : null,
    group.edited ? '含精修成果' : null,
    isPinned ? '已设为对比基准' : null,
    isCandidate && !isPinned ? '当前对比候选' : null,
  ]
    .filter(Boolean)
    .join('，');

  return (
    <div
      role="option"
      aria-selected={isSelected}
      aria-setsize={total}
      aria-posinset={index + 1}
      aria-label={description}
      id={makeOptionId(group.id)}
      // L-07：焦点模型收口为「容器 aria-activedescendant」一套。单元格**不再**
      // 可聚焦（原先 tabIndex={-1} 会被 mousedown 抢焦点，导致焦点离开 listbox、
      // activedescendant 契约失效）；同时在 mousedown 上 preventDefault，
      // 阻止点击把焦点从容器移走 —— 点击后方向键仍能继续导航。
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={() => setPressed(true)}
      onPointerUp={() => setPressed(false)}
      onPointerLeave={() => setPressed(false)}
      onClick={(e) => onClick(e, index)}
      onContextMenu={onContextMenu ? (e) => onContextMenu(e, index) : undefined}
      data-focused={isFocused ? 'true' : undefined}
      className={`relative rounded-lg flex flex-col overflow-hidden cursor-pointer transition-[border-color,transform] border text-left bg-background-surface-hover hover:bg-white/10 ${
        pressed ? 'scale-[0.985]' : ''
      } ${
        isFocused ? 'outline outline-2 outline-white outline-offset-1 z-10' : ''
      } ${
        isPinned
          ? 'border-white/90 ring-1 ring-inset ring-white/90'
          : isSelected
          ? 'border-white/60 ring-1 ring-inset ring-white/60'
          : isCandidate
          ? 'border-sky-400/60 ring-1 ring-inset ring-sky-400/40'
          : // 已精修（#200）用琥珀色内描边叠在旗标边框上：旗标是「留/淘」，
            // 精修是「是否进过 PS」，两件事必须能同时看见，不能互相顶掉。
            `hover:border-white/30 ${flagBorder}${
              group.retouched ? ' ring-1 ring-inset ring-amber-400/60' : ''
            }`
      }`}
      style={{ height: `${cellHeight}px` }}
    >
      {/* Thumbnail Container */}
      <div className="relative flex-1 bg-background-base overflow-hidden flex items-center justify-center p-0.5">
        {thumbSrc ? (
          <img
            src={thumbSrc}
            alt=""
            width={columns === 3 ? 128 : 88}
            height={columns === 3 ? 128 : 88}
            style={{
              imageOrientation: 'from-image',
              ...(orientationTransform.cssTransform
                ? { transform: orientationTransform.cssTransform }
                : {}),
            }}
            className="w-full h-full object-contain pointer-events-none"
            loading="lazy"
            onError={() => {
              if (targetPath) loader.invalidate(targetPath, GRID_THUMB_WIDTH);
              setThumbSrc(undefined);
            }}
          />
        ) : thumbSrc === undefined ? (
          <div className="flex flex-col items-center gap-1">
            <div
              className="text-[10px] text-white/60 font-mono"
              title="缩略图读取失败，点击重试"
              role="img"
              aria-label="缩略图不可用"
            >
              无预览
            </div>
            {targetPath && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  loader.invalidate(targetPath, GRID_THUMB_WIDTH);
                  setRetryToken((n) => n + 1);
                }}
                className="focus-ring px-1.5 py-0.5 rounded bg-white/10 hover:bg-white/20 text-[10px] text-white/80 hover:text-white transition-colors"
                aria-label="重试加载缩略图"
              >
                重试
              </button>
            )}
          </div>
        ) : (
          <div role="status" aria-label="缩略图加载中" className="text-[10px] text-white/60 font-mono">加载中</div>
        )}

        {/* Top-Right Index */}
        <div className="absolute top-1 right-1 bg-background-base/75 backdrop-blur px-1 py-[2px] rounded text-[10px] font-mono text-white/80 tabular-nums">
          #{index + 1}
        </div>

        {/* B6：写盘失败 = 持久「未同步」角标（不随 toast 消失），点击可重试 */}
        {isUnsynced && onRetrySync && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRetrySync(group);
            }}
            className="focus-ring absolute top-6 right-1 bg-rose-500/90 hover:bg-rose-500 text-white rounded px-1 min-h-6 text-[10px] font-medium shadow-sm"
            title="未同步到 XMP 侧边栏，点击重试"
            aria-label="未同步到 XMP 侧边栏，点击重试同步"
          >
            未同步
          </button>
        )}

        {/* Top-Left: Pinned / Pick / Reject badge + 色标色点 */}
        <div className="absolute top-1 left-1 flex items-center gap-1">
          {isPinned ? (
            <div className="bg-white text-black rounded px-1 py-[2px] flex items-center gap-0.5 text-[10px] font-medium">
              <Pin className="w-2.5 h-2.5 fill-black" aria-hidden="true" />
              <span>基准</span>
            </div>
          ) : group.flag === 'pick' ? (
            <div
              className="bg-emerald-500/15 border border-emerald-500/30 text-emerald-500 rounded p-0.5"
              aria-label="已标记保留"
              role="img"
            >
              <Check className="w-2.5 h-2.5 stroke-[3]" aria-hidden="true" />
            </div>
          ) : group.flag === 'reject' ? (
            <div
              className="bg-rose-500/15 border border-rose-500/30 text-rose-500 rounded p-0.5"
              aria-label="已标记淘汰"
              role="img"
            >
              <X className="w-2.5 h-2.5 stroke-[3]" aria-hidden="true" />
            </div>
          ) : null}

          {/* 色标色点：与旗标角标并排，而不是替换它 —— 红标和淘汰是两回事 */}
          {isColorLabel(group.label) && (
            <span
              className={`w-2.5 h-2.5 rounded-full ring-1 ring-black/50 shadow-sm ${LABEL_DOT_CLASS[group.label]}`}
              role="img"
              aria-label={`色标：${LABEL_NAMES[group.label]}`}
              title={`色标：${LABEL_NAMES[group.label]}`}
            />
          )}
        </div>

        {/* 已 PS 精修（issue #200）：实心琥珀色小牌子，刻意比 X/T/E 单字母更醒目。
            用户的原话是「要一个很醒目的标记」—— 单字母角标在一屏 200 张里看不见，
            所以这里给的是带文字的实心块，位置在旗标下方，不与右上序号抢位。 */}
        {group.retouched && (
          <div
            className="absolute top-6 left-1 bg-amber-400 text-black rounded px-1 py-[1px] flex items-center gap-0.5 text-[9px] font-semibold leading-none shadow-sm"
            role="img"
            aria-label="已进 Photoshop / Camera Raw 精修"
            title="已进 Photoshop / Camera Raw 精修"
          >
            <Wand2 className="w-2.5 h-2.5" aria-hidden="true" />
            <span>已修</span>
          </div>
        )}

        {/* Bottom-Right Rating */}
        {group.rating > 0 && (
          <div className="absolute bottom-1 right-1 bg-background-base/85 backdrop-blur px-1 py-[2px] rounded flex items-center text-[10px] text-amber-300 font-medium gap-0.5 tabular-nums border border-border-default">
            <Star
              className="w-2.5 h-2.5 fill-amber-400 text-amber-400"
              aria-hidden="true"
            />
            <span>{group.rating}</span>
          </div>
        )}

        {/* Bottom-Left: 对比候选（与「基准」是不同角色，样式刻意区分） */}
        {isCandidate && !isPinned && (
          <div
            className="absolute bottom-1 left-1 bg-sky-500/20 border border-sky-400/50 text-sky-200 rounded px-1 py-[2px] flex items-center gap-0.5 text-[10px] font-medium"
            role="img"
            aria-label="当前对比候选"
          >
            <Target className="w-2.5 h-2.5" aria-hidden="true" />
            <span>候选</span>
          </div>
        )}
      </div>

      {/* Bottom Minimal File Stem & Badges */}
      <div className="px-1.5 py-1 bg-background-base border-t border-border-default flex items-center justify-between text-[10px] font-mono shrink-0 gap-1">
        <div className="flex flex-col min-w-0">
          <span
            className="text-white/80 truncate"
            title={
              group.relativeDir
                ? `${group.relativeDir}/${group.baseName}`
                : group.baseName
            }
          >
            {group.baseName}
          </span>
          {group.relativeDir && (
            <span
              className="text-[9px] leading-tight text-white/50 truncate"
              title={group.relativeDir}
            >
              {group.relativeDir}
            </span>
          )}
        </div>
        <div className="flex items-center gap-0.5 shrink-0">
          {group.raw && (
            <span
              className="text-[9px] tracking-[0.02em] text-white font-medium"
              title="RAW 原片"
              aria-hidden="true"
            >
              R
            </span>
          )}
          {group.hasXmp && (
            <span
              className="text-[9px] tracking-[0.02em] text-amber-400 font-medium"
              title="包含 XMP 调色/标记"
              aria-hidden="true"
            >
              X
            </span>
          )}
          {group.tone && (
            <span
              className="text-[9px] tracking-[0.02em] text-emerald-400 font-medium"
              title="已调色"
              aria-hidden="true"
            >
              T
            </span>
          )}
          {group.edited && (
            <span
              className="text-[9px] tracking-[0.02em] text-purple-400 font-medium"
              title="包含精修成果 (Luminar AI)"
              aria-hidden="true"
            >
              E
            </span>
          )}
        </div>
      </div>
    </div>
  );
});
GridPhotoCell.displayName = 'GridPhotoCell';
