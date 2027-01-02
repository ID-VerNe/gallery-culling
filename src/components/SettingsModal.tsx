import React, { useState, useEffect, useRef } from 'react';
import { Settings, Save } from 'lucide-react';
import {
  AboutSection,
  EditorPathSection,
  LumenSettingsSection,
  ShortcutPresetSection,
  ThumbnailSection,
  ToneAutoSaveSection,
  XmpInteropSection,
  type UpdateCheckState,
} from './SettingsSections';
import { AppSettings, ExternalEditorProfile, LumenCapabilities, LumenStatus } from '../types';
import { api } from '../services/api';
import {
  areExternalEditorsEqual,
  inferEditorNameFromPath,
  normalizeExternalEditors,
  syncLegacyPhotoshopPath,
} from '../utils/externalEditors';
import { resolveShortcutPreset } from '../utils/shortcutCatalog';
import {
  resolveXmpInterop,
  validateColorLabelSet,
  xmpInteropEqual,
} from '../utils/xmpInterop';
import { open } from '@tauri-apps/plugin-dialog';
import { Modal, ModalFooterButton } from './Modal';
import { ConfirmDialog } from './ConfirmDialog';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSettingsSaved: (settings: AppSettings) => void;
  onError?: (message: string) => void;
  /** LUMEN RAW 握手状态（App 层已有，透传避免重复探测） */
  lumenStatus?: LumenStatus | null;
  /** sidecar 能力（含 aiMasks —— 按磁盘事实判定） */
  capabilities?: LumenCapabilities | null;
  /** 把 LUMEN RAW 的评级拉回侧边栏（返回被更新的文件数） */
  onSyncRatings?: (folder: string) => Promise<number>;
  /**
   * App 侧**已保存**的 `lumenEnabled` 真值。
   * 状态行与 GPU 能力警告都以它为准（能力探测只对已保存配置有意义），
   * 避免"本地刚勾上、尚未保存"时冒出与勾选矛盾的死文案。
   * 缺省时退回本地值（保持向后兼容）。
   */
  savedLumenEnabled?: boolean;
  /** 当前版本号（更新「关于」段）；由 `useAutoUpdate` 读出。 */
  currentVersion?: string | null;
  /** 主动检查更新的展示状态（issue #43-PB）。 */
  updateCheckState?: UpdateCheckState;
  /** 已被用户跳过的版本；非空时「关于」段出现「恢复提示」入口。 */
  skippedVersion?: string | null;
  onCheckUpdate?: () => void;
  onRestoreSkipped?: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  isOpen,
  onClose,
  onSettingsSaved,
  onError,
  lumenStatus,
  capabilities,
  onSyncRatings,
  savedLumenEnabled,
  currentVersion,
  updateCheckState,
  skippedVersion,
  onCheckUpdate,
  onRestoreSkipped,
}) => {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  /** 加载成功时的基线快照 —— 用于脏检查。 */
  const loadedRef = useRef<AppSettings | null>(null);
  /** 「放弃未保存的更改？」确认弹窗。 */
  const [confirmOpen, setConfirmOpen] = useState(false);
  /** D3：读取设置失败的原始错误；非 null 时渲染错误态 + 「重试」。 */
  const [loadError, setLoadError] = useState<string | null>(null);
  /** In-dialog error banner for save or sync failures. */
  const [modalAlert, setModalAlert] = useState<string | null>(null);
  /** Commits any pending thumbnail width draft before saving. */
  const thumbnailCommitRef = useRef<(() => number) | null>(null);

  /** 读取设置：成功 → 载入表单；失败 → 记录错误，交由 UI 渲染「重试」。 */
  const loadSettings = () => {
    setLoadError(null);
    setModalAlert(null);
    setSettings(null);
    api
      .getSettings()
      .then((s) => {
        const externalEditors = normalizeExternalEditors(s.externalEditors, s.photoshopPath);
        const xmpInterop = resolveXmpInterop(s);
        const normalized: AppSettings = {
          ...s,
          shortcutPreset: resolveShortcutPreset(s),
          externalEditors,
          xmpInterop,
        };
        setSettings(normalized);
        loadedRef.current = {
          ...normalized,
          externalEditors: externalEditors.map((editor) => ({ ...editor })),
          xmpInterop: {
            ...xmpInterop,
            colorLabels: { ...xmpInterop.colorLabels },
          },
        };
      })
      .catch((e) => {
        // D3：失败必须可重试 —— 不能永远停在「正在读取设置…」。
        setLoadError(String(e));
        onError?.(`读取设置失败：${String(e)}`);
      });
  };

  useEffect(() => {
    if (isOpen) loadSettings();
    // `onError` is a toast callback and intentionally not a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  const isDirty =
    settings != null &&
    loadedRef.current != null &&
    (Object.keys(settings) as (keyof AppSettings)[]).some((k) => {
      if (k === 'externalEditors') {
        return !areExternalEditorsEqual(
          settings.externalEditors,
          loadedRef.current!.externalEditors,
        );
      }
      if (k === 'xmpInterop') {
        return !xmpInteropEqual(
          resolveXmpInterop(settings),
          resolveXmpInterop(loadedRef.current),
        );
      }
      return settings[k] !== loadedRef.current![k];
    });

  /**
   * 所有关闭路径（取消 / X / Esc）都走这里：保存中禁止关闭，脏则先确认，未脏直接关。
   * 保存成功那条路不经此处——`handleSave` 自己调用 `onClose`。
   */
  const requestClose = () => {
    if (isSaving) return;
    if (isDirty) setConfirmOpen(true);
    else onClose();
  };

  const handleBrowseEditor = async (editorId: string) => {
    if (!settings) return;
    let selected: string | string[] | null;
    try {
      selected = await open({
        multiple: false,
        title: '选择外部编辑器可执行文件',
        filters: [{ name: 'Executable', extensions: ['exe', 'app'] }],
      });
    } catch (e) {
      const msg = `无法打开文件对话框：${String(e)}`;
      setModalAlert(msg);
      onError?.(msg);
      return;
    }
    if (typeof selected === 'string') {
      const currentList = settings.externalEditors ?? [];
      const updated: ExternalEditorProfile[] = currentList.map((editor) => {
        if (editor.id !== editorId) return editor;
        return {
          ...editor,
          path: selected,
          name: editor.name.trim() ? editor.name : inferEditorNameFromPath(selected),
        };
      });
      setSettings({
        ...settings,
        externalEditors: updated,
        photoshopPath: syncLegacyPhotoshopPath(updated),
      });
    }
  };

  const xmpLabelError = settings
    ? validateColorLabelSet(resolveXmpInterop(settings).colorLabels)
    : null;

  const handleSave = async () => {
    if (!settings) return;
    if (xmpLabelError) {
      setModalAlert(xmpLabelError);
      return;
    }
    setModalAlert(null);
    const committedWidth = thumbnailCommitRef.current?.() ?? settings.thumbnailWidth;
    const cleanedEditors = normalizeExternalEditors(settings.externalEditors, '');
    const toSave: AppSettings = {
      ...settings,
      thumbnailWidth: committedWidth,
      externalEditors: cleanedEditors,
      photoshopPath: syncLegacyPhotoshopPath(cleanedEditors),
      xmpInterop: resolveXmpInterop(settings),
    };
    setIsSaving(true);
    try {
      await api.saveSettings(toSave);
      onSettingsSaved(toSave);
      onClose();
    } catch (e) {
      const msg = `保存设置失败：${String(e)}`;
      setModalAlert(msg);
      onError?.(msg);
    } finally {
      setIsSaving(false);
    }
  };

  // M-06：状态行的「门控」与「数据源」统一到同一份真值。
  // `savedLumenEnabled` 缺省时退回本地值（向后兼容）。
  const effectiveSavedLumenEnabled =
    savedLumenEnabled ?? settings?.lumenEnabled ?? false;
  /** 本地勾选与已保存值不一致 —— 状态行文案要标注「保存后生效」。 */
  const lumenEnabledPending =
    settings != null && settings.lumenEnabled !== effectiveSavedLumenEnabled;
  const showLumenStatusRow =
    settings != null &&
    (effectiveSavedLumenEnabled || settings.lumenEnabled);
  const lumenStatusText = lumenStatus?.available
    ? `已连接 LUMEN RAW ${lumenStatus.foundVersion ?? ''}`.trim()
    : lumenStatus?.detail ?? '正在探测引擎…';
  const lumenStatusDisplay = lumenEnabledPending
    ? settings.lumenEnabled
      ? `${lumenStatusText}（保存后生效）`
      : '将停用 LUMEN RAW 引擎（保存后生效）'
    : lumenStatusText;

  return (
    <>
    <Modal
      isOpen={isOpen}
      onClose={requestClose}
      title="设置"
      maxWidth="max-w-2xl"
      icon={<Settings className="w-4 h-4" aria-hidden="true" />}
      disableClose={isSaving}
      alert={modalAlert}
      onDismissAlert={() => setModalAlert(null)}
      isReady={loadError !== null || settings !== null}
      focusKey={loadError !== null ? 'error' : settings !== null ? 'ready' : 'loading'}
      footer={
        <>
          <ModalFooterButton
            variant="secondary"
            onClick={requestClose}
            disabled={isSaving}
          >
            取消
          </ModalFooterButton>
          <ModalFooterButton
            variant="primary"
            onClick={handleSave}
            disabled={isSaving || !settings || !!xmpLabelError}
          >
            <Save className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{isSaving ? '保存中…' : '保存设置'}</span>
          </ModalFooterButton>
        </>
      }
    >
      {loadError !== null ? (
        // D3：读取失败 → 可读错误 + 「重试」，不再永久停在加载态。
        <div
          role="alert"
          className="flex flex-col items-start gap-3 rounded-lg border border-rose-800/50 bg-rose-950/30 p-3 text-rose-200/90"
        >
          <p className="text-xs leading-relaxed">读取设置失败：{loadError}</p>
          <button
            type="button"
            onClick={loadSettings}
            className="focus-ring px-3 py-1.5 rounded-md bg-background-surface-hover hover:bg-white/10 active:scale-[0.96] text-white/80 press"
          >
            重试
          </button>
        </div>
      ) : !settings ? (
        <p className="text-white/60 text-xs" role="status">
          正在读取设置…
        </p>
      ) : (
        <>
          <ShortcutPresetSection
            preset={resolveShortcutPreset(settings)}
            onChange={(shortcutPreset) =>
              setSettings({ ...settings, shortcutPreset })
            }
          />

          <div className="border-t border-border-subtle" />

          <EditorPathSection
            externalEditors={settings.externalEditors ?? []}
            onChange={(externalEditors) =>
              setSettings({
                ...settings,
                externalEditors,
                photoshopPath: syncLegacyPhotoshopPath(externalEditors),
              })
            }
            onBrowse={handleBrowseEditor}
          />

          <LumenSettingsSection
            settings={settings}
            onChange={setSettings}
            lumenStatus={lumenStatus}
            capabilities={capabilities}
            effectiveSavedLumenEnabled={effectiveSavedLumenEnabled}
            savedLumenCliPath={loadedRef.current?.lumenCliPath ?? ''}
            onSync={onSyncRatings ? () => onSyncRatings('') : undefined}
            onReport={(msg) => {
              if (msg.includes('失败')) setModalAlert(msg);
              onError?.(msg);
            }}
            lumenStatusDisplay={lumenStatusDisplay}
            showLumenStatusRow={showLumenStatusRow}
          />

          <ThumbnailSection
            width={settings.thumbnailWidth}
            onChange={(v) => setSettings({ ...settings, thumbnailWidth: v })}
            commitRef={thumbnailCommitRef}
          />

          <ToneAutoSaveSection
            enabled={settings.toneAutoSave ?? true}
            onChange={(v) =>
              setSettings({ ...settings, toneAutoSave: v })
            }
          />

          <XmpInteropSection
            value={resolveXmpInterop(settings)}
            onChange={(xmpInterop) => setSettings({ ...settings, xmpInterop })}
          />

          <AboutSection
            currentVersion={currentVersion ?? null}
            checkState={updateCheckState ?? { status: 'idle' }}
            skippedVersion={skippedVersion ?? null}
            onCheck={onCheckUpdate}
            onRestoreSkipped={onRestoreSkipped}
          />
        </>
      )}
    </Modal>
    <ConfirmDialog
      isOpen={confirmOpen}
      onClose={() => setConfirmOpen(false)}
      onConfirm={onClose}
      title="放弃未保存的更改？"
      message="你对设置所做的修改尚未保存。放弃这些更改并关闭？"
      confirmLabel="放弃更改"
      cancelLabel="继续编辑"
      destructive
    />
    </>
  );
};
