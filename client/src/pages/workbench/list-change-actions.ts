import type { ListChangeImpactItemDto as Impact, QuoteLineDto } from '@shared/api.interface';
import type { ReviewTask } from '@shared/review';

export function revisionTargets(items: readonly Impact[], versionId: string, revoke = false) {
  if (!items.length || !versionId) throw Error('请选择本版设备');
  return items.map((item) => {
    const expectedRevisionId = revoke ? item.acceptedRevisionId
      : item.changeType === 'deactivated' ? 'inactive_acknowledged' : item.currentRevisionId;
    if (item.proposalVersionId !== versionId || !expectedRevisionId ||
        Boolean(item.accepted) !== revoke || (!revoke && item.requoteSent)) {
      throw Error('设备状态已变化，请刷新后重试');
    }
    return { projectItemId: item.projectItemId, expectedRevisionId };
  });
}

export function groupListChanges(
  items: readonly Impact[], tasks: readonly ReviewTask[],
  lines: readonly Pick<QuoteLineDto, 'id' | 'itemLinks' | 'groupItemIds'>[] = [],
) {
  const covered = new Map<string, ReviewTask>();
  const pending: Impact[] = [];
  const requoteSent: Impact[] = [];
  const accepted: Impact[] = [];
  const suggested: string[] = [];
  for (const item of items) {
    if (item.accepted) { accepted.push(item); continue; }
    const id = item.projectItemId;
    let blocked = false;
    for (const task of tasks) {
      if (task.status === 'resolved' || task.status === 'accepted_deviation') continue;
      const ctx = task.context;
      const refs = task.refs ?? [];
      const version = ctx?.versionId || refs.find((r) => r.refRole === 'raised_on_version')?.proposalVersionId;
      if (version && version !== item.proposalVersionId) continue;
      const lineIds = ctx?.lineIds?.length ? ctx.lineIds : ctx?.lineId ? [ctx.lineId] : [];
      const ids = [...(ctx?.itemIds ?? []), ...refs.flatMap((r) => r.projectItemId ? [r.projectItemId] : [])];
      const isUnanchored = !ids.length && !lineIds.length && !ctx?.itemCodes?.length && !task.itemCodes?.length;
      if (!ctx?.listChangeRequote) {
        if (isUnanchored && ctx?.blocking) blocked = true;
        continue;
      }
      const linked = ids.length ? ids.includes(id) : lineIds.length
        ? lines.some((l) => lineIds.includes(l.id) && (
            l.itemLinks.some((link) => link.projectItemId === id) || Boolean(l.groupItemIds?.includes(id))
          ))
        : (ctx?.itemCodes ?? task.itemCodes)?.includes(item.itemCode);
      if (linked || (isUnanchored && Boolean(version))) {
        covered.set(id, task);
        break;
      }
    }
    if (covered.has(id)) continue;
    if (item.requoteSent) {
      requoteSent.push(item);
      continue;
    }
    pending.push(item);
    if (!blocked) suggested.push(id);
  }
  return { covered, pending, requoteSent, accepted, suggested };
}

export function scopeOptions(items: readonly Impact[], sentIds: readonly string[]) {
  const sent = new Set(sentIds);
  return items.flatMap((it) => !it.accepted && !it.requoteSent && it.changeType !== 'deactivated' &&
    it.currentRevisionId && sent.has(it.projectItemId)
    ? [{ code: it.itemCode, revisionNo: it.currentRevisionNo,
         update: { projectItemId: it.projectItemId, itemRequirementRevisionId: it.currentRevisionId } }]
    : []);
}
