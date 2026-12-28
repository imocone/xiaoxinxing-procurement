/** 外部版本号不包含我方录入修订序号。 */
type Version = { supplierVersionNo: number; proposalCode?: string | null };
export function formatVersionTag(v: number | Version) {
  return 'v' + (typeof v === 'number' ? v : v.supplierVersionNo);
}

export function formatProposalVersion(v: Version, multiProposal = false) {
  return (multiProposal && v.proposalCode ? v.proposalCode + ' · ' : '') + formatVersionTag(v);
}

export function formatRoundVersion(roundNo: number, v: number | Version) {
  return 'R' + roundNo + '·' + formatVersionTag(v);
}

export function formatRevisionBadge(entryRevision: number) {
  return entryRevision > 1 ? '录入更正 #' + entryRevision : '';
}

export function formatRecordedVersion(
  v: Version & { entryRevision: number },
  roundNo?: number,
  multiProposal = false,
) {
  const tag = roundNo ? formatRoundVersion(roundNo, v) : formatProposalVersion(v, multiProposal);
  return [tag, formatRevisionBadge(v.entryRevision)].filter(Boolean).join(' · ');
}

export function versionSourceHint(
  v: {
    triggerType?: import('./contracts/enums').ProposalTriggerType;
    recordChangeNote?: string | null;
    entryRevision: number;
  },
  frozen = false,
) {
  if (frozen || !v.triggerType) return undefined;
  const label = {
    initial_quote: '首次报价',
    post_append_rebid: '范围调整后重报',
    clarification_revision: '澄清回复',
    supplier_voluntary_revision: '主动更新',
  }[v.triggerType];
  const note = v.recordChangeNote?.trim().replace(/\s+/g, ' ');
  return [
    label,
    formatRevisionBadge(v.entryRevision),
    note && note.length > 80 ? note.slice(0, 80) + '…' : note,
  ]
    .filter(Boolean)
    .join(' · ');
}
