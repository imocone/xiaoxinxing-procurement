import { formatRoundVersion } from '@shared/version-format';
import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  isPositiveDecimal,
  type Award,
  type AwardChange,
  type AwardEntry,
  type ComparisonColumnView,
  type ComparisonMatrixRow,
  type ProjectItemDto,
  type QuoteLineDto,
} from '@shared/api.interface';
import { remaining, chooseOffer } from '@shared/award-math';
import {
  buildVersionLineGraph,
  computeAwardChoiceTotalMinor,
  evaluateAwardColumnConditions,
  hasUnlockableMandatoryFeeForAward,
} from '@shared/quote-graph';
import { extractApiErrorMessage, formatMinorMoney, formatQtyWithUnit, generateIdempotencyKey } from '@client/src/utils/format';
import { awards, decide } from '@client/src/api/evaluation';
import { invalidateProjectQueries } from '@client/src/api/query-invalidation';
import { Button } from '@client/src/components/ui/button';
import { readIntegrityHold } from './quote-origin';

type Picked = AwardEntry & { versionId: string };
type Choice = {
  column: ComparisonColumnView;
  line: QuoteLineDto;
  item: ProjectItemDto;
  offered: string;
  balance: string;
  unit: string;
  missing?: string;
};
function total(c: Choice, qty: string) {
  return computeAwardChoiceTotalMinor(
    c.line,
    c.column.lines,
    c.column.minorUnit,
    c.offered,
    qty,
    c.column.commercialConditions,
  );
}
function brief(c: ComparisonColumnView) {
  return (
    c.supplierName +
    ' · ' +
    c.roundTitle +
    ' ' +
    formatRoundVersion(c.roundNo ?? 1, c) +
    ' ' +
    c.proposalTitle
  );
}
export function Awards({
  viewer,
  projectId,
  columns,
  items,
  allItems,
  rows,
  close,
}: {
  adjust?: (ids: string[]) => void;
  viewer: string;
  projectId: string;
  columns: ComparisonColumnView[];
  items: ProjectItemDto[];
  allItems?: ProjectItemDto[];
  rows: ComparisonMatrixRow[];
  close: () => void;
}) {
  const fullItems = allItems ?? items;
  const cache = useQueryClient();
  const query = useQuery({ queryKey: ['awards', projectId], queryFn: () => awards(projectId), staleTime: 0 });
  const saved = query.data ?? [];
  const key =
    'award:' +
    viewer +
    ':' +
    projectId +
    ':' +
    columns
      .map((c) => c.invitationId)
      .sort()
      .join(',');
  const [picks, set] = useState<Picked[]>(() => {
    try {
      const parsed: unknown = JSON.parse(sessionStorage.getItem(key) || '[]');
      return Array.isArray(parsed) ? (parsed as Picked[]) : [];
    } catch {
      try {
        sessionStorage.removeItem(key);
      } catch {
        // ignore
      }
      return [];
    }
  });
  const [preview, setPreview] = useState<AwardChange[] | null>(null);
  const [previous, setPrevious] = useState<Award>();
  const [note, setNote] = useState('');
  const [released, setReleased] = useState('');
  const [idem, setIdem] = useState('');
  const mutation = useMutation({
    mutationFn: (payload: AwardChange[]) => decide(projectId, payload, idem),
    retry: false,
    onSuccess: async () => {
      sessionStorage.removeItem(key);
      set([]);
      setPrevious(undefined);
      setNote('');
      setReleased('');
      setPreview(null);
      await invalidateProjectQueries(cache, projectId);
      toast.success('已登记，锁定余量已更新');
    },
    onError: (err) => {
      toast.error(extractApiErrorMessage(err, '操作失败'));
      void query.refetch();
      void invalidateProjectQueries(cache, projectId);
      setPreview(null);
    },
  });
  const active = saved.filter((a) => !a.withdrawn && a.id !== previous?.id);
  const heldColumns = columns
    .map((column) => ({ column, hold: readIntegrityHold(column) }))
    .filter((entry): entry is { column: ComparisonColumnView; hold: string } => Boolean(entry.hold));
  const choices: Choice[] = [];
  const blockedBundleNotes: string[] = [];
  const blockedBundleSeen = new Set<string>();
  const itemById = new Map(fullItems.map((it) => [it.id, it]));
  const itemByCode = new Map(fullItems.map((it) => [it.itemCode.trim(), it]));
  const byId = new Map(rows.map(row => [row.projectItemId, row]));
  const graphByVersionId = new Map(
    columns.map((column) => [column.proposalVersionId, buildVersionLineGraph(column.lines)]),
  );
  for (const item of items) {
    const rev = item.currentRevision;
    if (!rev?.quantityNum || !rev.unit || item.status !== 'active') continue;
    const balance = remaining(
      rev.quantityNum,
      active.flatMap((a) => a.entries.filter((e) => e.itemId === item.id).map((e) => e.qty)),
    );
    for (const column of columns) {
      if (!column.currentResponse || column.hasNewerVersion || column.isExpired || readIntegrityHold(column)) continue;
      const cell = byId.get(item.id)?.cellsByVersionId[column.proposalVersionId];
      // v2.5 正式定标彻底解耦价格排名文案：仅消费结构化 riskFlags 代码、awardBlockers、scope 元数据与 missingRequiredChildNote
      const cellRiskCodes = new Set((cell?.riskFlags ?? []).map((f) => f.code));
      const hasScopeOrRevisionBlocker =
        cellRiskCodes.has('OUT_OF_CURRENT_SCOPE') ||
        cellRiskCodes.has('REQUIREMENT_CHANGED') ||
        cellRiskCodes.has('SCOPE_UNVERIFIED') ||
        Boolean(cell?.requirementChangedSinceScope) ||
        (cell !== undefined && !cell.inCurrentScope);
      if (!column.completeness.hasTechAgreementDoc || hasScopeOrRevisionBlocker) {
        continue;
      }
      const missing = cell?.missingRequiredChildNote;
      for (const line of column.lines) {
        const link = line.itemLinks.find(
          (l) =>
            l.projectItemId === item.id && ['supply_primary', 'supply_included'].includes(l.coverageRole),
        );
        if (
          !link ||
          (['single_item','bundle_total'].includes(line.pricingRole) && (line.supplierLineTotalMinor == null
            ? line.pricingRole !== 'single_item' || !isPositiveDecimal(line.unitPriceDecimal)
            : BigInt(line.supplierLineTotalMinor) <= 0n)) ||
          (line.deviationLevel && !['normal','conforming'].includes(line.deviationLevel)) ||
          line.hasLineCalcDiff ||
          hasUnlockableMandatoryFeeForAward(
            line,
            item.id,
            column.lines,
            graphByVersionId.get(column.proposalVersionId),
          ) ||
          line.responseType !== 'offered' ||
          !['single_item', 'free_of_charge', 'bundle_total', 'included_in_line'].includes(line.pricingRole)
        )
          continue;
        if (line.pricingRole === 'bundle_total') {
          const peerIds = new Set<string>([
            ...(line.groupItemIds ?? []),
            ...((line.groupItemIds?.length ?? 0) === 0
              ? (line.groupCodes ?? []).flatMap((code) => {
                  const found = itemByCode.get(code.trim());
                  return found ? [found.id] : [];
                })
              : []),
            ...line.itemLinks
              .filter((lk) => lk.coverageRole !== 'info_reference')
              .map((lk) => lk.projectItemId),
          ]);
          const blockedPeers: string[] = [];
          for (const peerId of peerIds) {
            const peer = itemById.get(peerId);
            if (!peer) continue;
            if (peer.status !== 'active') {
              blockedPeers.push(`${peer.itemCode}（已停用）`);
              continue;
            }
            const peerCell = byId.get(peerId)?.cellsByVersionId[column.proposalVersionId];
            const peerRisks = new Set((peerCell?.riskFlags ?? []).map((f) => f.code));
            if (
              peerRisks.has('REQUIREMENT_CHANGED') ||
              peerRisks.has('OUT_OF_CURRENT_SCOPE') ||
              peerRisks.has('SCOPE_UNVERIFIED') ||
              Boolean(peerCell?.requirementChangedSinceScope)
            ) {
              blockedPeers.push(`${peer.itemCode}（清单有改待核）`);
            }
          }
          const cellBundleBlocker = (cell?.awardBlockers ?? []).find((b) =>
            b.startsWith('合报关联设备'),
          );
          if (blockedPeers.length > 0 || cellBundleBlocker) {
            const noteKey = `${column.proposalVersionId}:${line.id}`;
            if (!blockedBundleSeen.has(noteKey)) {
              blockedBundleSeen.add(noteKey);
              const detail =
                blockedPeers.length > 0
                  ? blockedPeers.join('、')
                  : (cellBundleBlocker ?? '关联设备有变更');
              blockedBundleNotes.push(
                `${brief(column)}「${line.supplierItemName}」：${detail}`,
              );
            }
            continue;
          }
        }
        const offered = link.offeredQtyNum ?? line.quantityNum;
        if (!offered || !/^\d+(\.\d+)?$/.test(offered) || rev.unit !== (line.confirmedUnit || link.offeredUnit || line.unit))
          continue;
        choices.push({ column, line, item, missing, offered: remaining(offered, []), balance, unit: rev.unit });
      }
    }
  }
  const find = (p: Picked) =>
    choices.find(
      (c) =>
        c.line.id === p.lineId &&
        c.item.id === p.itemId &&
        c.column.proposalVersionId === p.versionId &&
        c.item.currentRevisionId === p.revisionId,
    );
  const select = (c: Choice): Picked => ({
    itemId: c.item.id,
    versionId: c.column.proposalVersionId,
    lineId: c.line.id,
    revisionId: c.item.currentRevisionId!,
    qty: remaining(c.offered, [c.balance]) === '0' ? c.offered : c.balance,
  });
  const change = (p: Picked[]) => {
    setPreview(null);
    set(p);
    sessionStorage.setItem(key, JSON.stringify(p));
  };
  const prepare = (payload: AwardChange[]) => {
    setIdem(generateIdempotencyKey('award'));
    setPreview(payload);
  };
  const perVendor = new Map<ComparisonColumnView, bigint>(),
    sums = new Map<string, bigint>(),
    seen = new Set<string>();
  let invalid = false;
  let needsBasis = false;
  for (const p of picks) {
    const c = find(p);
    if (!c) {
      invalid = true;
      continue;
    }
    if (c.missing && !p.independentBasis?.trim()) needsBasis = true;
    const value = total(c, p.qty);
    if (
      value == null ||
      !/^\d+(\.\d+)?$/.test(p.qty) ||
      !/[1-9]/.test(p.qty) ||
      remaining(p.qty, [c.offered]) !== '0'
    ) {
      invalid = true;
      continue;
    }
    if (seen.has(p.lineId)) continue;
    seen.add(p.lineId);
    const k = c.column.currency + '/' + c.column.minorUnit;
    perVendor.set(c.column, (perVendor.get(c.column) ?? 0n) + BigInt(value));
    sums.set(k, (sums.get(k) ?? 0n) + BigInt(value));
  }
  const conditions = new Set<string>();
  for (const col of columns) {
    const colPicks = picks.filter((p) => p.versionId === col.proposalVersionId);
    if (!colPicks.length) continue;
    const basePicked = new Set(colPicks.map((p) => p.lineId));
    const { blockingMessages } = evaluateAwardColumnConditions(
      col,
      basePicked,
      graphByVersionId.get(col.proposalVersionId),
      colPicks.map((p) => ({ lineId: p.lineId, itemId: p.itemId })),
    );
    for (const msg of blockingMessages) {
      conditions.add(msg);
    }
  }
  function toggleChoice(c: Choice, selected?: Picked) {
    if (selected) {
      change(picks.filter((x) => x !== selected));
      return;
    }
    try {
      change(chooseOffer(picks, select(c), c.balance));
    } catch {
      toast.error('请先补全当前设备的试算数量');
    }
  }
  // 同所属机组共用配套黄牌轻提醒：不阻断合法拆标，但醒目提醒尚未锁满余量的组内共用配套
  const sharedAccessoryReminders = React.useMemo(() => {
    if (!picks.length) return [] as string[];
    const pickedItemIds = new Set(picks.map((p) => p.itemId));
    const itemMap = new Map(fullItems.map((it) => [it.id, it]));
    const pickedGroups = new Set<string>();
    for (const p of picks) {
      const ag = (itemMap.get(p.itemId)?.assemblyGroup ?? '').trim();
      if (ag) pickedGroups.add(ag);
    }
    if (!pickedGroups.size) return [] as string[];
    const warnings: string[] = [];
    for (const ag of pickedGroups) {
      const missingShared = fullItems.filter((it) => {
        if (it.status !== 'active' || it.parentId || it.itemRole !== 'accessory') return false;
        if ((it.assemblyGroup ?? '').trim() !== ag) return false;
        if (pickedItemIds.has(it.id)) return false;
        const qtyNum = it.currentRevision?.quantityNum;
        if (!qtyNum) return true;
        const bal = remaining(
          qtyNum,
          active.flatMap((a) => a.entries.filter((e) => e.itemId === it.id).map((e) => e.qty)),
        );
        return bal !== '0';
      });
      if (missingShared.length > 0) {
        warnings.push(
          `机组「${ag}」尚有 ${missingShared.length} 项未锁共用配套：${missingShared.map((x) => `${x.itemCode} ${x.currentRevision?.name ?? ''}`.trim()).join('、')}（可按需拆标或一并勾选）`,
        );
      }
    }
    return warnings;
  }, [picks, fullItems, active]);

  // 按所属机组整理整组一键锁定入口（避免人工逐条勾选 15+ 项浮选机组明细）
  const assemblyGroupLockOptions = React.useMemo(() => {
    const groups = new Map<string, ProjectItemDto[]>();
    for (const it of items) {
      if (it.status !== 'active' || it.itemKind !== 'demand') continue;
      const ag = (it.assemblyGroup ?? '').trim();
      if (!ag) continue;
      const list = groups.get(ag) ?? [];
      list.push(it);
      groups.set(ag, list);
    }
    const result: Array<{
      groupName: string;
      totalCount: number;
      vendorOptions: Array<{
        column: ComparisonColumnView;
        availableChoices: Choice[];
        allCovered: boolean;
        totalMinor: bigint | null;
      }>;
    }> = [];
    for (const [groupName, members] of groups.entries()) {
      const memberIds = new Set(members.map((m) => m.id));
      const vendorOptions: Array<{
        column: ComparisonColumnView;
        availableChoices: Choice[];
        allCovered: boolean;
        totalMinor: bigint | null;
      }> = [];
      for (const col of columns) {
        const colChoices = choices.filter(
          (c) => c.column === col && memberIds.has(c.item.id) && c.balance !== '0',
        );
        if (!colChoices.length) continue;
        // 每个条目取第一个可锁行（避免同一条目的重复报价行冲突）
        const uniqByItem = new Map<string, Choice>();
        for (const ch of colChoices) {
          if (!uniqByItem.has(ch.item.id)) uniqByItem.set(ch.item.id, ch);
        }
        const availableChoices = [...uniqByItem.values()];
        const seenLineIds = new Set<string>();
        let sumMinor: bigint | null = 0n;
        for (const ch of availableChoices) {
          if (seenLineIds.has(ch.line.id)) continue;
          seenLineIds.add(ch.line.id);
          const pickQty = remaining(ch.offered, [ch.balance]) === '0' ? ch.offered : ch.balance;
          const v = total(ch, pickQty);
          if (v == null) {
            sumMinor = null;
            break;
          }
          sumMinor += BigInt(v);
        }
        vendorOptions.push({
          column: col,
          availableChoices,
          allCovered: availableChoices.length === members.length,
          totalMinor: sumMinor,
        });
      }
      if (vendorOptions.length > 0) {
        result.push({ groupName, totalCount: members.length, vendorOptions });
      }
    }
    return result;
  }, [items, columns, choices]);

  const lockWholeAssemblyGroup = (groupName: string, targetChoices: Choice[]) => {
    const targetItemIds = new Set(targetChoices.map((c) => c.item.id));
    let nextPicks = picks.filter((p) => !targetItemIds.has(p.itemId));
    for (const ch of targetChoices) {
      try {
        nextPicks = chooseOffer(nextPicks, select(ch), ch.balance);
      } catch {
        toast.error(`机组「${groupName}」条目 ${ch.item.itemCode} 缺少试算数量，请手动核对`);
        return;
      }
    }
    change(nextPicks);
  };

  const prepareLock = () => {
    const ids = [...new Set(picks.map((p) => p.versionId))];
    if (previous && ids.length !== 1) {
      toast.error('改锁一次只调整原厂一份报价');
      return;
    }
    prepare(
      ids.map((versionId) => ({
        action: previous ? 'replace' : 'lock',
        versionId,
        previousId: previous?.id,
        expectedLockVersion: previous?.lockVersion,
        entries: picks.filter((x) => x.versionId === versionId),
        note,
        released,
      })),
    );
  };
  if (query.isError)
    return (
      <div>
        {extractApiErrorMessage(query.error, '读取失败')} <button onClick={close}>返回</button>
      </div>
    );
  if (query.isLoading) return <div>正在核对可锁数量…</div>;
  return (
    <section className="rounded-lg border bg-white p-3 space-y-3 text-sm">
      <header className="flex flex-wrap gap-3 items-center">
        <b>采购锁定</b>
        <span>试算不占数量 · 按实际报价版本锁定</span>
        <Button variant="outline" size="sm" className="ml-auto" onClick={close}>
          退出锁定
        </Button>
      </header>
      {heldColumns.length > 0 && (
        <div
          role="alert"
          className="rounded-md border border-m-danger-border bg-m-danger-bg px-3 py-2 text-xs text-m-danger space-y-1"
        >
          <div className="font-semibold">以下报价未通过整单完整性核验，已禁止锁定：</div>
          {heldColumns.map(({ column, hold }) => (
            <div key={column.proposalVersionId}>
              {brief(column)}：{hold}
            </div>
          ))}
        </div>
      )}
      {blockedBundleNotes.length > 0 && (
        <div
          role="alert"
          className="rounded-md border border-m-pending-border bg-m-pending-bg px-3 py-2 text-xs text-m-pending space-y-1"
        >
          <div className="font-semibold">以下整套/合报行因关联设备清单变动或已停用，暂禁止锁定：</div>
          {blockedBundleNotes.map((msg) => (
            <div key={msg}>{msg}</div>
          ))}
        </div>
      )}
      {saved.map((a) => (
        <details key={a.id} className="border-b pb-2">
          <summary className="cursor-pointer py-2">
            {a.supplier} · {formatRoundVersion(a.round, a.version)} ·{' '}
            {a.withdrawn ? '已撤回' : a.commitment ? '已对外确认' : '已锁定'} · {a.entries.length} 项
          </summary>
          {a.entries.map((e) => (
            <div key={e.itemId}>
              {e.code}　{formatQtyWithUnit(e.qty, e.unit)}　{formatMinorMoney(e.amount, e.minorUnit, e.currency)}
              {e.independentBasis && <p>单买依据　{e.independentBasis}</p>}
            </div>
          ))}
          <p>
            {a.date} · {a.actor}　{a.commitment} {a.withdrawn} {a.withdrawnBy} {a.reason} {a.released}
          </p>
          {!a.withdrawn && !preview && (
            <div className="flex flex-wrap items-center gap-2">
              <input
                placeholder="说明或订单编号"
                className="rounded-md border px-3 py-2"
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
              {a.commitment ? (
                <input
                  placeholder="实际解除或更正结果"
                  className="rounded-md border px-3 py-2"
                  value={released}
                  onChange={(e) => setReleased(e.target.value)}
                />
              ) : (
                <Button
                  variant="outline"
                  disabled={!note.trim()}
                  onClick={() =>
                    prepare([
                      { action: 'commit', previousId: a.id, expectedLockVersion: a.lockVersion, note },
                    ])
                  }
                >
                  登记对外确认
                </Button>
              )}
              <Button
                variant="outline"
                disabled={!!a.commitment && !released.trim()}
                onClick={() =>
                  prepare([
                    {
                      action: 'release',
                      previousId: a.id,
                      expectedLockVersion: a.lockVersion,
                      note,
                      released,
                    },
                  ])
                }
              >
                撤回锁定
              </Button>
              {(() => {
                const isEligibleCol = (c: ComparisonColumnView) =>
                  Boolean(
                    c.currentResponse &&
                      !c.hasNewerVersion &&
                      !c.isExpired &&
                      !readIntegrityHold(c),
                  );
                const sameVersionCol = columns.find(
                  (c) => c.proposalVersionId === a.versionId && isEligibleCol(c),
                );
                const postAwardNewerCol =
                  sameVersionCol ??
                  columns.find(
                    (c) =>
                      (a.proposalId
                        ? c.proposalId === a.proposalId
                        : c.invitationId === a.invitationId) && isEligibleCol(c),
                  );
                if (!postAwardNewerCol) return null;
                const isNewerVersion = postAwardNewerCol.proposalVersionId !== a.versionId;
                return (
                  <Button
                    variant="outline"
                    onClick={() => {
                      setPrevious(a);
                      if (!isNewerVersion) {
                        change(a.entries.map((e) => ({ ...e, versionId: a.versionId })));
                        return;
                      }
                      const nextPicks: Picked[] = [];
                      for (const entry of a.entries) {
                        const hit = choices.find(
                          (c) =>
                            c.column.proposalVersionId === postAwardNewerCol.proposalVersionId &&
                            c.item.id === entry.itemId,
                        );
                        if (!hit) continue;
                        // 扣除同项已生效的其他锁定余量（排除正在被替换的当前锁定 a 本身）
                        const otherLockedQtys = saved
                          .filter((s) => !s.withdrawn && s.id !== a.id)
                          .flatMap((s) =>
                            s.entries.filter((e) => e.itemId === entry.itemId).map((e) => e.qty),
                          );
                        const availBal = hit.item.currentRevision?.quantityNum
                          ? remaining(hit.item.currentRevision.quantityNum, otherLockedQtys)
                          : hit.balance;
                        if (availBal === '0') continue;
                        const maxAllowed =
                          remaining(hit.offered, [availBal]) === '0' ? hit.offered : availBal;
                        const pickQty =
                          remaining(entry.qty, [maxAllowed]) === '0' ? entry.qty : maxAllowed;
                        nextPicks.push({
                          itemId: hit.item.id,
                          versionId: postAwardNewerCol.proposalVersionId,
                          lineId: hit.line.id,
                          revisionId: hit.item.currentRevisionId!,
                          qty: pickQty,
                          ...(entry.independentBasis
                            ? { independentBasis: entry.independentBasis }
                            : {}),
                        });
                      }
                      change(nextPicks);
                    }}
                  >
                    {isNewerVersion
                      ? `调整锁定（改用 ${formatRoundVersion(postAwardNewerCol.roundNo ?? a.round, postAwardNewerCol)}）`
                      : '调整锁定'}
                  </Button>
                );
              })()}
            </div>
          )}
        </details>
      ))}
      {previous && (
        <div className="rounded-md border border-m-pending-border bg-m-pending-bg px-3 py-2 space-y-2 text-xs text-m-pending">
          <div className="flex flex-wrap items-center gap-2">
            <span>
              正在调整 <b>{previous.supplier}</b>，提交后覆盖整份锁定。
            </span>
            <button
              type="button"
              className="underline text-slate-700 hover:text-slate-950"
              onClick={() => {
                change([]);
                setPrevious(undefined);
              }}
            >
              取消调整
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              placeholder="调整说明或订单编号"
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
            {previous.commitment && (
              <input
                placeholder="原锁定已对外确认，须填写实际解除或更正结果"
                aria-label="原锁定已对外确认的实际解除或更正结果"
                className="min-w-[260px] flex-1 rounded-md border border-m-pending-border bg-white px-2.5 py-1.5 text-xs text-slate-900"
                value={released}
                onChange={(e) => setReleased(e.target.value)}
              />
            )}
          </div>
        </div>
      )}
      {!preview && (
        <p className="text-xs text-zinc-600">
          已选满时点另一厂即可换厂。要拆量，先调小原厂数量，再选另一厂补余量。
        </p>
      )}
      {!preview && assemblyGroupLockOptions.length > 0 && (
        <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 space-y-1.5 text-xs">
          <div className="font-semibold text-slate-800">成套机组一键整组锁定：</div>
          {assemblyGroupLockOptions.map((grp) => (
            <div key={grp.groupName} className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-slate-700">
                {grp.groupName}（{grp.totalCount} 项）
              </span>
              {grp.vendorOptions.map((opt) => (
                <button
                  key={`${grp.groupName}-${opt.column.proposalVersionId}`}
                  type="button"
                  onClick={() => lockWholeAssemblyGroup(grp.groupName, opt.availableChoices)}
                  className={
                    opt.allCovered
                      ? 'rounded border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-800 hover:bg-slate-100'
                      : 'rounded border border-m-pending-border bg-m-pending-bg px-2 py-1 text-xs text-m-pending hover:bg-m-pending-bg'
                  }
                >
                  整组锁给 {opt.column.supplierName}
                  {opt.totalMinor != null
                    ? ` · ${formatMinorMoney(opt.totalMinor.toString(), opt.column.minorUnit, opt.column.currency)}`
                    : ''}
                  {opt.allCovered ? '' : `（${opt.availableChoices.length}/${grp.totalCount} 项）`}
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
      {!preview && (
        <div className="max-h-[50vh] overflow-auto">
          <table className="w-full text-xs text-left [&_td]:p-2 [&_th]:p-2 [&_tr]:border-b">
            <thead className="sticky top-0 z-10 bg-zinc-100">
              <tr>
                <th className="sticky left-0 bg-zinc-100">采购编号 / 设备</th>
                {columns.map((c) => (
                  <th key={c.proposalVersionId}>
                    {brief(c)}
                    <button
                      className="block py-2 text-zinc-600 hover:text-zinc-950 hover:underline"
                      onClick={() => {
                        const available = choices.filter((x) => x.column === c && x.balance !== '0');
                        change([
                          ...picks.filter((p) => !available.some((x) => x.item.id === p.itemId)),
                          ...available.map(select),
                        ]);
                      }}
                    >
                      选用本列
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(() => {
                const selectableItems = items.filter((i) => choices.some((c) => c.item.id === i.id));
                const seenAg = new Set<string>();
                return selectableItems.flatMap((item) => {
                  const ag = (item.assemblyGroup ?? '').trim();
                  const showAgBand = Boolean(ag) && !seenAg.has(ag);
                  if (showAgBand) seenAg.add(ag);
                  const isSub = Boolean(item.parentId);
                  const isSharedAcc = Boolean(ag) && !isSub && item.itemRole === 'accessory';
                  const trs: React.ReactNode[] = [];
                  if (showAgBand) {
                    trs.push(
                      <tr key={`ag-${item.id}`} className="bg-slate-50">
                        <td
                          colSpan={columns.length + 1}
                          className="sticky left-0 bg-slate-50 font-semibold text-slate-800"
                        >
                          <span className="mr-1.5 rounded border border-slate-300 bg-white px-1.5 py-0 text-xs font-semibold text-slate-700">
                            机组
                          </span>
                          {ag}
                        </td>
                      </tr>,
                    );
                  }
                  trs.push(
                    <tr key={item.id}>
                        <td
                          className={
                            'sticky left-0 min-w-36 ' +
                            (ag
                              ? isSub
                                ? 'bg-slate-100/70 pl-6'
                                : 'bg-slate-50/70 pl-4'
                              : isSub
                                ? 'bg-slate-50/70 pl-4'
                                : 'bg-white')
                          }
                        >
                          <div className="text-zinc-600">
                            {isSub ? '└ ' : isSharedAcc ? '· ' : ''}
                            {item.itemCode}
                            {isSharedAcc ? ' · 共用配套' : ''}
                          </div>
                          <strong>{item.currentRevision?.name}</strong>
                        </td>
                        {columns.map((col) => (
                          <td key={col.proposalVersionId}>
                            {choices
                              .filter((c) => c.item === item && c.column === col)
                              .map((c) => {
                                const p = picks.find((x) => x.lineId === c.line.id && x.itemId === item.id);
                                return (
                                  <div key={c.line.id} className="min-w-40">
                                    <label>
                                      <input
                                        type="checkbox"
                                        checked={!!p}
                                        disabled={!p && c.balance === '0'}
                                        onChange={() => toggleChoice(c, p)}
                                      />{' '}
                                      报 {c.offered} {c.unit} · 余 {c.balance}
                                    </label>
                                    {c.line.allocatedByBuyer && <p className="text-xs text-m-pending">我方拆价，须按原报整行采用</p>}
                                    {c.missing && (
                                      <div className="text-xs text-m-pending">
                                        {c.missing}。仅单买主机时须有厂家依据。
                                        {p && <textarea maxLength={4000} aria-label={'独立采购依据 ' + item.itemCode}
                                          className="w-full rounded border p-1 text-zinc-900" placeholder="填写厂家确认单买的依据和出处"
                                          value={p.independentBasis ?? ''}
                                          onChange={e => change(picks.map(x => x === p ? {...p, independentBasis: e.target.value} : x))} />}
                                      </div>
                                    )}
                                    {p && (
                                      <input
                                        className="rounded-md border w-16 p-1 ml-1"
                                        aria-label={'锁定数量 ' + item.itemCode}
                                        value={p.qty}
                                        onChange={(e) =>
                                          change(picks.map((x) => (x === p ? { ...p, qty: e.target.value } : x)))
                                        }
                                      />
                                    )}
                                    <div className="font-semibold tabular-nums">
                                      {formatMinorMoney(
                                        total(c, p?.qty ?? c.offered),
                                        col.minorUnit,
                                        col.currency,
                                      )}{' '}
                                      {c.line.pricingRole === 'bundle_total' ? '整套' : ''}
                                    </div>
                                  </div>
                                );
                              })}
                          </td>
                        ))}
                      </tr>,
                  );
                  return trs;
                });
              })()}
            </tbody>
          </table>
          {!choices.length && <p>暂无可选明细，请核对当前范围、实报数量、单位与版本。</p>}
        </div>
      )}
      {perVendor.size > 1 && (
        <div className="flex flex-wrap gap-3">
          {Array.from(perVendor, ([c, v]) => (
            <span key={c.proposalVersionId}>
              {brief(c)}　{formatMinorMoney(v.toString(), c.minorUnit, c.currency)}
            </span>
          ))}
        </div>
      )}
      <p>
        锁定试算 · 已选 {picks.length} 项　{' '}
        {Array.from(sums, ([k, v]) =>
          formatMinorMoney(v.toString(), Number(k.split('/')[1]), k.split('/')[0]),
        ).join(' · ')}
        　含已选设备及显式绑定必配费，不含其他独立费用或折扣
      </p>
      {Array.from(conditions).map(reason => <p className="text-m-pending" key={reason}>{reason}</p>)}
      {sharedAccessoryReminders.map((msg) => (
        <p className="rounded border border-m-pending-border bg-m-pending-bg px-2.5 py-1.5 text-xs text-m-pending" key={msg}>
          提醒：{msg}
        </p>
      ))}
      {invalid && <p className="text-m-danger">草稿中的版本、范围或数量已变化，请重新核对。</p>}
      {previous?.commitment && !released.trim() && (
        <p className="text-m-pending text-xs">
          原锁定已登记对外确认，请在上方填写“实际解除或更正结果”后再核对锁定。
        </p>
      )}
      {!preview ? (
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => change([])}>
            清空试算
          </Button>
          <Button
            disabled={
              invalid ||
              conditions.size > 0 ||
              needsBasis ||
              !picks.length ||
              Boolean(previous?.commitment && !released.trim()) ||
              query.isFetching
            }
            onClick={prepareLock}
          >
            核对锁定
          </Button>
        </div>
      ) : (
        <div className="space-y-2">
          {preview[0].entries && <p>锁定后该条询价结束，未勾选的项目不占数量。</p>}
          {preview.map((x, i) => {
            const previewSeenLineIds = new Set<string>();
            return (
            <div key={i}>
              {x.entries ? (
                x.entries.map((e) => {
                  const c = find({ ...e, versionId: x.versionId! });
                  if (!c) return <p key={e.itemId}>报价或需求已变化，请重新核对</p>;
                  const isDuplicateBundleEntry = previewSeenLineIds.has(e.lineId);
                  previewSeenLineIds.add(e.lineId);
                  const displayMinor = isDuplicateBundleEntry ? '0' : total(c, e.qty);
                  return (
                    <div key={e.itemId}>
                      {brief(c.column)} · {c.item.itemCode} · {formatQtyWithUnit(e.qty, c.unit)} ·{' '}
                      {isDuplicateBundleEntry
                        ? `${formatMinorMoney(displayMinor, c.column.minorUnit, c.column.currency)}（含于同整套行，不重复计价）`
                        : formatMinorMoney(displayMinor, c.column.minorUnit, c.column.currency)}{' '}
                      · {c.column.documentLinks?.map((d) => d.fileName).join('、') || '待补报价原件'}
                      {e.independentBasis && <p>单买依据　{e.independentBasis}</p>}
                    </div>
                  );
                })
              ) : (
                <div>
                  {saved.find((a) => a.id === x.previousId)?.supplier} ·{' '}
                  {x.action === 'release' ? '撤回后释放以下数量' : '登记对外确认'} {x.note} {x.released}
                  {saved
                    .find((a) => a.id === x.previousId)
                    ?.entries.map((e) => (
                      <div key={e.itemId}>
                        {e.code} {formatQtyWithUnit(e.qty, e.unit)}
                      </div>
                    ))}
                </div>
              )}
            </div>
            );
          })}
          <Button variant="outline" disabled={mutation.isPending} onClick={() => setPreview(null)}>
            返回调整
          </Button>{' '}
          <Button
            disabled={mutation.isPending || query.isFetching || ((invalid || conditions.size > 0 || needsBasis) && !!preview[0].entries)}
            onClick={() => mutation.mutate(preview)}
          >
            {preview[0].action === 'release'
              ? '确认撤回'
              : preview[0].action === 'commit'
                ? '确认登记'
                : '确认锁定'}
          </Button>
        </div>
      )}
    </section>
  );
}
