import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Conflict, DownloadSettings, FolderStatus, NameContext } from './download-types';
import { renderName } from './naming';

export interface DownloadPreferencesProps {
  value: DownloadSettings;
  onSave: (v: DownloadSettings) => void;
  folder: FolderStatus;
  onChoose: () => void;
  onReset: () => void;
  busy: boolean;
}

type ShortcutKey = keyof DownloadSettings['shortcuts'];

const NAMING_PRESETS: Array<{ id: string; label: string; template: string }> = [
  { id: 'title_index', label: '标题_序号', template: '{title}_{index}' },
  { id: 'author_title_index', label: '作者_标题_序号', template: '{author}_{title}_{index}' },
  { id: 'date_time_index', label: '日期_时间_序号', template: '{date}_{time}_{index}' },
  { id: 'id_index', label: '作品ID_序号', template: '{id}_{index}' },
  { id: 'prefix_seq', label: '前缀_流水号', template: '{prefix}_{seq}' },
];

const TEMPLATE_TOKENS: Array<{ token: string; label: string }> = [
  { token: '{title}', label: '标题' },
  { token: '{author}', label: '作者' },
  { token: '{index}', label: '序号' },
  { token: '{seq}', label: '流水号' },
  { token: '{date}', label: '日期' },
  { token: '{time}', label: '时间' },
  { token: '{id}', label: '作品ID' },
  { token: '{prefix}', label: '前缀' },
  { token: '{platform}', label: '平台' },
];

const CONFLICT_OPTIONS: Array<{
  value: Conflict;
  label: string;
  desc: string;
  needsFolder: boolean;
}> = [
  {
    value: 'rename',
    label: '自动重命名',
    desc: '保留已有文件，新文件自动追加序号',
    needsFolder: false,
  },
  {
    value: 'skip',
    label: '跳过已存在',
    desc: '检测到同名文件时直接跳过保存',
    needsFolder: true,
  },
  {
    value: 'ask',
    label: '每次询问',
    desc: '遇到同名文件时由你决定重命名或跳过',
    needsFolder: true,
  },
];

const TOGGLE_ITEMS: Array<{
  key: 'quick' | 'hover' | 'multiFolder' | 'allFolder';
  label: string;
  desc: string;
}> = [
  {
    key: 'quick',
    label: '快捷保存',
    desc: '按当前默认目录与规则一键保存，减少重复确认',
  },
  {
    key: 'hover',
    label: '悬停快捷按钮',
    desc: '鼠标移到作品图片上时显示轻量下载入口',
  },
  {
    key: 'multiFolder',
    label: '多选创建作品文件夹',
    desc: '多选保存图片时默认归档到独立作品子目录',
  },
  {
    key: 'allFolder',
    label: '全部保存创建作品文件夹',
    desc: '保存全部图片时默认归档到独立作品子目录',
  },
];

const SHORTCUT_ITEMS: Array<{ key: ShortcutKey; label: string; hint: string }> = [
  { key: 'save', label: '保存当前 / 下载', hint: '快速触发下载' },
  { key: 'select', label: '打开选图面板', hint: '切换多选或单图保存' },
  { key: 'eagle', label: '导入 Eagle', hint: '保存当前图片或视频' },
  { key: 'sync', label: '同步飞书', hint: '同步当前作品到默认表' },
];

const PREVIEW_CONTEXT: NameContext = {
  title: '海边日落光影参考',
  author: 'BY',
  id: '66a1b2c3d4',
  platform: 'xhs',
  index: 1,
  time: new Date(2026, 11, 17, 14, 30, 0).getTime(),
  sequence: 12,
};

function cloneSettings(v: DownloadSettings): DownloadSettings {
  return {
    template: v.template,
    prefix: v.prefix,
    conflict: v.conflict,
    quick: v.quick,
    hover: v.hover,
    multiFolder: v.multiFolder,
    allFolder: v.allFolder,
    shortcuts: {
      save: v.shortcuts.save,
      select: v.shortcuts.select,
      eagle: v.shortcuts.eagle,
      sync: v.shortcuts.sync,
    },
  };
}

function serializeSettings(v: DownloadSettings): string {
  return JSON.stringify([
    v.template,
    v.prefix,
    v.conflict,
    v.quick,
    v.hover,
    v.multiFolder,
    v.allFolder,
    v.shortcuts.save,
    v.shortcuts.select,
    v.shortcuts.eagle,
    v.shortcuts.sync,
  ]);
}

function formatShortcutEvent(e: React.KeyboardEvent): string | null {
  if (
    e.key === 'Control' ||
    e.key === 'Shift' ||
    e.key === 'Alt' ||
    e.key === 'Meta' ||
    e.key === 'AltGraph'
  ) {
    return null;
  }
  const mods: string[] = [];
  if (e.ctrlKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Meta');

  let main = '';
  if (/^Key[A-Z]$/.test(e.code)) {
    main = e.code.slice(3);
  } else if (/^Digit[0-9]$/.test(e.code)) {
    main = e.code.slice(5);
  } else if (/^F([1-9]|1[0-2])$/.test(e.code)) {
    main = e.code;
  } else if (e.code === 'Space' || e.key === ' ') {
    main = 'Space';
  } else if (e.key.length === 1) {
    main = e.key.toUpperCase();
  } else {
    main = e.key;
  }
  return [...mods, main].join('+');
}

export const downloadPreferencesCss = `
.jc-prefs{
  --jc-accent:#147ee7;
  --jc-accent-hover:#066ccf;
  --jc-accent-soft:#edf4fb;
  --jc-accent-ring:rgba(75,132,184,.2);
  --jc-surface:#f6f9fd;
  --jc-border:#dce6f2;
  --jc-border-strong:#c4d6ea;
  --jc-ink:#243447;
  --jc-sub:#5e7187;
  --jc-muted:#7d90a6;
  --jc-ok-bg:#e7f4ee;
  --jc-ok-ink:#2f6f54;
  --jc-warn-bg:#fdf4e6;
  --jc-warn-ink:#8d6224;
  display:flex;
  flex-direction:column;
  gap:16px;
  color:var(--jc-ink);
  font-size:13px;
  line-height:1.5;
  box-sizing:border-box;
}
.jc-prefs *{box-sizing:border-box}
.jc-prefs .jc-card{
  background:#fff;
  border:1px solid var(--jc-border);
  border-radius:12px;
  padding:16px 18px;
  display:flex;
  flex-direction:column;
  gap:12px;
}
.jc-prefs .jc-card-head{
  display:flex;
  align-items:baseline;
  justify-content:space-between;
  gap:10px;
}
.jc-prefs .jc-card-head h3{
  margin:0;
  font-size:14px;
  font-weight:650;
  color:var(--jc-ink);
}
.jc-prefs .jc-card-sub{
  margin:0;
  font-size:12px;
  color:var(--jc-muted);
}
.jc-prefs .jc-folder-box{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:12px;
  padding:11px 13px;
  border:1px solid var(--jc-border);
  border-radius:10px;
  background:var(--jc-surface);
  flex-wrap:wrap;
}
.jc-prefs .jc-folder-info{
  display:flex;
  align-items:center;
  gap:10px;
  min-width:0;
  flex:1;
}
.jc-prefs .jc-status-pill{
  padding:2px 8px;
  border-radius:999px;
  font-size:11px;
  font-weight:600;
  white-space:nowrap;
  flex-shrink:0;
}
.jc-prefs .jc-status-pill.is-ok{
  background:var(--jc-ok-bg);
  color:var(--jc-ok-ink);
}
.jc-prefs .jc-status-pill.is-warn{
  background:var(--jc-warn-bg);
  color:var(--jc-warn-ink);
}
.jc-prefs .jc-status-pill.is-empty{
  background:#edf1f6;
  color:var(--jc-sub);
}
.jc-prefs .jc-folder-path{
  font-size:13px;
  font-weight:600;
  color:var(--jc-ink);
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}
.jc-prefs .jc-folder-path.is-empty{
  font-weight:400;
  color:var(--jc-muted);
}
.jc-prefs .jc-presets{
  display:flex;
  flex-wrap:wrap;
  gap:7px;
}
.jc-prefs .jc-preset{
  margin:0;
  padding:6px 11px;
  border:1px solid var(--jc-border);
  border-radius:8px;
  background:var(--jc-surface);
  color:var(--jc-sub);
  font-size:12px;
  font-weight:500;
  line-height:1.3;
  cursor:pointer;
  transition:background .15s,border-color .15s,color .15s;
}
.jc-prefs .jc-preset:hover:not(:disabled){
  border-color:var(--jc-border-strong);
  background:var(--jc-accent-soft);
  color:var(--jc-accent);
}
.jc-prefs .jc-preset.is-active{
  border-color:var(--jc-accent);
  background:var(--jc-accent-soft);
  color:var(--jc-accent);
  font-weight:600;
}
.jc-prefs .jc-form-grid{
  display:grid;
  grid-template-columns:minmax(0,2fr) minmax(140px,1fr);
  gap:12px;
}
.jc-prefs .jc-field{
  margin:0;
  display:flex;
  flex-direction:column;
  gap:5px;
  min-width:0;
}
.jc-prefs .jc-field-label{
  font-size:12px;
  font-weight:500;
  color:var(--jc-sub);
}
.jc-prefs .jc-input{
  width:100%;
  min-width:0;
  margin:0;
  padding:8px 10px;
  border:1px solid var(--jc-border-strong);
  border-radius:8px;
  background:#fff;
  color:var(--jc-ink);
  font-size:13px;
  line-height:1.4;
}
.jc-prefs .jc-input.is-mono{
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  font-size:12px;
}
.jc-prefs .jc-input:focus{
  outline:none;
  border-color:var(--jc-accent);
  box-shadow:0 0 0 2px var(--jc-accent-ring);
}
.jc-prefs .jc-tokens{
  display:flex;
  flex-wrap:wrap;
  align-items:center;
  gap:6px;
}
.jc-prefs .jc-tokens-label{
  font-size:11px;
  color:var(--jc-muted);
  margin-right:2px;
}
.jc-prefs .jc-chip{
  margin:0;
  padding:3px 8px;
  border:1px solid var(--jc-border);
  border-radius:999px;
  background:#fff;
  color:var(--jc-sub);
  font-size:11px;
  line-height:1.4;
  display:inline-flex;
  align-items:center;
  gap:4px;
  cursor:pointer;
  transition:background .15s,border-color .15s,color .15s;
}
.jc-prefs .jc-chip code{
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  color:var(--jc-accent);
  font-size:11px;
}
.jc-prefs .jc-chip:hover:not(:disabled){
  background:var(--jc-accent-soft);
  border-color:var(--jc-accent);
  color:var(--jc-ink);
}
.jc-prefs .jc-preview{
  display:flex;
  align-items:center;
  gap:10px;
  padding:9px 12px;
  border-radius:9px;
  background:var(--jc-surface);
  border:1px solid var(--jc-border);
  min-width:0;
}
.jc-prefs .jc-preview-tag{
  font-size:11px;
  font-weight:600;
  color:var(--jc-accent);
  white-space:nowrap;
  flex-shrink:0;
}
.jc-prefs .jc-preview-value{
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  font-size:12px;
  color:var(--jc-ink);
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
  min-width:0;
}
.jc-prefs .jc-conflicts{
  display:grid;
  grid-template-columns:repeat(3,minmax(0,1fr));
  gap:8px;
}
.jc-prefs .jc-radio-card{
  margin:0;
  padding:10px 11px;
  border:1px solid var(--jc-border);
  border-radius:10px;
  background:#fff;
  display:flex;
  flex-direction:column;
  gap:4px;
  cursor:pointer;
  transition:border-color .15s,background .15s;
}
.jc-prefs .jc-radio-card:hover:not(.is-disabled){
  border-color:var(--jc-border-strong);
  background:var(--jc-surface);
}
.jc-prefs .jc-radio-card.is-selected{
  border-color:var(--jc-accent);
  background:var(--jc-accent-soft);
}
.jc-prefs .jc-radio-card.is-disabled{
  opacity:.5;
  cursor:not-allowed;
  background:#f8fafc;
}
.jc-prefs .jc-radio-top{
  display:flex;
  align-items:center;
  gap:7px;
  font-size:13px;
  font-weight:600;
  color:var(--jc-ink);
}
.jc-prefs .jc-radio-top input{
  width:14px;
  height:14px;
  min-width:14px;
  margin:0;
  padding:0;
  accent-color:var(--jc-accent);
}
.jc-prefs .jc-radio-desc{
  font-size:11px;
  color:var(--jc-sub);
  line-height:1.4;
}
.jc-prefs .jc-inline-notice{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:10px;
  padding:8px 11px;
  border-radius:8px;
  background:var(--jc-warn-bg);
  color:var(--jc-warn-ink);
  font-size:12px;
  flex-wrap:wrap;
}
.jc-prefs .jc-toggles{
  display:grid;
  grid-template-columns:repeat(2,minmax(0,1fr));
  gap:10px;
}
.jc-prefs .jc-toggle-item{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:10px;
  padding:10px 12px;
  border:1px solid var(--jc-border);
  border-radius:10px;
  background:var(--jc-surface);
}
.jc-prefs .jc-toggle-text{
  display:flex;
  flex-direction:column;
  gap:2px;
  min-width:0;
}
.jc-prefs .jc-toggle-text strong{
  font-size:13px;
  font-weight:600;
  color:var(--jc-ink);
}
.jc-prefs .jc-toggle-text span{
  font-size:11px;
  color:var(--jc-sub);
  line-height:1.4;
}
.jc-prefs .jc-switch{
  position:relative;
  width:38px;
  height:22px;
  padding:0;
  margin:0;
  border:0;
  border-radius:999px;
  background:#cfdbe8;
  flex-shrink:0;
  cursor:pointer;
  transition:background .16s;
}
.jc-prefs .jc-switch span{
  position:absolute;
  top:3px;
  left:3px;
  width:16px;
  height:16px;
  border-radius:50%;
  background:#fff;
  box-shadow:0 1px 3px rgba(24,38,54,.2);
  transition:transform .16s;
}
.jc-prefs .jc-switch[aria-checked=true]{
  background:var(--jc-accent);
}
.jc-prefs .jc-switch[aria-checked=true] span{
  transform:translateX(16px);
}
.jc-prefs .jc-shortcuts{
  display:grid;
  grid-template-columns:repeat(2,minmax(0,1fr));
  gap:10px;
}
.jc-prefs .jc-shortcut-row{
  display:flex;
  flex-direction:column;
  gap:6px;
  padding:10px 12px;
  border:1px solid var(--jc-border);
  border-radius:10px;
  background:var(--jc-surface);
}
.jc-prefs .jc-shortcut-head{
  display:flex;
  align-items:baseline;
  justify-content:space-between;
  gap:6px;
}
.jc-prefs .jc-shortcut-head strong{
  font-size:12px;
  font-weight:600;
  color:var(--jc-ink);
}
.jc-prefs .jc-shortcut-head span{
  font-size:11px;
  color:var(--jc-muted);
}
.jc-prefs .jc-shortcut-controls{
  display:flex;
  align-items:center;
  gap:6px;
}
.jc-prefs .jc-shortcut-controls .jc-input{
  flex:1;
  min-width:0;
  padding:6px 9px;
}
.jc-prefs .jc-shortcut-controls .jc-input.is-recording{
  border-color:var(--jc-accent);
  background:var(--jc-accent-soft);
  box-shadow:0 0 0 2px var(--jc-accent-ring);
}
.jc-prefs .jc-btn{
  margin:0;
  padding:7px 13px;
  border:1px solid var(--jc-border-strong);
  border-radius:8px;
  background:#fff;
  color:var(--jc-ink);
  font-size:12px;
  font-weight:500;
  line-height:1.35;
  white-space:nowrap;
  cursor:pointer;
  transition:background .15s,border-color .15s,color .15s;
}
.jc-prefs .jc-btn:hover:not(:disabled){
  background:var(--jc-accent-soft);
  border-color:var(--jc-accent);
  color:var(--jc-accent);
}
.jc-prefs .jc-btn.is-sm{
  padding:5px 9px;
  font-size:11px;
}
.jc-prefs .jc-btn.is-active{
  background:var(--jc-accent-soft);
  border-color:var(--jc-accent);
  color:var(--jc-accent);
}
.jc-prefs .jc-btn.is-primary{
  border-color:var(--jc-accent);
  background:var(--jc-accent);
  color:#fff;
  font-weight:600;
}
.jc-prefs .jc-btn.is-primary:hover:not(:disabled){
  background:var(--jc-accent-hover);
  border-color:var(--jc-accent-hover);
  color:#fff;
}
.jc-prefs .jc-footer{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:10px;
  padding-top:4px;
  flex-wrap:wrap;
}
.jc-prefs .jc-dirty{
  font-size:12px;
  color:var(--jc-muted);
}
.jc-prefs .jc-dirty.is-dirty{
  color:var(--jc-accent);
  font-weight:500;
}
.jc-prefs .jc-footer-actions{
  display:flex;
  align-items:center;
  gap:8px;
}
.jc-prefs button:disabled,
.jc-prefs input:disabled{
  opacity:.5;
  cursor:not-allowed;
}
.jc-prefs button:focus-visible{
  outline:2px solid var(--jc-accent);
  outline-offset:2px;
}
@media(max-width:760px){
  .jc-prefs .jc-form-grid,
  .jc-prefs .jc-conflicts,
  .jc-prefs .jc-toggles,
  .jc-prefs .jc-shortcuts{
    grid-template-columns:1fr;
  }
}
`;

export function DownloadPreferences({
  value,
  onSave,
  folder,
  onChoose,
  onReset,
  busy,
}: DownloadPreferencesProps) {
  const valueKey = useMemo(() => serializeSettings(value), [value]);
  const [draft, setDraft] = useState<DownloadSettings>(() => cloneSettings(value));
  const [recordingKey, setRecordingKey] = useState<ShortcutKey | null>(null);
  const templateInputRef = useRef<HTMLInputElement | null>(null);
  const shortcutInputRefs = useRef<Partial<Record<ShortcutKey, HTMLInputElement | null>>>({});

  useEffect(() => {
    setDraft(cloneSettings(value));
    setRecordingKey(null);
  }, [valueKey]);

  const hasFolder = Boolean(folder.name.trim());
  const dirty = useMemo(() => serializeSettings(draft) !== valueKey, [draft, valueKey]);

  const previewText = useMemo(() => {
    try {
      return renderName(
        {
          template: draft.template,
          prefix: draft.prefix,
          conflict: draft.conflict,
        },
        PREVIEW_CONTEXT,
      );
    } catch {
      return '';
    }
  }, [draft.template, draft.prefix, draft.conflict]);

  const insertToken = (token: string) => {
    if (busy) return;
    const input = templateInputRef.current;
    if (input && typeof input.selectionStart === 'number' && typeof input.selectionEnd === 'number') {
      const start = input.selectionStart;
      const end = input.selectionEnd;
      const next = `${draft.template.slice(0, start)}${token}${draft.template.slice(end)}`;
      setDraft((prev) => ({ ...prev, template: next }));
      requestAnimationFrame(() => {
        if (!templateInputRef.current) return;
        const pos = start + token.length;
        templateInputRef.current.focus();
        templateInputRef.current.setSelectionRange(pos, pos);
      });
      return;
    }
    setDraft((prev) => ({ ...prev, template: `${prev.template}${token}` }));
  };

  const updateShortcut = (key: ShortcutKey, combo: string) => {
    setDraft((prev) => ({
      ...prev,
      shortcuts: {
        ...prev.shortcuts,
        [key]: combo,
      },
    }));
  };

  const handleShortcutKeyDown = (key: ShortcutKey, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (recordingKey !== key) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
      setRecordingKey(null);
      return;
    }
    if (
      (e.key === 'Backspace' || e.key === 'Delete') &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey &&
      !e.metaKey
    ) {
      updateShortcut(key, '');
      setRecordingKey(null);
      return;
    }
    const combo = formatShortcutEvent(e);
    if (!combo) return;
    updateShortcut(key, combo);
    setRecordingKey(null);
  };

  return (
    <div className="jc-prefs">
      <div className="jc-card">
        <div className="jc-card-head">
          <h3>默认保存目录</h3>
          <span className="jc-card-sub">选择文件夹后可免去逐张另存为</span>
        </div>
        <div className="jc-folder-box">
          <div className="jc-folder-info">
            <span
              className={`jc-status-pill ${
                !hasFolder ? 'is-empty' : folder.granted ? 'is-ok' : 'is-warn'
              }`}
            >
              {!hasFolder ? '默认' : folder.granted ? '已授权' : '待授权'}
            </span>
            <span
              className={`jc-folder-path${hasFolder ? '' : ' is-empty'}`}
              title={folder.name || 'Chrome 下载目录'}
            >
              {hasFolder ? folder.name : 'Chrome 下载目录'}
            </span>
          </div>
          <button
            type="button"
            className="jc-btn"
            disabled={busy}
            onClick={onChoose}
          >
            {hasFolder ? (folder.granted ? '更换目录' : '重新授权 / 更换目录') : '选择目录'}
          </button>
        </div>
      </div>

      <div className="jc-card">
        <div className="jc-card-head">
          <h3>文件命名规则</h3>
          <span className="jc-card-sub">选择预设或点击变量自由组合</span>
        </div>

        <div className="jc-presets" role="group" aria-label="命名预设">
          {NAMING_PRESETS.map((preset) => {
            const active = draft.template === preset.template;
            return (
              <button
                key={preset.id}
                type="button"
                className={`jc-preset${active ? ' is-active' : ''}`}
                aria-pressed={active}
                disabled={busy}
                onClick={() => setDraft((prev) => ({ ...prev, template: preset.template }))}
              >
                {preset.label}
              </button>
            );
          })}
        </div>

        <div className="jc-form-grid">
          <label className="jc-field">
            <span className="jc-field-label">自定义模板</span>
            <input
              ref={templateInputRef}
              type="text"
              className="jc-input is-mono"
              value={draft.template}
              placeholder="{title}_{index}"
              disabled={busy}
              onChange={(e) => setDraft((prev) => ({ ...prev, template: e.target.value }))}
            />
          </label>
          <label className="jc-field">
            <span className="jc-field-label">自定义前缀（{'{prefix}'}）</span>
            <input
              type="text"
              className="jc-input"
              value={draft.prefix}
              placeholder="例如：灵感"
              disabled={busy}
              onChange={(e) => setDraft((prev) => ({ ...prev, prefix: e.target.value }))}
            />
          </label>
        </div>

        <div className="jc-tokens" role="group" aria-label="插入命名变量">
          <span className="jc-tokens-label">点击插入：</span>
          {TEMPLATE_TOKENS.map((item) => (
            <button
              key={item.token}
              type="button"
              className="jc-chip"
              disabled={busy}
              onClick={() => insertToken(item.token)}
            >
              <code>{item.token}</code>
              <span>{item.label}</span>
            </button>
          ))}
        </div>

        <div className="jc-preview" aria-live="polite">
          <span className="jc-preview-tag">实时预览</span>
          <span className="jc-preview-value" title={previewText ? `${previewText}.jpg` : ''}>
            {previewText ? `${previewText}.jpg` : '模板预览暂不可用'}
          </span>
        </div>
      </div>

      <div className="jc-card">
        <div className="jc-card-head">
          <h3>文件重名时</h3>
          <span className="jc-card-sub">遇到重复文件名时的默认处理</span>
        </div>

        <div className="jc-conflicts" role="radiogroup" aria-label="文件重名时策略">
          {CONFLICT_OPTIONS.map((opt) => {
            const optionDisabled = busy || (opt.needsFolder && !hasFolder);
            const selected = draft.conflict === opt.value;
            return (
              <label
                key={opt.value}
                className={`jc-radio-card${selected ? ' is-selected' : ''}${
                  optionDisabled ? ' is-disabled' : ''
                }`}
              >
                <span className="jc-radio-top">
                  <input
                    type="radio"
                    name="jc-download-conflict"
                    value={opt.value}
                    checked={selected}
                    disabled={optionDisabled}
                    onChange={() => setDraft((prev) => ({ ...prev, conflict: opt.value }))}
                  />
                  <span>{opt.label}</span>
                </span>
                <span className="jc-radio-desc">{opt.desc}</span>
              </label>
            );
          })}
        </div>

        {!hasFolder && (
          <div className="jc-inline-notice">
            <span>「跳过已存在」与「每次询问」需要先选择默认保存目录后才可启用。</span>
            <button
              type="button"
              className="jc-btn is-sm"
              disabled={busy}
              onClick={onChoose}
            >
              去选择目录
            </button>
          </div>
        )}
      </div>

      <div className="jc-card">
        <div className="jc-card-head">
          <h3>下载行为</h3>
          <span className="jc-card-sub">控制页面快捷入口与批量目录归档</span>
        </div>

        <div className="jc-toggles">
          {TOGGLE_ITEMS.map((item) => {
            const checked = draft[item.key];
            return (
              <div key={item.key} className="jc-toggle-item">
                <div className="jc-toggle-text">
                  <strong>{item.label}</strong>
                  <span>{item.desc}</span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-label={item.label}
                  aria-checked={checked}
                  className="jc-switch"
                  disabled={busy}
                  onClick={() =>
                    setDraft((prev) => ({ ...prev, [item.key]: !prev[item.key] }))
                  }
                >
                  <span />
                </button>
              </div>
            );
          })}
        </div>
      </div>

      <div className="jc-card">
        <div className="jc-card-head">
          <h3>快捷键</h3>
          <span className="jc-card-sub">组合键加字母或数字，留空禁用</span>
        </div>

        <div className="jc-shortcuts">
          {SHORTCUT_ITEMS.map((item) => {
            const val = draft.shortcuts[item.key];
            const isRecording = recordingKey === item.key;
            return (
              <div key={item.key} className="jc-shortcut-row">
                <div className="jc-shortcut-head">
                  <strong>{item.label}</strong>
                  <span>{item.hint}</span>
                </div>
                <div className="jc-shortcut-controls">
                  <input
                    ref={(el) => {
                      shortcutInputRefs.current[item.key] = el;
                    }}
                    type="text"
                    aria-label={`${item.label}快捷键`}
                    className={`jc-input is-mono${isRecording ? ' is-recording' : ''}`}
                    value={val}
                    placeholder={isRecording ? '请按下组合键（Esc 取消）' : '留空禁用，如 Alt+Shift+D'}
                    disabled={busy}
                    readOnly={isRecording}
                    onKeyDown={(e) => handleShortcutKeyDown(item.key, e)}
                    onBlur={() => {
                      if (isRecording) setRecordingKey(null);
                    }}
                    onChange={(e) => updateShortcut(item.key, e.target.value)}
                  />
                  <button
                    type="button"
                    className={`jc-btn is-sm${isRecording ? ' is-active' : ''}`}
                    disabled={busy}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      const next = isRecording ? null : item.key;
                      setRecordingKey(next);
                      if (next) {
                        requestAnimationFrame(() => shortcutInputRefs.current[next]?.focus());
                      }
                    }}
                  >
                    {isRecording ? '取消' : '录制'}
                  </button>
                  {val && (
                    <button
                      type="button"
                      className="jc-btn is-sm"
                      disabled={busy}
                      onClick={() => {
                        updateShortcut(item.key, '');
                        if (isRecording) setRecordingKey(null);
                      }}
                    >
                      清空
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="jc-footer">
        <span className={`jc-dirty${dirty ? ' is-dirty' : ''}`}>
          {dirty ? '当前有未保存的更改' : '设置已保存'}
        </span>
        <div className="jc-footer-actions">
          <button
            type="button"
            className="jc-btn"
            disabled={busy || !hasFolder}
            onClick={onReset}
          >
            恢复 Chrome 下载目录
          </button>
          <button
            type="button"
            className="jc-btn is-primary"
            disabled={busy}
            onClick={() => onSave(cloneSettings(draft))}
          >
            {busy ? '保存中…' : '保存设置'}
          </button>
        </div>
      </div>
    </div>
  );
}
