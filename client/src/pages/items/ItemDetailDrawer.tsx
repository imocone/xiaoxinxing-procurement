import { Link } from 'react-router-dom';
import { RequirementDetails } from './RequirementDetails';
import React from 'react';
import { History, Layers, Package, Pencil } from 'lucide-react';
import { Badge } from '@client/src/components/ui/badge';
import { Button } from '@client/src/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@client/src/components/ui/sheet';
import { formatQtyWithUnit } from '@client/src/utils/format';
import {
  ITEM_KIND_LABELS,
  type ProjectItemDto,
} from '@shared/api.interface';
import { extractItemSpecsDisplay } from './item-helpers';

interface ItemDetailDrawerProps {
  item: ProjectItemDto | null;
  parentItem: ProjectItemDto | null;
  childItems: ProjectItemDto[];
  packageLabels: string[];
  canWrite?: boolean;
  canViewPrice?: boolean;
  onClose: () => void;
  onSelectItem: (item: ProjectItemDto) => void;
  onEdit: (item: ProjectItemDto) => void;
  onOpenHistory: (itemId: string) => void;
}

export const ItemDetailDrawer: React.FC<ItemDetailDrawerProps> = ({
  item,
  parentItem,
  childItems,
  packageLabels,
  canWrite = true,
  canViewPrice = true,
  onClose,
  onSelectItem,
  onEdit,
  onOpenHistory,
}) => {
  const rev = item?.currentRevision ?? null;
  const specInfo = extractItemSpecsDisplay(rev?.specs);
  const qtyDisplay: string = formatQtyWithUnit(rev?.quantityRaw, rev?.unit);

  return (
    <Sheet
      open={Boolean(item)}
      onOpenChange={(open: boolean) => {
        if (!open) onClose();
      }}
    >
      <SheetContent
        side="right"
        className="flex w-[min(92vw,520px)] sm:max-w-[520px] flex-col gap-0 overflow-hidden bg-white p-0 data-[state=open]:duration-200 data-[state=closed]:duration-150"
      >
        {item ? (
          <>
            <SheetHeader className="shrink-0 border-b border-zinc-200 px-5 py-4">
              <div className="flex items-start justify-between gap-3 pr-6">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-xs font-medium text-zinc-700">
                      {item.itemCode}
                    </span>
                    <Badge variant="outline" className="font-mono text-xs">
                      R{rev?.revisionNo ?? 1}
                    </Badge>
                    {item.itemKind === 'group' ? (
                      <Badge variant="secondary" className="text-xs">
                        {ITEM_KIND_LABELS.group}
                      </Badge>
                    ) : null}
                    {item.status === 'inactive' ? (
                      <Badge variant="secondary" className="bg-zinc-200 text-xs text-zinc-600">
                        已停用
                      </Badge>
                    ) : null}
                  </div>
                  <SheetTitle className="text-base font-semibold text-zinc-950 leading-snug">
                    {rev?.name ?? '(未命名)'}
                  </SheetTitle>
                  <SheetDescription className="text-xs text-zinc-500">
                    {item.categoryPath || '未分工艺工段'}
                    {rev?.modelSpec ? ` · 型号 ${rev.modelSpec}` : ''}
                  </SheetDescription>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-2">
                {canWrite ? (
                  <Button
                    type="button"
                    size="sm"
                    className="h-8 bg-zinc-900 text-white hover:bg-zinc-800 text-xs"
                    onClick={() => {
                      onClose();
                      onEdit(item);
                    }}
                  >
                    <Pencil className="mr-1.5 h-3.5 w-3.5" />
                    编辑 / 修订要求
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 text-xs border-zinc-300"
                  onClick={() => onOpenHistory(item.id)}
                >
                  <History className="mr-1.5 h-3.5 w-3.5" />
                  修订历史
                </Button>
                <Link className="inline-flex min-h-8 items-center px-1 text-zinc-600 hover:text-zinc-950 hover:underline text-xs" to={'/projects/'+item.projectId+'/workbench?track='+item.id}>询价记录</Link>
                <Link className="inline-flex min-h-8 items-center px-1 text-zinc-600 hover:text-zinc-950 hover:underline text-xs" to={'/projects/'+item.projectId+'/workbench?tab=comparison&items='+item.id}>{canViewPrice ? '比价' : '对比'}</Link>
              </div>
            </SheetHeader>

            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 space-y-5 text-xs">
              {/* 1. 核心规格与数量概览 */}
              <div className="grid grid-cols-2 gap-3 rounded-lg border border-zinc-200 bg-zinc-50/70 p-3.5">
                <div>
                  <div className="text-xs text-zinc-500">规格型号</div>
                  <div className="mt-0.5 font-mono font-semibold text-zinc-900 break-words">
                    {rev?.modelSpec || '—'}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-zinc-500">需求数量</div>
                  <div className="mt-0.5 font-semibold text-zinc-900">
                    {qtyDisplay || '（空白待补）'}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-zinc-500">功率配置</div>
                  <div className="mt-0.5 font-medium text-zinc-800">
                    {specInfo.powerSummary || '—'}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-zinc-500">当前方案分包归属</div>
                  <div className="mt-0.5 flex flex-wrap gap-1">
                    {packageLabels.length > 0 ? (
                      packageLabels.map((lbl: string) => (
                        <span
                          key={lbl}
                          className="inline-flex items-center gap-1 rounded bg-zinc-200/80 px-1.5 py-0.5 text-xs font-medium text-zinc-800"
                        >
                          <Package className="h-3 w-3 text-zinc-500" />
                          {lbl}
                        </span>
                      ))
                    ) : (
                      <span className="text-m-pending font-medium">未入包</span>
                    )}
                  </div>
                </div>
              </div>

              {rev && <div className="equipment-requirements text-sm leading-relaxed">
                <RequirementDetails revision={rev} provenance />
              </div>}

              {/* 5. 所属主设备或下挂配套子项 */}
              {parentItem ? (
                <div className="space-y-1.5">
                  <div className="text-xs font-semibold uppercase tracking-wide text-zinc-500">
                    所属主设备
                  </div>
                  <button
                    type="button"
                    onClick={() => onSelectItem(parentItem)}
                    className="w-full rounded-lg border border-zinc-200 bg-zinc-50 px-3.5 py-2.5 text-left hover:border-zinc-400 transition-colors"
                  >
                    <div className="font-mono text-xs text-zinc-500">
                      {parentItem.itemCode}
                    </div>
                    <div className="font-semibold text-zinc-900">
                      {parentItem.currentRevision?.name}
                      {parentItem.currentRevision?.modelSpec
                        ? ` · ${parentItem.currentRevision.modelSpec}`
                        : ''}
                    </div>
                  </button>
                </div>
              ) : null}

              {childItems.length > 0 ? (
                <div className="space-y-1.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-zinc-500">
                    <Layers className="h-3.5 w-3.5" />
                    <span>下挂配套子项（{childItems.length} 项）</span>
                  </div>
                  <div className="overflow-hidden rounded-lg border border-zinc-200 divide-y divide-neutral-100">
                    {childItems.map((ch: ProjectItemDto) => {
                      const chQty: string = formatQtyWithUnit(
                        ch.currentRevision?.quantityRaw,
                        ch.currentRevision?.unit,
                      );
                      return (
                        <button
                          key={ch.id}
                          type="button"
                          onClick={() => onSelectItem(ch)}
                          className="flex w-full items-center justify-between gap-2 bg-white px-3.5 py-2 text-left hover:bg-zinc-50 transition-colors"
                        >
                          <div className="min-w-0">
                            <div className="font-mono text-xs text-zinc-500">
                              {ch.itemCode}
                            </div>
                            <div className="font-semibold text-zinc-900 break-words">
                              {ch.currentRevision?.name ?? '(未命名)'}
                              {ch.currentRevision?.modelSpec ? (
                                <span className="ml-1.5 font-mono text-xs font-normal text-zinc-500">
                                  {ch.currentRevision.modelSpec}
                                </span>
                              ) : null}
                            </div>
                          </div>
                          <span className="shrink-0 text-xs text-zinc-600 tabular-nums">
                            {chQty || '待补'}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
};
