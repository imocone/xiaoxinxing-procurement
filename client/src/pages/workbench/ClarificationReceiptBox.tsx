import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileText,
  Image as ImageIcon,
  Loader2,
  Paperclip,
  Phone,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { useClarificationAction } from './useClarificationAction';
import { Button } from '@client/src/components/ui/button';
import { Input } from '@client/src/components/ui/input';
import { Textarea } from '@client/src/components/ui/textarea';
import {
  extractApiErrorMessage,
} from '@client/src/utils/format';
import type {
  ClarificationDto,
  CorrespondenceDto,
  DocumentDto,
  RfqInvitationDto,
  SupplierProposalDto,
} from '@shared/api.interface';
import { eventTitle } from './exchange';
import { exchangeTime } from './exchange-presentation';
import {
  VERIFY_DECISIONS,
  type ReplyDecision,
  type VerifyDecision,
} from './review-tasks';

type ReplyChannel = 'phone' | 'wechat' | 'letter';

const IMAGE_FILE_RE = /\.(png|jpg|jpeg|webp|heic|gif)$/i;

export interface ClarificationReceiptBoxProps {
  projectId: string;
  projectName?: string;
  invitation: RfqInvitationDto;
  record: CorrespondenceDto;
  correspondences: CorrespondenceDto[];
  clarifications: ClarificationDto[];
  proposals: SupplierProposalDto[];
  docs: DocumentDto[];
  locked: boolean;
  readOnly?: boolean;
  onPreviewDoc: (docId: string) => void;
  onOpenSupplement: (record: CorrespondenceDto) => void;
  onReceived?: (id:string) => void;
  onAfterUndoLetter?: () => void;
}

const isClosedStatus = (status: ClarificationDto['status']) =>
  status === 'resolved' || status === 'accepted_deviation';

export const ClarificationReceiptBox: React.FC<ClarificationReceiptBoxProps> = ({
  projectId,

  invitation,
  record,
  correspondences,
  clarifications,
  proposals,
  docs,
  locked,
  readOnly = false,
  onPreviewDoc,
  onOpenSupplement,
  onReceived,
  onAfterUndoLetter,
}) => {
  const queryClient = useQueryClient();
  const replyFileInputRef = useRef<HTMLInputElement | null>(null);
  const fixFileInputRef = useRef<HTMLInputElement | null>(null);

  const canAct = !locked && !readOnly;

  const linkedIssues = useMemo(
    () =>
      clarifications.filter((c) =>
        c.refs.some(
          (r) => r.correspondenceId === record.id && r.refRole === 'outbound_correspondence',
        ),
      ),
    [clarifications, record.id],
  );

  // 未完项区分等回复(sent)与已收待复核(replied_pending_verify)
  const unfinishedIssues = useMemo(
    () => linkedIssues.filter((c) => c.status === 'sent'),
    [linkedIssues],
  );
  const pendingVerifyIssues = useMemo(
    () => linkedIssues.filter((c) => c.status === 'replied_pending_verify'),
    [linkedIssues],
  );
  const replyable=[...unfinishedIssues,...pendingVerifyIssues];
  // 待核实的旧答复只允许显式追加，避免登记下一批时顺手核销。
  const defaultReplyIds=unfinishedIssues.map(c=>c.id);
  const finishedIssues = useMemo(
    () => linkedIssues.filter((c) => isClosedStatus(c.status)),
    [linkedIssues],
  );

  const replies = useMemo(
    () =>
      correspondences.filter(
        (c) =>
          c.direction === 'inbound' &&
          c.deliveryStatus === 'received' &&
          c.requestId === record.id &&
          !c.supplementTo,
      ),
    [correspondences, record.id],
  );

  const supplements = useMemo(
    () =>
      correspondences.filter(
        (c) =>
          c.deliveryStatus !== 'cancelled' &&
          (c.supplementTo === record.id ||
            (c.requestId === record.id &&
              (c.direction === 'internal_note' ||
                (c.direction === 'outbound' && c.id !== record.id)))),
      ),
    [correspondences, record.id],
  );

  const referencedByProposal = useMemo(() => {
    const allVersions = proposals.flatMap((p) => p.versions);
    return {
      letter: allVersions.some(
        (v) => v.requestId === record.id || v.basedOnScopeCorrespondenceId === record.id,
      ),
      replyIds: new Set(
        allVersions
          .map((v) => v.primaryCorrespondenceId)
          .filter((id): id is string => Boolean(id)),
      ),
    };
  }, [proposals, record.id]);

  const canUndoLetter =
    canAct &&
    replies.length === 0 &&
    !referencedByProposal.letter &&
    linkedIssues.every((c) => c.status === 'sent');

  const [expanded, setExpanded] = useState<boolean>(
    () => (unfinishedIssues.length > 0 || pendingVerifyIssues.length > 0) && canAct,
  );
  const [checkedIds, setCheckedIds] = useState<string[]>(defaultReplyIds);
  const [replyChannel, setReplyChannel] = useState<ReplyChannel>('letter');
  const [replyText, setReplyText] = useState<string>('');
  const [replyFiles, setReplyFiles] = useState<File[]>([]);
  const [replyDragging, setReplyDragging] = useState<boolean>(false);

  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [verifyDecision, setVerifyDecision] = useState<VerifyDecision>('satisfied');
  const [verifySummary, setVerifySummary] = useState<string>('');

  const [endingId, setEndingId] = useState<string | null>(null);
  const [endReason, setEndReason] = useState<string>('');

  const [confirmUndoLetter, setConfirmUndoLetter] = useState<boolean>(false);
  const [confirmUndoReplyId, setConfirmUndoReplyId] = useState<string | null>(null);

  const [fixOpen, setFixOpen] = useState<boolean>(false);
  const [fixReason, setFixReason] = useState<string>('');
  const [fixFiles, setFixFiles] = useState<File[]>([]);
  const [showHistoryFiles, setShowHistoryFiles] = useState<boolean>(false);

  const { submit, uploadFiles } = useClarificationAction(projectId, invitation.supplierId, record.id);

  useEffect(() => {
    setCheckedIds(defaultReplyIds);
    setExpanded((unfinishedIssues.length > 0 || pendingVerifyIssues.length > 0) && canAct);
    setVerifyingId(null);
    setVerifyDecision('satisfied');
    setVerifySummary('');
    setEndingId(null);
    setEndReason('');
    setConfirmUndoLetter(false);
    setConfirmUndoReplyId(null);
    setFixOpen(false);
    setFixReason('');
    setFixFiles([]);
  }, [record.id, unfinishedIssues.length, pendingVerifyIssues.length, canAct]);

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

  const appendReplyFiles = (files: FileList | File[]) => {
    const list = Array.from(files).filter((f) => f.size > 0);
    if (!list.length) return;
    setReplyFiles((prev) => [...prev, ...list]);
  };

  const handleReplyPaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const pasted: File[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) {
          pasted.push(
            new File(
              [f],
              f.name && f.name !== 'image.png'
                ? f.name
                : `厂家回复附件-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}.png`,
              { type: f.type },
            ),
          );
        }
      }
    }
    if (pasted.length) {
      appendReplyFiles(pasted);
      toast.info(`已暂存 ${pasted.length} 份回复附件`);
    }
  };

  const replyMutation = useMutation({
    retry: false,
    mutationFn: async (decision: ReplyDecision) => {
      const targetIssues = replyable
        .filter((c) => checkedIds.includes(c.id))
        .map((c) => ({ id: c.id, lockVersion: c.lockVersion }));
      if (replyable.length > 0 && targetIssues.length === 0) {
        throw new Error('请至少勾选一项本次收到答复的待办');
      }
      const trimmed = replyText.trim();
      if (replyChannel === 'phone' && !trimmed) {
        throw new Error('电话回复必须填写答复要点（附件选填）');
      }
      if (replyChannel === 'wechat' && !trimmed && replyFiles.length === 0) {
        throw new Error('微信回复请填写答复要点或上传截图/附件');
      }
      if (replyChannel === 'letter' && replyFiles.length === 0) {
        throw new Error('书面回函必须上传实际回复文件');
      }

      const documentIds = replyFiles.length > 0 ? await uploadFiles(replyFiles) : [];

      return submit({
        action: 'reply',
        decision,
        invitationId: invitation.id,
        expectedLockVersion: invitation.lockVersion,
        requestId: record.id,
        channel: replyChannel,
        summary: trimmed,
        documentIds: documentIds.length > 0 ? documentIds : undefined,
        issues: targetIssues,
      });
    },
    onSuccess: (res, decision) => {
      onReceived?.(res.id);
      setReplyText('');
      setReplyFiles([]);
      invalidateAll();
      toast.success(
        decision === 'pending'
          ? '已登记收件，所选项转入待复核'
          : '已登记收件并确认满足，办结所选项',
      );
    },
    onError: (err) => toast.error(extractApiErrorMessage(err, '收件登记失败')),
  });

  const verifyMutation = useMutation({
    retry: false,
    mutationFn: async (issue: ClarificationDto) => {
      if (!verifySummary.trim()) throw new Error('请填写核实结论与依据');
      return submit({
        action: 'verify',
        decision: verifyDecision,
        invitationId: invitation.id,
        expectedLockVersion: invitation.lockVersion,
        summary: verifySummary.trim(),
        issues: [{ id: issue.id, lockVersion: issue.lockVersion }],
      });
    },
    onSuccess: () => {
      setVerifyingId(null);
      setVerifySummary('');
      invalidateAll();
      toast.success(
        verifyDecision === 'revise' ? '已退回待发，可继续追问或改报' : '已保存核实结论',
      );
    },
    onError: (err) => toast.error(extractApiErrorMessage(err, '保存核实结论失败')),
  });

  const canSubmitReply = useMemo(() => {
    if (replyMutation.isPending) return false;
    if (replyable.length > 0 && checkedIds.length === 0) return false;
    if (replyChannel === 'phone') {
      return replyText.trim().length > 0;
    }
    if (replyChannel === 'wechat') {
      return replyText.trim().length > 0 || replyFiles.length > 0;
    }
    return replyFiles.length > 0;
  }, [
    replyMutation.isPending,
    replyable.length,
    checkedIds.length,
    replyChannel,
    replyText,
    replyFiles,
  ]);

  const endMutation = useMutation({
    retry: false,
    mutationFn: async (issue: ClarificationDto) => {
      if (!endReason.trim()) throw new Error('请填写手动结束理由');
      return submit({
        action: 'end',
        invitationId: invitation.id,
        expectedLockVersion: invitation.lockVersion,
        requestId: record.id,
        summary: endReason.trim(),
        issues: [{ id: issue.id, lockVersion: issue.lockVersion }],
      });
    },
    onSuccess: () => {
      setEndingId(null);
      setEndReason('');
      invalidateAll();
      toast.success('已手动结束该项');
    },
    onError: (err) => toast.error(extractApiErrorMessage(err, '手动结束失败')),
  });

  const undoMutation = useMutation({
    retry: false,
    mutationFn: async (args: {
      targetCorrId: string;
      isLetter: boolean;
      issues: Array<{ id: string; lockVersion: number }>;
    }) =>
      submit({
        action: 'undo',
        invitationId: invitation.id,
        expectedLockVersion: invitation.lockVersion,
        requestId: args.targetCorrId,
        summary: args.isLetter ? '误登记澄清撤销' : '误收件撤销',
        issues: args.issues,
      }),
    onSuccess: (_res, vars) => {
      setConfirmUndoLetter(false);
      setConfirmUndoReplyId(null);
      invalidateAll();
      toast.success(vars.isLetter ? '已撤销误登记，待办退回待发出' : '已撤销误收件，关联项恢复等回复');
      if (vars.isLetter) onAfterUndoLetter?.();
    },
    onError: (err) => toast.error(extractApiErrorMessage(err, '撤销失败')),
  });

  const fixMutation = useMutation({
    retry: false,
    mutationFn: async () => {
      if (!fixReason.trim()) throw new Error('请填写更正理由');
      if (fixFiles.length === 0) throw new Error('请选择更正后的附件');
      const documentIds = await uploadFiles(fixFiles);
      return submit({
        action: 'supplement',
        invitationId: invitation.id,
        expectedLockVersion: invitation.lockVersion,
        requestId: record.id,
        channel: 'letter',
        summary: `更正附件：${fixReason.trim()}`,
        documentIds,
        issues: linkedIssues.map((c) => ({ id: c.id, lockVersion: c.lockVersion })),
      });
    },
    onSuccess: () => {
      setFixOpen(false);
      setFixReason('');
      setFixFiles([]);
      invalidateAll();
      toast.success('已更新附件并保留原件与理由');
    },
    onError: (err) => toast.error(extractApiErrorMessage(err, '更正附件失败')),
  });

  const allDone =
    linkedIssues.length > 0 &&
    unfinishedIssues.length === 0 &&
    pendingVerifyIssues.length === 0;
  return (
    <article className="overflow-hidden rounded-xl border border-zinc-200 bg-white text-xs">
      {/* 上半：原澄清函内容 */}
      <div className="space-y-2.5 bg-slate-50/40 px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <strong className="font-semibold text-slate-900">{eventTitle(record)}</strong>
            <span className="tabular-nums text-slate-500">{exchangeTime(record, true)}</span>
            {linkedIssues.length > 0 && (
              <span
                className={`rounded border px-1.5 py-0.5 font-medium ${
                  allDone
                    ? 'border-m-positive-border bg-m-positive-bg text-m-positive'
                    : 'border-m-pending-border bg-m-pending-bg text-m-pending'
                }`}
              >
                {allDone
                  ? `已办结 ${finishedIssues.length}/${linkedIssues.length}`
                  : [
                      pendingVerifyIssues.length > 0 ? `待复核 ${pendingVerifyIssues.length} 项` : '',
                      unfinishedIssues.length > 0 ? `等回复 ${unfinishedIssues.length} 项` : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
              </span>
            )}
          </div>

          {canAct && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {canUndoLetter && (
                <button
                  type="button"
                  className="rounded border border-m-danger-border bg-m-danger-bg px-2 py-1 font-medium text-m-danger hover:bg-m-danger-bg"
                  onClick={() => setConfirmUndoLetter((v) => !v)}
                >
                  撤销本次澄清
                </button>
              )}
              <button
                type="button"
                className="text-zinc-500 hover:text-zinc-950 hover:underline"
                onClick={() => onOpenSupplement(record)}
              >
                补凭证
              </button>
              <button
                type="button"
                className="text-zinc-500 hover:text-zinc-950 hover:underline"
                onClick={() => setFixOpen((v) => !v)}
              >
                更正附件
              </button>
            </div>
          )}
        </div>

        {confirmUndoLetter && canUndoLetter && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-m-danger-border bg-m-danger-bg px-3 py-2 text-xs text-m-danger">
            <span>
              回函前可整轮撤销：本次澄清记录将作废，所锁定的{' '}
              <strong>{linkedIssues.length} 项偏差</strong> 立即全部解锁退回「待处理」，可自由修改或取消。
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 bg-white text-xs"
                onClick={() => setConfirmUndoLetter(false)}
              >
                取消
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-7 bg-m-danger text-xs text-white hover:bg-m-danger"
                disabled={undoMutation.isPending}
                onClick={() =>
                  undoMutation.mutate({
                    targetCorrId: record.id,
                    isLetter: true,
                    issues: linkedIssues.map((c) => ({ id: c.id, lockVersion: c.lockVersion })),
                  })
                }
              >
                {undoMutation.isPending ? '撤回中…' : '确认撤回'}
              </Button>
            </div>
          </div>
        )}

        {fixOpen && canAct && (
          <div className="space-y-2 rounded-lg border border-zinc-200 bg-zinc-50 p-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                className="h-8 flex-1 bg-white text-xs"
                placeholder="填写更正附件理由（旧件将折叠保留，不产生新版本）"
                value={fixReason}
                onChange={(e) => setFixReason(e.target.value)}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 bg-white text-xs"
                onClick={() => fixFileInputRef.current?.click()}
              >
                <Upload className="mr-1 h-3 w-3" />
                选新件
              </Button>
              <input
                ref={fixFileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  if (e.target.files?.length) {
                    setFixFiles(Array.from(e.target.files));
                    e.target.value = '';
                  }
                }}
              />
            </div>
            {fixFiles.length > 0 && (
              <div className="flex flex-wrap gap-1.5 text-zinc-700">
                {fixFiles.map((f, i) => (
                  <span key={`${f.name}-${i}`} className="rounded border border-zinc-200 bg-white px-2 py-0.5">
                    {f.name}
                  </span>
                ))}
              </div>
            )}
            <div className="flex justify-end gap-1.5">
              <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setFixOpen(false)}>
                取消
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-7 bg-zinc-900 text-xs text-white"
                disabled={!fixReason.trim() || fixFiles.length === 0 || fixMutation.isPending}
                onClick={() => fixMutation.mutate()}
              >
                {fixMutation.isPending ? '上传中…' : '确认更正'}
              </Button>
            </div>
          </div>
        )}

        <p className="whitespace-pre-wrap break-words leading-relaxed text-zinc-800">
          {record.summary}
        </p>
        {record.detailNote && (
          <p className="whitespace-pre-wrap break-words text-zinc-600">{record.detailNote}</p>
        )}

        {linkedIssues.length > 0 && (
          <div className="space-y-1.5">
            <h3 className="font-semibold text-slate-800">本次外发澄清事项（{linkedIssues.length} 项）</h3>
            <ol className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 bg-white">
              {linkedIssues.map((issue, index) => (
                <li key={issue.id} className="flex items-start gap-2 px-3.5 py-2">
                  <span className="tabular-nums text-slate-400">{index + 1}.</span>
                  <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{issue.question || issue.title}</span>
                  <span className="shrink-0 rounded-full bg-slate-100 px-2 text-slate-600">
                    {isClosedStatus(issue.status) ? '已办结' : issue.status === 'replied_pending_verify' ? '待核' : '待回'}
                  </span>
                </li>
              ))}
            </ol>
          </div>
        )}
        {record.documentIds.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {record.documentIds.map((id) => {
              const doc = docs.find((d) => d.id === id);
              return doc ? (
                <button
                  key={id}
                  type="button"
                  onClick={() => onPreviewDoc(id)}
                  className="inline-flex max-w-full items-center gap-1.5 rounded border border-zinc-200 bg-zinc-50 px-2 py-1 text-left text-zinc-800 hover:bg-zinc-100"
                >
                  <Paperclip className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                  <span className="truncate">{doc.fileName}</span>
                </button>
              ) : (
                <span key={id} className="text-zinc-500">附件暂不可用</span>
              );
            })}
          </div>
        )}

        {supplements.length > 0 && (
          <div className="space-y-1.5 rounded-lg border border-zinc-200 bg-zinc-50/70 px-2.5 py-2">
            <button
              type="button"
              className="flex items-center gap-1 text-xs font-medium text-zinc-700 hover:text-zinc-950"
              onClick={() => setShowHistoryFiles((v) => !v)}
            >
              {showHistoryFiles ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
              <span>补证与附件更正记录（{supplements.length} 条）</span>
            </button>
            {showHistoryFiles && (
              <div className="space-y-1.5 pl-4">
                {supplements.map((s) => (
                  <div key={s.id} className="space-y-1 border-t border-zinc-200/80 pt-1.5 first:border-t-0 first:pt-0">
                    <div className="flex items-center gap-2 text-zinc-500">
                      <span className="font-medium text-zinc-700">{eventTitle(s)}</span>
                      <span>{(s.occurredAt ?? s.createdAt).slice(0, 10)}</span>
                    </div>
                    <p className="whitespace-pre-wrap text-zinc-700">{s.summary}</p>
                    {s.documentIds.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {s.documentIds.map((id) => {
                          const doc = docs.find((d) => d.id === id);
                          return doc ? (
                            <button
                              key={id}
                              type="button"
                              onClick={() => onPreviewDoc(id)}
                              className="inline-flex items-center gap-1 text-zinc-700 hover:underline"
                            >
                              <Paperclip className="h-3 w-3" />
                              <span>{doc.fileName}</span>
                            </button>
                          ) : null;
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 下半：原函下方灰色直收区 */}
      <div className="border-t border-zinc-200 bg-slate-50/80" onPaste={handleReplyPaste}>
        {!expanded ? (
          <button
            type="button"
            className="flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs text-zinc-700 hover:bg-zinc-200/60"
            onClick={() => setExpanded(true)}
          >
            <span className="inline-flex items-center gap-1.5 font-medium">
              <ChevronRight className="h-3.5 w-3.5 text-zinc-500" />
              {locked
                ? `已锁定 · ${finishedIssues.length}/${linkedIssues.length} 项办结`
                : allDone
                  ? `已办结 ${finishedIssues.length}/${linkedIssues.length} 项 · ${replies.length} 次收件`
                  : `收件与办结（未完 ${replyable.length} 项）`}
            </span>
            <span className="text-zinc-500">展开</span>
          </button>
        ) : (
          <div className="space-y-3 p-3.5">
            <div className="flex items-center justify-between">
              <span className="font-medium text-zinc-900">
                {pendingVerifyIssues.length > 0
                  ? `待复核 ${pendingVerifyIssues.length} 项${unfinishedIssues.length > 0 ? ` · 等回复 ${unfinishedIssues.length} 项` : ''}`
                  : unfinishedIssues.length > 0
                    ? '收到厂家答复 · 可当场确认满足或先待复核'
                    : '收件与办结记录'}
              </span>
              {(allDone || locked) && (
                <button
                  type="button"
                  className="inline-flex items-center gap-1 text-zinc-500 hover:text-zinc-900"
                  onClick={() => setExpanded(false)}
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                  收起
                </button>
              )}
            </div>

            {pendingVerifyIssues.length > 0 && (
              <div className="space-y-1.5">
                <div className="font-medium text-m-pending">
                  已收回复 · 待复核（{pendingVerifyIssues.length}）
                </div>
                {pendingVerifyIssues.map((issue) => {
                  const isVerifying = verifyingId === issue.id;
                  const isEnding = endingId === issue.id;
                  const curDecision =
                    VERIFY_DECISIONS.find((d) => d.value === verifyDecision) ?? VERIFY_DECISIONS[0];
                  return (
                    <div
                      key={issue.id}
                      className="space-y-1.5 rounded-lg border border-m-pending-border bg-white px-2.5 py-2"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="whitespace-pre-wrap break-words text-zinc-900">
                            {issue.title || issue.question}
                          </div>
                          {issue.supplierReplySummary && (
                            <div className="text-zinc-500">
                              厂家回复：{issue.supplierReplySummary}
                            </div>
                          )}
                        </div>
                        {canAct && (
                          <div className="flex shrink-0 items-center gap-2">
                            <button
                              type="button"
                              className="rounded border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-xs font-medium text-zinc-900 hover:bg-zinc-100"
                              onClick={() => {
                                setEndingId(null);
                                if (isVerifying) {
                                  setVerifyingId(null);
                                } else {
                                  setVerifyingId(issue.id);
                                  setVerifyDecision('satisfied');
                                  setVerifySummary('');
                                }
                              }}
                            >
                              {isVerifying ? '收起' : '留结论'}
                            </button>
                            <button
                              type="button"
                              className="text-xs text-zinc-500 hover:text-zinc-900 hover:underline"
                              onClick={() => {
                                setVerifyingId(null);
                                setEndingId(isEnding ? null : issue.id);
                                setEndReason('');
                              }}
                            >
                              {isEnding ? '取消' : '手动结束'}
                            </button>
                          </div>
                        )}
                      </div>

                      {isVerifying && canAct && (
                        <div className="space-y-2 border-t border-zinc-100 pt-2">
                          <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="选择处理结论">
                            {VERIFY_DECISIONS.map((opt) => (
                              <button
                                key={opt.value}
                                type="button"
                                role="radio"
                                aria-checked={verifyDecision === opt.value}
                                onClick={() => setVerifyDecision(opt.value)}
                                className={`rounded border px-2 py-1 text-xs font-medium ${
                                  verifyDecision === opt.value
                                    ? 'border-zinc-900 bg-zinc-900 text-white'
                                    : 'border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50'
                                }`}
                              >
                                {opt.shortLabel}
                              </button>
                            ))}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Input
                              className="h-8 flex-1 bg-white text-xs"
                              placeholder={curDecision.placeholder}
                              value={verifySummary}
                              onChange={(e) => setVerifySummary(e.target.value)}
                            />
                            <Button
                              type="button"
                              size="sm"
                              className="h-8 bg-zinc-900 px-3 text-xs text-white"
                              disabled={!verifySummary.trim() || verifyMutation.isPending}
                              onClick={() => verifyMutation.mutate(issue)}
                            >
                              {verifyMutation.isPending ? '保存…' : '保存结论'}
                            </Button>
                          </div>
                        </div>
                      )}

                      {isEnding && canAct && (
                        <div className="flex flex-wrap items-center gap-1.5 border-t border-zinc-100 pt-1.5">
                          <Input
                            className="h-7 flex-1 bg-white text-xs"
                            placeholder="填写手动结束理由"
                            value={endReason}
                            onChange={(e) => setEndReason(e.target.value)}
                          />
                          <Button
                            type="button"
                            size="sm"
                            className="h-7 bg-zinc-900 px-2.5 text-xs text-white"
                            disabled={!endReason.trim() || endMutation.isPending}
                            onClick={() => endMutation.mutate(issue)}
                          >
                            {endMutation.isPending ? '保存…' : '确认结束'}
                          </Button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {canAct && (replyable.length > 0 || linkedIssues.length === 0) && (
              <div className="space-y-2.5">
                {pendingVerifyIssues.length>0 && <p className="text-xs text-slate-600">追加回复时请勾选对应的待核实事项。</p>}
                {replyable.length > 0 && (
                  <div className="space-y-1.5">
                    {replyable.map((issue) => {
                      const checked = checkedIds.includes(issue.id);
                      const isVerifying = verifyingId === issue.id;
                      const isEnding = endingId === issue.id;
                      const curDecision =
                        VERIFY_DECISIONS.find((d) => d.value === verifyDecision) ??
                        VERIFY_DECISIONS[0];
                      return (
                        <div
                          key={issue.id}
                          className="space-y-1.5 rounded-lg border border-zinc-200 bg-white px-2.5 py-2"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <label className="flex flex-1 cursor-pointer items-start gap-2 text-zinc-900">
                              <input
                                type="checkbox"
                                className="mt-0.5 shrink-0"
                                checked={checked}
                                onChange={(e) =>
                                  setCheckedIds((prev) =>
                                    e.target.checked
                                      ? [...prev, issue.id]
                                      : prev.filter((id) => id !== issue.id),
                                  )
                                }
                              />
                              <span className="whitespace-pre-wrap break-words leading-snug">
                                {issue.title || issue.question}
                              </span>
                            </label>
                            <div className="flex shrink-0 items-center gap-2">
                              <button
                                type="button"
                                className="text-xs text-zinc-600 hover:text-zinc-950 hover:underline"
                                onClick={() => {
                                  setEndingId(null);
                                  if (isVerifying) {
                                    setVerifyingId(null);
                                  } else {
                                    setVerifyingId(issue.id);
                                    setVerifyDecision('satisfied');
                                    setVerifySummary('');
                                  }
                                }}
                              >
                                {isVerifying ? '收起' : '留结论'}
                              </button>
                              <button
                                type="button"
                                className="text-xs text-zinc-500 hover:text-zinc-900 hover:underline"
                                onClick={() => {
                                  setVerifyingId(null);
                                  setEndingId(isEnding ? null : issue.id);
                                  setEndReason('');
                                }}
                              >
                                {isEnding ? '取消' : '手动结束'}
                              </button>
                            </div>
                          </div>

                          {isVerifying && (
                            <div className="space-y-2 border-t border-zinc-100 pt-2">
                              <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="选择处理结论">
                                {VERIFY_DECISIONS.map((opt) => (
                                  <button
                                    key={opt.value}
                                    type="button"
                                    role="radio"
                                    aria-checked={verifyDecision === opt.value}
                                    onClick={() => setVerifyDecision(opt.value)}
                                    className={`rounded border px-2 py-1 text-xs font-medium ${
                                      verifyDecision === opt.value
                                        ? 'border-zinc-900 bg-zinc-900 text-white'
                                        : 'border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50'
                                    }`}
                                  >
                                    {opt.shortLabel}
                                  </button>
                                ))}
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Input
                                  className="h-8 flex-1 bg-white text-xs"
                                  placeholder={curDecision.placeholder}
                                  value={verifySummary}
                                  onChange={(e) => setVerifySummary(e.target.value)}
                                />
                                <Button
                                  type="button"
                                  size="sm"
                                  className="h-8 bg-zinc-900 px-3 text-xs text-white"
                                  disabled={!verifySummary.trim() || verifyMutation.isPending}
                                  onClick={() => verifyMutation.mutate(issue)}
                                >
                                  {verifyMutation.isPending ? '保存…' : '保存结论'}
                                </Button>
                              </div>
                            </div>
                          )}

                          {isEnding && (
                            <div className="flex flex-wrap items-center gap-1.5 border-t border-zinc-100 pt-1.5">
                              <Input
                                className="h-7 flex-1 bg-white text-xs"
                                placeholder="填写手动结束理由（如：改由设计院处理 / 无需再问）"
                                value={endReason}
                                onChange={(e) => setEndReason(e.target.value)}
                              />
                              <Button
                                type="button"
                                size="sm"
                                className="h-7 bg-zinc-900 px-2.5 text-xs text-white"
                                disabled={!endReason.trim() || endMutation.isPending}
                                onClick={() => endMutation.mutate(issue)}
                              >
                                {endMutation.isPending ? '保存…' : '确认结束'}
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* 紧凑回复方式 + 凭证输入（显式传 channel，严禁虚构默认内容） */}
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setReplyDragging(true);
                  }}
                  onDragLeave={() => setReplyDragging(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setReplyDragging(false);
                    if (e.dataTransfer.files?.length) appendReplyFiles(e.dataTransfer.files);
                  }}
                  className={`space-y-2 rounded-lg border bg-white p-2.5 transition-colors ${
                    replyDragging ? 'border-zinc-500 bg-zinc-50' : 'border-zinc-200'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="inline-flex rounded-md bg-zinc-100 p-0.5 text-xs">
                      {(
                        [
                          ['letter', '书面回函', FileText],
                          ['wechat', '微信回复', ImageIcon],
                          ['phone', '电话回复', Phone],
                        ] as const
                      ).map(([ch, label, Icon]) => (
                        <button
                          key={ch}
                          type="button"
                          aria-pressed={replyChannel === ch}
                          onClick={() => {
                            setReplyChannel(ch);
                          }}
                          className={`inline-flex items-center gap-1 rounded px-2 py-1 font-medium transition-colors ${
                            replyChannel === ch
                              ? 'bg-white text-zinc-950 shadow-2xs'
                              : 'text-zinc-600 hover:text-zinc-900'
                          }`}
                        >
                          <Icon className="h-3 w-3" />
                          <span>{label}</span>
                        </button>
                      ))}
                    </div>
                    {replyable.length > 1 && (
                      <span className="text-zinc-500">仅勾选本次实际答复的事项</span>
                    )}
                  </div>

                  <Textarea
                    rows={2}
                    className="border-0 bg-transparent p-0 text-xs shadow-none focus-visible:ring-0"
                    placeholder={
                      replyChannel === 'phone'
                        ? '记录厂家电话答复的实际要点（附件选填）…'
                        : replyChannel === 'wechat'
                          ? '记录微信答复要点（附件选填，可直接 Ctrl+V 粘截图或上传文件）…'
                          : '可填答复摘要；必传厂家正式回件（拖入或点下方选择）…'
                    }
                    value={replyText}
                    onChange={(e) => setReplyText(e.target.value)}
                  />

                  {replyFiles.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 border-t border-zinc-100 pt-1.5">
                      {replyFiles.map((f, idx) => (
                        <span
                          key={`${f.name}-${idx}`}
                          className="inline-flex items-center gap-1 rounded border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-zinc-800"
                        >
                          <Paperclip className="h-3 w-3 text-zinc-500" />
                          <span className="max-w-44 truncate">{f.name}</span>
                          <button
                            type="button"
                            aria-label="移除回复附件"
                            onClick={() =>
                              setReplyFiles((prev) => prev.filter((_, i) => i !== idx))
                            }
                          >
                            <X className="h-3 w-3 text-zinc-500 hover:text-zinc-900" />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-100 pt-2">
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-7 bg-white px-2 text-xs"
                        onClick={() => replyFileInputRef.current?.click()}
                      >
                        <Upload className="mr-1 h-3 w-3" />
                        {replyChannel === 'letter' ? '选择回件（必填）' : '上传附件（选填）'}
                      </Button>
                      <input
                        ref={replyFileInputRef}
                        type="file"
                        multiple
                        accept=".pdf,.doc,.docx,.xls,.xlsx,.png,.jpg,.jpeg,.webp,.heic,.gif,image/*"
                        className="hidden"
                        onChange={(e) => {
                          if (e.target.files?.length) {
                            appendReplyFiles(e.target.files);
                            e.target.value = '';
                          }
                        }}
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {replyable.length > 0 && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-8 bg-white px-2.5 text-xs"
                          disabled={!canSubmitReply}
                          onClick={() => replyMutation.mutate('pending')}
                        >
                          先收件，待复核（{checkedIds.length} 项）
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        className="h-8 bg-zinc-900 px-3 text-xs text-white hover:bg-zinc-800"
                        disabled={!canSubmitReply}
                        onClick={() => replyMutation.mutate('satisfied')}
                      >
                        {replyMutation.isPending && (
                          <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                        )}
                        {replyable.length > 0
                          ? `收件并确认满足 ${checkedIds.length} 项`
                          : '登记厂家回复'}
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* 已收回复记录 */}
            {replies.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-zinc-500">已收回复（{replies.length}）</div>
                {replies.map((rep) => {
                  const canUndoReply = canAct && !referencedByProposal.replyIds.has(rep.id);
                  const repIssues = linkedIssues.filter((c) =>
                    c.refs.some(
                      (r) =>
                        r.correspondenceId === rep.id && r.refRole === 'inbound_correspondence',
                    ),
                  );
                  return (
                    <div
                      key={rep.id}
                      className="space-y-1.5 rounded-lg border border-zinc-200 bg-white px-3 py-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-zinc-900">厂家回复</span>
                          <span className="text-zinc-500">
                            {(rep.occurredAt ?? rep.createdAt).slice(0, 10)}
                          </span>
                        </div>
                        {canUndoReply && (
                          <button
                            type="button"
                            className="text-zinc-500 hover:text-m-danger hover:underline"
                            onClick={() =>
                              setConfirmUndoReplyId(confirmUndoReplyId === rep.id ? null : rep.id)
                            }
                          >
                            撤销误收
                          </button>
                        )}
                      </div>
                      <p className="whitespace-pre-wrap text-zinc-700">{rep.summary}</p>
                      {rep.documentIds.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {rep.documentIds.map((id) => {
                            const doc = docs.find((d) => d.id === id);
                            return doc ? (
                              <button
                                key={id}
                                type="button"
                                onClick={() => onPreviewDoc(id)}
                                className="inline-flex items-center gap-1 rounded border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-zinc-700 hover:bg-zinc-100"
                              >
                                <Paperclip className="h-3 w-3 text-zinc-500" />
                                <span>{doc.fileName}</span>
                              </button>
                            ) : null;
                          })}
                        </div>
                      )}
                      {confirmUndoReplyId === rep.id && canUndoReply && (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-m-danger-border bg-m-danger-bg px-2.5 py-1.5 text-m-danger">
                          <span>无痕撤销本次误收件，关联问题恢复为「等回复」？</span>
                          <div className="flex items-center gap-1.5">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-6 bg-white px-2 text-xs"
                              onClick={() => setConfirmUndoReplyId(null)}
                            >
                              取消
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              className="h-6 bg-m-danger px-2 text-xs text-white"
                              disabled={undoMutation.isPending}
                              onClick={() =>
                                undoMutation.mutate({
                                  targetCorrId: rep.id,
                                  isLetter: false,
                                  issues: repIssues.map((c) => ({
                                    id: c.id,
                                    lockVersion: c.lockVersion,
                                  })),
                                })
                              }
                            >
                              确认撤销
                            </Button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* 已办结问题列表 */}
            {finishedIssues.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-zinc-500">已办结（{finishedIssues.length}）</div>
                {finishedIssues.map((issue) => (
                  <div
                    key={issue.id}
                    className="space-y-0.5 rounded-lg border border-zinc-200/80 bg-white/80 px-2.5 py-2"
                  >
                    <div className="flex items-center gap-1.5 text-zinc-800">
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-m-positive" />
                      <span className="whitespace-pre-wrap break-words">{issue.title || issue.question}</span>
                    </div>
                    {issue.resolutionNote && (
                      <div className="pl-5 text-zinc-500">说明：{issue.resolutionNote}</div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </article>
  );
};
