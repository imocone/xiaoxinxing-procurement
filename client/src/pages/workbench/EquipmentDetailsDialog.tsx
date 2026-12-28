import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import * as api from '@client/src/api';
import {
  Dialog, DialogContent, DialogTitle, DialogTrigger, DialogClose,
} from '@client/src/components/ui/dialog';
import { formatQtyWithUnit } from '@client/src/utils/format';
import type { ComparisonMatrixRow, ItemRequirementRevisionDto } from '@shared/api.interface';
import { RequirementDetails } from '../items/RequirementDetails';

interface Props {
  projectId: string;
  row: ComparisonMatrixRow;
  current?: ItemRequirementRevisionDto | null;
}

export function EquipmentDetailsDialog({ projectId, row, current }: Props) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <button type="button" aria-label={row.itemCode + ' 我方设备详情'}
          className="no-print rounded px-1.5 py-1 text-xs font-medium text-zinc-600 hover:text-zinc-950 hover:bg-zinc-50 hover:underline">
          详情
        </button>
      </DialogTrigger>
      {open && (
        <DialogContent showCloseButton={false} className="flex max-h-[86dvh] max-w-2xl flex-col gap-0 overflow-hidden p-0">
          <header className="flex shrink-0 items-start justify-between gap-3 border-b border-zinc-200 px-5 py-4">
            <div className="min-w-0">
              <p className="mb-1 break-all text-xs text-zinc-500">
                我方清单 · {row.itemCode}{row.currentRevisionNo ? ' · R' + row.currentRevisionNo : ''}
              </p>
              <DialogTitle className="break-words text-lg leading-snug">{row.name}</DialogTitle>
              <p className="mt-1 text-sm text-zinc-600">
                {[row.categoryPath, formatQtyWithUnit(row.quantityRaw ?? row.quantityNum, row.unit)].filter(Boolean).join('　·　')}
              </p>
            </div>
            <DialogClose aria-label="关闭设备详情" className="grid size-9 shrink-0 place-items-center rounded-md hover:bg-zinc-100">
              <X size={18} />
            </DialogClose>
          </header>
          <div className="equipment-requirements min-h-0 overflow-auto overscroll-contain px-5 py-1 text-sm leading-relaxed">
            <RevisionDetails projectId={projectId} row={row} current={current} />
          </div>
        </DialogContent>
      )}
    </Dialog>
  );
}

function RevisionDetails({ projectId, row, current }: Props) {
  // Never substitute today's requirements for the revision in a saved comparison.
  const matches = Boolean(row.currentRevisionId && current?.id === row.currentRevisionId);
  const history = useQuery({
    queryKey: ['item-revisions', projectId, row.projectItemId],
    queryFn: () => api.requirements.listItemRevisions(projectId, row.projectItemId),
    enabled: !matches && Boolean(row.currentRevisionId),
  });
  const revision = matches ? current : history.data?.find(r => r.id === row.currentRevisionId);
  if (!revision) {
    if (history.isLoading) return <p className="py-5">正在读取该版设备要求…</p>;
    return (
      <div className="py-5">
        {row.modelSpec && <p>初选规格　{row.modelSpec}</p>}
        <p>未能读取比价时的清单修订，暂无法显示完整要求。</p>
        {history.isError && <button type="button" className="py-2 text-zinc-600 hover:text-zinc-950 hover:underline" onClick={() => void history.refetch()}>重试</button>}
      </div>
    );
  }
  return <RequirementDetails revision={revision} model={revision.modelSpec || row.modelSpec} />;
}
