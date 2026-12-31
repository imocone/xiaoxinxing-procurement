import { OneLine } from '../../components/OneLine';
import { Input } from '../../components/ui/input';
import { matchesName } from '@client/src/utils/name-search';
import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  deriveInquiryState,
  isInvitationStatus,
  type Follow,
  type Notice,
} from '@shared/api.interface';
import { toast } from 'sonner';
import { Button } from '@client/src/components/ui/button';
import { extractApiErrorMessage, generateIdempotencyKey } from '@client/src/utils/format';
import {
  follow,
  notice,
  recordCorrespondence,
} from '@client/src/api/sourcing';

export const workQuery = (id?: string) => ({
  queryKey: ['follow', id],
  queryFn: () => follow(id),
  staleTime: 0,
});

const live = (r: Follow) =>
  !r.eliminated && !r.newer && !['declined', 'closed'].includes(r.status);

function step(r: Follow): string {
  const hasHeldVersion = (r.versions ?? []).some((v) => Boolean(v.integrityHold));
  const currentScopeVersions = (r.versions ?? []).filter((v) => !v.integrityHold);
  const missingDocs = currentScopeVersions.some((v) => !v.files) ? ['报价/技术原件'] : [];
  const openList = r.open ?? [];
  const internalOpen = openList.filter((q) => q.scope !== 'supplier').length;
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const isOverdue = Boolean(
    !r.eliminated &&
      !r.locked &&
      !r.newer &&
      r.status !== 'closed' &&
      r.status !== 'declined' &&
      currentScopeVersions.length === 0 &&
      r.due &&
      /^\d{4}-\d{2}-\d{2}/.test(r.due) &&
      r.due.slice(0, 10) < today,
  );
  return deriveInquiryState({
    isEliminated: Boolean(r.eliminated),
    isLocked: Boolean(r.locked),
    listChanges: r.listChanges,
    isSupersededRound: Boolean(r.newer),
    status: isInvitationStatus(r.status) ? r.status : 'draft',
    hasIssuedScope: Boolean(r.scopeId),
    pendingScopeDraftCount: r.drafts?.length ?? 0,
    hasQuoteDraft: Boolean(r.quoteDraft),
    hasStructuredQuoteForCurrentScope: currentScopeVersions.length > 0,
    hasAnyHistoricalQuote: (r.versions?.length ?? 0) > 0,
    hasInboundAttachments: Boolean(r.hasInboundAttachments),
    isOverdue,
    originalStatus: hasHeldVersion ? 'held' : undefined,
    dueDate: r.due ?? null,
    missingDocs,
    openClarificationCount: openList.length,
    openBlockingCount: openList.filter((q) => Boolean(q.blocking)).length,
    openInternalClarificationCount: internalOpen,
    hasRepliedPendingVerify: openList.some((q) => q.status === 'replied_pending_verify'),
    hasUnissuedSupplierClarification: openList.some(
      (q) => q.scope === 'supplier' && q.status === 'open',
    ),
  }).stageLabel;
}

export type FollowView = { search: string; mode: string; checked: string[] };

export function FollowList({
  initialView,
  projectId,
  track,
  canWrite: writable = true,
  canViewPrice = true,
  select,
  adjust,
  compare,
  onClarify,
}: {
  compare?: (ids: string[]) => void;
  projectId?: string;
  track?: string;
  canWrite?: boolean;
  canViewPrice?: boolean;
  initialView?: FollowView;
  select?: (r: Follow, view: FollowView) => void;
  adjust?: (ids: string[]) => void;
  onClarify?: (r: Follow, issueIds: string[]) => void;
}) {
  const canWrite = writable && canViewPrice;
  const query = useQuery(workQuery(projectId));
  const [checked, check] = useState<string[]>(initialView?.checked ?? []);
  const [pickedIssues, setPickedIssues] = useState<Record<string, string[]>>({});
  const [isRequest, setIsRequest] = useState(false);
  const [contactChannel, setContactChannel] = useState<'wechat' | 'phone'>('wechat');
  const [contactInvId, setContactInvId] = useState('');
  const [message, setMessage] = useState('');
  const cache = useQueryClient();

  const record = useMutation({
    mutationFn: async () => {
      const wasRequest = isRequest;
      await recordCorrespondence(projectId!, contactInvId, {
        direction: wasRequest ? 'outbound' : 'internal_note',
        idempotencyKey: generateIdempotencyKey('followup'),
        eventType: 'follow_up',
        channel: contactChannel,
        summary: message.trim(),
      });
      return wasRequest;
    },
    retry: false,
    onSuccess: (wasRequest) => {
      setMessage('');
      setContactInvId('');
      setIsRequest(false);
      toast.success(wasRequest ? '已登记明确新要求（可作为厂家重报依据）' : '已登记跟进沟通记录');
      for (const k of ['follow', 'invitation-workspace', 'workbench-tree'])
        void cache.invalidateQueries({ queryKey: [k] });
    },
    onError: (e) => toast.error(extractApiErrorMessage(e, '未能登记联系记录')),
  });

  const [search, setSearch] = useState(initialView?.search ?? '');
  const [mode, setMode] = useState(initialView?.mode ?? (projectId ? '全部' : '待办'));
  const [target, setTarget] = useState<Notice>();
  const [note, setNote] = useState('');

  const send = useMutation({
    retry: false,
    mutationFn: (data: Notice) => notice(projectId!, data),
    onSuccess: () => {
      setTarget(undefined);
      setNote('');
      toast.success('已登记');
      for (const key of [
        'follow',
        'workbench-tree',
        'invitation-workspace',
        'overview',
        'clarifications-all',
        'comparison-eval-union',
      ])
        void cache.invalidateQueries({ queryKey: [key] });
    },
    onError: (err) => toast.error(extractApiErrorMessage(err, '无法登记')),
  });

  const list = (query.data ?? []).filter(
    (r) =>
      (!track ||
        r.drafts.some((d) => d.payload?.upsertItems?.some((u) => u.projectItemId === track)) ||
        r.ever.includes(track) ||
        r.versions.some((v) => v.items.includes(track))) &&
      (matchesName(search, r.project, r.title, r.supplier) ||
        r.open.some((q) => q.question.toLowerCase().includes(search.toLowerCase()))) &&
      (mode === '全部' ||
        (mode === '待办' ? /^(待|等|清单有改|已让重报)/.test(step(r))
          : step(r).startsWith(mode) || step(r) === (mode === '待' ? '清单有改' : '已让重报'))),
  );

  const prepare = (r: Follow, action: Notice['action'], targetId?: string, targetLock?: number) => {
    setTarget({
      action,
      targetId,
      targetLock,
      invitationId: r.invitationId,
      expectedLockVersion: r.lockVersion,
      idempotencyKey: generateIdempotencyKey('notice'),
    });
    setNote(
      action === 'issueQuestion'
        ? (r.open.find((q) => q.id === targetId)?.question ?? '')
        : action === 'discard'
          ? ''
          : r.supplier +
            ' · ' +
            r.title +
            ' 第' +
            r.round +
            '轮 · ' +
            (action === 'clarification'
              ? '撤回澄清 ' + r.open.find((x) => x.id === targetId)?.question
              : '撤回本轮询价'),
    );
  };

  if (query.isLoading) return <p>正在读取跟进记录…</p>;
  if (query.isError) return <p>{extractApiErrorMessage(query.error, '读取失败')}</p>;

  return (
    <div className="space-y-2 text-sm">
      <header className="flex flex-wrap items-center gap-2">
        <strong>{track ? '设备相关询价' : projectId ? '询价跟进' : '跨项目待办'}</strong>
        <div className="proc-segments">
          {['全部', '待办', '待', '等'].map((m) => (
            <button key={m} onClick={() => setMode(m)} aria-pressed={m === mode}>
              {m === '待' ? '待我办' : m === '等' ? '等对方' : m}
            </button>
          ))}
        </div>
        <Input
          aria-label="搜索跟进记录"
          className="max-w-60 text-xs"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="项目、厂家、询价或问题"
        />
        <span>
          {list.length || projectId || search || mode !== '待办'
            ? list.length + ' 条'
            : '暂无待办'}
        </span>
        {compare && checked.length > 0 && (
          <button
            className="rounded bg-zinc-900 p-2 text-white"
            onClick={() => compare(checked)}
          >
            {canViewPrice ? '比价' : '对比'} · {checked.length} 家
          </button>
        )}
      </header>
      {projectId && !list.length && <p className="py-4 text-zinc-500">当前范围没有跟进记录。</p>}
      {list.map((r) => {
        const label = step(r);
        const overdue =
          r.due &&
          /^(待重报|等报价)/.test(label) &&
          r.due < new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
        return (
          <div key={r.invitationId} className="border-b py-2">
            <div className="flex flex-wrap items-center gap-3">
              {compare && r.versions.some((v) => v.items.length > 0) && live(r) && (
                <input
                  type="checkbox"
                  aria-label={'对比 ' + r.supplier + ' ' + r.title}
                  checked={checked.includes(r.supplierId)}
                  onChange={(e) =>
                    check(
                      e.target.checked
                        ? [...checked, r.supplierId]
                        : checked.filter((id) => id !== r.supplierId),
                    )
                  }
                />
              )}
              <div className="grow">
                {!projectId && <span className="mr-2">{r.project}</span>}
                <b>{r.supplier}</b>　{r.title} · 第 {r.round} 轮
              </div>
              {r.recent && (
                <div className="min-w-0 max-w-64 text-xs text-zinc-600">
                  <OneLine
                    text={[r.recent.date?.slice(0, 10), r.recent.text].filter(Boolean).join(' ')}
                  />
                </div>
              )}
              <span className={overdue ? 'text-m-danger' : 'text-zinc-600'}>
                {label} {overdue ? '已逾期' : ''}
              </span>
              {select ? (
                <button
                  className="p-1 text-zinc-700 hover:underline"
                  onClick={() => select(r, { search, mode, checked })}
                >
                  {canWrite && r.drafts.length ? '去核对草稿' : '打开工作台'}
                </button>
              ) : (
                <Link
                  className="text-zinc-600 hover:text-zinc-950 hover:underline"
                  to={
                    '/projects/' +
                    r.projectId +
                    '/workbench?invitationId=' +
                    r.invitationId +
                    (r.open.length ? '&desk=tasks' : '')
                  }
                >
                  {canWrite ? '去办理' : '查看'}
                </Link>
              )}
              {adjust && live(r) && !select && (
                <button
                  className="p-1 text-zinc-600 hover:text-zinc-950 hover:underline"
                  onClick={() => adjust([r.invitationId])}
                >
                  {canWrite ? '去工作台办理' : '打开工作台'}
                </button>
              )}
              {canWrite && projectId && live(r) && (
                <details>
                  <summary className="cursor-pointer">更多</summary>
                  <div className="space-x-2 py-1">
                    <button
                      onClick={() => {
                        setContactInvId(r.invitationId);
                        setContactChannel('wechat');
                        setIsRequest(false);
                        setMessage('');
                      }}
                    >
                      记跟进/要求
                    </button>
                    {r.scopeId && !r.locked && (
                      <button onClick={() => prepare(r, 'withdraw')}>撤回本轮</button>
                    )}
                  </div>
                </details>
              )}
            </div>
            {contactInvId === r.invitationId && (
              <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-zinc-200 bg-zinc-50 p-2 text-xs">
                <div className="inline-flex rounded border border-zinc-200 bg-white p-0.5">
                  <button
                    type="button"
                    className={`rounded px-2 py-1 ${contactChannel === 'wechat' ? 'bg-zinc-900 text-white' : 'text-zinc-600'}`}
                    onClick={() => setContactChannel('wechat')}
                  >
                    微信
                  </button>
                  <button
                    type="button"
                    className={`rounded px-2 py-1 ${contactChannel === 'phone' ? 'bg-zinc-900 text-white' : 'text-zinc-600'}`}
                    onClick={() => setContactChannel('phone')}
                  >
                    电话
                  </button>
                </div>
                <Input
                  className="min-w-44 flex-1 bg-white text-xs"
                  aria-label="沟通记录"
                  placeholder={isRequest ? '填写我方明确提出的新要求（可作为厂家重报依据）' : '填写催询或普通沟通情况'}
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                />
                <label className="inline-flex items-center gap-1 text-zinc-700">
                  <input
                    type="checkbox"
                    checked={isRequest}
                    onChange={(e) => setIsRequest(e.target.checked)}
                  />
                  我方已提出明确新要求
                </label>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setContactInvId('');
                    setIsRequest(false);
                    setMessage('');
                  }}
                >
                  取消
                </Button>
                <Button
                  size="sm"
                  disabled={!message.trim() || record.isPending}
                  onClick={() => record.mutate()}
                >
                  登记记录
                </Button>
              </div>
            )}
            {r.drafts.map((d) => (
              <p key={d.id} className="py-0.5 text-xs text-m-pending">
                {d.label}{' '}
                {canWrite && projectId && (
                  <button
                    className="ml-2 text-zinc-600 underline hover:text-zinc-950"
                    onClick={() => prepare(r, 'discard', d.id)}
                  >
                    丢弃未发草稿
                  </button>
                )}
              </p>
            ))}
            {!projectId && r.open.length > 0 && (
              <details className="text-xs text-zinc-600">
                <summary className="cursor-pointer py-1.5">查看 {r.open.length} 项待办</summary>
                <ol className="list-decimal space-y-2 py-1 pl-6">
                  {r.open.map((q) => (
                    <li key={q.id}>
                      <span
                        className="task-owner"
                        data-owner={q.scope === 'supplier' ? 'supplier' : 'internal'}
                      >
                        {q.scope !== 'supplier'
                          ? '我方核实'
                          : q.status === 'open'
                            ? '向厂家澄清'
                            : q.status === 'sent'
                              ? '等厂家回复'
                              : '回复待核'}
                      </span>{' '}
                      · {q.title || q.question} {q.due}
                    </li>
                  ))}
                </ol>
              </details>
            )}
            {projectId &&
              r.open.map((q) => {
                const isOpenSupplier =
                  canWrite && projectId && live(r) && q.status === 'open' && q.scope === 'supplier';
                const pickedForInv = pickedIssues[r.invitationId] ?? [];
                const isChecked = pickedForInv.includes(q.id);
                return (
                  <p className="flex flex-wrap items-center gap-1.5 py-1 text-xs" key={q.id}>
                    {isOpenSupplier && onClarify && (
                      <input
                        type="checkbox"
                        aria-label={'选择澄清待办 ' + (q.title || q.question)}
                        checked={isChecked}
                        onChange={(e) =>
                          setPickedIssues((prev) => ({
                            ...prev,
                            [r.invitationId]: e.target.checked
                              ? [...(prev[r.invitationId] ?? []), q.id]
                              : (prev[r.invitationId] ?? []).filter((id) => id !== q.id),
                          }))
                        }
                      />
                    )}
                    <span
                      className="task-owner"
                      data-owner={q.scope === 'supplier' ? 'supplier' : 'internal'}
                    >
                      {q.scope !== 'supplier'
                        ? '我方核实'
                        : q.status === 'sent'
                          ? '等厂家回复'
                          : q.status === 'open'
                            ? '向厂家澄清'
                            : '已回待核'}
                    </span>
                    <span>· {q.title || q.question}</span>
                    {q.due && <span className="text-zinc-500">{q.due}</span>}
                    {isOpenSupplier && !onClarify && (
                      <button
                        className="p-1 text-zinc-600 hover:text-zinc-950 hover:underline"
                        onClick={() => prepare(r, 'issueQuestion', q.id, q.lock)}
                      >
                        登记已发澄清
                      </button>
                    )}
                    {canWrite && !r.locked && projectId && q.status === 'sent' && !onClarify && (
                      <button
                        className="text-zinc-600 hover:text-zinc-950 hover:underline"
                        onClick={() => prepare(r, 'clarification', q.id, q.lock)}
                      >
                        撤回澄清
                      </button>
                    )}
                  </p>
                );
              })}
            {canWrite &&
              projectId &&
              live(r) &&
              onClarify &&
              r.open.some((q) => q.status === 'open' && q.scope === 'supplier') && (
                <div className="py-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 bg-white text-xs"
                    onClick={() => {
                      const allOpenIds = r.open
                        .filter((q) => q.status === 'open' && q.scope === 'supplier')
                        .map((q) => q.id);
                      const picked = (pickedIssues[r.invitationId] ?? []).filter((id) =>
                        allOpenIds.includes(id),
                      );
                      onClarify(r, picked.length > 0 ? picked : allOpenIds);
                    }}
                  >
                    {(pickedIssues[r.invitationId] ?? []).length > 0
                      ? `合发澄清（${(pickedIssues[r.invitationId] ?? []).length} 项）`
                      : '合发澄清'}
                  </Button>
                </div>
              )}
            {target?.invitationId === r.invitationId && (
              <div className="mt-2 flex flex-wrap gap-2">
                {target.action !== 'discard' && (
                  <textarea
                    readOnly={target.action === 'issueQuestion'}
                    className="grow rounded border p-1.5 text-xs"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                  />
                )}
                <Button size="sm" variant="outline" onClick={() => setTarget(undefined)}>
                  取消
                </Button>
                <Button
                  size="sm"
                  disabled={send.isPending}
                  onClick={() => send.mutate({ ...target, note })}
                >
                  {target.action === 'discard'
                    ? '确认丢弃'
                    : target.action === 'issueQuestion'
                      ? '已线下发出，确认登记'
                      : '已通知对方，登记撤回'}
                </Button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
