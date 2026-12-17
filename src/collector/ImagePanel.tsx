import React, { useEffect, useMemo, useState } from 'react';
import type { DownloadSettings } from './download-types';

export type ImageSelectionMode = 'current' | 'multi' | 'all';

export interface ImagePanelProps {
  mode: 'save' | 'eagle';
  urls: string[];
  current: number | undefined;
  initial: ImageSelectionMode;
  names: string[];
  settings: DownloadSettings;
  folder: string;
  onFolder: () => void;
  onSubmit: (indices: number[], folder: boolean, customName?: string) => void;
  busy: boolean;
  saved: number[];
  onPreferences: () => void;
}

function isValidIndex(index: number | undefined, length: number): index is number {
  return index !== undefined && Number.isInteger(index) && index >= 0 && index < length;
}

export const imagePanelCss = `
.jc-images{
  --jc-accent:#147ee7;
  --jc-accent-hover:#066ccf;
  --jc-accent-soft:#edf4fb;
  --jc-accent-ring:rgba(75,132,184,.22);
  --jc-surface:#f6f9fd;
  --jc-border:#dce6f2;
  --jc-border-strong:#c4d6ea;
  --jc-ink:#243447;
  --jc-sub:#5e7187;
  --jc-muted:#7d90a6;
  --jc-saved-bg:#e7f4ee;
  --jc-saved-ink:#2f6f54;
  width:100%;
  max-width:330px;
  display:flex;
  flex-direction:column;
  gap:10px;
  color:var(--jc-ink);
  font-size:12px;
  line-height:1.45;
  box-sizing:border-box;
}
.jc-images *{box-sizing:border-box}
.jc-images .jc-head{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
}
.jc-images .jc-tabs{
  display:grid;
  grid-template-columns:repeat(3,minmax(0,1fr));
  gap:3px;
  padding:3px;
  background:var(--jc-surface);
  border:1px solid var(--jc-border);
  border-radius:10px;
  flex:1;
  min-width:0;
}
.jc-images .jc-tab{
  margin:0;
  padding:5px 6px;
  border:0;
  border-radius:7px;
  background:transparent;
  color:var(--jc-sub);
  font-size:12px;
  font-weight:500;
  line-height:1.25;
  white-space:nowrap;
  transition:background .15s,color .15s,box-shadow .15s;
}
.jc-images .jc-tab:hover:not(:disabled){
  background:rgba(75,132,184,.1);
  color:var(--jc-ink);
}
.jc-images .jc-tab.is-active{
  background:#fff;
  color:var(--jc-accent);
  font-weight:600;
  box-shadow:0 1px 3px rgba(36,52,71,.08);
}
.jc-images .jc-tab:disabled{
  opacity:.42;
  cursor:not-allowed;
}
.jc-images .jc-pref-btn{
  margin:0;
  padding:5px 8px;
  border:1px solid var(--jc-border);
  border-radius:8px;
  background:#fff;
  color:var(--jc-sub);
  font-size:11px;
  line-height:1.25;
  display:inline-flex;
  align-items:center;
  gap:4px;
  flex-shrink:0;
  white-space:nowrap;
  transition:background .15s,border-color .15s,color .15s;
}
.jc-images .jc-pref-btn:hover:not(:disabled){
  background:var(--jc-accent-soft);
  border-color:var(--jc-border-strong);
  color:var(--jc-accent);
}
.jc-images .jc-folder-bar{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  padding:7px 9px;
  background:var(--jc-surface);
  border:1px solid var(--jc-border);
  border-radius:9px;
}
.jc-images .jc-folder-meta{
  min-width:0;
  flex:1;
  display:flex;
  align-items:center;
  gap:6px;
}
.jc-images .jc-folder-icon{
  color:var(--jc-accent);
  flex-shrink:0;
  display:inline-flex;
}
.jc-images .jc-folder-text{
  min-width:0;
  display:flex;
  flex-direction:column;
}
.jc-images .jc-folder-label{
  font-size:10px;
  color:var(--jc-muted);
  line-height:1.2;
}
.jc-images .jc-folder-name{
  font-size:12px;
  font-weight:600;
  color:var(--jc-ink);
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}
.jc-images .jc-folder-name.is-empty{
  font-weight:400;
  color:var(--jc-muted);
}
.jc-images .jc-mini-btn{
  margin:0;
  padding:4px 9px;
  border:1px solid var(--jc-border-strong);
  border-radius:7px;
  background:#fff;
  color:var(--jc-accent);
  font-size:11px;
  font-weight:500;
  line-height:1.3;
  white-space:nowrap;
  flex-shrink:0;
  transition:background .15s,border-color .15s;
}
.jc-images .jc-mini-btn:hover:not(:disabled){
  background:var(--jc-accent-soft);
  border-color:var(--jc-accent);
}
.jc-images .jc-single-card{
  display:flex;
  gap:10px;
  align-items:center;
  padding:8px;
  background:#fff;
  border:1px solid var(--jc-border);
  border-radius:10px;
}
.jc-images .jc-single-thumb{
  position:relative;
  width:72px;
  height:72px;
  border-radius:7px;
  overflow:hidden;
  background:var(--jc-surface);
  border:1px solid var(--jc-border);
  flex-shrink:0;
}
.jc-images .jc-single-thumb img{
  width:100%;
  height:100%;
  object-fit:cover;
  display:block;
}
.jc-images .jc-single-info{
  min-width:0;
  flex:1;
  display:flex;
  flex-direction:column;
  gap:4px;
}
.jc-images .jc-single-title{
  display:flex;
  align-items:center;
  gap:6px;
  font-size:12px;
  font-weight:600;
  color:var(--jc-ink);
}
.jc-images .jc-single-stem{
  font-size:11px;
  color:var(--jc-sub);
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}
.jc-images .jc-grid-bar{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:6px;
  font-size:11px;
  color:var(--jc-sub);
}
.jc-images .jc-grid-ops{
  display:flex;
  align-items:center;
  gap:4px;
}
.jc-images .jc-link-btn{
  margin:0;
  padding:2px 6px;
  border:0;
  border-radius:5px;
  background:transparent;
  color:var(--jc-accent);
  font-size:11px;
  line-height:1.3;
}
.jc-images .jc-link-btn:hover:not(:disabled){
  background:var(--jc-accent-soft);
}
.jc-images .jc-grid{
  display:grid;
  grid-template-columns:repeat(3,minmax(0,1fr));
  gap:6px;
  max-height:208px;
  overflow-y:auto;
  padding:2px 2px 2px 0;
  scrollbar-width:thin;
  scrollbar-color:#cddcec transparent;
}
.jc-images .jc-thumb{
  position:relative;
  margin:0;
  padding:0;
  width:100%;
  aspect-ratio:1/1;
  border-radius:8px;
  border:1.5px solid var(--jc-border);
  background:var(--jc-surface);
  overflow:hidden;
  display:block;
  transition:border-color .14s,box-shadow .14s,transform .12s;
}
.jc-images .jc-thumb:hover:not(:disabled){
  border-color:var(--jc-accent);
}
.jc-images .jc-thumb.is-selected{
  border-color:var(--jc-accent);
  box-shadow:0 0 0 2px var(--jc-accent-ring);
}
.jc-images .jc-thumb img{
  width:100%;
  height:100%;
  object-fit:cover;
  display:block;
  pointer-events:none;
}
.jc-images .jc-thumb.is-dim img{
  opacity:.72;
}
.jc-images .jc-badge-num{
  position:absolute;
  left:4px;
  top:4px;
  min-width:18px;
  height:18px;
  padding:0 4px;
  border-radius:5px;
  background:rgba(28,43,58,.66);
  color:#fff;
  font-size:10px;
  font-weight:600;
  line-height:18px;
  text-align:center;
  font-variant-numeric:tabular-nums;
}
.jc-images .jc-check-dot{
  position:absolute;
  right:4px;
  top:4px;
  width:18px;
  height:18px;
  border-radius:999px;
  border:1.5px solid rgba(255,255,255,.92);
  background:rgba(28,43,58,.36);
  color:#fff;
  display:grid;
  place-items:center;
}
.jc-images .jc-thumb.is-selected .jc-check-dot{
  background:var(--jc-accent);
  border-color:#fff;
}
.jc-images .jc-pill-row{
  position:absolute;
  left:4px;
  right:4px;
  bottom:4px;
  display:flex;
  justify-content:space-between;
  gap:3px;
  pointer-events:none;
}
.jc-images .jc-pill{
  padding:1px 5px;
  border-radius:4px;
  font-size:10px;
  line-height:1.35;
  font-weight:600;
  white-space:nowrap;
}
.jc-images .jc-pill.is-cur{
  background:rgba(75,132,184,.88);
  color:#fff;
}
.jc-images .jc-pill.is-saved{
  background:rgba(231,244,238,.94);
  color:var(--jc-saved-ink);
  margin-left:auto;
}
.jc-images .jc-tag-saved{
  display:inline-block;
  padding:1px 6px;
  border-radius:999px;
  background:var(--jc-saved-bg);
  color:var(--jc-saved-ink);
  font-size:10px;
  font-weight:600;
}
.jc-images .jc-field{
  margin:0;
  display:flex;
  flex-direction:column;
  gap:4px;
}
.jc-images .jc-field-top{
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:6px;
  font-size:11px;
  color:var(--jc-sub);
}
.jc-images .jc-input{
  width:100%;
  margin:0;
  padding:6px 9px;
  border:1px solid var(--jc-border-strong);
  border-radius:8px;
  background:#fff;
  color:var(--jc-ink);
  font-size:12px;
  line-height:1.4;
}
.jc-images .jc-input:focus{
  outline:none;
  border-color:var(--jc-accent);
  box-shadow:0 0 0 2px var(--jc-accent-ring);
}
.jc-images .jc-toggle-row{
  margin:0;
  display:flex;
  align-items:center;
  justify-content:space-between;
  gap:8px;
  padding:6px 9px;
  background:var(--jc-surface);
  border:1px solid var(--jc-border);
  border-radius:8px;
  cursor:pointer;
}
.jc-images .jc-toggle-row.is-disabled{
  opacity:.55;
  cursor:not-allowed;
}
.jc-images .jc-toggle-copy{
  display:flex;
  align-items:center;
  gap:6px;
  min-width:0;
  font-size:12px;
  color:var(--jc-ink);
}
.jc-images .jc-toggle-copy input{
  width:14px;
  height:14px;
  margin:0;
  padding:0;
  accent-color:var(--jc-accent);
  flex-shrink:0;
}
.jc-images .jc-hint{
  margin:0;
  font-size:11px;
  color:var(--jc-muted);
  overflow:hidden;
  text-overflow:ellipsis;
  white-space:nowrap;
}
.jc-images .jc-empty{
  padding:20px 12px;
  text-align:center;
  border:1px dashed var(--jc-border-strong);
  border-radius:9px;
  background:var(--jc-surface);
  color:var(--jc-muted);
  font-size:12px;
}
.jc-images .jc-submit{
  width:100%;
  margin:0;
  padding:9px 12px;
  border:0;
  border-radius:9px;
  background:var(--jc-accent);
  color:#fff;
  font-size:13px;
  font-weight:600;
  line-height:1.3;
  transition:background .15s;
}
.jc-images .jc-submit:hover:not(:disabled){
  background:var(--jc-accent-hover);
}
.jc-images .jc-submit:disabled{
  opacity:.48;
  cursor:not-allowed;
}
.jc-images button:focus-visible{
  outline:2px solid var(--jc-accent);
  outline-offset:2px;
}
`;

export function ImagePanel({
  mode,
  urls,
  current,
  initial,
  names,
  settings,
  folder,
  onFolder,
  onSubmit,
  busy,
  saved,
  onPreferences,
}: ImagePanelProps) {
  const hasCurrent = isValidIndex(current, urls.length);
  const urlsKey = urls.join('\u0000');

  const resolveInitialTab = (next: ImageSelectionMode): ImageSelectionMode =>
    next === 'current' && !hasCurrent ? 'all' : next;

  const [tab, setTab] = useState<ImageSelectionMode>(() => resolveInitialTab(initial));
  const [selected, setSelected] = useState<number[]>(() =>
    hasCurrent ? [current] : [],
  );
  const [stemDraft, setStemDraft] = useState<string | null>(null);
  const [multiFolder, setMultiFolder] = useState<boolean>(settings.multiFolder);
  const [allFolder, setAllFolder] = useState<boolean>(settings.allFolder);

  const savedSet = useMemo(() => new Set(saved), [saved]);

  useEffect(() => {
    setTab(resolveInitialTab(initial));
  }, [initial, hasCurrent]);

  useEffect(() => {
    if (tab === 'current' && !hasCurrent) {
      setTab('all');
    }
  }, [tab, hasCurrent]);

  useEffect(() => {
    setStemDraft(null);
    setSelected(hasCurrent ? [current] : []);
  }, [urlsKey]);

  useEffect(() => {
    setStemDraft(null);
  }, [current]);

  useEffect(() => {
    setMultiFolder(settings.multiFolder);
  }, [settings.multiFolder]);

  useEffect(() => {
    setAllFolder(settings.allFolder);
  }, [settings.allFolder]);

  const selectedSet = useMemo(() => new Set(selected), [selected]);

  const sortedSelected = useMemo(
    () =>
      selected
        .filter((idx) => idx >= 0 && idx < urls.length)
        .sort((a, b) => a - b),
    [selected, urls.length],
  );

  const allIndices = useMemo(() => urls.map((_, idx) => idx), [urls.length]);

  const activeIndices =
    tab === 'current'
      ? hasCurrent
        ? [current]
        : []
      : tab === 'multi'
        ? sortedSelected
        : allIndices;

  const savedSelectedCount = useMemo(
    () => activeIndices.filter((idx) => savedSet.has(idx)).length,
    [activeIndices, savedSet],
  );

  const defaultStem = hasCurrent ? names[current] ?? '' : '';
  const stemValue = stemDraft ?? defaultStem;
  const stemModified = stemDraft !== null && stemDraft.trim() !== defaultStem.trim();

  const toggleIndex = (idx: number) => {
    if (busy) return;
    if (tab === 'all') {
      setSelected(allIndices.filter((item) => item !== idx));
      setTab('multi');
      return;
    }
    setSelected((prev) =>
      prev.includes(idx) ? prev.filter((item) => item !== idx) : [...prev, idx],
    );
  };

  const selectAll = () => {
    if (busy) return;
    setSelected(allIndices);
  };

  const selectUnsaved = () => {
    if (busy) return;
    setSelected(allIndices.filter((idx) => !savedSet.has(idx)));
  };

  const clearSelected = () => {
    if (busy) return;
    setSelected([]);
  };

  const handleSubmit = () => {
    if (busy || activeIndices.length === 0) return;
    if (tab === 'current' && hasCurrent) {
      const trimmed = stemDraft?.trim();
      const customName =
        mode === 'save' && stemDraft !== null && trimmed && trimmed !== defaultStem.trim()
          ? trimmed
          : undefined;
      onSubmit([current], false, customName);
      return;
    }
    if (tab === 'multi') {
      onSubmit(sortedSelected, mode === 'save' ? multiFolder : false);
      return;
    }
    onSubmit(allIndices, mode === 'save' ? allFolder : false);
  };

  const isEagle = mode === 'eagle';
  const createFolderChecked = tab === 'multi' ? multiFolder : allFolder;
  const previewStem =
    activeIndices.length > 0 ? names[activeIndices[0]] ?? '' : '';

  const submitLabel = busy
    ? isEagle
      ? '正在导入…'
      : '正在保存…'
    : tab === 'current'
      ? isEagle
        ? '导入当前图片'
        : '保存当前图片'
      : tab === 'multi'
        ? isEagle
          ? `导入已选（${sortedSelected.length} 张）`
          : `保存已选（${sortedSelected.length} 张）`
        : isEagle
          ? `导入全部（${urls.length} 张）`
          : `保存全部（${urls.length} 张）`;

  return (
    <div className="jc-images" data-mode={mode}>
      <div className="jc-head">
        <div className="jc-tabs" role="tablist" aria-label="图片选择方式">
          <button
            type="button"
            role="tab"
            className={`jc-tab${tab === 'current' ? ' is-active' : ''}`}
            aria-selected={tab === 'current'}
            disabled={busy || !hasCurrent}
            title={hasCurrent ? `当前第 ${current + 1} 张` : '未能识别当前图片'}
            onClick={() => setTab('current')}
          >
            {hasCurrent ? `第 ${current + 1} 张` : '当前未知'}
          </button>
          <button
            type="button"
            role="tab"
            className={`jc-tab${tab === 'multi' ? ' is-active' : ''}`}
            aria-selected={tab === 'multi'}
            disabled={busy || urls.length === 0}
            onClick={() => setTab('multi')}
          >
            多选
          </button>
          <button
            type="button"
            role="tab"
            className={`jc-tab${tab === 'all' ? ' is-active' : ''}`}
            aria-selected={tab === 'all'}
            disabled={busy || urls.length === 0}
            onClick={() => setTab('all')}
          >
            全部 {urls.length}
          </button>
        </div>
        <button
          type="button"
          className="jc-pref-btn"
          disabled={busy}
          onClick={onPreferences}
          title="打开下载偏好设置"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
          设置
        </button>
      </div>

      <div className="jc-folder-bar">
        <div className="jc-folder-meta">
          <span className="jc-folder-icon" aria-hidden="true">
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
            </svg>
          </span>
          <div className="jc-folder-text">
            <span className="jc-folder-label">{isEagle ? 'Eagle 分组' : '保存目录'}</span>
            <span
              className={`jc-folder-name${folder ? '' : ' is-empty'}`}
              title={folder || (isEagle ? '未分类' : '默认下载目录')}
            >
              {folder || (isEagle ? '未分类' : '未选择目录')}
            </span>
          </div>
        </div>
        <button
          type="button"
          className="jc-mini-btn"
          disabled={busy}
          onClick={onFolder}
        >
          {isEagle ? '更换分组' : folder ? '更换目录' : '选择目录'}
        </button>
      </div>

      {urls.length === 0 ? (
        <div className="jc-empty">当前作品没有可选择的图片</div>
      ) : tab === 'current' && hasCurrent ? (
        <div className="jc-single-card">
          <div className="jc-single-thumb">
            <img
              src={urls[current]}
              alt={`第 ${current + 1} 张图片`}
              loading="lazy"
              referrerPolicy="no-referrer"
              decoding="async"
            />
          </div>
          <div className="jc-single-info">
            <div className="jc-single-title">
              <span>第 {current + 1} 张 / 共 {urls.length} 张</span>
              {savedSet.has(current) && <span className="jc-tag-saved">已保存</span>}
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="jc-grid-bar">
            <span>
              {tab === 'multi'
                ? `已选 ${sortedSelected.length} / ${urls.length} 张`
                : `共 ${urls.length} 张图片`}
              {savedSelectedCount > 0 ? ` · ${savedSelectedCount} 张已存` : ''}
            </span>
            {tab === 'multi' ? (
              <div className="jc-grid-ops">
                <button
                  type="button"
                  className="jc-link-btn"
                  disabled={busy || sortedSelected.length === urls.length}
                  onClick={selectAll}
                >
                  全选
                </button>
                {saved.length > 0 && (
                  <button
                    type="button"
                    className="jc-link-btn"
                    disabled={busy}
                    onClick={selectUnsaved}
                  >
                    仅未存
                  </button>
                )}
                <button
                  type="button"
                  className="jc-link-btn"
                  disabled={busy || sortedSelected.length === 0}
                  onClick={clearSelected}
                >
                  清空
                </button>
              </div>
            ) : (
              <span className="jc-hint">点击单图可切至多选微调</span>
            )}
          </div>

          <div className="jc-grid" role="listbox" aria-label="图片缩略图列表" aria-multiselectable="true">
            {urls.map((url, idx) => {
              const isSelected = tab === 'all' || selectedSet.has(idx);
              const isCur = hasCurrent && idx === current;
              const isSaved = savedSet.has(idx);
              return (
                <button
                  key={`${idx}-${url}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  aria-label={`第 ${idx + 1} 张${isCur ? '（当前）' : ''}${isSaved ? '（已保存）' : ''}`}
                  className={`jc-thumb${isSelected ? ' is-selected' : ' is-dim'}`}
                  disabled={busy}
                  title={names[idx] ? `${idx + 1}. ${names[idx]}` : `第 ${idx + 1} 张`}
                  onClick={() => toggleIndex(idx)}
                >
                  <img
                    src={url}
                    alt={`第 ${idx + 1} 张`}
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    decoding="async"
                  />
                  <span className="jc-badge-num">{idx + 1}</span>
                  <span className="jc-check-dot" aria-hidden="true">
                    {isSelected && (
                      <svg
                        width="10"
                        height="10"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M3.2 8.4 6.5 11.7 12.8 4.6" />
                      </svg>
                    )}
                  </span>
                  {(isCur || isSaved) && (
                    <span className="jc-pill-row">
                      {isCur && <span className="jc-pill is-cur">当前</span>}
                      {isSaved && <span className="jc-pill is-saved">已存</span>}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </>
      )}

      {!isEagle && tab === 'current' && hasCurrent && (
        <label className="jc-field">
          <span className="jc-field-top">
            <span>文件名</span>
            {stemModified && (
              <button
                type="button"
                className="jc-link-btn"
                disabled={busy}
                onClick={() => setStemDraft(null)}
              >
                还原默认
              </button>
            )}
          </span>
          <input
            type="text"
            className="jc-input"
            value={stemValue}
            placeholder={defaultStem || '留空则按命名规则自动生成'}
            disabled={busy}
            onChange={(e) => setStemDraft(e.target.value)}
            onFocus={e=>e.currentTarget.select()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                handleSubmit();
              }
            }}
          />
        </label>
      )}

      {!isEagle && (tab === 'multi' || tab === 'all') && (
        <>
          <label className={`jc-toggle-row${busy ? ' is-disabled' : ''}`}>
            <span className="jc-toggle-copy">
              <input
                type="checkbox"
                checked={createFolderChecked}
                disabled={busy}
                onChange={(e) => {
                  if (tab === 'multi') setMultiFolder(e.target.checked);
                  else setAllFolder(e.target.checked);
                }}
              />
              <span>创建作品子文件夹</span>
            </span>
            <span className="jc-hint">
              {createFolderChecked ? '归入独立目录' : '直接平铺保存'}
            </span>
          </label>
          {previewStem && (
            <p className="jc-hint" title={previewStem}>
              首图命名示例：{previewStem}
            </p>
          )}
        </>
      )}

      <button
        type="button"
        className="jc-submit"
        disabled={busy || activeIndices.length === 0}
        onClick={handleSubmit}
      >
        {submitLabel}
      </button>
    </div>
  );
}
