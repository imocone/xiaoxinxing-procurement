import React, { useState } from 'react';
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
  const analyzed = impacts.map(analyzeListImpact);
  const allDeactivated = analyzed.every((a) => a.isDeactivated);
  const anyDeactivated = analyzed.some((a) => a.isDeactivated);
  const anyCore = analyzed.some((a) => a.isCoreChange);
  const requoteSent = impacts.some((it) => it.requoteSent);

  if (allDeactivated) {
    return (
      <span
        title={`现行清单 V${activeListVersionNo} 已取消此项，请点击展开查看报价时原清单要求`}
        className="shrink-0 rounded border border-red-200 bg-red-50 px-1.5 py-0 text-xs font-medium text-red-700"
      >
        {requoteSent ? '清单已取消 · 等重报' : '清单已取消'}
      </span>
    );
  }
  if (anyDeactivated) {
    return (
      <span
        title={`本合报行含现行清单 V${activeListVersionNo} 已取消与已变更设备，请点击展开逐项核对`}
        className="shrink-0 rounded border border-red-200 bg-red-50 px-1.5 py-0 text-xs font-medium text-red-700"
      >
        含已取消/变更
      </span>
    );
  }
  if (anyCore) {
    return (
      <span
        title={`现行清单 V${activeListVersionNo} 规格/数量/功率已修订，请点击展开查看新旧对照`}
        className="shrink-0 rounded border border-amber-300 bg-amber-50 px-1.5 py-0 text-xs font-medium text-amber-900"
      >
        {requoteSent ? '清单已变更 · 等重报' : '清单已变更'}
      </span>
    );
  }
  return (
    <span
      title={`现行清单 V${activeListVersionNo} 工况或技术参数文字有修订，规格型号与数量未变`}
      className="shrink-0 rounded border border-amber-200 bg-amber-50/70 px-1.5 py-0 text-xs font-normal text-amber-800"
    >
      {requoteSent ? '清单已变更 · 等重报' : '清单已变更 · 参数/工况'}
    </span>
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

export function ListChangeBanner({
  impacts,
  activeListVersionNo,
  writable,
  hasOpenRequoteTask,
  onlyListChanged,
  onToggleFilter,
  onAcceptAll,
  onRequestRequote,
}: {
  impacts: readonly ListChangeImpactItemDto[];
  activeListVersionNo: number;
  writable: boolean;
  hasOpenRequoteTask: boolean;
  onlyListChanged: boolean;
  onToggleFilter: () => void;
  onAcceptAll?: () => Promise<void>;
  onRequestRequote?: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<'accept' | 'requote' | null>(null);
  if (!impacts.length) return null;
  const deactivatedCount = impacts.filter((i) => i.changeType === 'deactivated').length;
  const modifiedCount = impacts.length - deactivatedCount;
  const requoteSent = impacts.every((i) => Boolean(i.requoteSent));
  const parts = [
    modifiedCount > 0 ? `${modifiedCount} 项变更` : null,
    deactivatedCount > 0 ? `${deactivatedCount} 项已取消` : null,
  ]
    .filter(Boolean)
    .join('、');

  return (
    <div className="no-print flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/75 px-3 py-2 text-xs text-amber-950">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />
        <span className="font-medium">
          {requoteSent
            ? `已发清单 V${activeListVersionNo} 重报澄清（${parts}），待厂家回传新版报价后自动恢复正常`
            : `现行清单 V${activeListVersionNo} 较本版报价有 ${parts}，点开下方标色设备可看新旧对照`}
        </span>
        <button
          type="button"
          onClick={onToggleFilter}
          className="shrink-0 font-medium text-[var(--m-accent)] hover:underline"
        >
          {onlyListChanged ? '显示全部设备' : `只看受影响 (${impacts.length})`}
        </button>
      </div>
      {writable && !requoteSent && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {onAcceptAll && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={async () => {
                setBusy('accept');
                try {
                  await onAcceptAll();
                } finally {
                  setBusy(null);
                }
              }}
              className="rounded-md border border-emerald-300 bg-white px-2.5 py-1 text-xs font-medium text-emerald-800 hover:bg-emerald-50 disabled:opacity-50"
            >
              {busy === 'accept' ? '处理中…' : '整单保持现报'}
            </button>
          )}
          {onRequestRequote && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={async () => {
                setBusy('requote');
                try {
                  await onRequestRequote();
                } finally {
                  setBusy(null);
                }
              }}
              className="rounded-md bg-[var(--m-graphite-dark)] px-2.5 py-1 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
            >
              {busy === 'requote'
                ? '生成中…'
                : hasOpenRequoteTask
                  ? '查看重报澄清待办'
                  : '并入澄清要求重报'}
            </button>
          )}
        </div>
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
  onAcceptItem,
}: {
  impacts: readonly ListChangeImpactItemDto[];
  activeListVersionNo: number;
  onAcceptItem?: (projectItemId: string) => Promise<void>;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  if (!impacts.length) return null;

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

        return (
          <section
            key={it.projectItemId}
            aria-label={
              a.isDeactivated
                ? `清单已取消 ${it.itemCode}`
                : `我方清单变更对照 ${it.itemCode}`
            }
            className={`@container rounded-lg border px-3 py-2.5 text-xs leading-5 ${
              a.isDeactivated
                ? 'border-slate-300 bg-slate-100/80'
                : 'border-amber-200 bg-amber-50/45'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {a.isDeactivated ? (
                  <>
                    <span className="inline-flex shrink-0 items-center rounded bg-red-700 px-1.5 py-0.5 text-xs font-semibold text-white">
                      ✕ 已取消采购
                    </span>
                    <strong className="font-semibold text-slate-800">
                      新版清单 V{activeListVersionNo} 已删掉这台设备
                    </strong>
                  </>
                ) : (
                  <>
                    <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />
                    <strong className="font-semibold text-amber-950">
                      我方清单变更对照（旧版 {revFrom} → 新版 V{activeListVersionNo} · {revTo}）
                    </strong>
                  </>
                )}
                {impacts.length > 1 && (
                  <span className="font-mono text-xs text-slate-600">{it.itemCode}</span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {it.requoteSent && (
                  <span className="rounded border border-slate-200 bg-white px-2 py-0.5 text-xs text-slate-600">
                    已发澄清等重报
                  </span>
                )}
                {onAcceptItem && !it.requoteSent && (
                  <button
                    type="button"
                    disabled={busyId === it.projectItemId}
                    onClick={async (e) => {
                      e.stopPropagation();
                      setBusyId(it.projectItemId);
                      try {
                        await onAcceptItem(it.projectItemId);
                      } finally {
                        setBusyId(null);
                      }
                    }}
                    className="rounded-md border border-emerald-300 bg-white px-2 py-0.5 text-xs font-medium text-emerald-800 hover:bg-emerald-50 disabled:opacity-50"
                  >
                    {busyId === it.projectItemId
                      ? '处理中…'
                      : a.isDeactivated
                        ? '确认知悉 · 保持原单'
                        : '此项保持现报'}
                  </button>
                )}
              </div>
            </div>

            {a.isDeactivated ? (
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
                      <div className="mb-0.5 text-xs text-red-700 font-semibold">
                        现在状态（清单 V{activeListVersionNo}）
                      </div>
                      <div className="font-semibold text-red-700">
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
            )}
          </section>
        );
      })}
    </div>
  );
}
