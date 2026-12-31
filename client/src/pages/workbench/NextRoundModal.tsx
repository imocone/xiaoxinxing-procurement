import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Calendar,
  ChevronDown,
  ChevronRight,
  FileText,
  Loader2,
  Paperclip,
  Plus,
  RotateCcw,
  Search,
  Upload,
  X,
} from 'lucide-react';
import { Button } from '@client/src/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@client/src/components/ui/dialog';
import type {
  ClarificationDto,
  ProjectItemDto,
  ScopeItemSnapshotDto,
  WorkbenchRoundNodeDto,
} from '@shared/api.interface';
import type { ReviewTask } from '@shared/review';
import { shortItemCode, taskIssueText } from './review-tasks';
import './clarification-tree.css';

export interface NextRoundModalProps {
  target: WorkbenchRoundNodeDto | null;
  onClose: () => void;
  loading: boolean;
  error: boolean;
  incomplete: boolean;
  hasResponse: boolean;
  defaultItemIds: string[];
  selectedItemIds: string[];
  onSetSelectedItemIds: (ids: string[]) => void;
  scopeSnapshotItems: ScopeItemSnapshotDto[];
  items: ProjectItemDto[];
  keepOldRevItemIds: string[];
  onToggleKeepOldRev: (itemId: string) => void;
  onResetScope: () => void;
  pendingQs: ClarificationDto[];
  reviewTasks?: ReviewTask[];
  carryQs: string[];
  onSetCarryQs: (ids: string[]) => void;
  dueDate: string;
  onChangeDueDate: (v: string) => void;
  letterFile: File | null;
  onChangeLetterFile: (file: File | null) => void;
  canAdvance: boolean;
  submitting: boolean;
  onSubmit: (notifyNow: boolean) => void;
}

function cleanLabel(raw?: string | null): string {
  return (raw ?? '').replace(/\s+/g, ' ').trim();
}

function summarizeIssue(issue: ClarificationDto, task?: ReviewTask): string {
  if (task) {
    const concise = taskIssueText(task).trim();
    if (concise) return concise;
  }
  const raw = (issue.question || '').trim().replace(/\s+/g, ' ');
  const firstClause = raw.split(/[。！？\n]/)[0]?.trim() || raw;
  return firstClause.length > 40 ? `${firstClause.slice(0, 40)}…` : firstClause;
}

function resolveTag(issue: ClarificationDto, task?: ReviewTask): string {
  const codes = task?.context?.itemCodes?.length
    ? task.context.itemCodes
    : (issue.itemCodes ?? []);
  if (codes.length > 0) {
    const shorts = [...new Set(codes.map((c) => shortItemCode(c)).filter(Boolean))];
    if (shorts.length === 1) return shorts[0];
    if (shorts.length > 1) return `${shorts[0]}+${shorts.length - 1}`;
  }
  if (task?.context?.wholeOffer) {
    return task.context.quoteSection === 'commercial'
      ? '商务'
      : task.context.quoteSection === 'technical'
        ? '技术'
        : '整单';
  }
  return '整单';
}

export const NextRoundModal: React.FC<NextRoundModalProps> = ({
  target,
  onClose,
  loading,
  error,
  incomplete,
  hasResponse,
  defaultItemIds,
  selectedItemIds,
  onSetSelectedItemIds,
  scopeSnapshotItems,
  items,
  keepOldRevItemIds,
  onToggleKeepOldRev,
  onResetScope,
  pendingQs,
  reviewTasks = [],
  carryQs,
  onSetCarryQs,
  dueDate,
  onChangeDueDate,
  letterFile,
  onChangeLetterFile,
  canAdvance,
  submitting,
  onSubmit,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [scopeOpen, setScopeOpen] = useState(true);
  const [qsOpen, setQsOpen] = useState(true);
  const [expandedQIds, setExpandedQIds] = useState<Set<string>>(() => new Set());
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState('');
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (target) {
      setScopeOpen(true);
      setQsOpen(true);
      setExpandedQIds(new Set());
      setPickerOpen(false);
      setPickerQuery('');
    }
  }, [target?.invitation.id]);

  useEffect(() => {
    if (pickerOpen) {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [pickerOpen]);

  const taskById = useMemo(
    () => new Map(reviewTasks.map((t) => [t.id, t])),
    [reviewTasks],
  );

  const itemById = useMemo(() => new Map(items.map((it) => [it.id, it])), [items]);

  const snapByItemId = useMemo(
    () => new Map(scopeSnapshotItems.map((si) => [si.projectItemId, si])),
    [scopeSnapshotItems],
  );

  const defaultIdSet = useMemo(() => new Set(defaultItemIds), [defaultItemIds]);
  const selectedIdSet = useMemo(() => new Set(selectedItemIds), [selectedItemIds]);

  const scopeModified = useMemo(() => {
    if (selectedItemIds.length !== defaultItemIds.length) return true;
    return selectedItemIds.some((id) => !defaultIdSet.has(id));
  }, [selectedItemIds, defaultItemIds, defaultIdSet]);

  // Visible rows on the main tree: active default items (stay visible when unchecked for easy re-check) + newly added active items
  const treeItemIds = useMemo(() => {
    const isActiveDemand = (id: string) => {
      const it = itemById.get(id);
      return !it || (it.status === 'active' && it.itemKind === 'demand');
    };
    const activeDefaults = defaultItemIds.filter(isActiveDemand);
    const activeExtras = selectedItemIds.filter((id) => !defaultIdSet.has(id) && isActiveDemand(id));
    return [...activeDefaults, ...activeExtras];
  }, [defaultItemIds, selectedItemIds, defaultIdSet, itemById]);

  const skippedInactiveCount = useMemo(
    () =>
      scopeSnapshotItems.filter((si) => {
        const it = itemById.get(si.projectItemId);
        return it?.status === 'inactive';
      }).length,
    [scopeSnapshotItems, itemById],
  );

  const visibleIdSet = useMemo(() => new Set(treeItemIds), [treeItemIds]);

  // Addable items: active demand items not already shown in the main tree (original unquoted items sorted first)
  const addableItems = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase();
    return items
      .filter((it) => {
        if (it.status !== 'active' || it.itemKind !== 'demand') return false;
        if (visibleIdSet.has(it.id)) return false;
        if (!q) return true;
        const haystack = [
          it.itemCode,
          shortItemCode(it.itemCode),
          it.currentRevision?.name ?? '',
          it.currentRevision?.modelSpec ?? '',
          it.categoryPath ?? '',
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(q);
      })
      .sort((a, b) => {
        const aSent = snapByItemId.has(a.id) ? 0 : 1;
        const bSent = snapByItemId.has(b.id) ? 0 : 1;
        if (aSent !== bSent) return aSent - bSent;
        return a.sortOrder - b.sortOrder;
      });
  }, [items, visibleIdSet, pickerQuery, snapByItemId]);

  const totalAddableCount = useMemo(
    () =>
      items.filter(
        (it) => it.status === 'active' && it.itemKind === 'demand' && !visibleIdSet.has(it.id),
      ).length,
    [items, visibleIdSet],
  );

  const supplierName =
    target?.invitation.supplierShortName || target?.invitation.supplierName || '';
  const nextRoundNo = (target?.invitation.roundNo ?? 1) + 1;
  const allQsChecked = pendingQs.length > 0 && carryQs.length === pendingQs.length;

  const toggleItemSelection = (itemId: string) => {
    if (selectedIdSet.has(itemId)) {
      onSetSelectedItemIds(selectedItemIds.filter((id) => id !== itemId));
    } else {
      onSetSelectedItemIds([...selectedItemIds, itemId]);
    }
  };

  const addItem = (itemId: string) => {
    if (!selectedIdSet.has(itemId)) {
      onSetSelectedItemIds([...selectedItemIds, itemId]);
    }
  };

  const toggleExpandQ = (id: string) => {
    setExpandedQIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <Dialog
      open={Boolean(target)}
      onOpenChange={(v: boolean) => {
        if (!v && !submitting) onClose();
      }}
    >
      <DialogContent className="flex max-h-[86vh] max-w-[580px] flex-col gap-0 overflow-hidden p-0">
        {/* 1. Pinned Minimal Header */}
        <DialogHeader className="shrink-0 border-b border-slate-200/80 px-5 py-3.5">
          <div className="flex items-baseline justify-between gap-3 pr-7">
            <DialogTitle className="flex items-center gap-2 text-[15px] font-semibold tracking-tight text-slate-950">
              <span>发起第 {nextRoundNo} 轮报价</span>
              <span className="rounded bg-m-accent-bg px-1.5 py-0.5 text-xs font-medium text-[var(--m-graphite-dark)]">
                必须发函
              </span>
            </DialogTitle>
            <span className="truncate text-xs text-slate-500">{supplierName}</span>
          </div>
        </DialogHeader>

        {/* 2. Scrollable Clean Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
          {/* Section 1: Selectable Equipment Tree with Unified Inline Requirement-Revision Toggle */}
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2 py-0.5">
              <button
                type="button"
                aria-expanded={scopeOpen}
                onClick={() => setScopeOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 font-semibold text-slate-900 hover:text-[var(--m-graphite-dark)]"
              >
                {scopeOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                )}
                <span>本轮询价范围</span>
                <span className="font-mono font-normal text-slate-500 tabular-nums">
                  {loading
                    ? '…'
                    : `${selectedItemIds.length} 项`}
                </span>
              </button>
              <div className="flex items-center gap-2.5 text-xs">
                {!loading && !error && !incomplete && (
                  <>
                    <span className="text-slate-400">
                      {scopeModified
                        ? `已调整（原${hasResponse ? '实报' : '已发'} ${defaultItemIds.length} 项）`
                        : hasResponse
                          ? `默认带入上轮实报 ${defaultItemIds.length} 项（可勾选增删）`
                          : `沿用上轮已发 ${defaultItemIds.length} 项（可勾选增删）`}
                    </span>
                    {scopeModified && (
                      <button
                        type="button"
                        onClick={onResetScope}
                        className="inline-flex items-center gap-1 font-medium text-[var(--m-accent)] hover:underline underline-offset-2"
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>恢复默认</span>
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>

            {scopeOpen && (
              <div className={treeItemIds.length > 8 ? 'max-h-[260px] overflow-y-auto pr-1' : ''}>
                {skippedInactiveCount > 0 && (
                  <div className="mb-1.5 rounded border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-600">
                    已自动排除 {skippedInactiveCount} 项新版清单已停用的设备（不再带入新一轮）
                  </div>
                )}
                <ul className="cm-tree">
                  {error ? (
                    <li className="cm-tree-item">
                      <div className="py-1.5 pl-1 text-m-danger">
                        读取上轮报价失败，请关闭重试。
                      </div>
                    </li>
                  ) : loading ? (
                    <li className="cm-tree-item">
                      <div className="py-1.5 pl-1 text-slate-500">正在核对上轮实际报价…</div>
                    </li>
                  ) : incomplete ? (
                    <li className="cm-tree-item">
                      <div className="py-1.5 pl-1 text-m-danger">
                        报价版本不完整，请刷新后重试。
                      </div>
                    </li>
                  ) : (
                    <>
                      {treeItemIds.map((id) => {
                        const proj = itemById.get(id);
                        const snap = snapByItemId.get(id);
                        const checked = selectedIdSet.has(id);
                        const isAdded = !defaultIdSet.has(id);
                        const itemCode = proj?.itemCode || snap?.itemCode || id;
                        const shortCode = shortItemCode(itemCode);

                        const hasNewer = Boolean(
                          snap?.hasNewerItemRevision &&
                            proj?.status === 'active' &&
                            proj?.currentRevisionId,
                        );
                        const usingLatest = !hasNewer || !keepOldRevItemIds.includes(id);

                        const oldName = cleanLabel(snap?.snapshotName);
                        const newName = cleanLabel(proj?.currentRevision?.name);
                        const displayName = usingLatest
                          ? newName || oldName || '未命名设备'
                          : oldName || newName || '未命名设备';
                        const nameChanged = Boolean(oldName && newName && oldName !== newName);

                        return (
                          <li key={id} className="cm-tree-item">
                            <div className={`cm-tree-row${checked ? ' is-checked' : ''}`}>
                              <input
                                type="checkbox"
                                aria-label={`本轮询价 ${shortCode} ${displayName}`}
                                className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--m-graphite-dark)]"
                                checked={checked}
                                onChange={() => toggleItemSelection(id)}
                              />
                              <span
                                title={itemCode}
                                className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-xs leading-none ${
                                  checked
                                    ? 'bg-white/90 font-medium text-slate-800'
                                    : 'bg-slate-100 text-slate-400'
                                }`}
                              >
                                {shortCode}
                              </span>
                              <button
                                type="button"
                                onClick={() => toggleItemSelection(id)}
                                className={`min-w-0 flex-1 truncate text-left text-xs ${
                                  checked ? 'font-medium text-slate-950' : 'text-slate-400'
                                }`}
                              >
                                {displayName}
                              </button>

                              {isAdded && (
                                <span className="shrink-0 rounded bg-m-accent-bg px-1.5 py-0.5 text-xs leading-none text-[var(--m-graphite-dark)]">
                                  新增
                                </span>
                              )}

                              {checked && hasNewer && snap && (
                                <span
                                  className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-xs leading-none ${
                                    usingLatest
                                      ? 'bg-m-pending-bg text-m-pending'
                                      : 'bg-slate-200/70 text-slate-600'
                                  }`}
                                >
                                  {usingLatest
                                    ? `按新版 R${snap.latestRevisionNo}`
                                    : `沿用 R${snap.revisionNo}`}
                                </span>
                              )}

                              {isAdded && (
                                <button
                                  type="button"
                                  aria-label={`移除新增设备 ${shortCode}`}
                                  onClick={() => toggleItemSelection(id)}
                                  className="shrink-0 text-slate-400 hover:text-slate-900"
                                >
                                  <X className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>

                            {checked && hasNewer && snap && (
                              <div className="cm-tree-detail flex flex-wrap items-center justify-between gap-2">
                                <span className="text-slate-600">
                                  {usingLatest
                                    ? nameChanged
                                      ? `上轮发「${oldName}」R${snap.revisionNo}，本轮按最新清单发`
                                      : `清单已修订（R${snap.revisionNo} → R${snap.latestRevisionNo}），本轮按新版发`
                                    : nameChanged
                                      ? `清单已改为「${newName}」R${snap.latestRevisionNo}，当前仍按旧版发`
                                      : `清单已有新版 R${snap.latestRevisionNo}，当前仍沿用 R${snap.revisionNo}`}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => onToggleKeepOldRev(id)}
                                  className="shrink-0 font-medium text-[var(--m-accent)] hover:underline underline-offset-2"
                                >
                                  {usingLatest
                                    ? `改用旧版 R${snap.revisionNo}`
                                    : `换用新版 R${snap.latestRevisionNo}`}
                                </button>
                              </div>
                            )}
                          </li>
                        );
                      })}

                      {selectedItemIds.length === 0 && (
                        <li className="cm-tree-item">
                          <div className="py-1.5 pl-1 text-m-pending">
                            请至少勾选 1 台设备才能发起第 {nextRoundNo} 轮报价。
                          </div>
                        </li>
                      )}

                      {/* Add more equipment from project list */}
                      {totalAddableCount > 0 && (
                        <li className="cm-tree-item cm-tree-add-item">
                          {!pickerOpen ? (
                            <button
                              type="button"
                              onClick={() => setPickerOpen(true)}
                              className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-[var(--m-accent)] hover:bg-m-accent-bg/70"
                            >
                              <Plus className="h-3.5 w-3.5" />
                              <span>添加其他设备</span>
                              <span className="font-normal text-slate-400">
                                （清单其余 {totalAddableCount} 项可选）
                              </span>
                            </button>
                          ) : (
                            <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-2">
                              <div className="flex items-center gap-2">
                                <div className="relative flex-1">
                                  <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                                  <input
                                    ref={searchInputRef}
                                    type="text"
                                    value={pickerQuery}
                                    onChange={(e) => setPickerQuery(e.target.value)}
                                    placeholder="搜编号、设备名或工序（如 P1、给料机）…"
                                    className="h-7 w-full rounded-md border border-slate-200 bg-white pl-7 pr-2 text-xs text-slate-800 placeholder:text-slate-400 focus:border-[var(--m-graphite-dark)] focus:outline-none"
                                  />
                                </div>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setPickerOpen(false);
                                    setPickerQuery('');
                                  }}
                                  className="shrink-0 rounded px-2 py-1 text-xs text-slate-500 hover:bg-slate-200/60 hover:text-slate-800"
                                >
                                  收起
                                </button>
                              </div>

                              <div className="mt-1.5 max-h-[160px] divide-y divide-slate-100 overflow-y-auto rounded-md border border-slate-200/80 bg-white">
                                {addableItems.length === 0 ? (
                                  <div className="px-3 py-3 text-center text-xs text-slate-400">
                                    没有匹配的在用设备
                                  </div>
                                ) : (
                                  addableItems.map((it) => {
                                    const wasInRound1 = snapByItemId.has(it.id);
                                    const name = cleanLabel(it.currentRevision?.name) || '未命名设备';
                                    return (
                                      <button
                                        key={it.id}
                                        type="button"
                                        onClick={() => addItem(it.id)}
                                        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs text-slate-700 hover:bg-m-accent-bg/60"
                                      >
                                        <Plus className="h-3.5 w-3.5 shrink-0 text-[var(--m-accent)]" />
                                        <span
                                          title={it.itemCode}
                                          className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs leading-none text-slate-700"
                                        >
                                          {shortItemCode(it.itemCode)}
                                        </span>
                                        <span className="min-w-0 flex-1 truncate text-slate-900">
                                          {name}
                                        </span>
                                        {wasInRound1 && (
                                          <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-xs leading-none text-slate-500">
                                            原询未报
                                          </span>
                                        )}
                                      </button>
                                    );
                                  })
                                )}
                              </div>
                            </div>
                          )}
                        </li>
                      )}
                    </>
                  )}
                </ul>
              </div>
            )}
          </div>

          {/* Section 2: Previous Round Pending Issues on Identical Collapsible Rounded L-Branch Tree */}
          {pendingQs.length > 0 && (
            <div>
              <div className="flex items-center justify-between gap-2 py-0.5">
                <button
                  type="button"
                  aria-expanded={qsOpen}
                  onClick={() => setQsOpen((v) => !v)}
                  className="inline-flex items-center gap-1.5 font-semibold text-slate-900 hover:text-[var(--m-graphite-dark)]"
                >
                  {qsOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                  )}
                  <span>并入上轮待发问题</span>
                  <span className="font-mono font-normal text-slate-500 tabular-nums">
                    {carryQs.length}/{pendingQs.length}
                  </span>
                </button>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    className="text-xs font-medium text-[var(--m-accent)] hover:underline underline-offset-2"
                    onClick={() =>
                      onSetCarryQs(allQsChecked ? [] : pendingQs.map((q) => q.id))
                    }
                  >
                    {allQsChecked ? '取消全选' : '全选'}
                  </button>
                  <span className="text-xs text-slate-400">点条目展开全文</span>
                </div>
              </div>

              {qsOpen && (
                <ul className="cm-tree">
                  {pendingQs.map((q) => {
                    const rt = taskById.get(q.id);
                    const checked = carryQs.includes(q.id);
                    const isExpanded = expandedQIds.has(q.id);
                    const eqTag = resolveTag(q, rt);
                    const title = summarizeIssue(q, rt);
                    const isDeviation = rt?.context?.kind === 'deviation';

                    return (
                      <li key={q.id} className="cm-tree-item">
                        <div className={`cm-tree-row${checked ? ' is-checked' : ''}`}>
                          <input
                            type="checkbox"
                            aria-label={`并入 ${title}`}
                            className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--m-graphite-dark)]"
                            checked={checked}
                            onChange={() =>
                              onSetCarryQs(
                                checked
                                  ? carryQs.filter((id) => id !== q.id)
                                  : [...carryQs, q.id],
                              )
                            }
                          />
                          <span
                            aria-hidden="true"
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                              isDeviation ? 'bg-m-danger' : 'bg-m-pending'
                            }`}
                          />
                          <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs leading-none text-slate-600">
                            {eqTag}
                          </span>
                          <button
                            type="button"
                            aria-expanded={isExpanded}
                            onClick={() => toggleExpandQ(q.id)}
                            className={`flex min-w-0 flex-1 items-center justify-between gap-2 text-left text-xs ${
                              checked ? 'font-medium text-slate-950' : 'text-slate-700'
                            }`}
                          >
                            <span className="truncate">{title}</span>
                            {isExpanded ? (
                              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                            )}
                          </button>
                        </div>

                        {isExpanded && (
                          <div className="cm-tree-detail">
                            <p className="whitespace-pre-wrap break-words">
                              <span className="text-slate-500">发给厂家话术：</span>
                              {q.question}
                            </p>
                            {q.sourcePageRef && (
                              <span className="mt-1 inline-block text-xs text-[var(--m-accent)]">
                                出处 {q.sourcePageRef}
                              </span>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}

          {/* Section 3: Compact Formal Inquiry Letter + Optional Due Date */}
          <div className="space-y-2.5 border-t border-slate-100 pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="next-round-due-date"
                className="inline-flex items-center gap-1.5 font-semibold text-slate-900"
              >
                <Calendar className="h-3.5 w-3.5 text-slate-400" />
                <span>报价截止日（选填）</span>
              </label>
              <input
                id="next-round-due-date"
                type="date"
                value={dueDate}
                onChange={(e) => onChangeDueDate(e.target.value)}
                className="h-7 rounded-md border border-slate-200 bg-white px-2.5 text-xs text-slate-800 focus:border-[var(--m-graphite-dark)] focus:outline-none"
              />
            </div>

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                const f = e.dataTransfer.files?.[0];
                if (f) onChangeLetterFile(f);
              }}
              className={`rounded-lg border px-3 py-2.5 transition-colors ${
                dragging
                  ? 'border-[var(--m-graphite-dark)] bg-m-accent-bg/60'
                  : letterFile
                    ? 'border-slate-200 bg-slate-50/40'
                    : 'border-dashed border-slate-300 bg-slate-50/70'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5 text-slate-700">
                  <Paperclip className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <span className="truncate font-medium">
                    实发第 {nextRoundNo} 轮正式询价函（正式发出必传）
                  </span>
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 border-slate-200 bg-white px-2.5 text-xs shadow-none"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload className="mr-1 h-3 w-3" />
                    {letterFile ? '更换函件' : '上传实发函'}
                  </Button>
                </div>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,.doc,.docx,.png,.jpg,.jpeg,.webp"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0] ?? null;
                  if (file) onChangeLetterFile(file);
                  e.target.value = '';
                }}
              />
              {letterFile && (
                <div className="mt-2 flex items-center justify-between gap-2 border-t border-slate-200/70 pt-2">
                  <span className="inline-flex min-w-0 items-center gap-1.5 rounded border border-slate-200 bg-white px-2 py-0.5 text-xs text-slate-800">
                    <FileText className="h-3 w-3 shrink-0 text-slate-400" />
                    <span className="truncate">{letterFile.name}</span>
                  </span>
                  <button
                    type="button"
                    aria-label="移除实发询价函"
                    className="shrink-0 text-slate-400 hover:text-slate-900"
                    onClick={() => onChangeLetterFile(null)}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* 3. Pinned Never-Clipped Footer */}
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200/80 bg-slate-50/60 px-5 py-3">
          <span className="text-xs text-slate-400">
            未传实发函可先存草稿，原轮报价不受影响
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 border-slate-200 bg-white text-xs shadow-none"
              disabled={submitting}
              onClick={onClose}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 border-slate-300 bg-white text-xs text-slate-800 shadow-none hover:bg-slate-50"
              disabled={!canAdvance || submitting}
              onClick={() => onSubmit(false)}
            >
              存为待发草稿
            </Button>
            <Button
              type="button"
              size="sm"
              className="h-8 bg-[var(--m-graphite-dark)] text-xs text-white hover:opacity-90"
              disabled={!canAdvance || !letterFile || submitting}
              onClick={() => onSubmit(true)}
            >
              {submitting && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
              {submitting ? '提交中…' : `登记已发第 ${nextRoundNo} 轮`}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};
