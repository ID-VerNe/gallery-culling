import React, { useState } from 'react';
import { CheckCircle2, FolderOpen, Plus, Star, Trash2, Zap } from 'lucide-react';
import { probeLumen, pickLumenCliPath } from '../services/lumenApi';
import { DEFAULT_THUMBNAIL_WIDTH } from '../types';
import type {
  AppSettings,
  ExternalEditorProfile,
  LumenCapabilities,
  LumenStatus,
  PickHandoffMode,
  ShortcutPreset,
  UrgencyReadPrecedence,
  XmpColorLabelSet,
  XmpInteropConfig,
  XmpLabelSetPreset,
} from '../types';
import {
  XMP_LABEL_SET_PRESETS,
  validateColorLabelSet,
} from '../utils/xmpInterop';
import { buildExternalEditorId } from '../utils/externalEditors';
import { useNumericDraft } from '../hooks/useNumericDraft';
import { useFieldA11y } from './FormA11y';

/**
 * 设置弹窗的三个领域区块（FE-10：SettingsModal 拆 section）。
 *
 * 原先 515 行单文件混着三个互不相干的设置领域 + 8 个 useState。拆分后每个
 * section 自己持有**只服务于本领域**的状态：
 *   - probe / isProbing  只被 LUMEN 区块用
 *   - isSyncing          只被 LUMEN 区块用
 *   - widthHint          只被缩略图区块用
 * 这些状态原先被提到父组件、再以 props 灌下来 —— 拆回去之后父组件少了
 * 4 个 useState，且改 LUMEN 区块不会牵动 Photoshop / 缩略图两段。
 */

const KeyCapBadge: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <kbd className="bg-white/10 border border-white/15 px-1.5 py-0.5 rounded font-mono text-[10px] text-white/90 whitespace-nowrap">
    {children}
  </kbd>
);

export const ShortcutPresetSection: React.FC<{
  preset: ShortcutPreset;
  onChange: (preset: ShortcutPreset) => void;
}> = ({ preset, onChange }) => {
  const isLeftHand = preset === 'left_hand';
  const isLightroom = preset === 'lightroom_classic';

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-white/90 font-medium">快捷键方案</span>
        <span className="text-[11px] leading-snug text-white/50">工作区交互映射</span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3" role="group" aria-label="快捷键方案">
        {/* Left-hand (default) */}
        <button
          type="button"
          onClick={() => onChange('left_hand')}
          aria-pressed={isLeftHand}
          data-preset="left_hand"
          className={`focus-ring text-left rounded-lg p-3.5 flex flex-col gap-3 transition-colors ${
            isLeftHand
              ? 'bg-background-surface border-2 border-white'
              : 'bg-background-base border border-border-default hover:border-white/30'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className={`font-medium ${isLeftHand ? 'text-white' : 'text-white/85'}`}>
              左手单手方案（默认）
            </span>
            <CheckCircle2
              className={`w-4 h-4 shrink-0 ${isLeftHand ? 'text-white' : 'text-transparent'}`}
              aria-hidden="true"
            />
          </div>

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] leading-snug text-white/65">翻页</span>
              <div className="flex items-center gap-1">
                <KeyCapBadge>A</KeyCapBadge>
                <span className="text-[10px] text-white/40">/</span>
                <KeyCapBadge>D</KeyCapBadge>
              </div>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] leading-snug text-white/65">保留与淘汰</span>
              <div className="flex items-center gap-1">
                <KeyCapBadge>F</KeyCapBadge>
                <span className="text-[10px] text-white/40">/</span>
                <KeyCapBadge>X</KeyCapBadge>
              </div>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] leading-snug text-white/65">色标</span>
              <div className="flex items-center gap-1">
                <KeyCapBadge>Shift</KeyCapBadge>
                <span className="text-[10px] text-white/40">+</span>
                <KeyCapBadge>1~5</KeyCapBadge>
              </div>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] leading-snug text-white/65">看原片</span>
              <KeyCapBadge>V</KeyCapBadge>
            </div>
          </div>
        </button>

        {/* Lightroom Classic */}
        <button
          type="button"
          onClick={() => onChange('lightroom_classic')}
          aria-pressed={isLightroom}
          data-preset="lightroom_classic"
          className={`focus-ring text-left rounded-lg p-3.5 flex flex-col gap-3 transition-colors ${
            isLightroom
              ? 'bg-background-surface border-2 border-white'
              : 'bg-background-base border border-border-default hover:border-white/30'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className={`font-medium ${isLightroom ? 'text-white' : 'text-white/85'}`}>
              Lightroom Classic 兼容
            </span>
            <CheckCircle2
              className={`w-4 h-4 shrink-0 ${isLightroom ? 'text-white' : 'text-transparent'}`}
              aria-hidden="true"
            />
          </div>

          <div className="grid grid-cols-2 gap-x-4 gap-y-2">
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] leading-snug text-white/65">翻页</span>
              <div className="flex items-center gap-0.5">
                <KeyCapBadge>←</KeyCapBadge>
                <span className="text-[10px] text-white/40">/</span>
                <KeyCapBadge>→</KeyCapBadge>
              </div>
            </div>
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] leading-snug text-white/65">保留与淘汰</span>
              <div className="flex items-center gap-0.5">
                <KeyCapBadge>P</KeyCapBadge>
                <span className="text-[10px] text-white/40">/</span>
                <KeyCapBadge>X</KeyCapBadge>
              </div>
            </div>
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] leading-snug text-white/65">清除</span>
              <div className="flex items-center gap-0.5">
                <KeyCapBadge>U</KeyCapBadge>
                <span className="text-[10px] text-white/40">/</span>
                <KeyCapBadge>0</KeyCapBadge>
              </div>
            </div>
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] leading-snug text-white/65">色标</span>
              <KeyCapBadge>6 ~ 9</KeyCapBadge>
            </div>
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] leading-snug text-white/65">看原片</span>
              <KeyCapBadge>\</KeyCapBadge>
            </div>
            <div className="flex items-center justify-between gap-1">
              <span className="text-[11px] leading-snug text-white/65">搜索</span>
              <KeyCapBadge>/</KeyCapBadge>
            </div>
            <div className="flex items-center justify-between gap-1 col-span-2">
              <span className="text-[11px] leading-snug text-white/65">帮助</span>
              <KeyCapBadge>?</KeyCapBadge>
            </div>
          </div>
        </button>
      </div>

      <p className="text-[10px] leading-[1.5] text-white/60">
        保存后立即生效，底栏速查与快捷键帮助弹窗同步更新。
      </p>
    </div>
  );
};

export const EditorPathSection: React.FC<{
  externalEditors: ExternalEditorProfile[];
  onChange: (editors: ExternalEditorProfile[]) => void;
  onBrowse: (editorId: string) => void;
}> = ({ externalEditors, onChange, onBrowse }) => {
  const field = useFieldA11y({ hasHint: true });

  const handleUpdate = (id: string, patch: Partial<ExternalEditorProfile>) => {
    onChange(
      externalEditors.map((editor) =>
        editor.id === id ? { ...editor, ...patch } : editor,
      ),
    );
  };

  const handleSetDefault = (id: string) => {
    onChange(
      externalEditors.map((editor) => ({
        ...editor,
        isDefault: editor.id === id,
      })),
    );
  };

  const handleRemove = (id: string) => {
    const remaining = externalEditors.filter((editor) => editor.id !== id);
    if (remaining.length > 0 && !remaining.some((editor) => editor.isDefault)) {
      remaining[0] = { ...remaining[0], isDefault: true };
    }
    onChange(remaining);
  };

  const handleAdd = () => {
    const nextIndex = externalEditors.length;
    const nextId = buildExternalEditorId('editor', nextIndex + Date.now() % 1000);
    const nextEditor: ExternalEditorProfile = {
      id: nextId,
      name: '',
      path: '',
      isDefault: externalEditors.length === 0,
    };
    onChange([...externalEditors, nextEditor]);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-white/90 font-medium">外部编辑器列表</span>
        <button
          type="button"
          onClick={handleAdd}
          className="focus-ring px-2.5 py-1 bg-background-surface-hover hover:bg-white/10 active:scale-[0.96] text-white/90 rounded-md flex items-center gap-1 text-[11px] press shrink-0"
        >
          <Plus className="w-3.5 h-3.5" aria-hidden="true" />
          <span>添加外部编辑器</span>
        </button>
      </div>

      {externalEditors.length === 0 ? (
        <div className="rounded-md border border-border-subtle bg-background-base px-3 py-2.5 text-[11px] text-white/60">
          尚未配置外部编辑器。点击右上角「添加外部编辑器」可配置 Photoshop、Lightroom、Capture One 等程序；留空时将自动使用系统默认程序打开。
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {externalEditors.map((editor, index) => {
            const nameInputId = `settings-editor-name-${index}`;
            const pathInputId = `settings-editor-path-${index}`;
            return (
              <div
                key={editor.id}
                className="rounded-lg border border-border-default bg-background-base p-2.5 flex flex-col gap-2"
              >
                <div className="flex items-center gap-2">
                  <input
                    id={nameInputId}
                    type="text"
                    value={editor.name}
                    onChange={(e) => handleUpdate(editor.id, { name: e.target.value })}
                    placeholder="编辑器名称（如 Adobe Photoshop）"
                    aria-label={`外部编辑器 ${index + 1} 名称`}
                    className="focus-ring flex-1 min-w-0 bg-background-panel border border-border-default rounded-md px-2.5 py-1 text-white outline-none text-[11px] focus:border-white/40"
                  />
                  <button
                    type="button"
                    onClick={() => handleSetDefault(editor.id)}
                    aria-pressed={editor.isDefault}
                    className={`focus-ring px-2 py-1 rounded-md text-[11px] flex items-center gap-1 shrink-0 transition-colors ${
                      editor.isDefault
                        ? 'bg-white/15 text-white border border-white/25'
                        : 'bg-background-surface hover:bg-background-surface-hover text-white/70 border border-border-subtle'
                    }`}
                    title={editor.isDefault ? '当前默认外部编辑器' : '设为默认外部编辑器'}
                  >
                    <Star
                      className={`w-3 h-3 ${editor.isDefault ? 'fill-amber-400 text-amber-400' : 'text-white/50'}`}
                      aria-hidden="true"
                    />
                    <span>{editor.isDefault ? '默认' : '设为默认'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleRemove(editor.id)}
                    className="focus-ring p-1.5 rounded-md text-white/55 hover:text-rose-300 hover:bg-white/10 transition-colors shrink-0"
                    title="移除该编辑器"
                    aria-label={`移除外部编辑器 ${editor.name || index + 1}`}
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>

                <div className="flex items-center gap-2">
                  <input
                    id={pathInputId}
                    type="text"
                    value={editor.path}
                    onChange={(e) => handleUpdate(editor.id, { path: e.target.value })}
                    placeholder="例如 C:\\Program Files\\Adobe\\Photoshop.exe"
                    aria-label={`外部编辑器 ${index + 1} 可执行路径`}
                    {...(index === 0 ? field.inputProps : {})}
                    className="focus-ring flex-1 min-w-0 bg-background-panel border border-border-default rounded-md px-2.5 py-1.5 text-white outline-none font-mono text-[11px] focus:border-white/40"
                  />
                  <button
                    type="button"
                    onClick={() => onBrowse(editor.id)}
                    className="focus-ring px-3 py-1.5 bg-background-surface-hover hover:bg-white/10 active:scale-[0.96] text-white rounded-md flex items-center gap-1 press shrink-0"
                    title="选择可执行文件路径"
                    aria-label={`选择外部编辑器 ${editor.name || index + 1} 路径`}
                  >
                    <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <p id={field.hintId} className="text-[10px] leading-[1.5] text-white/60">
        用于快捷键 W、右键菜单或底栏「外部打开」启动指定外部程序；支持多选批量发送。留空则使用系统默认程序。
      </p>
    </div>
  );
};

export const ThumbnailSection: React.FC<{
  width: number;
  onChange: (value: number) => void;
  /** Optional ref so parent SettingsModal can commit any pending draft on Save. */
  commitRef?: React.MutableRefObject<(() => number) | null>;
}> = ({ width, onChange, commitRef }) => {
  const draft = useNumericDraft({
    value: width,
    min: 100,
    max: 600,
    fallback: DEFAULT_THUMBNAIL_WIDTH,
    onChange,
    formatNotice: (clamped, rawTrimmed) =>
      rawTrimmed === ''
        ? `已恢复默认尺寸 ${clamped} px（允许 100-600 px）。`
        : `已调整到允许范围 100-600 px（你输入的是 ${rawTrimmed}）。`,
  });

  if (commitRef) {
    commitRef.current = draft.commit;
  }

  const field = useFieldA11y({
    hasHint: true,
    hasStatus: draft.notice !== null,
  });

  return (
    <>
      {/* Thumbnail Width */}
      <div className="flex flex-col gap-1.5">
        <label
          htmlFor="settings-thumbnail-width"
          className="text-white/80 font-medium cursor-pointer"
        >
          缩略图默认生成尺寸（宽度像素）
        </label>
        <div className="flex items-center gap-3">
          <input
            id="settings-thumbnail-width"
            type="number"
            min={100}
            max={600}
            step={50}
            value={draft.text}
            onChange={(e) => draft.setText(e.target.value)}
            onBlur={() => draft.commit()}
            {...field.inputProps}
            className="focus-ring w-28 bg-background-base border border-border-default rounded-md px-3 py-1.5 text-white outline-none font-mono text-[11px] focus:border-white/40"
          />
          <span className="text-[11px] text-white/60">100 – 600 px</span>
        </div>
        {draft.notice && (
          <p id={field.statusId} className="text-[10px] leading-[1.5] text-amber-200/80" role="status">
            {draft.notice}
          </p>
        )}
        <p id={field.hintId} className="text-[10px] leading-[1.5] text-white/60">
          数值越大越清晰，首次扫描时生成越慢。
        </p>
      </div>
    </>
  );
};

export const ToneAutoSaveSection: React.FC<{
  enabled: boolean;
  onChange: (enabled: boolean) => void;
}> = ({ enabled, onChange }) => (
  <div className="flex flex-col gap-1.5">
    <label className="flex items-start gap-2.5 cursor-pointer select-none">
      <input
        type="checkbox"
        checked={enabled}
        onChange={(e) => onChange(e.target.checked)}
        className="focus-ring mt-0.5 h-3.5 w-3.5 accent-white"
      />
      <span className="flex flex-col gap-1">
        <span className="text-white/80 font-medium">调色自动保存</span>
        <span className="text-[10px] leading-[1.5] text-white/60">
          拖动调色滑杆后自动写入同名 .xmp（引擎可用时同时写 .lumen 工程），
          停止拖动约 0.4 秒落盘。关闭后需手动点「保存调色」。
        </span>
      </span>
    </label>
  </div>
);

export const LumenSettingsSection: React.FC<{
  settings: AppSettings;
  onChange: (next: AppSettings) => void;
  lumenStatus?: LumenStatus | null;
  capabilities?: LumenCapabilities | null;
  effectiveSavedLumenEnabled: boolean;
  /** 已保存的 lumenCliPath 基线；用于判断路径修改后旧 capabilities 是否已过时。 */
  savedLumenCliPath?: string;
  onSync?: () => Promise<number | void> | void;
  /** 成功/失败都要给用户一行结论，绝不静默。 */
  onReport?: (msg: string) => void;
  lumenStatusDisplay: string;
  showLumenStatusRow: boolean;
}> = (p) => {
  const { settings, onChange } = p;
  const {
    showLumenStatusRow,
    lumenStatusDisplay,
    effectiveSavedLumenEnabled,
    savedLumenCliPath,
    capabilities,
    lumenStatus,
  } = p;
  /** 探测状态：只服务于本区块（路径一改，上一次结论即失效）。 */
  const [probe, setProbe] = useState<{ ok: boolean; text: string } | null>(null);
  const [isProbing, setIsProbing] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  /** 评级同步内联结果：更新张数、无变化或错误都直接展示在按钮下方。 */
  const [syncResult, setSyncResult] = useState<{ ok: boolean; text: string } | null>(null);
  const pathField = useFieldA11y({ hasHint: true });
  const cliPathChanged =
    savedLumenCliPath !== undefined && settings.lumenCliPath !== savedLumenCliPath;
  const aiWarningVisible = Boolean(
    settings.lumenExpectAi &&
      effectiveSavedLumenEnabled &&
      !cliPathChanged &&
      capabilities &&
      !capabilities.aiMasks,
  );
  const aiRefreshNoteVisible = Boolean(
    settings.lumenExpectAi && settings.lumenEnabled && cliPathChanged,
  );
  const aiField = useFieldA11y({
    hasHint: true,
    hasStatus: aiWarningVisible || aiRefreshNoteVisible,
  });
  const setSettings = (next: AppSettings) => {
    onChange(next);
  };

  const handleBrowsePath = async () => {
    let selected: string | null;
    try {
      selected = await pickLumenCliPath();
    } catch (e) {
      p.onReport?.(`打开文件对话框失败：${String(e)}`);
      return;
    }
    if (selected) {
      setSettings({ ...settings, lumenCliPath: selected });
      // 路径已变，旧的探测结论不再可信 —— 清掉，避免用户拿旧结论决策。
      setProbe(null);
    }
  };

  /**
   * M-15：「测试连接」探测的是**输入框里尚未保存的路径**（这正是新增
   * `probe_lumen_cmd` 的价值）。成功/失败都写成一行可读结论，绝不静默。
   */
  const handleSync = async () => {
    if (!p.onSync) return;
    setIsSyncing(true);
    setSyncResult(null);
    try {
      const n = await p.onSync();
      const msg =
        (n ?? 0) > 0
          ? `已从 LUMEN RAW 同步 ${n} 张的评级到侧边栏。`
          : 'LUMEN RAW 侧没有需要同步的评级变化。';
      setSyncResult({ ok: true, text: msg });
      p.onReport?.(msg);
    } catch (e) {
      const msg = `同步评级失败：${String(e)}`;
      setSyncResult({ ok: false, text: msg });
      p.onReport?.(msg);
    } finally {
      setIsSyncing(false);
    }
  };

  const handleTest = async () => {
    setIsProbing(true);
    setProbe(null);
    try {
      const r = await probeLumen(settings.lumenCliPath);
      setProbe(
        r.available
          ? { ok: true, text: `连接成功：LUMEN RAW ${r.version ?? ''}`.trim() }
          : { ok: false, text: r.error ?? '未能连接 LUMEN RAW（请检查 lumen-cli 路径）' },
      );
    } catch (e) {
      setProbe({ ok: false, text: `测试失败：${String(e)}` });
    } finally {
      setIsProbing(false);
    }
  };
  return (
  <>
        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="settings-lumen-enabled"
            className="text-white/80 font-medium cursor-pointer flex items-center gap-2"
          >
            <input
              id="settings-lumen-enabled"
              type="checkbox"
              checked={settings.lumenEnabled}
              onChange={(e) =>
                setSettings({ ...settings, lumenEnabled: e.target.checked })
              }
              className="focus-ring w-4 h-4 accent-white"
            />
            启用 LUMEN RAW 引擎（RAW 真实解码预览）
          </label>
        </div>

        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="settings-lumen-path"
            className="text-white/80 font-medium cursor-pointer"
          >
            lumen-cli.exe 路径
          </label>
          <div className="flex items-center gap-2">
            <input
              id="settings-lumen-path"
              type="text"
              value={settings.lumenCliPath}
              onChange={(e) => {
                setSettings({ ...settings, lumenCliPath: e.target.value });
                // 路径一改，上一次的探测结论就失效了。
                setProbe(null);
              }}
              placeholder="留空 = 自动查找已安装的 LUMEN RAW"
              {...pathField.inputProps}
              className="focus-ring flex-1 min-w-0 bg-background-base border border-border-default rounded-md px-3 py-1.5 text-white outline-none font-mono text-[11px] focus:border-white/40"
            />
            <button
              onClick={handleBrowsePath}
              className="focus-ring px-3 py-1.5 bg-background-surface-hover hover:bg-white/10 active:scale-[0.96] text-white rounded-md flex items-center gap-1 press shrink-0"
              title="选择 lumen-cli 路径"
              aria-label="选择 lumen-cli 路径"
            >
              <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
          <p
            id={pathField.hintId}
            className="text-[10px] leading-[1.5] text-white/60"
            title="RAW 预览会通过 LUMEN RAW 解码并应用显影曲线；引擎不可用时自动回退到相机内嵌预览，不影响选片。"
          >
            开启后 RAW 预览走 LUMEN 解码；不可用时自动回退相机内嵌预览。
          </p>

          {/* M-15：「测试连接」用输入框里的路径实测（未保存也生效）。 */}
          <div className="flex items-center gap-2">
            <button
              onClick={handleTest}
              disabled={isProbing}
              className="focus-ring flex items-center gap-1.5 px-3 py-1.5 bg-background-surface-hover hover:bg-white/10 active:scale-[0.96] text-white rounded-md text-xs press disabled:opacity-40 disabled:cursor-not-allowed"
              title="用当前输入框里的路径探测引擎是否可用"
              aria-label="测试 LUMEN RAW 连接"
            >
              <Zap className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{isProbing ? '测试中…' : '测试连接'}</span>
            </button>
          </div>
          {probe && (
            <p
              role="status"
              aria-live="polite"
              className={`text-[10px] leading-[1.5] rounded-md border px-2 py-1.5 ${
                probe.ok
                  ? 'text-emerald-200/90 border-emerald-200/25'
                  : 'text-rose-200/90 border-rose-200/25'
              }`}
            >
              {probe.text}
            </p>
          )}

          {/* 引擎握手状态（只读，来自 lumen_status_cmd 的缓存）。
              门控用「已保存 || 本地勾选」：本地新勾上时也要出现，但要标注
              「保存后生效」而不是显示已保存配置的死文案。 */}
          {showLumenStatusRow && (
            <p
              className="text-[10px] leading-[1.5] text-white/60"
              role="status"
              aria-live="polite"
            >
              {lumenStatusDisplay}
            </p>
          )}

          {/* AI（GPU 版）入口：勾选后若指向的是 CPU 版，明确警告而不是等点下去 */}
          <div className="flex flex-col gap-1.5 pt-1">
            <label
              htmlFor="settings-lumen-expect-ai"
              className="text-white/80 font-medium cursor-pointer flex items-center gap-2"
            >
              <input
                id="settings-lumen-expect-ai"
                type="checkbox"
                checked={settings.lumenExpectAi}
                disabled={!settings.lumenEnabled}
                onChange={(e) =>
                  setSettings({ ...settings, lumenExpectAi: e.target.checked })
                }
                {...aiField.inputProps}
                className="focus-ring w-4 h-4 accent-white disabled:opacity-40"
              />
              我指向的是 GPU / AI 版（启用 AI 蒙版）
            </label>
            <p
              id={aiField.hintId}
              className="text-[10px] leading-[1.5] text-white/60"
              title="勾选后若当前路径是 CPU 版，这里会直接提示，不会让你在保存调色时才发现。"
            >
              AI 蒙版需要带 onnxruntime 与模型的构建（体积约 487MB）。
            </p>
            {aiWarningVisible && (
              <p
                id={aiField.statusId}
                role="status"
                className="text-[10px] leading-[1.5] text-amber-200/80 rounded-md border border-amber-200/25 px-2 py-1.5"
              >
                你勾选了 GPU 版，但当前路径探测不到 AI 模型与 onnxruntime —— AI 蒙版
                在这张照片上不可用。请把 lumen-cli 路径改到 GPU 版，或取消勾选。
              </p>
            )}
            {aiRefreshNoteVisible && (
              <p
                id={aiField.statusId}
                role="status"
                className="text-[10px] leading-[1.5] text-white/70 rounded-md border border-white/15 px-2 py-1.5"
              >
                lumen-cli 路径已修改，保存设置后将重新探测 AI 能力。
              </p>
            )}
          </div>

          {p.onSync && lumenStatus?.available && (
            <div className="flex flex-col gap-1.5">
              <button
                onClick={handleSync}
                disabled={isSyncing}
                className="focus-ring flex items-center justify-center gap-1.5 py-2 px-3 bg-background-surface-hover hover:bg-white/10 active:scale-[0.98] text-white rounded-md text-xs press disabled:opacity-40"
                title="从 LUMEN RAW 拉取该文件夹的星级/旗标并写回 .xmp"
              >
                {isSyncing ? '同步中…' : '从 LUMEN RAW 同步评级'}
              </button>
              {syncResult && (
                <p
                  role={syncResult.ok ? 'status' : 'alert'}
                  aria-live="polite"
                  className={`text-[10px] leading-[1.5] rounded-md border px-2 py-1.5 ${
                    syncResult.ok
                      ? 'text-emerald-200/90 border-emerald-200/25'
                      : 'text-rose-200/90 border-rose-200/25'
                  }`}
                >
                  {syncResult.text}
                </p>
              )}
              <p
                className="text-[10px] leading-[1.5] text-white/60"
                title="你在 LUMEN RAW 里改过的星级/旗标会写回侧边栏；本机改动不会被静默覆盖（两侧都改过时会跳过并提示）。"
              >
                两侧都改过时会跳过并提示，不会被静默覆盖。
              </p>
            </div>
          )}
        </div>
  </>
  );
};

/**
 * 更新检查的展示状态（issue #43-PB）。hook 产出，`AboutSection` 与弹窗消费。
 *
 * `skipped` 不是错误：它表示「这个版本被用户主动跳过」，所以文案不能写成失败，
 * 并且必须同时给出「恢复提示」这条反悔路径。
 */
export type UpdateCheckState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'latest'; version: string }
  | { status: 'found'; version: string }
  | { status: 'skipped'; version: string }
  | { status: 'error'; error: string };

/**
 * 设置弹窗的「关于」段：当前版本 + 主动检查更新 + 跳过态的撤销入口。
 *
 * 存在理由：跳过不能被做成死胡同。启动探测被抑制时，这里是用户唯一能主动
 * 重新进入更新流程的地方；`skippedVersion` 非空时还提供「恢复提示」。
 */
export const AboutSection: React.FC<{
  currentVersion: string | null;
  checkState: UpdateCheckState;
  skippedVersion: string | null;
  onCheck?: () => void;
  onRestoreSkipped?: () => void;
}> = ({ currentVersion, checkState, skippedVersion, onCheck, onRestoreSkipped }) => {
  const checking = checkState.status === 'checking';
  let statusLine: React.ReactNode = null;

  switch (checkState.status) {
    case 'checking':
      statusLine = <p className="text-[10px] leading-[1.5] text-white/60">正在检查更新…</p>;
      break;
    case 'latest':
      statusLine = (
        <p className="text-[10px] leading-[1.5] text-white/60">
          {`已是最新版本 v${checkState.version}`}
        </p>
      );
      break;
    case 'found':
      statusLine = (
        <p className="text-[10px] leading-[1.5] text-emerald-200/80">
          {`发现 v${checkState.version}，点「下载并安装」开始更新。`}
        </p>
      );
      break;
    case 'skipped':
      statusLine = (
        <p className="text-[10px] leading-[1.5] text-amber-200/80">
          {`已跳过 v${checkState.version}；恢复提示后会再次弹出更新窗口。`}
        </p>
      );
      break;
    case 'error':
      statusLine = (
        <p
          role="alert"
          className="text-[10px] leading-[1.5] text-rose-200/90 rounded-md border border-rose-800/50 bg-rose-950/30 px-2 py-1.5"
        >
          {`检查更新失败：${checkState.error}。请检查网络后重试。`}
        </p>
      );
      break;
    default:
      statusLine = skippedVersion ? (
        <p className="text-[10px] leading-[1.5] text-white/60">
          {`已跳过 v${skippedVersion}，有新版本发布时会再次提醒。`}
        </p>
      ) : null;
  }

  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-white/80 font-medium">关于</span>
      <p className="text-[11px] leading-snug text-white/60">
        {`当前版本 v${currentVersion ?? '未知'}`}
      </p>
      <div className="flex items-center gap-2 flex-wrap">
        <button
          type="button"
          onClick={onCheck}
          disabled={checking || !onCheck}
          className="focus-ring px-3 py-1.5 rounded-md bg-background-surface-hover hover:bg-white/10 active:scale-[0.96] text-white/80 press disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {checking ? '检查中…' : '检查更新'}
        </button>
        {skippedVersion && onRestoreSkipped && (
          <button
            type="button"
            onClick={onRestoreSkipped}
            className="focus-ring px-3 py-1.5 rounded-md text-white/70 hover:text-white hover:bg-white/10 active:scale-[0.96] press"
          >
            {`恢复提示 v${skippedVersion}`}
          </button>
        )}
      </div>
      {statusLine}
    </div>
  );
};

const COLOR_SLOT_META: Array<{
  key: keyof XmpColorLabelSet;
  label: string;
  dotClass: string;
}> = [
  { key: 'red', label: '红', dotClass: 'bg-rose-500' },
  { key: 'yellow', label: '黄', dotClass: 'bg-amber-400' },
  { key: 'green', label: '绿', dotClass: 'bg-emerald-500' },
  { key: 'blue', label: '蓝', dotClass: 'bg-sky-500' },
  { key: 'purple', label: '紫', dotClass: 'bg-purple-500' },
];

export const XmpInteropSection: React.FC<{
  value: XmpInteropConfig;
  onChange: (next: XmpInteropConfig) => void;
}> = ({ value, onChange }) => {
  const labelError = validateColorLabelSet(value.colorLabels);

  const handlePresetChange = (preset: XmpLabelSetPreset) => {
    if (preset === 'custom') {
      onChange({ ...value, labelSetPreset: 'custom' });
      return;
    }
    const presetValues = XMP_LABEL_SET_PRESETS[preset].values;
    onChange({
      ...value,
      labelSetPreset: preset,
      colorLabels: { ...presetValues },
    });
  };

  const handleSlotChange = (key: keyof XmpColorLabelSet, nextVal: string) => {
    onChange({
      ...value,
      labelSetPreset: 'custom',
      colorLabels: {
        ...value.colorLabels,
        [key]: nextVal,
      },
    });
  };

  return (
    <section
      aria-label="XMP 与 Lightroom 互通"
      className="flex flex-col gap-3 rounded-lg border border-border-default bg-background-base/40 p-3"
    >
      <div className="flex flex-col gap-0.5">
        <h3 className="text-white/90 font-medium text-xs">XMP 与 Lightroom 互通</h3>
        <p className="text-[11px] leading-snug text-white/60">
          配置色标集、Photo Mechanic 兼容的 Urgency 字段与保留旗标（Pick）的 XMP 交接方式。保存后立即生效。
        </p>
      </div>

      {/* Color Label Set */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="settings-xmp-label-preset"
            className="text-white/80 font-medium text-xs"
          >
            色标集预设（xmp:Label）
          </label>
          <select
            id="settings-xmp-label-preset"
            value={value.labelSetPreset}
            onChange={(e) => handlePresetChange(e.target.value as XmpLabelSetPreset)}
            className="focus-ring bg-background-input border border-border-default rounded-md px-2.5 py-1 text-white text-xs outline-none focus:border-white/40"
          >
            <option value="lightroom_en">{XMP_LABEL_SET_PRESETS.lightroom_en.label}</option>
            <option value="lightroom_zh_cn">{XMP_LABEL_SET_PRESETS.lightroom_zh_cn.label}</option>
            <option value="adobe_bridge">{XMP_LABEL_SET_PRESETS.adobe_bridge.label}</option>
            <option value="custom">自定义</option>
          </select>
        </div>

        <div className="grid grid-cols-5 gap-1.5">
          {COLOR_SLOT_META.map(({ key, label, dotClass }) => (
            <label key={key} className="flex flex-col gap-1">
              <span className="flex items-center gap-1 text-[10px] text-white/70">
                <span className={`w-2 h-2 rounded-full ${dotClass}`} aria-hidden="true" />
                {label}
              </span>
              <input
                type="text"
                aria-label={`${label}色标文字`}
                value={value.colorLabels[key]}
                onChange={(e) => handleSlotChange(key, e.target.value)}
                className="focus-ring w-full bg-background-input border border-border-default rounded-md px-2 py-1 text-white text-xs outline-none focus:border-white/40"
              />
            </label>
          ))}
        </div>

        {labelError && (
          <p role="alert" className="text-[11px] leading-snug text-rose-300">
            {labelError}
          </p>
        )}
      </div>

      {/* photoshop:Urgency dual-sync */}
      <div className="flex flex-col gap-1.5 pt-1 border-t border-border-subtle">
        <label
          htmlFor="settings-xmp-urgency-sync"
          className="text-white/80 font-medium text-xs cursor-pointer flex items-center gap-2"
        >
          <input
            id="settings-xmp-urgency-sync"
            type="checkbox"
            checked={value.urgencyDualSync}
            onChange={(e) =>
              onChange({ ...value, urgencyDualSync: e.target.checked })
            }
            className="focus-ring w-4 h-4 accent-white"
          />
          同步写入 photoshop:Urgency（Photo Mechanic / Capture One 兼容）
        </label>
        {value.urgencyDualSync && (
          <div className="flex items-center justify-between gap-2 pl-6">
            <label
              htmlFor="settings-xmp-urgency-precedence"
              className="text-[11px] leading-snug text-white/70"
            >
              两者冲突时的读取优先级
            </label>
            <select
              id="settings-xmp-urgency-precedence"
              value={value.urgencyReadPrecedence}
              onChange={(e) =>
                onChange({
                  ...value,
                  urgencyReadPrecedence: e.target.value as UrgencyReadPrecedence,
                })
              }
              className="focus-ring bg-background-input border border-border-default rounded-md px-2 py-1 text-white text-xs outline-none focus:border-white/40"
            >
              <option value="xmp_label">优先读取 xmp:Label</option>
              <option value="photoshop_urgency">优先读取 photoshop:Urgency</option>
            </select>
          </div>
        )}
      </div>

      {/* Pick flag XMP handoff */}
      <div className="flex flex-col gap-2 pt-1 border-t border-border-subtle">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="settings-xmp-pick-handoff"
            className="text-white/80 font-medium text-xs"
          >
            保留旗标（Pick）XMP 交接方式
          </label>
          <select
            id="settings-xmp-pick-handoff"
            value={value.pickHandoffMode}
            onChange={(e) =>
              onChange({
                ...value,
                pickHandoffMode: e.target.value as PickHandoffMode,
              })
            }
            className="focus-ring bg-background-input border border-border-default rounded-md px-2.5 py-1 text-white text-xs outline-none focus:border-white/40"
          >
            <option value="local_only">仅本地保存（默认）</option>
            <option value="xmp_keyword">写入 XMP 关键词（dc:subject）</option>
            <option value="fallback_rating">无星级时写入回退星级</option>
          </select>
        </div>

        {value.pickHandoffMode === 'xmp_keyword' && (
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="settings-xmp-pick-keyword"
              className="text-[11px] leading-snug text-white/70"
            >
              受管关键词（取消 Pick 时仅移除该词）
            </label>
            <input
              id="settings-xmp-pick-keyword"
              type="text"
              value={value.pickHandoffKeyword}
              onChange={(e) =>
                onChange({ ...value, pickHandoffKeyword: e.target.value })
              }
              placeholder="Pick"
              className="focus-ring w-40 bg-background-input border border-border-default rounded-md px-2.5 py-1 text-white text-xs outline-none focus:border-white/40"
            />
          </div>
        )}

        {value.pickHandoffMode === 'fallback_rating' && (
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="settings-xmp-pick-rating"
              className="text-[11px] leading-snug text-white/70"
            >
              回退星级（仅在照片为 0 星时写入）
            </label>
            <select
              id="settings-xmp-pick-rating"
              value={value.pickHandoffRating}
              onChange={(e) =>
                onChange({
                  ...value,
                  pickHandoffRating: Number(e.target.value),
                })
              }
              className="focus-ring bg-background-input border border-border-default rounded-md px-2.5 py-1 text-white text-xs outline-none focus:border-white/40"
            >
              {[1, 2, 3, 4, 5].map((star) => (
                <option key={star} value={star}>
                  {star} 星
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
    </section>
  );
};
