import type { CorrespondenceDto, DocumentDto } from '@shared/api.interface';
import { formatVersionTag } from '@shared/version-format';
import type { LiveQuoteContext } from './useQuoteContext';

export function exchangeTabs(c: LiveQuoteContext, draft: boolean) {
  const request = c.outboundRequest;
  const ours = !request
    ? null
    : request.eventType === 'scope_change'
      ? '我方修正信息'
      : request.eventType === 'clarification_out' || request.eventType === 'follow_up'
        ? '我方澄清信息'
        : '我方询价信息';
  const quote = c.viewingVersion
    ? '报价单 ' + formatVersionTag(c.viewingVersion)
    : c.episodeKind === 'supplier_update'
      ? '厂家来件 · 待录'
      : c.episodeKind === 'oral_only'
        ? '厂家回复'
        : draft
          ? '报价草稿'
          : '录入报价';
  return { ours, quote };
}

const channels: Record<string, string> = {
  wechat: '微信',
  phone: '电话',
  letter: '书面',
  email: '邮件',
  portal: '平台',
  other: '其他',
};

export function exchangeDate(raw: string, full = false) {
  const date = new Date(raw);
  return raw.length === 10
    ? full
      ? raw
      : raw.slice(5).replace('-', '/')
    : date.toLocaleString('zh-CN', {
        year: full ? 'numeric' : undefined,
        month: '2-digit',
        day: '2-digit',
        hour: full ? '2-digit' : undefined,
        minute: full ? '2-digit' : undefined,
      });
}

export function exchangeTime(record: CorrespondenceDto, full = false) {
  const day = exchangeDate(record.occurredAt ?? record.createdAt, full);
  return [day, channels[record.channel ?? '']].filter(Boolean).join(' ');
}

export function exchangeMeta(c: LiveQuoteContext, canViewPrice: boolean) {
  const { outboundRequest: request, primaryCorrespondence: receipt, viewingVersion: version } = c;
  const single = c.episodeKind === 'supplier_update';
  if (c.unavailable || (!request && !receipt && !version) || (single && !canViewPrice)) return null;
  const sent =
    request?.eventType === 'initial_rfq'
      ? '我方发询'
      : request?.eventType === 'scope_change'
        ? '我方修正'
        : '我方澄清';
  const reply = version
    ? version.supplierVersionNo === 1
      ? '厂家首报'
      : '厂家改报'
    : c.episodeKind === 'oral_only'
      ? '厂家回复'
      : '厂家来件';
  const title = single
    ? '厂家主动更新'
    : !request
      ? reply
      : sent + (receipt || version ? ' → ' + reply : '');
  const time = [
    request && exchangeTime(request) + '发出',
    receipt && exchangeTime(receipt) + (request ? '收件' : ''),
  ]
    .filter(Boolean)
    .join(' / ');
  // 更正原因仅属于录入历史，不能当成厂家本次改报说明。
  const note = canViewPrice
    ? [c.externalVersion?.recordChangeNote, receipt?.summary, request?.summary]
        .map((text) => text?.trim().replace(/\s+/g, ' '))
        .find(
          (text) =>
            text &&
            !/^收到厂家原件[：:]/.test(text) &&
            !/\.(pdf|docx?|xlsx?|png|jpe?g|zip|rar|dwg)\b/i.test(text),
        )
    : undefined;
  return { title, time, note };
}

export function exchangeFiles(
  c: LiveQuoteContext,
  inbound: DocumentDto[],
  outbound: DocumentDto[],
  records: CorrespondenceDto[],
) {
  const sent = new Set([c.outboundRequest?.id, c.scopeId].filter(Boolean));
  const sentIds = new Set(
    c.outboundRequest
      ? records
          .filter(
            (r) =>
              r.direction !== 'inbound' &&
              r.deliveryStatus !== 'cancelled' &&
              (sent.has(r.id) || (!!r.supplementTo && sent.has(r.supplementTo))),
          )
          .flatMap((r) => r.documentIds)
      : [],
  );
  const v = c.viewingVersion;
  const linked = new Set([
    ...(v?.documentLinks.map((d) => d.documentId) ?? []),
    ...(v?.lines.map((line) => line.sourceDocumentId) ?? []),
  ]);
  const seen = new Set<string>();
  function group(name: string, docs: DocumentDto[]) {
    return {
      name,
      docs: docs.filter((d) => {
        if (seen.has(d.id)) return false;
        seen.add(d.id);
        return true;
      }),
    };
  }
  const received = group(
    v ? '本版新交 / 更新' : '本次来件',
    inbound.filter((d) => c.receivedDocs.includes(d.id)),
  );
  const groups = [
    received,
    group(
      '沿用上版有效原件',
      inbound.filter((d) => c.carriedDocs.includes(d.id)),
    ),
    group(
      '本版原件',
      inbound.filter((d) => linked.has(d.id)),
    ),
    group(
      '我方发函附件',
      outbound.filter((d) => sentIds.has(d.id)),
    ),
  ].filter((g) => g.docs.length);
  return { groups, count: seen.size };
}
