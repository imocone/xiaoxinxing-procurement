import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Loader2,
  MessageSquare,
  Paperclip,
  Phone,
  Plus,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import * as api from '@client/src/api';
import { useClarificationAction } from './useClarificationAction';
import { Button } from '@client/src/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@client/src/components/ui/dialog';
import { Input } from '@client/src/components/ui/input';
import { Textarea } from '@client/src/components/ui/textarea';
import { extractApiErrorMessage, isApiConflictError } from '@client/src/utils/format';
import type {
  ClarificationDto,
  CorrespondenceDto,
  RfqInvitationDto,
} from '@shared/api.interface';
import type { ReviewTask } from '@shared/review';
import { shortItemCode, taskIssueText } from './review-tasks';
import './clarification-tree.css';

type Channel = 'wechat' | 'phone' | 'letter';

interface StoredDraft {
  channel: Channel;
  summary: string;
  issueIds: string[];
  newQuestions: string[];
}

export interface ClarificationModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: 'send' | 'supplement';
  projectId: string;
  projectName?: string;
  viewer: string;
  invitation: RfqInvitationDto;
  clarifications: ClarificationDto[];
  reviewTasks?: ReviewTask[];
  preselectedIssueIds?: string[];
  supplementTarget?: CorrespondenceDto | null;
  viewingVersionId?: string | null;
  onSuccess?: (correspondenceId?: string) => void;
}

const CHANNEL_META: Array<{
  id: Channel;
  label: string;
  hint: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'wechat', label: '微信沟通', hint: '要点或截图至少其一', icon: MessageSquare },
  { id: 'phone', label: '电话沟通', hint: '沟通要点必填，附件选填', icon: Phone },
  { id: 'letter', label: '正式澄清函', hint: '发出必传原件', icon: FileText },
];

function summarizeQuestionTitle(issue: ClarificationDto, task?: ReviewTask): string {
  if (task) {
    const concise = taskIssueText(task).trim();
    if (concise) return concise;
  }
  const raw = (issue.question || '').trim().replace(/\s+/g, ' ');
  const firstClause = raw.split(/[。！？\n]/)[0]?.trim() || raw;
  return firstClause.length > 42 ? `${firstClause.slice(0, 42)}…` : firstClause;
}

function resolveEquipmentTag(issue: ClarificationDto, task?: ReviewTask): string {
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

export const ClarificationModal: React.FC<ClarificationModalProps> = ({
  open,
  onOpenChange,
  mode,
  projectId,
  viewer,
  invitation,
  clarifications,
  reviewTasks = [],
  preselectedIssueIds,
  supplementTarget,
  viewingVersionId,
  onSuccess,
}) => {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pinnedLockRef = useRef<number>(invitation.lockVersion);
  const resyncLockOnUpdateRef = useRef<boolean>(false);
  const preselectAppliedRef = useRef<boolean>(false);
  const { submit, uploadFiles } = useClarificationAction(projectId, invitation.supplierId, invitation.id);

  const draftKey = `clar-draft:${viewer}:${projectId}:${invitation.id}`;

  const taskById = useMemo(
    () => new Map(reviewTasks.map((t) => [t.id, t])),
    [reviewTasks],
  );

  const openSupplierIssues = useMemo(
    () =>
      clarifications.filter(
        (c) => (c.scopeKind ?? 'supplier') === 'supplier' && c.status === 'open',
      ),
    [clarifications],
  );

  const supplementLinkedIssues = useMemo(() => {
    if (mode !== 'supplement' || !supplementTarget) return [];
    return clarifications.filter((c) =>
      c.refs.some(
        (r) => r.correspondenceId === supplementTarget.id && r.refRole === 'outbound_correspondence',
      ),
    );
  }, [mode, supplementTarget, clarifications]);

  const [channel, setChannel] = useState<Channel>('wechat');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [sectionOpen, setSectionOpen] = useState<boolean>(true);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [summary, setSummary] = useState<string>('');
  const [newQuestions, setNewQuestions] = useState<string[]>([]);
  const [newQInput, setNewQInput] = useState<string>('');
  const [stagedFiles, setStagedFiles] = useState<File[]>([]);
  const [closeGuard, setCloseGuard] = useState<boolean>(false);
  const [dragging, setDragging] = useState<boolean>(false);

  useEffect(() => {
    if (!open) return;
    pinnedLockRef.current = invitation.lockVersion;
    resyncLockOnUpdateRef.current = false;
    preselectAppliedRef.current = false;
    setCloseGuard(false);
    setStagedFiles([]);
    setNewQInput('');
    setSectionOpen(true);
    setExpandedIds(new Set());

    if (mode === 'supplement' && supplementTarget) {
      setChannel(
        supplementTarget.channel === 'letter'
          ? 'letter'
          : supplementTarget.channel === 'phone'
            ? 'phone'
            : 'wechat',
      );
      setSelectedIds(supplementLinkedIssues.map((c) => c.id));
      setSummary('');
      setNewQuestions([]);
      preselectAppliedRef.current = true;
      return;
    }

    if (preselectedIssueIds && preselectedIssueIds.length > 0) {
      setChannel('wechat');
      setNewQuestions([]);
      const valid = openSupplierIssues.filter((c) => preselectedIssueIds.includes(c.id));
      setSelectedIds(valid.map((c) => c.id));
      setSummary('');
      preselectAppliedRef.current = true;
      return;
    }

    try {
      const raw = localStorage.getItem(draftKey);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<StoredDraft>;
        const validIds = (parsed.issueIds ?? []).filter((id) =>
          openSupplierIssues.some((c) => c.id === id),
        );
        setChannel(
          parsed.channel === 'letter'
            ? 'letter'
            : parsed.channel === 'phone'
              ? 'phone'
              : 'wechat',
        );
        setSelectedIds(validIds);
        setSummary(parsed.summary ?? '');
        setNewQuestions(Array.isArray(parsed.newQuestions) ? parsed.newQuestions : []);
        preselectAppliedRef.current = true;
        return;
      }
    } catch {
      // ignore corrupted draft
    }

    setChannel('wechat');
    setSelectedIds([]);
    setSummary('');
    setNewQuestions([]);
    preselectAppliedRef.current = true;
  }, [open, mode, supplementTarget?.id]);

  useEffect(() => {
    if (!open || !resyncLockOnUpdateRef.current) return;
    pinnedLockRef.current = invitation.lockVersion;
    resyncLockOnUpdateRef.current = false;
  }, [open, invitation.lockVersion]);

  useEffect(() => {
    if (!open || mode !== 'send' || preselectAppliedRef.current) return;
    if (!preselectedIssueIds?.length || openSupplierIssues.length === 0) return;
    const valid = openSupplierIssues.filter((c) => preselectedIssueIds.includes(c.id));
    if (valid.length === 0) return;
    pinnedLockRef.current = invitation.lockVersion;
    setSelectedIds(valid.map((c) => c.id));
    preselectAppliedRef.current = true;
  }, [open, mode, preselectedIssueIds, openSupplierIssues, invitation.lockVersion]);

  const toggleIssue = (issueId: string) => {
    setSelectedIds((prev) =>
      prev.includes(issueId) ? prev.filter((id) => id !== issueId) : [...prev, issueId],
    );
  };

  const toggleExpandIssue = (issueId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(issueId)) next.delete(issueId);
      else next.add(issueId);
      return next;
    });
  };

  const addNewQuestion = () => {
    const q = newQInput.trim();
    if (!q) return;
    setNewQuestions((prev) => [...prev, q]);
    setNewQInput('');
  };

  const appendFiles = (files: FileList | File[]) => {
    const list = Array.from(files).filter((f) => f.size > 0);
    if (!list.length) return;
    setStagedFiles((prev) => [...prev, ...list]);
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) {
          const prefix = channel === 'letter' ? '澄清函附件' : '微信澄清截图';
          const named = new File(
            [f],
            f.name && f.name !== 'image.png'
              ? f.name
              : `${prefix}-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.png`,
            { type: f.type },
          );
          files.push(named);
        }
      }
    }
    if (files.length) {
      appendFiles(files);
      toast.info(`已暂存 ${files.length} 份附件，点击下方按钮后生效`);
    }
  };

  const saveLocalDraft = () => {
    if (mode === 'send') {
      const mergedQuestions = [
        ...newQuestions,
        ...(newQInput.trim() ? [newQInput.trim()] : []),
      ];
      try {
        const payload: StoredDraft = {
          channel,
          summary,
          issueIds: selectedIds,
          newQuestions: mergedQuestions,
        };
        localStorage.setItem(draftKey, JSON.stringify(payload));
        if (stagedFiles.length > 0) {
          toast.info('已存本机草稿（不含已选附件，下次需重选附件）；原待办保持待处理');
        } else {
          toast.success('已存本机草稿，原待办保持待处理');
        }
      } catch {
        toast.error('本机存储不足，未能保存草稿（窗口保持打开以免丢失内容）');
        return;
      }
    }
    setCloseGuard(false);
    onOpenChange(false);
  };

  const discardAndClose = () => {
    if (mode === 'send') {
      try {
        localStorage.removeItem(draftKey);
      } catch {
        // ignore
      }
    }
    setStagedFiles([]);
    setCloseGuard(false);
    onOpenChange(false);
  };

  const hasUnsaved =
    stagedFiles.length > 0 ||
    summary.trim().length > 0 ||
    newQuestions.length > 0 ||
    newQInput.trim().length > 0;

  const requestClose = () => {
    if (submitMutation.isPending || saveOpenTodoMutation.isPending) return;
    if (hasUnsaved && !closeGuard) {
      setCloseGuard(true);
      return;
    }
    setCloseGuard(false);
    onOpenChange(false);
  };

  const invalidateAll = () => {
    for (const key of [
      ['invitation-workspace', projectId, invitation.id],
      ['comparison-eval-union', projectId],
      ['comparison-reviews', projectId],
      ['workbench-tree', projectId],
      ['follow'],
      ['documents', projectId],
      ['clarifications-all', projectId],
      ['overview', projectId],
    ]) {
      void queryClient.invalidateQueries({ queryKey: key });
    }
  };

  const submitMutation = useMutation({
    retry: false,
    mutationFn: async () => {
      const pendingNew = [...newQuestions, ...(newQInput.trim() ? [newQInput.trim()] : [])];
      const sourcePool = mode === 'supplement' ? supplementLinkedIssues : openSupplierIssues;
      const pickedIssues = selectedIds
        .map((id) => sourcePool.find((c) => c.id === id))
        .filter((c): c is ClarificationDto => Boolean(c));

      const rawSummary = summary.trim();
      const autoSummary = [
        ...pickedIssues.map((c, idx) => `${idx + 1}. ${c.question}`),
        ...pendingNew.map((q, idx) => `${pickedIssues.length + idx + 1}. ${q}`),
      ].join('\n');
      const finalSummary = rawSummary || autoSummary;

      if (channel === 'phone' && !finalSummary) {
        throw new Error('电话沟通必须填写沟通要点（附件选填）');
      }
      if (channel === 'wechat' && !finalSummary && stagedFiles.length === 0) {
        throw new Error('请勾选问题、填写沟通要点或上传微信截图');
      }
      if (channel === 'letter' && stagedFiles.length === 0) {
        throw new Error('正式澄清函必须上传实际发出的附件');
      }

      const documentIds = stagedFiles.length > 0 ? await uploadFiles(stagedFiles) : [];
      const issues = pickedIssues.map((c) => ({ id: c.id, lockVersion: c.lockVersion }));

      return submit({
        action: mode,
        invitationId: invitation.id,
        expectedLockVersion: pinnedLockRef.current,
        channel,
        summary: finalSummary || '正式澄清函',
        requestId: mode === 'supplement' ? supplementTarget?.id : undefined,
        versionId: mode === 'send' && viewingVersionId ? viewingVersionId : undefined,
        documentIds: documentIds.length > 0 ? documentIds : undefined,
        issues,
        newQuestions: mode === 'send' && pendingNew.length > 0 ? pendingNew : undefined,
      });
    },
    onSuccess: (res) => {
      if (mode === 'send') {
        try {
          localStorage.removeItem(draftKey);
        } catch {
          // ignore
        }
      }
      setStagedFiles([]);
      setCloseGuard(false);
      invalidateAll();
      toast.success(mode==='supplement'?'已登记补证记录':'已发起澄清流程，所含偏差已锁定等待回函');
      onOpenChange(false);
      onSuccess?.(res?.id);
    },
    onError: (err) => {
      if (isApiConflictError(err)) {
        pinnedLockRef.current = invitation.lockVersion;
        resyncLockOnUpdateRef.current = true;
        invalidateAll();
        toast.error(`${extractApiErrorMessage(err, '询价或待办已被他人更新')}（已自动刷新最新状态，请确认后重新提交）`);
        return;
      }
      toast.error(extractApiErrorMessage(err, '登记澄清失败'));
    },
  });

  const saveOpenTodoMutation = useMutation({
    retry: false,
    mutationFn: async () => {
      const list = [...newQuestions, ...(newQInput.trim() ? [newQInput.trim()] : [])].filter(Boolean);
      if (!list.length) throw new Error('请先输入待办问题内容');
      return api.evaluation.sendClarificationBatch(projectId, {
        invitationId: invitation.id,
        sendNow: false,
        raisedOnVersionId: viewingVersionId ?? null,
        questions: list.map((q) => ({ issueType: 'technical', question: q })),
      });
    },
    onSuccess: (res) => {
      setNewQuestions([]);
      setNewQInput('');
      invalidateAll();
      toast.success(`已新增 ${res.clarifications.length} 条待发问题`);
    },
    onError: (err) => toast.error(extractApiErrorMessage(err, '保存待发问题失败')),
  });

  const canSubmit = useMemo(() => {
    if (submitMutation.isPending) return false;
    const hasContent =
      summary.trim().length > 0 ||
      selectedIds.length > 0 ||
      newQuestions.length > 0 ||
      newQInput.trim().length > 0;
    if (channel === 'letter') return stagedFiles.length > 0;
    if (channel === 'phone') return hasContent;
    return hasContent || stagedFiles.length > 0;
  }, [submitMutation.isPending, summary, selectedIds.length, newQuestions.length, newQInput, channel, stagedFiles.length]);

  const supplierDisplay = invitation.supplierShortName || invitation.supplierName;
  const allChecked =
    openSupplierIssues.length > 0 && selectedIds.length === openSupplierIssues.length;

  return (
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) requestClose();
          else onOpenChange(true);
        }}
      >
        <DialogContent
          className="flex max-h-[84vh] max-w-[560px] flex-col gap-0 overflow-hidden p-0"
          onPaste={handlePaste}
        >
          {/* 1. Pinned Minimal Header */}
          <DialogHeader className="shrink-0 border-b border-slate-200/80 px-5 py-3.5">
            <div className="flex items-baseline justify-between gap-3 pr-7">
              <DialogTitle className="text-[15px] font-semibold tracking-tight text-slate-950">
                {mode === 'supplement' ? '补充沟通凭证' : '本轮澄清'}
              </DialogTitle>
              <span className="truncate text-xs text-slate-500">
                {supplierDisplay} · 第 {invitation.roundNo} 轮
              </span>
            </div>
          </DialogHeader>

          {/* 2. Scrollable Clean Body */}
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            {closeGuard && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-m-pending-border bg-m-pending-bg px-3 py-2 text-xs text-m-pending">
                <span>有尚未提交的内容，要怎么处理？</span>
                <div className="flex items-center gap-1.5">
                  {mode === 'send' && (
                    <Button type="button" size="sm" variant="outline" className="h-7 bg-white text-xs" onClick={saveLocalDraft}>
                      存草稿退出
                    </Button>
                  )}
                  <Button type="button" size="sm" variant="ghost" className="h-7 text-xs text-m-danger" onClick={discardAndClose}>
                    放弃
                  </Button>
                  <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setCloseGuard(false)}>
                    继续编辑
                  </Button>
                </div>
              </div>
            )}

            {/* Channel Segmented Control (3 Distinct Channels: WeChat / Phone / Formal Letter) */}
            <div className="grid grid-cols-3 gap-1 rounded-lg bg-slate-100 p-0.5 text-xs">
              {CHANNEL_META.map(({ id, label, icon: Icon }) => {
                const active = channel === id;
                return (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setChannel(id)}
                    className={`flex h-8 items-center justify-center gap-1.5 rounded-md px-3 font-medium transition-all ${
                      active
                        ? 'bg-white text-[var(--m-graphite-dark)] font-semibold shadow-2xs'
                        : 'text-slate-600 hover:text-slate-950'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>

            {/* Collapsible Structure-Line Todo Tree (Same Rounded L-Branch DNA as EquipmentTree) */}
            {mode === 'supplement' ? (
              <div className="space-y-1 text-xs">
                <div className="inline-flex items-center gap-1 font-semibold text-slate-900">
                  <ChevronDown className="h-3.5 w-3.5 text-slate-500" />
                  <span>沿用原澄清事项</span>
                </div>
                <ul className="cm-tree">
                  {supplementLinkedIssues.length > 0 ? (
                    supplementLinkedIssues.map((c) => (
                      <li key={c.id} className="cm-tree-item">
                        <div className="cm-tree-row text-slate-600">
                          {summarizeQuestionTitle(c, taskById.get(c.id))}
                        </div>
                      </li>
                    ))
                  ) : (
                    <li className="cm-tree-item">
                      <div className="cm-tree-row text-slate-500">{supplementTarget?.summary}</div>
                    </li>
                  )}
                </ul>
              </div>
            ) : (
              <div>
                {/* Tree Parent Row */}
                <div className="flex items-center justify-between gap-2 py-0.5 text-xs">
                  <button
                    type="button"
                    aria-expanded={sectionOpen}
                    onClick={() => setSectionOpen((v) => !v)}
                    className="inline-flex items-center gap-1.5 font-semibold text-slate-900 hover:text-[var(--m-graphite-dark)]"
                  >
                    {sectionOpen ? (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                    )}
                    <span>关联待发问题</span>
                    <span className="font-mono font-normal text-slate-500 tabular-nums">
                      {selectedIds.length}/{openSupplierIssues.length}
                    </span>
                  </button>
                  <div className="flex items-center gap-3">
                    {openSupplierIssues.length > 0 && (
                      <button
                        type="button"
                        className="text-xs font-medium text-[var(--m-accent)] hover:underline underline-offset-2"
                        onClick={() => {
                          if (allChecked) setSelectedIds([]);
                          else setSelectedIds(openSupplierIssues.map((c) => c.id));
                        }}
                      >
                        {allChecked ? '取消全选' : '全选'}
                      </button>
                    )}
                    <span className="text-xs text-slate-400">点条目展开全文</span>
                  </div>
                </div>

                {/* Rounded L-Branch Tree Children Growing Directly from Parent Chevron */}
                {sectionOpen && (
                  <ul className="cm-tree">
                    {openSupplierIssues.length > 0 ? (
                      openSupplierIssues.map((issue) => {
                        const rt = taskById.get(issue.id);
                        const checked = selectedIds.includes(issue.id);
                        const isExpanded = expandedIds.has(issue.id);
                        const eqTag = resolveEquipmentTag(issue, rt);
                        const title = summarizeQuestionTitle(issue, rt);
                        const isDeviation = rt?.context?.kind === 'deviation';

                        return (
                          <li key={issue.id} className="cm-tree-item">
                            <div className={`cm-tree-row${checked ? ' is-checked' : ''}`}>
                              <input
                                type="checkbox"
                                aria-label={`勾选 ${title}`}
                                className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--m-graphite-dark)]"
                                checked={checked}
                                onChange={() => toggleIssue(issue.id)}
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
                                onClick={() => toggleExpandIssue(issue.id)}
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
                                  {issue.question}
                                </p>
                                {issue.sourcePageRef && (
                                  <span className="mt-1 inline-block text-xs text-[var(--m-accent)]">
                                    出处 {issue.sourcePageRef}
                                  </span>
                                )}
                              </div>
                            )}
                          </li>
                        );
                      })
                    ) : (
                      <li className="cm-tree-item">
                        <div className="cm-tree-row text-xs text-slate-400">
                          本厂暂无未发待办，可直接写沟通要点或新增临时问题。
                        </div>
                      </li>
                    )}

                    {/* Newly staged temporary questions */}
                    {newQuestions.map((q, idx) => (
                      <li key={`${idx}-${q.slice(0, 12)}`} className="cm-tree-item">
                        <div className="cm-tree-row is-checked justify-between text-xs">
                          <span className="flex min-w-0 items-center gap-2">
                            <span className="shrink-0 rounded bg-m-accent-bg/80 px-1.5 py-0.5 text-xs font-medium leading-none text-[var(--m-graphite-dark)]">
                              新增
                            </span>
                            <span className="truncate text-slate-900">{q}</span>
                          </span>
                          <button
                            type="button"
                            aria-label="移除新问题"
                            className="shrink-0 text-slate-400 hover:text-slate-800"
                            onClick={() =>
                              setNewQuestions((prev) => prev.filter((_, i) => i !== idx))
                            }
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </li>
                    ))}

                    {/* Last Tree Node: Inline Add Input (Stem Terminates Cleanly at Rounded Elbow) */}
                    <li className="cm-tree-item cm-tree-add-item">
                      <div className="flex items-center gap-1.5 pl-1">
                        <Input
                          className="h-8 flex-1 border-slate-200 bg-white text-xs shadow-none focus-visible:border-[var(--m-graphite-dark)]"
                          placeholder="+ 临时补充一条要问厂家的问题，回车加入…"
                          value={newQInput}
                          onChange={(e) => setNewQInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              addNewQuestion();
                            }
                          }}
                        />
                        {newQInput.trim().length > 0 && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-8 shrink-0 bg-white px-2.5 text-xs shadow-none"
                            onClick={addNewQuestion}
                          >
                            <Plus className="mr-1 h-3 w-3" />
                            加入
                          </Button>
                        )}
                      </div>
                    </li>
                  </ul>
                )}
              </div>
            )}

            {/* Concise Communication Note (No Duplicate Wall of Text!) */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <label htmlFor="clar-summary" className="font-semibold text-slate-900">
                  {channel === 'letter' ? '发函补充说明（选填）' : '沟通要点 / 说明'}
                </label>
              </div>
              <Textarea
                id="clar-summary"
                rows={2}
                className="min-h-[60px] resize-none border-slate-200 bg-white text-xs leading-relaxed shadow-none focus-visible:border-[var(--m-graphite-dark)]"
                placeholder={
                  channel === 'letter'
                    ? '选填：简述本次发函说明；留空将自动汇总上方勾选问题…'
                    : '写一句沟通要点（如：微信谈妥 P2 降价重报；支持 Ctrl/⌘+V 直接粘贴截图）…'
                }
                value={summary}
                onChange={(e) => setSummary(e.target.value)}
              />
            </div>

            {/* Slim Single-Line Precision Attachment Strip */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                if (e.dataTransfer.files?.length) appendFiles(e.dataTransfer.files);
              }}
              className={`rounded-lg border px-3 py-2 text-xs transition-colors ${
                dragging
                  ? 'border-[var(--m-graphite-dark)] bg-m-accent-bg/60'
                  : channel === 'letter' && stagedFiles.length === 0
                    ? 'border-dashed border-slate-300 bg-slate-50/70'
                    : 'border-slate-200 bg-slate-50/40'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5 text-slate-600">
                  <Paperclip className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <span className="truncate">
                    {channel === 'letter'
                      ? '实发澄清函原件（必填 · PDF / Word / 扫描件）'
                      : channel === 'phone'
                        ? '电话沟通录音/纪要附件（选填 · 沟通要点必填）'
                        : '微信截图或附件（选填 · 支持拖拽或 Ctrl+V 粘贴）'}
                  </span>
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 shrink-0 border-slate-200 bg-white px-2.5 text-xs shadow-none"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Upload className="mr-1 h-3 w-3" />
                  {channel === 'letter' ? '上传实件' : '选择文件'}
                </Button>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept=".pdf,.doc,.docx,.xls,.xlsx,.png,.jpg,.jpeg,.webp,.heic,.gif,image/*"
                className="hidden"
                onChange={(e) => {
                  if (e.target.files?.length) {
                    appendFiles(e.target.files);
                    e.target.value = '';
                  }
                }}
              />
              {stagedFiles.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5 border-t border-slate-200/70 pt-2">
                  {stagedFiles.map((f, idx) => (
                    <span
                      key={`${f.name}-${idx}`}
                      className="inline-flex max-w-full items-center gap-1.5 rounded border border-slate-200 bg-white px-2 py-0.5 text-xs text-slate-800"
                    >
                      <span className="max-w-[220px] truncate">{f.name}</span>
                      <button
                        type="button"
                        aria-label="移除暂存文件"
                        className="text-slate-400 hover:text-slate-900"
                        onClick={() =>
                          setStagedFiles((prev) => prev.filter((_, i) => i !== idx))
                        }
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* 3. Pinned Never-Clipped Footer */}
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200/80 bg-slate-50/60 px-5 py-3">
            <div className="flex items-center gap-2">
              {mode === 'send' && (
                <button
                  type="button"
                  className="text-xs text-slate-500 hover:text-slate-900 disabled:opacity-40"
                  disabled={submitMutation.isPending}
                  onClick={saveLocalDraft}
                >
                  暂存本机草稿
                </button>
              )}
              {mode === 'send' && (newQuestions.length > 0 || newQInput.trim().length > 0) && (
                <button
                  type="button"
                  className="text-xs text-slate-500 hover:text-slate-900 disabled:opacity-40"
                  disabled={saveOpenTodoMutation.isPending || submitMutation.isPending}
                  onClick={() => saveOpenTodoMutation.mutate()}
                >
                  {saveOpenTodoMutation.isPending ? '保存中…' : '仅存待发待办'}
                </button>
              )}
            </div>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 border-slate-200 bg-white text-xs shadow-none"
                disabled={submitMutation.isPending}
                onClick={requestClose}
              >
                取消
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-8 bg-[var(--m-graphite-dark)] text-xs text-white hover:opacity-90"
                disabled={!canSubmit}
                onClick={() => {
                  submitMutation.mutate();
                }}
              >
                {submitMutation.isPending && (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                )}
                {submitMutation.isPending
                  ? '处理中…'
                  : mode === 'supplement'
                    ? '保存补证'
                    : channel === 'letter'
                      ? '发函并等回'
                      : '发起并等回'}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
  );
};
