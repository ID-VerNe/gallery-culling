import React, { useEffect, useState } from 'react';
import { Bookmark, Check, Pencil, Plus, Trash2, X } from 'lucide-react';
import type { IptcTemplate } from '../types';
import { api } from '../services/api';

export interface IptcFormDraft {
  keywords: string[];
  caption: string;
  headline: string;
  creator: string;
  copyright: string;
}

interface IptcTemplatePanelProps {
  /** 仅在弹窗打开且处于 IPTC 标签页时才加载模板，避免影响镜头标签页与既有测试。 */
  active: boolean;
  currentDraft: IptcFormDraft;
  onApply: (template: IptcTemplate) => void;
  onError?: (message: string) => void;
}

function makeTemplateId(): string {
  return `iptc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export const IptcTemplatePanel: React.FC<IptcTemplatePanelProps> = ({
  active,
  currentDraft,
  onApply,
  onError,
}) => {
  const [templates, setTemplates] = useState<IptcTemplate[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [isAdding, setIsAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [templateName, setTemplateName] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    if (!active || loaded) return;
    let cancelled = false;
    api
      .getIptcTemplates()
      .then((list) => {
        if (!cancelled) {
          setTemplates(Array.isArray(list) ? list : []);
          setLoaded(true);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLoaded(true);
          onError?.(`读取 IPTC 模板失败：${String(err)}`);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [active, loaded, onError]);

  const persist = async (next: IptcTemplate[]) => {
    setIsSaving(true);
    try {
      await api.saveIptcTemplates(next);
      setTemplates(next);
    } catch (err) {
      onError?.(`保存 IPTC 模板失败：${String(err)}`);
    } finally {
      setIsSaving(false);
    }
  };

  const handleSaveCurrentAsTemplate = async () => {
    const name = templateName.trim();
    if (!name) return;

    if (editingId) {
      const next = templates.map((t) =>
        t.id === editingId
          ? {
              ...t,
              name,
              keywords: [...currentDraft.keywords],
              caption: currentDraft.caption.trim(),
              headline: currentDraft.headline.trim(),
              creator: currentDraft.creator.trim(),
              copyright: currentDraft.copyright.trim(),
            }
          : t,
      );
      await persist(next);
      setEditingId(null);
      setIsAdding(false);
      setTemplateName('');
      return;
    }

    const created: IptcTemplate = {
      id: makeTemplateId(),
      name,
      keywords: [...currentDraft.keywords],
      caption: currentDraft.caption.trim(),
      headline: currentDraft.headline.trim(),
      creator: currentDraft.creator.trim(),
      copyright: currentDraft.copyright.trim(),
    };
    await persist([...templates, created]);
    setIsAdding(false);
    setTemplateName('');
  };

  const handleStartEdit = (tpl: IptcTemplate) => {
    onApply(tpl);
    setEditingId(tpl.id);
    setTemplateName(tpl.name);
    setIsAdding(true);
  };

  const handleDelete = async (id: string) => {
    const next = templates.filter((t) => t.id !== id);
    await persist(next);
    if (editingId === id) {
      setEditingId(null);
      setIsAdding(false);
      setTemplateName('');
    }
  };

  return (
    <div className="space-y-2 rounded-xl border border-border-default bg-background-header p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-medium text-white/80">
          <Bookmark className="w-3.5 h-3.5 text-white/60" aria-hidden="true" />
          IPTC 模板
        </span>
        {!isAdding && (
          <button
            type="button"
            disabled={isSaving}
            onClick={() => {
              setEditingId(null);
              setTemplateName('');
              setIsAdding(true);
            }}
            className="focus-ring flex items-center gap-1 px-2 py-1 rounded-md text-[11px] leading-snug bg-background-surface-hover hover:bg-white/10 text-white/85 press disabled:opacity-40"
          >
            <Plus className="w-3 h-3" aria-hidden="true" />
            存为模板
          </button>
        )}
      </div>

      {isAdding && (
        <div className="flex items-center gap-1.5">
          <input
            type="text"
            aria-label="IPTC 模板名称"
            value={templateName}
            onChange={(e) => setTemplateName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleSaveCurrentAsTemplate();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setIsAdding(false);
                setEditingId(null);
              }
            }}
            placeholder={editingId ? '修改模板名称后保存当前字段' : '输入模板名称（如：商业人像）'}
            className="focus-ring flex-1 min-w-0 bg-background-input border border-white/15 rounded-md px-2.5 py-1 text-xs text-white placeholder-gray-500 outline-none focus:border-white/40"
          />
          <button
            type="button"
            disabled={isSaving || !templateName.trim()}
            onClick={() => void handleSaveCurrentAsTemplate()}
            aria-label="保存 IPTC 模板"
            className="focus-ring px-2 py-1 rounded-md bg-white text-black hover:bg-gray-200 text-xs flex items-center gap-1 press disabled:opacity-40"
          >
            <Check className="w-3.5 h-3.5" aria-hidden="true" />
            保存
          </button>
          <button
            type="button"
            disabled={isSaving}
            onClick={() => {
              setIsAdding(false);
              setEditingId(null);
              setTemplateName('');
            }}
            aria-label="取消编辑模板"
            className="focus-ring p-1 rounded-md text-white/60 hover:text-white hover:bg-white/10 press"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {templates.length === 0 ? (
        <p className="text-[11px] leading-snug text-white/50">
          暂无已保存模板。填写下方 IPTC 字段后可点击「存为模板」一键复用。
        </p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {templates.map((tpl) => (
            <div
              key={tpl.id}
              className="inline-flex items-center rounded-md border border-border-default bg-background-base/80 text-xs"
            >
              <button
                type="button"
                onClick={() => onApply(tpl)}
                className="focus-ring px-2.5 py-1 text-white/85 hover:text-white hover:bg-white/10 rounded-l-md press"
                title={`一键套用模板「${tpl.name}」`}
              >
                {tpl.name}
              </button>
              <button
                type="button"
                disabled={isSaving}
                onClick={() => handleStartEdit(tpl)}
                aria-label={`编辑模板 ${tpl.name}`}
                className="focus-ring p-1 text-white/50 hover:text-white hover:bg-white/10 press disabled:opacity-40"
                title="编辑并更新此模板"
              >
                <Pencil className="w-3 h-3" aria-hidden="true" />
              </button>
              <button
                type="button"
                disabled={isSaving}
                onClick={() => void handleDelete(tpl.id)}
                aria-label={`删除模板 ${tpl.name}`}
                className="focus-ring p-1 text-white/50 hover:text-rose-300 hover:bg-white/10 rounded-r-md press disabled:opacity-40"
                title="删除此模板"
              >
                <Trash2 className="w-3 h-3" aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
