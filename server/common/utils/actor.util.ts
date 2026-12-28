import { ForbiddenException, UnauthorizedException, BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { Request } from 'express';

export interface RequestActor {
  userId: string;
  userName: string;
  roles?: string[];
  isAdminRole?: boolean;
  appId?: string;
}

export const extractActor = (req: Request): RequestActor => {
  const ctx = req.userContext;
  const userId = ctx?.userId?.trim();
  if (!userId || userId === 'anonymous') throw new UnauthorizedException('请先登录');
  if (ctx?.userType === '_externalUser') {
    throw new ForbiddenException('外部联系人无权访问本系统');
  }
  const userName: string = ctx?.userName?.trim() || ctx?.userNameEn?.trim() || userId;
  const roles: string[] | undefined = Array.isArray(ctx?.roles) ? ctx.roles : undefined;
  const isAdminRole: boolean = Array.isArray(roles) && roles.includes('admin');
  return { userId, userName, roles, isAdminRole, appId: ctx?.appId };
};

export const todayInShanghai = (): string => {
  const formatter: Intl.DateTimeFormat = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(new Date());
};

export const isDateExpired = (validUntil: string | null | undefined): boolean => {
  if (!validUntil?.trim()) return false;
  const trimmed: string = validUntil.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return false;
  return trimmed < todayInShanghai();
};

export const toIsoString = (val: Date | string | null | undefined): string => {
  if (!val) return '';
  if (val instanceof Date) return val.toISOString();
  return String(val);
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 将 UUID 字符串数组安全格式化为 PostgreSQL 数组字面量 `{u1,u2}`，彻底规避 Drizzle `ANY(($1,$2)::uuid[])` 展开错误 */
export const toPgUuidArray = (ids: string[]): string => {
  const valid: string[] = ids.filter((id: string) => UUID_RE.test(id));
  return `{${valid.join(',')}}`;
};

const ENG_CODE_RE = /-(\d+)(?:[-.](\d+))?$/;

/** 工程位号自然排序（例如 QY-PSYX-CZS-107 < QY-PSYX-ZSJ-108 < QY-MFXK-QMJ-204 < QY-WJCL-NMJ-603 < QY-WJCL-NMJ-603-01） */
export const compareNaturalItemCode = (a: string, b: string): number => {
  const ma: RegExpExecArray | null = ENG_CODE_RE.exec(a.trim());
  const mb: RegExpExecArray | null = ENG_CODE_RE.exec(b.trim());
  if (ma && mb) {
    const numA: number = Number(ma[1]);
    const numB: number = Number(mb[1]);
    if (numA !== numB) return numA - numB;
    const subA: number = ma[2] ? Number(ma[2]) : -1;
    const subB: number = mb[2] ? Number(mb[2]) : -1;
    if (subA !== subB) return subA - subB;
  }
  return a.localeCompare(b, 'zh-CN', { numeric: true, sensitivity: 'base' });
};

export const mapPgCommandError = (err: unknown): never => {
  // Drizzle wraps the PG exception. The outer message contains SQL parameters.
  for (let depth = 0; depth < 5 && err instanceof Error && 'cause' in err && err.cause instanceof Error; depth++) {
    err = err.cause;
  }
  const rawMsg: string =
    err instanceof Error ? err.message : typeof err === 'string' ? err : '数据库操作失败';
  const pgCode: string | undefined =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : undefined;

  if (rawMsg.startsWith('FORBIDDEN:')) throw new ForbiddenException('无权办理此项操作');
  if (
    rawMsg.includes('IDEMPOTENCY_CONFLICT') ||
    rawMsg.includes('LOCK_CONFLICT') ||
    rawMsg.includes('SCOPE_CHAIN_CONFLICT') ||
    rawMsg.includes('DRAFT_CONFLICT') ||
    rawMsg.includes('TARGET_ROUND_CLOSED') ||
    rawMsg.includes('ALREADY_RESOLVED') ||
    rawMsg.includes('PACKAGE_ITEM_CONFLICT') ||
    rawMsg.includes('DOCUMENT_IN_USE') ||
    pgCode === '23505'
  ) {
    if (rawMsg.includes('ALREADY_RESOLVED')) {
      throw new ConflictException('该澄清问题已核验关闭，无需重复操作');
    }
    if (rawMsg.includes('PACKAGE_ITEM_CONFLICT')) {
      const detail: string = rawMsg.split('PACKAGE_ITEM_CONFLICT:')[1]?.trim() || rawMsg;
      throw new ConflictException(detail);
    }
    if (rawMsg.includes('DOCUMENT_IN_USE')) {
      const detail: string = rawMsg.split('DOCUMENT_IN_USE:')[1]?.trim() || rawMsg;
      throw new ConflictException(detail);
    }
    if (rawMsg.includes('LOCK_CONFLICT:')) {
      const detail: string = rawMsg.split('LOCK_CONFLICT:')[1]?.trim() || rawMsg;
      throw new ConflictException(detail);
    }
    throw new ConflictException(rawMsg);
  }
  if (rawMsg.includes('NOT_FOUND')) {
    const detail: string = rawMsg.split('NOT_FOUND:')[1]?.trim() || rawMsg;
    throw new NotFoundException(detail);
  }
  if (
    rawMsg.includes('PARENT_CYCLE') ||
    rawMsg.includes('MISSING_REVISION') ||
    rawMsg.includes('EMPTY_SCOPE') ||
    rawMsg.includes('EMPTY_ENTRIES') ||
    rawMsg.includes('SOURCE_SCOPE_REQUIRED') ||
    rawMsg.includes('SUPPLIER_EXCLUDED') ||
    rawMsg.includes('SUPPLIER_ELIMINATED') ||
    rawMsg.includes('INVALID_') ||
    rawMsg.includes('NO_BASE_VERSION') ||
    pgCode === '23503' ||
    pgCode === '23514'
  ) {
    const idx: number = rawMsg.indexOf(':');
    const detail: string =
      rawMsg.includes('INVALID_PACKAGE') && idx >= 0 ? rawMsg.slice(idx + 1).trim() : rawMsg;
    throw new BadRequestException(detail);
  }
  throw err;
};
