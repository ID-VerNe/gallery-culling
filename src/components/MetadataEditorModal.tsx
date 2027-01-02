import React, { useState, useEffect, useId, useRef } from 'react';
import { Sliders, X } from 'lucide-react';
import {
  BatchMetadataResult,
  IptcPatch,
  IptcTemplate,
  KeywordMergeMode,
  PhotoGroupInfo,
} from '../types';
import { api } from '../services/api';
import { Modal, ModalFooterButton } from './Modal';
import { ConfirmDialog } from './ConfirmDialog';
import { LensPresetPanel } from './LensPresetPanel';
import { IptcTemplatePanel } from './IptcTemplatePanel';
import { TaskProgressBar } from './TaskProgressBar';
import { BatchOutcomePanel } from './BatchOutcomePanel';
import { useActivity, useTaskMutex } from '../hooks/useTaskMutex';
import { useTaskProgress } from '../hooks/useTaskProgress';
import { useFieldA11y } from './FormA11y';

type MetadataEditorTab = 'lens' | 'iptc';

interface MetadataEditorModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentGroup?: PhotoGroupInfo;
  filteredGroups: PhotoGroupInfo[];
  allGroups: PhotoGroupInfo[];
  onMetadataUpdated: (
    targetIds: string[],
    lensModel: string,
    focalLength: string,
    aperture: string,
    iptc?: IptcPatch,
  ) => void;
  onError?: (message: string) => void;
}

/** 同步范围的「可读」名称：写进 footer、确认按钮与事后反馈，避免只显示数字。 */
const SCOPE_LABELS: Record<'current' | 'filtered' | 'all', string> = {
  current: '仅当前照片',
  filtered: '当前筛选集',
  all: '全部扫描照片',
};

interface MetadataBatchOutcomeView {
  result: BatchMetadataResult;
  scopeLabel: string;
}

export const MetadataEditorModal: React.FC<MetadataEditorModalProps> = ({
  isOpen,
  onClose,
  currentGroup,
  filteredGroups,
  allGroups,
  onMetadataUpdated,
  onError,
}) => {
  const [activeTab, setActiveTab] = useState<MetadataEditorTab>('lens');
  const [lensModel, setLensModel] = useState('');
  const [focalLength, setFocalLength] = useState('');
  const [aperture, setAperture] = useState('');
  // IPTC 字段与逐字段勾选开关
  const [iptcKeywords, setIptcKeywords] = useState<string[]>([]);
  const [keywordInput, setKeywordInput] = useState('');
  const [keywordMergeMode, setKeywordMergeMode] = useState<KeywordMergeMode>('append');
  const [iptcCaption, setIptcCaption] = useState('');
  const [iptcHeadline, setIptcHeadline] = useState('');
  const [iptcCreator, setIptcCreator] = useState('');
  const [iptcCopyright, setIptcCopyright] = useState('');
  const [applyKeywords, setApplyKeywords] = useState(false);
  const [applyCaption, setApplyCaption] = useState(false);
  const [applyHeadline, setApplyHeadline] = useState(false);
  const [applyCreator, setApplyCreator] = useState(false);
  const [applyCopyright, setApplyCopyright] = useState(false);
  // 默认只作用于「当前照片」：批量写入必须由用户显式扩大范围，
  // 否则一次误点会把当前照片的镜头信息覆盖到整个已扫描目录（H-03）。
  const [syncScope, setSyncScope] = useState<'current' | 'filtered' | 'all'>('current');
  const [activeTotal, setActiveTotal] = useState(0);
  const [lastOutcome, setLastOutcome] = useState<MetadataBatchOutcomeView | null>(null);
  const [isConfirmOpen, setIsConfirmOpen] = useState(false);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [modalAlert, setModalAlert] = useState<string | null>(null);
  const [fieldsTouched, setFieldsTouched] = useState(false);

  const initialValuesRef = useRef({ lensModel: '', focalLength: '', aperture: '' });
  const retryBtnRef = useRef<HTMLButtonElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  const metadataTask = useTaskProgress('metadata');
  const isSaving = metadataTask.isRunning;

  // FR-09：批量写盘接进全局互斥表，防止与扫描/导出/渲染/AI/调色/XMP 刷新/选片集并发写侧边栏。
  const mutex = useTaskMutex();
  useActivity('batch-write', isSaving);
  const blockedReason = mutex.blockReason('batch-write');

  const lensId = useId();
  const focalId = useId();
  const apertureId = useId();
  const blockedId = useId();
  const kwInputId = useId();
  const captionId = useId();
  const headlineId = useId();
  const creatorId = useId();
  const copyrightId = useId();

  const currentGroupId = currentGroup?.id;
  const currentGroupRef = useRef(currentGroup);
  currentGroupRef.current = currentGroup;

  // 仅在弹窗打开或切换目标照片（id 变化）时初始化表单与结果；
  // 写盘后 onMetadataUpdated 会生成新的 currentGroup 对象引用，不能因此抹掉 lastOutcome。
  useEffect(() => {
    if (isOpen) {
      const group = currentGroupRef.current;
      const nextLens = group?.exif?.lensModel || '';
      const nextFocal = group?.exif?.focalLength || '';
      const nextAperture = group?.exif?.aperture || '';
      setLensModel(nextLens);
      setFocalLength(nextFocal);
      setAperture(nextAperture);
      setIptcKeywords(group?.keywords ? [...group.keywords] : []);
      setKeywordInput('');
      setKeywordMergeMode('append');
      setIptcCaption(group?.caption || '');
      setIptcHeadline(group?.headline || '');
      setIptcCreator(group?.creator || '');
      setIptcCopyright(group?.copyright || '');
      setApplyKeywords(false);
      setApplyCaption(false);
      setApplyHeadline(false);
      setApplyCreator(false);
      setApplyCopyright(false);
      initialValuesRef.current = {
        lensModel: nextLens,
        focalLength: nextFocal,
        aperture: nextAperture,
      };
      setSyncScope('current');
      setLastOutcome(null);
      setModalAlert(null);
      setFieldsTouched(false);
      setDiscardConfirmOpen(false);
    } else {
      setActiveTab('lens');
      setSyncScope('current');
      setModalAlert(null);
      setFieldsTouched(false);
      setDiscardConfirmOpen(false);
    }
  }, [isOpen, currentGroupId]);

  const allLensFieldsEmpty = !lensModel.trim() && !focalLength.trim() && !aperture.trim();
  const hasAnyIptcSelected =
    applyKeywords || applyCaption || applyHeadline || applyCreator || applyCopyright;
  const allFieldsEmpty = activeTab === 'lens' ? allLensFieldsEmpty : !hasAnyIptcSelected;
  const showEmptyError = activeTab === 'lens' && allLensFieldsEmpty && fieldsTouched;
  const fieldsA11y = useFieldA11y({ hasHint: true, hasError: showEmptyError });

  const isDirty =
    lensModel.trim() !== initialValuesRef.current.lensModel.trim() ||
    focalLength.trim() !== initialValuesRef.current.focalLength.trim() ||
    aperture.trim() !== initialValuesRef.current.aperture.trim() ||
    hasAnyIptcSelected;

  const requestClose = () => {
    if (isSaving) return;
    if (isDirty) setDiscardConfirmOpen(true);
    else onClose();
  };

  const reportModalError = (msg: string) => {
    setModalAlert(msg);
    onError?.(msg);
  };

  const targetGroups =
    syncScope === 'current'
      ? currentGroup
        ? [currentGroup]
        : []
      : syncScope === 'filtered'
      ? filteredGroups
      : allGroups;

  const scopeLabel = SCOPE_LABELS[syncScope];

  const handleApplyPreset = (preset: {
    name: string;
    focal: string;
    aperture: string;
  }) => {
    setLensModel(preset.name);
    setFocalLength(preset.focal);
    setAperture(preset.aperture);
    setFieldsTouched(true);
  };

  const addKeywordChips = (raw: string) => {
    const parts = raw
      .split(/[,，;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    setIptcKeywords((prev) => {
      const seen = new Set(prev.map((k) => k.toLowerCase()));
      const next = [...prev];
      for (const p of parts) {
        const lower = p.toLowerCase();
        if (!seen.has(lower)) {
          seen.add(lower);
          next.push(p);
        }
      }
      return next;
    });
    setApplyKeywords(true);
  };

  const handleApplyIptcTemplate = (tpl: IptcTemplate) => {
    if (tpl.keywords.length > 0) {
      setIptcKeywords([...tpl.keywords]);
      setApplyKeywords(true);
    }
    if (tpl.caption) {
      setIptcCaption(tpl.caption);
      setApplyCaption(true);
    }
    if (tpl.headline) {
      setIptcHeadline(tpl.headline);
      setApplyHeadline(true);
    }
    if (tpl.creator) {
      setIptcCreator(tpl.creator);
      setApplyCreator(true);
    }
    if (tpl.copyright) {
      setIptcCopyright(tpl.copyright);
      setApplyCopyright(true);
    }
  };

  const buildIptcPatch = (): IptcPatch | null => {
    if (activeTab !== 'iptc' || !hasAnyIptcSelected) return null;
    const patch: IptcPatch = {};
    if (applyKeywords) {
      patch.keywords = [...iptcKeywords];
      patch.keywordMergeMode = keywordMergeMode;
    }
    if (applyCaption) patch.caption = iptcCaption.trim();
    if (applyHeadline) patch.headline = iptcHeadline.trim();
    if (applyCreator) patch.creator = iptcCreator.trim();
    if (applyCopyright) patch.copyright = iptcCopyright.trim();
    return patch;
  };

  /** 真正落盘的写操作。只在「1 张」、「二次确认通过」或「重试失败项」时调用。 */
  const performSave = async (overridePaths?: string[]) => {
    if (blockedReason) return;

    const filePaths =
      overridePaths ??
      targetGroups
        .map((g) => g.raw?.path || g.jpg?.path)
        .filter((p): p is string => Boolean(p));

    if (filePaths.length === 0) {
      reportModalError('没有可更新的目标照片，请先扫描文件夹。');
      return;
    }

    // 路径 → 分组 ID 的映射（覆盖 allGroups，确保重试时也能准确回写内存）。
    const pathToGroupIds = new Map<string, string[]>();
    for (const group of allGroups) {
      const p = group.raw?.path || group.jpg?.path;
      if (!p) continue;
      const ids = pathToGroupIds.get(p);
      if (ids) ids.push(group.id);
      else pathToGroupIds.set(p, [group.id]);
    }
    if (currentGroup) {
      const p = currentGroup.raw?.path || currentGroup.jpg?.path;
      if (p) {
        const ids = pathToGroupIds.get(p);
        if (!ids) pathToGroupIds.set(p, [currentGroup.id]);
        else if (!ids.includes(currentGroup.id)) ids.push(currentGroup.id);
      }
    }

    const isIptcMode = activeTab === 'iptc';
    const trimmedLens = isIptcMode ? '' : lensModel.trim();
    const trimmedFocal = isIptcMode ? '' : focalLength.trim();
    const trimmedAperture = isIptcMode ? '' : aperture.trim();
    const iptcPatch = buildIptcPatch();

    setActiveTotal(filePaths.length);
    setLastOutcome(null);
    setModalAlert(null);
    metadataTask.start();

    try {
      const result = isIptcMode
        ? await api.batchUpdateMetadata(
            filePaths,
            undefined,
            undefined,
            undefined,
            iptcPatch,
          )
        : await api.batchUpdateMetadata(
            filePaths,
            trimmedLens || undefined,
            trimmedFocal || undefined,
            trimmedAperture || undefined,
          );

      // 只把真正写盘成功的路径映射回分组 ID；0 张成功时不触发内存更新。
      const succeededIdSet = new Set<string>();
      for (const path of result.succeeded) {
        const ids = pathToGroupIds.get(path);
        if (ids) {
          for (const id of ids) succeededIdSet.add(id);
        }
      }
      const succeededIds = Array.from(succeededIdSet);
      if (succeededIds.length > 0) {
        if (iptcPatch) {
          onMetadataUpdated(succeededIds, trimmedLens, trimmedFocal, trimmedAperture, iptcPatch);
        } else {
          onMetadataUpdated(succeededIds, trimmedLens, trimmedFocal, trimmedAperture);
        }
      }
      if (result.failed.length === 0 && !result.cancelled && succeededIds.length > 0) {
        if (isIptcMode) {
          setApplyKeywords(false);
          setApplyCaption(false);
          setApplyHeadline(false);
          setApplyCreator(false);
          setApplyCopyright(false);
        } else {
          initialValuesRef.current = {
            lensModel: trimmedLens,
            focalLength: trimmedFocal,
            aperture: trimmedAperture,
          };
        }
      }

      setLastOutcome({ result, scopeLabel });
    } catch (err) {
      reportModalError(`同步元数据失败：${String(err)}`);
    } finally {
      metadataTask.finish();
    }
  };

  const handleSave = () => {
    if (blockedReason) return;
    if (targetGroups.length === 0) {
      reportModalError('没有可更新的目标照片，请先扫描文件夹。');
      return;
    }
    if (allFieldsEmpty) {
      setFieldsTouched(true);
      reportModalError(
        activeTab === 'iptc'
          ? '请至少勾选一项要写入的 IPTC 元数据字段。'
          : '请至少填写一项镜头信息：镜头型号、焦段或光圈值。',
      );
      return;
    }

    // 只有单张才允许直接写盘；批量范围必须经二次确认，堵住「打开即误点」。
    if (targetGroups.length === 1) {
      void performSave();
      return;
    }
    setIsConfirmOpen(true);
  };

  const handleCancelBatch = async () => {
    try {
      await metadataTask.cancel();
    } catch (err) {
      reportModalError(`取消元数据写入失败：${String(err)}`);
    }
  };

  const handleRetryFailed = () => {
    if (!lastOutcome || lastOutcome.result.failed.length === 0 || isSaving || blockedReason) {
      return;
    }
    void performSave(lastOutcome.result.failed.map((f) => f.path));
  };

  const renderOutcomePanel = () => {
    if (!lastOutcome) return null;
    const { result, scopeLabel: resultScope } = lastOutcome;

    if (result.failed.length > 0) {
      const summary = result.cancelled
        ? `已取消：成功写入 ${result.succeeded.length} 张，${result.failed.length} 张失败。`
        : result.succeeded.length > 0
        ? `部分失败：已写入 ${result.succeeded.length} 张，${result.failed.length} 张失败。`
        : `写入失败：共 ${result.failed.length} 张照片未能写入 XMP。`;

      return (
        <BatchOutcomePanel
          variant="failed"
          summary={summary}
          failures={result.failed.map((f) => ({
            label: f.path,
            reason: f.reason,
          }))}
          onRetryFailed={handleRetryFailed}
          retryDisabled={isSaving || !!blockedReason}
          retryButtonRef={retryBtnRef}
        />
      );
    }

    if (result.cancelled) {
      return (
        <BatchOutcomePanel
          variant="cancelled"
          summary={`已取消：取消前已写入 ${result.succeeded.length} 张，其余照片未修改。`}
        />
      );
    }

    return (
      <BatchOutcomePanel
        variant="succeeded"
        summary={`已写入「${resultScope}」的 ${result.succeeded.length} 张照片的 XMP 侧边栏。`}
      />
    );
  };

  const focusPhase = isSaving ? 'busy' : lastOutcome ? 'result' : 'idle';

  return (
    <>
    <Modal
      isOpen={isOpen}
      onClose={requestClose}
      title="镜头元数据批量编辑"
      maxWidth="max-w-lg"
      // D6：写盘进行中禁用 X / Esc，避免误关后失去写入反馈。
      disableClose={isSaving}
      alert={modalAlert}
      onDismissAlert={() => setModalAlert(null)}
      focusKey={focusPhase}
      initialFocusRef={
        lastOutcome
          ? lastOutcome.result.failed.length > 0
            ? retryBtnRef
            : closeBtnRef
          : undefined
      }
      icon={<Sliders className="w-4 h-4" aria-hidden="true" />}
      footer={
        <>
          <div className="mr-auto min-w-0 flex flex-col gap-0.5 text-[11px] leading-snug">
            {isSaving ? (
              <span className="text-white/70">写入进行中，暂不可关闭；如需中止请点击上方进度条的「取消」。</span>
            ) : (
              <>
                <span className="text-white/70">
                  将更新 <strong className="text-white">「{scopeLabel}」</strong> 的{' '}
                  <strong className="text-white font-mono tabular-nums">
                    {targetGroups.length}
                  </strong>{' '}
                  张照片
                </span>
                {blockedReason && (
                  <span id={blockedId} className="text-amber-200/90">
                    {blockedReason}
                  </span>
                )}
              </>
            )}
          </div>
          <ModalFooterButton
            ref={closeBtnRef}
            variant="secondary"
            onClick={requestClose}
            disabled={isSaving}
          >
            {lastOutcome ? '关闭' : '取消'}
          </ModalFooterButton>
          <ModalFooterButton
            variant="primary"
            onClick={handleSave}
            disabled={isSaving || targetGroups.length === 0 || allFieldsEmpty || !!blockedReason}
            aria-describedby={!isSaving && blockedReason ? blockedId : undefined}
          >
            {/* D7：批量写 XMP 可能上千张，至少给出待写张数。 */}
            {isSaving
              ? `正在写入 ${activeTotal || targetGroups.length} 张…`
              : `确认并同步「${scopeLabel}」`}
          </ModalFooterButton>
        </>
      }
    >
      {/* 标签页切换：手动镜头 EXIF（默认） / IPTC 元数据 */}
      <div
        role="tablist"
        aria-label="元数据编辑模式"
        className="flex items-center gap-1 rounded-lg bg-background-base p-1 border border-border-default"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'lens'}
          disabled={isSaving}
          onClick={() => {
            setActiveTab('lens');
            setModalAlert(null);
          }}
          className={`focus-ring flex-1 px-3 py-1.5 rounded-md text-xs font-medium press disabled:opacity-40 ${
            activeTab === 'lens'
              ? 'bg-white text-black'
              : 'text-white/70 hover:text-white hover:bg-white/10'
          }`}
        >
          手动镜头 EXIF
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'iptc'}
          disabled={isSaving}
          onClick={() => {
            setActiveTab('iptc');
            setModalAlert(null);
          }}
          className={`focus-ring flex-1 px-3 py-1.5 rounded-md text-xs font-medium press disabled:opacity-40 ${
            activeTab === 'iptc'
              ? 'bg-white text-black'
              : 'text-white/70 hover:text-white hover:bg-white/10'
          }`}
        >
          IPTC 元数据
        </button>
      </div>

      {activeTab === 'lens' ? (
        <>
          {/* 镜头快捷预设：由用户自己维护（ADR-013），存在 settings.lens_presets */}
          <LensPresetPanel isOpen={isOpen} onError={reportModalError} onApply={handleApplyPreset} />

          {/* Form fields */}
          <fieldset
            disabled={isSaving}
            className="space-y-3.5 bg-background-header p-4 rounded-xl border border-border-default disabled:opacity-60"
          >
            <legend className="sr-only">镜头元数据</legend>
            <p id={fieldsA11y.hintId} className="text-[11px] leading-snug text-white/60">
              请至少填写以下任意一项（镜头型号、焦段或光圈值）。
            </p>
            <div>
              <label htmlFor={lensId} className="block text-white/80 font-medium mb-1">
                镜头型号
              </label>
              <input
                id={lensId}
                type="text"
                value={lensModel}
                onChange={(e) => {
                  setLensModel(e.target.value);
                  setFieldsTouched(true);
                }}
                placeholder="例如: Voigtlander APO-LANTHAR 50mm F2"
                {...fieldsA11y.inputProps}
                className="focus-ring w-full bg-background-input border border-white/15 rounded-lg px-3 py-2 text-white font-mono placeholder-gray-500 focus:border-white/40 text-xs"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor={focalId}
                  className="block text-white/80 font-medium mb-1"
                >
                  焦段 / 焦距
                </label>
                <input
                  id={focalId}
                  type="text"
                  inputMode="text"
                  value={focalLength}
                  onChange={(e) => {
                    setFocalLength(e.target.value);
                    setFieldsTouched(true);
                  }}
                  placeholder="例如: 50mm 或 35mm"
                  {...fieldsA11y.inputProps}
                  className="focus-ring w-full bg-background-input border border-white/15 rounded-lg px-3 py-2 text-white font-mono placeholder-gray-500 focus:border-white/40 text-xs"
                />
              </div>
              <div>
                <label
                  htmlFor={apertureId}
                  className="block text-white/80 font-medium mb-1"
                >
                  光圈值
                </label>
                <input
                  id={apertureId}
                  type="text"
                  inputMode="text"
                  value={aperture}
                  onChange={(e) => {
                    setAperture(e.target.value);
                    setFieldsTouched(true);
                  }}
                  placeholder="例如: f/2.0 或 f/1.4"
                  {...fieldsA11y.inputProps}
                  className="focus-ring w-full bg-background-input border border-white/15 rounded-lg px-3 py-2 text-white font-mono placeholder-gray-500 focus:border-white/40 text-xs"
                />
              </div>
            </div>

            {showEmptyError && (
              <p id={fieldsA11y.errorId} role="alert" className="text-[11px] leading-snug text-rose-300">
                请至少填写一项镜头信息：镜头型号、焦段或光圈值。
              </p>
            )}
          </fieldset>
        </>
      ) : (
        <>
          <IptcTemplatePanel
            active={isOpen && activeTab === 'iptc'}
            currentDraft={{
              keywords: iptcKeywords,
              caption: iptcCaption,
              headline: iptcHeadline,
              creator: iptcCreator,
              copyright: iptcCopyright,
            }}
            onApply={handleApplyIptcTemplate}
            onError={reportModalError}
          />

          <fieldset
            disabled={isSaving}
            className="space-y-3 bg-background-header p-4 rounded-xl border border-border-default disabled:opacity-60"
          >
            <legend className="sr-only">IPTC 元数据</legend>
            <p className="text-[11px] leading-snug text-white/60">
              勾选需要写入的字段；未勾选字段会保留各照片原值（同时完整保留 ACR 调色与第三方命名空间）。
            </p>

            {/* Keywords */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label className="flex items-center gap-2 text-white/85 font-medium text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={applyKeywords}
                    onChange={(e) => setApplyKeywords(e.target.checked)}
                    aria-label="应用关键词"
                    className="focus-ring w-3.5 h-3.5 accent-white"
                  />
                  <span>关键词（dc:subject）</span>
                </label>
                <div className="flex items-center gap-1 text-[11px] leading-snug">
                  <button
                    type="button"
                    onClick={() => setKeywordMergeMode('append')}
                    className={`focus-ring px-2 py-0.5 rounded press ${
                      keywordMergeMode === 'append'
                        ? 'bg-white text-black font-medium'
                        : 'bg-white/10 text-white/70 hover:text-white'
                    }`}
                  >
                    追加合并
                  </button>
                  <button
                    type="button"
                    onClick={() => setKeywordMergeMode('replace')}
                    className={`focus-ring px-2 py-0.5 rounded press ${
                      keywordMergeMode === 'replace'
                        ? 'bg-white text-black font-medium'
                        : 'bg-white/10 text-white/70 hover:text-white'
                    }`}
                  >
                    覆盖替换
                  </button>
                </div>
              </div>

              {iptcKeywords.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {iptcKeywords.map((kw) => (
                    <span
                      key={kw}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-white/10 border border-white/15 text-xs text-white/90"
                    >
                      <span>{kw}</span>
                      <button
                        type="button"
                        aria-label={`移除关键词 ${kw}`}
                        onClick={() => {
                          setIptcKeywords((prev) => prev.filter((item) => item !== kw));
                          setApplyKeywords(true);
                        }}
                        className="focus-ring rounded-full p-0.5 text-white/60 hover:text-white"
                      >
                        <X className="w-3 h-3" aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <div className="flex items-center gap-1.5">
                <input
                  id={kwInputId}
                  type="text"
                  aria-label="添加关键词"
                  value={keywordInput}
                  onChange={(e) => setKeywordInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ',') {
                      e.preventDefault();
                      addKeywordChips(keywordInput);
                      setKeywordInput('');
                    }
                  }}
                  placeholder="输入关键词后按回车或逗号添加（支持多个逗号分隔）"
                  className="focus-ring flex-1 bg-background-input border border-white/15 rounded-lg px-3 py-1.5 text-white placeholder-gray-500 focus:border-white/40 text-xs"
                />
                <button
                  type="button"
                  disabled={!keywordInput.trim()}
                  onClick={() => {
                    addKeywordChips(keywordInput);
                    setKeywordInput('');
                  }}
                  className="focus-ring px-2.5 py-1.5 rounded-lg bg-background-surface-hover hover:bg-white/10 text-white text-xs press disabled:opacity-40"
                >
                  添加
                </button>
              </div>
            </div>

            {/* Caption */}
            <div className="space-y-1">
              <label
                htmlFor={captionId}
                className="flex items-center gap-2 text-white/85 font-medium text-xs cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={applyCaption}
                  onChange={(e) => setApplyCaption(e.target.checked)}
                  aria-label="应用说明"
                  className="focus-ring w-3.5 h-3.5 accent-white"
                />
                <span>说明 / 图注（dc:description）</span>
              </label>
              <textarea
                id={captionId}
                rows={2}
                value={iptcCaption}
                onChange={(e) => {
                  setIptcCaption(e.target.value);
                  setApplyCaption(true);
                }}
                placeholder="输入照片说明或图注"
                className="focus-ring w-full bg-background-input border border-white/15 rounded-lg px-3 py-1.5 text-white placeholder-gray-500 focus:border-white/40 text-xs"
              />
            </div>

            {/* Headline */}
            <div className="space-y-1">
              <label
                htmlFor={headlineId}
                className="flex items-center gap-2 text-white/85 font-medium text-xs cursor-pointer"
              >
                <input
                  type="checkbox"
                  checked={applyHeadline}
                  onChange={(e) => setApplyHeadline(e.target.checked)}
                  aria-label="应用标题"
                  className="focus-ring w-3.5 h-3.5 accent-white"
                />
                <span>标题（photoshop:Headline）</span>
              </label>
              <input
                id={headlineId}
                type="text"
                value={iptcHeadline}
                onChange={(e) => {
                  setIptcHeadline(e.target.value);
                  setApplyHeadline(true);
                }}
                placeholder="例如: 2026 秋季外拍"
                className="focus-ring w-full bg-background-input border border-white/15 rounded-lg px-3 py-1.5 text-white placeholder-gray-500 focus:border-white/40 text-xs"
              />
            </div>

            {/* Creator & Copyright */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label
                  htmlFor={creatorId}
                  className="flex items-center gap-2 text-white/85 font-medium text-xs cursor-pointer"
                >
                  <input
                    type="checkbox"
                    checked={applyCreator}
                    onChange={(e) => setApplyCreator(e.target.checked)}
                    aria-label="应用创作者"
                    className="focus-ring w-3.5 h-3.5 accent-white"
                  />
                  <span>创作者（dc:creator）</span>
                </label>
                <input
                  id={creatorId}
                  type="text"
                  value={iptcCreator}
                  onChange={(e) => {
                    setIptcCreator(e.target.value);
                    setApplyCreator(true);
                  }}
                  placeholder="例如: Jane Doe"
                  className="focus-ring w-full bg-background-input border border-white/15 rounded-lg px-3 py-1.5 text-white placeholder-gray-500 focus:border-white/40 text-xs"
                />
              </div>
              <div className="space-y-1">
                <label
                  htmlFor={copyrightId}
                  className="flex items-center gap-2 text-white/85 font-medium text-xs cursor-pointer"
                >
                  <input
                    type="checkbox"
                    checked={applyCopyright}
                    onChange={(e) => setApplyCopyright(e.target.checked)}
                    aria-label="应用版权"
                    className="focus-ring w-3.5 h-3.5 accent-white"
                  />
                  <span>版权（dc:rights）</span>
                </label>
                <input
                  id={copyrightId}
                  type="text"
                  value={iptcCopyright}
                  onChange={(e) => {
                    setIptcCopyright(e.target.value);
                    setApplyCopyright(true);
                  }}
                  placeholder="例如: © 2026 Studio"
                  className="focus-ring w-full bg-background-input border border-white/15 rounded-lg px-3 py-1.5 text-white placeholder-gray-500 focus:border-white/40 text-xs"
                />
              </div>
            </div>
          </fieldset>
        </>
      )}

      {/* Sync Scope Selection */}
      <fieldset disabled={isSaving} className="disabled:opacity-60">
        <legend className="block text-white/80 font-medium mb-2">
          批量同步目标范围
        </legend>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          {(
            [
              {
                value: 'current' as const,
                label: '仅当前选中照片',
                count: currentGroup ? 1 : 0,
              },
              {
                value: 'filtered' as const,
                label: '当前筛选集',
                count: filteredGroups.length,
              },
              {
                value: 'all' as const,
                label: '全部扫描照片',
                count: allGroups.length,
                hint: '含未被筛选显示的照片',
              },
            ] satisfies Array<{
              value: 'current' | 'filtered' | 'all';
              label: string;
              count: number;
              hint?: string;
            }>
          ).map((option) => {
            const checked = syncScope === option.value;
            return (
              <label
                key={option.value}
                className={`focus-ring-within flex flex-col items-center justify-center gap-1 p-2.5 rounded-xl border text-center cursor-pointer transition-colors ${
                  checked
                    ? 'border-white/60 bg-white/15 text-white font-medium'
                    : 'border-border-default bg-background-surface-hover text-white/70 hover:text-white hover:bg-white/10'
                }`}
              >
                <input
                  type="radio"
                  name="metadata-sync-scope"
                  value={option.value}
                  checked={checked}
                  onChange={() => setSyncScope(option.value)}
                  className="sr-only"
                />
                <span>{option.label}</span>
                <span className="text-[10px] text-white/60 font-mono tabular-nums">
                  ({option.count} 张)
                </span>
                {option.hint && (
                  <span className="text-[10px] text-amber-300/80 leading-tight">
                    {option.hint}
                  </span>
                )}
              </label>
            );
          })}
        </div>
      </fieldset>

      {/* Info note */}
      <div className="p-3 bg-blue-950/30 border border-blue-800/40 rounded-xl text-blue-100 text-[11px] leading-snug">
        保存后将自动为所选照片写入符合 Adobe 标准的 aux:Lens 和 exif:FocalLength
        侧边栏，保留现有星标与标记，导入 Lightroom Classic 或 Photoshop ACR
        即刻识别。
      </div>

      {/* Live progress + cancel */}
      <TaskProgressBar
        isRunning={isSaving}
        processed={metadataTask.progress?.processed ?? 0}
        total={metadataTask.progress?.total ?? activeTotal}
        label="正在写入镜头元数据"
        current={metadataTask.progress?.current}
        onCancel={handleCancelBatch}
        cancelRequested={metadataTask.cancelRequested}
        cancelStalled={metadataTask.cancelStalled}
        onForceFinish={metadataTask.finish}
        className="bg-background-base border border-border-default rounded p-2.5"
      />

      {/* Three-state result panel */}
      {renderOutcomePanel()}
    </Modal>

    {/* 批量范围二次确认：只有单张才允许直接写盘。作为兄弟节点渲染，
        避免嵌进上一层的 dialog 面板（焦点陷阱 / Escape 语义互相污染）。 */}
    <ConfirmDialog
      isOpen={isConfirmOpen}
      onClose={() => setIsConfirmOpen(false)}
      onConfirm={() => {
        void performSave();
      }}
      destructive
      icon={<Sliders className="w-4 h-4" aria-hidden="true" />}
      title={`将覆盖 ${targetGroups.length} 张照片的镜头信息`}
      message={`这会重写 ${targetGroups.length} 个 XMP 侧边栏里的镜头型号 / 焦段 / 光圈，且无法撤销。建议改用「仅当前照片」或「当前筛选集」缩小范围。`}
      confirmLabel={`仍然覆盖 ${targetGroups.length} 张`}
      cancelLabel="返回"
    />

    <ConfirmDialog
      isOpen={discardConfirmOpen}
      onClose={() => setDiscardConfirmOpen(false)}
      onConfirm={onClose}
      title="放弃未保存的镜头元数据？"
      message="你对镜头信息所做的修改尚未同步。放弃这些更改并关闭？"
      confirmLabel="放弃更改"
      cancelLabel="继续编辑"
      destructive
    />
    </>
  );
};
