import React, { useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { toast } from 'sonner';
import type {
  CorrespondenceDto,
  DocumentDto,
  RfqInvitationDto,
  SupplierProposalDto,
} from '@shared/api.interface';
import { recordCorrespondence, recordSupplierUpdate } from '@client/src/api/sourcing';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@client/src/components/ui/dialog';
import { Button } from '@client/src/components/ui/button';
import {
  extractApiErrorMessage,
  generateIdempotencyKey,
  inferDocumentPurposesFromFileName,
} from '@client/src/utils/format';
import { useClarificationAction } from './useClarificationAction';

function localNow() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
}

export function SupplierUpdateReceipt({
  projectId,
  invitation,
  proposals,
  docs,
  records,
  parent,
  onClose,
  onSaved,
}: {
  projectId: string;
  invitation: RfqInvitationDto;
  proposals: SupplierProposalDto[];
  docs: DocumentDto[];
  records: CorrespondenceDto[];
  parent?: CorrespondenceDto;
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const candidates = proposals.filter((p) => p.status === 'active' && p.latestVersionId);
  const [proposalId, setProposal] = useState(
    parent?.targetProposalId ?? (proposals.length === 1 ? candidates[0]?.id : '') ?? '',
  );
  const [channel, setChannel] = useState('wechat');
  const [time, setTime] = useState(localNow);
  const [summary, setSummary] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [checked, setChecked] = useState<string[]>([]);
  const [baseline] = useState(invitation);
  const keys = useRef(new Map<string, string>());
  const { uploadFiles } = useClarificationAction(
    projectId,
    invitation.supplierId,
    parent?.id ?? invitation.id,
  );
  const basedOnScopeId = parent?.basedOnScopeId ?? baseline.currentScopeCorrespondenceId;
  const bilateral = !!parent && parent.eventType !== 'supplier_update';
  const linked = new Set([
    ...records.flatMap((c) => c.documentIds),
    ...proposals.flatMap((p) =>
      p.versions.flatMap((v) => v.documentLinks.map((d) => d.documentId)),
    ),
  ]);
  const available = docs.filter(
    (d) =>
      d.projectId === projectId &&
      (!d.supplierId || d.supplierId === invitation.supplierId) &&
      !d.links?.some((link) => !link.projectOnly) &&
      d.docScope !== 'supplier_qualification' &&
      d.containsPrice &&
      d.contentSha256 &&
      d.storagePath &&
      d.fileSize &&
      !linked.has(d.id),
  );
  const oldest = parent ?? records.find((c) => c.id === basedOnScopeId);
  const latest = candidates.find((p) => p.id === proposalId);
  const prior = latest?.versions.find((v) => v.id === latest.latestVersionId);
  const previous = records.find((c) => c.id === prior?.primaryCorrespondenceId);
  const earliest = Math.max(
    ...[oldest, previous].map((c) =>
      c ? Math.floor(Date.parse(c.occurredAt ?? c.createdAt) / 1000) * 1000 : 0,
    ),
  );
  const valid =
    Date.parse(time) >= earliest &&
    (bilateral || candidates.some((p) => p.id === proposalId)) &&
    !!summary.trim() &&
    Date.parse(time) <= Date.now() &&
    files.length + checked.length > 0 &&
    checked.every((id) => available.some((d) => d.id === id));
  const save = useMutation({
    retry: false,
    mutationFn: async () => {
      if (
        !valid ||
        !basedOnScopeId ||
        (parent && (parent.supplementTo || parent.deliveryStatus !== 'received'))
      )
        throw Error('请核对方案、范围、来件和附件');
      const ids = await uploadFiles(files);
      const documentLinks = [...checked, ...ids].map((documentId, i) => ({
        documentId,
        purposes: inferDocumentPurposesFromFileName(
          i < checked.length
            ? available.find((d) => d.id === documentId)!.fileName
            : files[i - checked.length].name,
        ),
      }));
      const data = {
        expectedLockVersion: baseline.lockVersion,
        channel,
        occurredAt: new Date(time).toISOString(),
        summary: summary.trim(),
        documentLinks,
        supplementTo: parent?.id,
      };
      const signature = JSON.stringify([data, proposalId]);
      const idempotencyKey = keys.current.get(signature) ?? generateIdempotencyKey('inbound');
      keys.current.set(signature, idempotencyKey);
      return bilateral
        ? recordCorrespondence(projectId, invitation.id, {
            ...data,
            idempotencyKey,
            requestId: parent.requestId,
            direction: 'inbound',
            eventType: 'inbound_files',
          })
        : recordSupplierUpdate(projectId, invitation.id, {
            ...data,
            idempotencyKey,
            targetProposalId: proposalId,
            basedOnScopeId,
          });
    },
    onSuccess: (receipt) => onSaved(parent?.id ?? receipt.id),
    onError: (e) => toast.error(extractApiErrorMessage(e, '登记失败，请核对轮次和附件')),
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.isPending) onClose();
      }}
    >
      <DialogContent className="max-h-[90dvh] gap-0 overflow-auto rounded-2xl p-0 sm:max-w-lg">
        <DialogHeader className="gap-0.5 border-b border-slate-100 px-5 py-3.5 text-left">
          <DialogTitle className="text-sm font-semibold">
            {parent ? '追加同批原件' : '登记厂家新来件'}
          </DialogTitle>
          <DialogDescription className="text-xs text-slate-500">
            {invitation.supplierShortName || invitation.supplierName} · 第 {invitation.roundNo} 轮
            {latest && ' · ' + latest.proposalCode}
            {!parent && ' · 厂家主动发来新报价或补充参数'}
          </DialogDescription>
        </DialogHeader>
        <fieldset
          disabled={save.isPending}
          className="grid min-w-0 gap-3.5 p-5 text-xs text-slate-700"
        >
          {!parent && proposals.length > 1 && (
            <label>
              目标方案
              <select
                className="ml-2 rounded border p-2"
                value={proposalId}
                onChange={(e) => setProposal(e.target.value)}
              >
                <option value="">选择已有首报的方案</option>
                {candidates.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.proposalCode} · {p.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="grid gap-3 sm:grid-cols-[1fr_1.5fr]">
            <label>
              接收渠道{' '}
              <select
                className="mt-1 block h-8 w-full rounded-lg border border-slate-200 bg-white px-2.5"
                value={channel}
                onChange={(e) => setChannel(e.target.value)}
              >
                <option value="wechat">微信</option>
                <option value="email">邮件</option>
                <option value="letter">书面</option>
                <option value="other">其他</option>
              </select>
            </label>
            <label>
              实际收件时间{' '}
              <input
                type="datetime-local"
                step="1"
                className="mt-1 block h-8 w-full rounded-lg border border-slate-200 bg-white px-2.5"
                value={time}
                onChange={(e) => setTime(e.target.value)}
              />
            </label>
          </div>
          {Date.parse(time) < earliest && (
            <p className="text-xs text-amber-800">收件时间不能早于已发范围、主件或上一版来件。</p>
          )}
          {Date.parse(time) > Date.now() && (
            <p className="text-xs text-amber-800">收件时间不能晚于现在。</p>
          )}
          {!bilateral && !candidates.length && <p>当前轮次没有可更新的有效报价。</p>}
          <label>
            本次更新说明
            <textarea
              className="mt-1 block w-full rounded-lg border border-slate-200 p-2.5"
              placeholder="例如，补齐四份设备参数，报价单未变"
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
            />
          </label>
          <label>
            本次新交原件 · 未变文件发布时沿用
            <input
              type="file"
              multiple
              className="mt-2 block w-full cursor-pointer rounded-xl border border-dashed border-slate-300 bg-slate-50/70 p-3.5 file:mr-2 file:cursor-pointer file:font-medium file:text-blue-700"
              onChange={(e) => {
                const added = Array.from(e.target.files ?? []);
                setFiles((prev) => prev.concat(added));
                e.target.value = '';
              }}
            />
          </label>
          {files.map((file, i) => (
            <button
              key={i}
              className="break-all text-left text-xs"
              onClick={() => setFiles(files.filter((f) => f !== file))}
            >
              {file.name} × 移除
            </button>
          ))}
          {!!available.length && (
            <div className="max-h-36 overflow-auto">
              <p>或勾选已上传原件</p>
              {available.map((d) => (
                <label key={d.id} className="block break-all py-1">
                  <input
                    type="checkbox"
                    checked={checked.includes(d.id)}
                    onChange={(e) =>
                      setChecked(
                        e.target.checked ? [...checked, d.id] : checked.filter((id) => id !== d.id),
                      )
                    }
                  />{' '}
                  {d.fileName}
                </label>
              ))}
            </div>
          )}
          <div className="-mx-5 -mb-5 flex justify-end gap-2 border-t border-slate-100 bg-slate-50/80 px-5 py-3">
            <Button
              type="button"
              variant="outline"
              className="h-8 rounded-lg text-xs"
              disabled={save.isPending}
              onClick={onClose}
            >
              取消
            </Button>
            <Button
              type="button"
              className="h-8 rounded-lg bg-[var(--m-graphite-dark)] text-xs text-white"
              disabled={!valid || save.isPending}
              onClick={() => save.mutate()}
            >
              {save.isPending ? '登记中…' : '上传并继续录新版'}
            </Button>
          </div>
        </fieldset>
      </DialogContent>
    </Dialog>
  );
}
