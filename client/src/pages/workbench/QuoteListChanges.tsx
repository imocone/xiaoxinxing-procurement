import React from 'react';
import { listChangeLabel } from './quote-presentation';
import type { ListChangeImpactItemDto } from '@shared/api.interface';
import {
  analyzeListImpact,
  buildListChangeRequoteQuestion,
  type AnalyzedListImpact,
  type ListImpactSpecDiffRow,
} from '@shared/list-change-diff';

export { analyzeListImpact, buildListChangeRequoteQuestion };
export type { AnalyzedListImpact, ListImpactSpecDiffRow };

export function ListImpactInlineBadge({
  impacts,
  activeListVersionNo,
}: {
  impacts: readonly ListChangeImpactItemDto[];
  activeListVersionNo: number;
}) {
  if (!impacts.length) return null;
  const label = listChangeLabel(impacts);
  return (
    <span
      title={`清单 V${activeListVersionNo} · 展开查看新旧对照`}
      className={`shrink-0 rounded border px-1.5 text-xs font-medium ${label === '清单有改'
        ? 'border-m-pending-border bg-m-pending-bg text-m-pending'
        : 'border-slate-200 bg-slate-50 text-slate-600'}`}
    >{label}</span>
  );
}

export function ListImpactInlineDelta({
  impacts,
  activeListVersionNo,
}: {
  impacts: readonly ListChangeImpactItemDto[];
  activeListVersionNo: number;
}) {
  if (!impacts.length) return null;
  if (impacts.length > 1) {
    const cancelled = impacts.filter((i) => i.changeType === 'deactivated').length;
    const modified = impacts.length - cancelled;
    const summary = [
      modified > 0 ? `${modified} 项需求变更` : null,
      cancelled > 0 ? `${cancelled} 项已取消` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    return (
      <div className="mt-0.5 text-xs text-slate-500">
        清单 V{activeListVersionNo} 影响：{summary}（点击展开新旧对照）
      </div>
    );
  }

  const a = analyzeListImpact(impacts[0]);
  if (a.isDeactivated) {
    return (
      <div className="mt-0.5 text-xs text-slate-500">
        现行清单 V{activeListVersionNo} 已取消此项（点击展开查看报价时原要求）
      </div>
    );
  }
  if (!a.isCoreChange) return null;

  return (
    <div className="mt-0.5 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs leading-4 text-slate-600 tabular-nums">
      {a.modelChanged && (
        <span>
          <span className="text-slate-500">我方规格：</span>
          <s className="text-slate-400">{a.oldModel || '未指定'}</s>
          <span className="mx-1 text-slate-400">→</span>
          <strong className="font-semibold text-slate-900">{a.newModel || '未指定'}</strong>
        </span>
      )}
      {a.qtyChanged && (
        <span>
          <span className="text-slate-500">我方数量：</span>
          <s className="text-slate-400">{a.oldQty || '—'}</s>
          <span className="mx-1 text-slate-400">→</span>
          <strong className="font-semibold text-slate-900">{a.newQty || '—'}</strong>
        </span>
      )}
      {a.powerChanged && (
        <span>
          <span className="text-slate-500">我方功率：</span>
          <s className="text-slate-400">{a.oldPower || '未指定'}</s>
          <span className="mx-1 text-slate-400">→</span>
          <strong className="font-semibold text-slate-900">{a.newPower || '未指定'}</strong>
        </span>
      )}
    </div>
  );
}

const shortenDiffLabel = (label: string): string => {
  const t = label.trim();
  if (t.includes('技术要求') || t.includes('选型数据')) return '技术要求';
  if (t.includes('供货范围') || t.includes('报价说明')) return '供货要求';
  return t;
};

export function ListChangeDiffCard({
  impacts,
  activeListVersionNo,
  onHandle,
  onRevoke,
  busy,
}: {
  impacts: readonly ListChangeImpactItemDto[];
  activeListVersionNo: number;
  onHandle?: (id: string) => void;
  onRevoke?: (item: ListChangeImpactItemDto) => Promise<void>;
  busy?: boolean;
}) {
  const [expandedAcceptedIds, setExpandedAcceptedIds] = React.useState<Set<string>>(() => new Set());

  if (!impacts.length) return null;

  const toggleAcceptedExpanded = (projectItemId: string) => {
    setExpandedAcceptedIds((prev) => {
      const next = new Set(prev);
      if (next.has(projectItemId)) next.delete(projectItemId);
      else next.add(projectItemId);
      return next;
    });
  };

  return (
    <div className="mb-2.5 space-y-2">
      {impacts.map((it) => {
        const a = analyzeListImpact(it);
        const revFrom = it.quotedRevisionNo ? `R${it.quotedRevisionNo}` : '旧版';
        const revTo = it.currentRevisionNo ? `R${it.currentRevisionNo}` : '新版';

        const diffRows: Array<{
          key: string;
          label: string;
          oldText: string;
          newText: string;
          emphasize?: boolean;
        }> = [];
        if (!a.isDeactivated) {
          if (a.nameChanged) {
            diffRows.push({
              key: 'name',
              label: '设备 / 作业',
              oldText: a.oldName || '未注明',
              newText: a.newName || '未注明',
              emphasize: true,
            });
          }
          if (a.modelChanged) {
            diffRows.push({
              key: 'model',
              label: '初选规格',
              oldText: a.oldModel || '未指定',
              newText: a.newModel || '未指定',
              emphasize: true,
            });
          }
          if (a.qtyChanged) {
            diffRows.push({
              key: 'qty',
              label: '需求数量',
              oldText: a.oldQty || '—',
              newText: a.newQty || '—',
              emphasize: true,
            });
          }
          if (a.powerChanged) {
            diffRows.push({
              key: 'power',
              label: '功率要求',
              oldText: a.oldPower || '未指定',
              newText: a.newPower || '未指定',
              emphasize: true,
            });
          }
          if (a.conditionsChanged) {
            diffRows.push({
              key: 'conditions',
              label: '设计工况',
              oldText: a.oldConditions || '未注明',
              newText: a.newConditions || '未注明',
            });
          }
          for (const row of a.changedSpecRows) {
            diffRows.push({
              key: `spec-${row.label}`,
              label: shortenDiffLabel(row.label),
              oldText: row.oldValue || '未注明',
              newText: row.newValue || '未注明',
            });
          }
        }

        const hasUnchangedContext =
          !a.isDeactivated &&
          (!a.modelChanged && a.oldModel
            ? true
            : !a.qtyChanged && a.oldQty
              ? true
              : !a.powerChanged && a.oldPower
                ? true
                : !a.conditionsChanged && a.oldConditions
                  ? true
                  : a.unchangedSpecRows.length > 0);

        const cancelledCompactOld = [
          a.oldName || null,
          a.oldModel || null,
          a.oldQty || null,
          a.oldPower || null,
        ]
          .filter(Boolean)
          .join(' · ');
        const hasCancelledOldDetails = Boolean(
          a.oldConditions || a.changedSpecRows.length > 0,
        );

        const isAccepted = Boolean(it.accepted);
        const isCollapsed = isAccepted && !expandedAcceptedIds.has(it.projectItemId);
        const acceptedMetaTitle = [
          it.acceptedBy,
          it.acceptedAt && new Date(it.acceptedAt).toLocaleString(),
        ]
          .filter(Boolean)
          .join(' · ');

        return (
          <section
            key={it.projectItemId}
            aria-label={
              a.isDeactivated
                ? `清单已取消 ${it.itemCode}`
                : `我方清单变更对照 ${it.itemCode}`
            }
            data-accepted={isAccepted ? 'true' : undefined}
            data-collapsed={isCollapsed ? 'true' : undefined}
            className={`@container rounded-lg border px-3 text-xs leading-5 ${
              isCollapsed ? 'py-1.5' : 'py-2.5'
            } ${
              isAccepted
                ? 'border-slate-200 bg-slate-50/80'
                : a.isDeactivated
                  ? 'border-slate-300 bg-slate-100/80'
                  : 'border-m-pending-border bg-m-pending-bg/45'
            }`}
          >
            <div className={`flex flex-wrap items-center justify-between gap-2 ${isCollapsed ? '' : 'pb-2'}`}>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {isAccepted ? (
                  <>
                    <span
                      className="inline-flex shrink-0 items-center text-m-positive font-semibold"
                      title={acceptedMetaTitle || undefined}
                    >
                      ✓
                    </span>
                    <span
                      className="font-medium text-slate-700"
                      title={acceptedMetaTitle || undefined}
                    >
                      {a.isDeactivated
                        ? `已确认停用（新版清单 V${activeListVersionNo} 已取消此项）`
                        : `已认可原报价适用于 ${revTo}（旧版 ${revFrom} → 新版 V${activeListVersionNo} · ${revTo}）`}
                    </span>
                  </>
                ) : a.isDeactivated ? (
                  <>
                    <span className="inline-flex shrink-0 items-center rounded bg-m-danger px-1.5 py-0.5 text-xs font-semibold text-white">
                      ✕ 已取消采购
                    </span>
                    <strong className="font-semibold text-slate-800">
                      新版清单 V{activeListVersionNo} 已删掉这台设备
                    </strong>
                  </>
                ) : (
                  <>
                    <span className="h-2 w-2 shrink-0 rounded-full bg-m-pending" />
                    <strong className="font-semibold text-m-pending">
                      我方清单变更对照（旧版 {revFrom} → 新版 V{activeListVersionNo} · {revTo}）
                    </strong>
                  </>
                )}
                {impacts.length > 1 && (
                  <span className="font-mono text-xs text-slate-600">{it.itemCode}</span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {isAccepted ? (
                  <>
                    <button
                      type="button"
                      className="min-h-7 rounded px-1.5 text-xs text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
                      aria-expanded={!isCollapsed}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleAcceptedExpanded(it.projectItemId);
                      }}
                    >
                      {isCollapsed ? '展开对照' : '收起对照'}
                    </button>
                    {onRevoke && (
                      <button
                        type="button"
                        className="min-h-7 text-xs text-m-accent hover:underline"
                        disabled={busy}
                        onClick={(e) => {
                          e.stopPropagation();
                          void onRevoke(it);
                        }}
                      >
                        撤销
                      </button>
                    )}
                  </>
                ) : it.requoteSent ? <span className="text-xs text-slate-500">已让重报</span>
                  : onHandle && <button type="button" className="min-h-8 rounded-md bg-m-accent-bg px-2 text-xs text-m-accent hover:underline"
                    onClick={(e) => { e.stopPropagation(); onHandle(it.projectItemId); }}>去右侧处理 →</button>}
              </div>
            </div>

            {!isCollapsed && (a.isDeactivated ? (
              <div className="space-y-2">
                <div className="overflow-hidden rounded-md border border-slate-200 bg-white/80">
                  <div className="grid grid-cols-1 @md:grid-cols-[minmax(0,1fr)_20px_minmax(0,1fr)] items-center gap-x-2 gap-y-1.5 px-3 py-2.5">
                    <div className="min-w-0">
                      <div className="mb-0.5 text-xs text-slate-400">
                        原来旧清单（{revFrom} · 已作废）
                      </div>
                      <div className="text-slate-400 line-through decoration-slate-400">
                        {cancelledCompactOld || it.itemCode}
                      </div>
                    </div>
                    <div
                      aria-hidden="true"
                      className="hidden @md:block text-center text-slate-400"
                    >
                      →
                    </div>
                    <div className="min-w-0 border-t border-slate-100 pt-1.5 @md:border-t-0 @md:pt-0">
                      <div className="mb-0.5 text-xs text-m-danger font-semibold">
                        现在状态（清单 V{activeListVersionNo}）
                      </div>
                      <div className="font-semibold text-m-danger">
                        不再采购此设备
                      </div>
                      <div className="mt-0.5 text-slate-500">
                        重报时让厂家整项删掉、扣减对应金额即可，不参与新版比价。
                      </div>
                    </div>
                  </div>
                </div>

                {hasCancelledOldDetails && (
                  <details className="text-slate-500">
                    <summary className="cursor-pointer select-none py-0.5 text-xs text-slate-500 hover:text-slate-700">
                      查看当时已作废的旧清单要求原文（仅供核减对照）
                    </summary>
                    <div className="mt-1 rounded-md border border-slate-200 bg-white/70 px-3 py-2 space-y-1 text-slate-400 line-through decoration-slate-400">
                      {a.oldConditions && (
                        <div className="grid grid-cols-[68px_1fr] gap-x-2">
                          <span className="no-underline text-slate-400">原工况</span>
                          <span className="whitespace-pre-wrap">{a.oldConditions}</span>
                        </div>
                      )}
                      {a.changedSpecRows.map((row) => (
                        <div key={row.label} className="grid grid-cols-[68px_1fr] gap-x-2">
                          <span className="no-underline text-slate-400">
                            {shortenDiffLabel(row.label)}
                          </span>
                          <span className="whitespace-pre-wrap">{row.oldValue || '—'}</span>
                        </div>
                      ))}
                    </div>
                  </details>
                )}
              </div>
            ) : (
              <div className="space-y-1.5">
                {diffRows.length > 0 ? (
                  <div className="overflow-hidden rounded-md border border-slate-200/90 bg-white">
                    <div className="hidden @md:grid @md:grid-cols-[68px_minmax(0,1fr)_20px_minmax(0,1fr)] items-center gap-x-2 border-b border-slate-200/80 bg-slate-50/90 px-2.5 py-1.5 text-xs font-medium text-slate-500">
                      <span>项目</span>
                      <span className="text-slate-400">原来要求（旧版 {revFrom} · 已作废）</span>
                      <span aria-hidden="true" className="text-center text-slate-400">→</span>
                      <span className="text-[var(--m-graphite-dark)]">
                        现在新要求（清单 V{activeListVersionNo}）
                      </span>
                    </div>
                    <div className="divide-y divide-slate-100">
                      {diffRows.map((row) => (
                        <div
                          key={row.key}
                          className="grid grid-cols-1 @md:grid-cols-[68px_minmax(0,1fr)_20px_minmax(0,1fr)] items-start gap-x-2 gap-y-1 px-2.5 py-2"
                        >
                          <div className="font-medium text-slate-500 whitespace-nowrap">
                            {row.label}
                          </div>
                          <div className="min-w-0 whitespace-pre-wrap break-words text-slate-400 line-through decoration-slate-400 tabular-nums">
                            {row.oldText}
                          </div>
                          <div
                            aria-hidden="true"
                            className="hidden @md:block text-center text-slate-400 select-none"
                          >
                            →
                          </div>
                          <div
                            className={`min-w-0 whitespace-pre-wrap break-words tabular-nums ${
                              row.emphasize
                                ? 'font-semibold text-slate-950'
                                : 'text-slate-900'
                            }`}
                          >
                            {row.newText}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="rounded-md border border-slate-200/80 bg-white/90 px-2.5 py-1.5 text-slate-700">
                    {it.changeSummary}
                  </div>
                )}

                {hasUnchangedContext && (
                  <details className="text-slate-500">
                    <summary className="cursor-pointer select-none py-0.5 text-xs text-slate-500 hover:text-slate-800">
                      查看未变动的原清单要求
                    </summary>
                    <div className="mt-1 rounded-md border border-slate-200/70 bg-white/75 px-2.5 py-1.5 grid grid-cols-[68px_1fr] gap-x-2 gap-y-1 text-slate-600">
                      {!a.modelChanged && a.oldModel && (
                        <>
                          <span className="text-slate-500">初选规格</span>
                          <span>{a.oldModel}</span>
                        </>
                      )}
                      {!a.qtyChanged && a.oldQty && (
                        <>
                          <span className="text-slate-500">需求数量</span>
                          <span className="tabular-nums">{a.oldQty}</span>
                        </>
                      )}
                      {!a.powerChanged && a.oldPower && (
                        <>
                          <span className="text-slate-500">功率要求</span>
                          <span className="tabular-nums">{a.oldPower}</span>
                        </>
                      )}
                      {!a.conditionsChanged && a.oldConditions && (
                        <>
                          <span className="text-slate-500">设计工况</span>
                          <span className="whitespace-pre-wrap">{a.oldConditions}</span>
                        </>
                      )}
                      {a.unchangedSpecRows.map((row) => (
                        <React.Fragment key={row.label}>
                          <span className="text-slate-500">
                            {shortenDiffLabel(row.label)}
                          </span>
                          <span className="whitespace-pre-wrap">{row.oldValue || '—'}</span>
                        </React.Fragment>
                      ))}
                    </div>
                  </details>
                )}
              </div>
            ))}
          </section>
        );
      })}
    </div>
  );
}
