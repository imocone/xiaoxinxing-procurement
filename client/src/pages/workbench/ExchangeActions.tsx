import React, { useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { RfqInvitationDto, SupplierProposalDto } from '@shared/api.interface';
import { undoSupplierUpdate } from '@client/src/api/sourcing';
import { Button } from '@client/src/components/ui/button';
import { extractApiErrorMessage, generateIdempotencyKey } from '@client/src/utils/format';
import type { LiveQuoteContext } from './useQuoteContext';

export function ExchangeActions({
  projectId,
  invitation,
  context: c,
  onSupplement,
  canUndo,
  onUndo,
  onManual,
  children,
}: {
  projectId: string;
  invitation: RfqInvitationDto;
  context: LiveQuoteContext;
  onSupplement: () => void;
  canUndo: boolean;
  onUndo: () => void;
  onManual: (p: SupplierProposalDto | null) => void;
  children: React.ReactNode;
}) {
  const root = c.primaryCorrespondence;
  const voluntary = c.episodeKind === 'supplier_update';
  const [choice, setChoice] = useState('');
  const [undo, setUndo] = useState<number | null>(null);
  const [reason, setReason] = useState('');
  const keys = useRef(new Map<string, string>());
  const proposal = c.proposal ?? c.options.find((p) => p.id === choice) ?? null;
  const prior = proposal?.versions.find((v) => v.id === proposal.latestVersionId);
  const referenced =
    !!root &&
    c.options.some(
      (p) =>
        p.draftPayload?.primaryCorrespondenceId === root.id ||
        p.draftPayload?.documentLinks?.some((d) => c.receivedDocs.includes(d.documentId)),
    );
  const canEnter =
    (!c.options.length || proposal?.status === 'active') &&
    (!voluntary || (!!prior && root?.basedOnScopeId === invitation.currentScopeCorrespondenceId));
  const cancel = useMutation({
    retry: false,
    mutationFn: () => {
      if (!root || !canUndo || !voluntary || undo === null || !reason.trim() || referenced)
        throw Error('请核对待撤销来件和原因');
      const signature = JSON.stringify([root.id, undo, reason.trim()]);
      const key = keys.current.get(signature) ?? generateIdempotencyKey('undo-update');
      keys.current.set(signature, key);
      return undoSupplierUpdate(projectId, invitation.id, root.id, {
        expectedLockVersion: undo,
        idempotencyKey: key,
        undoReason: reason.trim(),
      });
    },
    onSuccess: onUndo,
    onError: (e) => toast.error(extractApiErrorMessage(e, '撤销失败，请核对是否已被引用')),
  });
  async function copy() {
    if (!root) return;
    const task = {
      projectId,
      invitationId: invitation.id,
      proposalId: proposal?.id,
      expectedLockVersion: proposal?.lockVersion,
      expectedInvitationLockVersion: invitation.lockVersion,
      expectedPreviousVersionId: prior?.id ?? null,
      primaryCorrespondenceId: root.id,
      requestId: voluntary ? null : c.outboundRequest?.id,
      basedOnScopeCorrespondenceId: c.scopeId,
      triggerType: voluntary ? 'supplier_voluntary_revision' : undefined,
      received: c.receivedDocs,
      previousDocuments: prior?.documentLinks.map((d) => ({
        documentId: d.documentId,
        purposes: d.purposes,
      })),
      summary: root.summary,
    };
    try {
      await navigator.clipboard.writeText(
        [
          '请审标录入' +
            (prior ? '新版' : '首报') +
            '。用 inquiry_workspace 复核当前方案、原件、锁和前版。',
          '只沿用直接前版未变原件，核实实质变化并填写 recordChangeNote。不得虚构发函或自动核销澄清。',
          '先用 quote_publish_verified 预演，等我确认后再发布并回读。',
          JSON.stringify(task),
        ].join('\n'),
      );
      toast.success('已复制审标任务');
    } catch {
      toast.error('无法写入剪贴板，请检查浏览器权限');
    }
  }
  return (
    <div className="space-y-3 text-xs">
      {root && (
        <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50/40 px-4 py-3">
          {voluntary && !canEnter && <p>目标方案或询价范围已变化，请核对后再录版。</p>}
          {!!c.receivedDocs.length && (
            <div className="flex flex-wrap items-center gap-2">
              {!c.proposal && c.options.length > 1 && (
                <select
                  className="rounded border p-2"
                  aria-label="录入方案"
                  value={choice}
                  onChange={(e) => setChoice(e.target.value)}
                >
                  <option value="">选择方案</option>
                  {c.options.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.proposalCode} · {p.title}
                    </option>
                  ))}
                </select>
              )}
              <Button size="sm" className="h-7 text-xs" disabled={!canEnter} onClick={copy}>
                复制给 AI 审标
              </Button>
              <Button
                size="sm"
                className="h-7 text-xs"
                variant="outline"
                disabled={!canEnter}
                onClick={() => onManual(proposal)}
              >
                {proposal?.hasDraft
                  ? '继续录入草稿'
                  : prior
                    ? '手工带入上版录新版'
                    : '手工录入首报'}
              </Button>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <Button size="sm" className="h-7 text-xs" variant="outline" onClick={onSupplement}>
              补传同批文件
            </Button>
            {canUndo && voluntary &&
              (referenced ? (
                <span>草稿已引用，请先处理草稿</span>
              ) : (
                <button
                  disabled={cancel.isPending}
                  onClick={() => setUndo(undo === null ? invitation.lockVersion : null)}
                >
                  {undo === null ? '误登撤销' : '取消撤销'}
                </button>
              ))}
          </div>
          {canUndo && undo !== null && (
            <div className="space-y-2">
              <p>将同时撤销本次来件和直属补件，已被引用时无法撤销。</p>
              <input
                className="mr-2 rounded border p-2"
                aria-label="撤销原因"
                placeholder="填写误登原因"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
              <Button
                size="sm"
                className="h-7 text-xs"
                disabled={!reason.trim() || cancel.isPending}
                onClick={() => cancel.mutate()}
              >
                确认撤销
              </Button>
            </div>
          )}
        </div>
      )}
      {children}
    </div>
  );
}
