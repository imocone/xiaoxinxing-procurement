import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { McpContext } from '@lark-apaas/fullstack-nestjs-core';
import type { RequestActor } from '@server/common/utils/actor.util';

/**
 * 纯领域 MCP 业务错误，避免 handler 层直接运行时依赖 CJS 平台包，便于单测直接验证；
 * 在工具入口由 runMcpTool 统一转为平台 McpToolError。
 */
export class McpDomainError extends Error {
  readonly code: string;
  readonly data?: unknown;

  constructor(message: string, options: { code: string; data?: unknown }) {
    super(message);
    this.name = 'McpDomainError';
    this.code = options.code;
    this.data = options.data;
  }
}

export interface McpCallerIdentity {
  userId: string;
  userName: string | null;
  env: 'preview' | 'runtime' | null;
  actor: RequestActor;
}

/**
 * 从妙搭网关注入的 McpContext 解析当前登录用户身份。
 * 严格遵循平台契约：userName 为可选展示字段，缺失时不拒写且绝不用 userId 冒充姓名。
 */
export const extractMcpCaller = (ctx: McpContext): McpCallerIdentity => {
  const rawId = ctx?.user?.userId;
  const userId = typeof rawId === 'string' ? rawId.trim() : '';
  if (!userId || userId === 'anonymous') {
    throw new McpDomainError('当前请求缺少有效飞书登录身份，请完成账号授权后重试', {
      code: 'MCP_USER_REQUIRED',
    });
  }
  if (ctx?.user?.userType === '_externalUser') {
    throw new McpDomainError('外部联系人无权访问本系统', {
      code: 'FORBIDDEN',
    });
  }
  const userName =
    (typeof ctx.user.userName === 'string' && ctx.user.userName.trim()) ||
    (typeof ctx.user.userNameEn === 'string' && ctx.user.userNameEn.trim()) ||
    null;
  const env: 'preview' | 'runtime' | null =
    ctx.user.env === 'preview' || ctx.user.env === 'runtime' ? ctx.user.env : null;
  const roles = Array.isArray(ctx.user.roles) ? ctx.user.roles : undefined;
  const isAdminRole = Array.isArray(roles) && roles.includes('admin');
  return {
    userId,
    userName,
    env,
    actor: {
      userId,
      userName: userName ?? '',
      roles,
      isAdminRole,
      appId: typeof ctx.user.appId === 'string' ? ctx.user.appId : undefined,
    },
  };
};

const extractHttpExceptionMessage = (err: HttpException): string => {
  const res = err.getResponse();
  if (typeof res === 'string' && res.trim()) return res.trim();
  if (res && typeof res === 'object' && 'message' in res) {
    const msg = (res as { message?: unknown }).message;
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
    if (Array.isArray(msg) && msg.length > 0) {
      return msg.map((m) => String(m)).join('；');
    }
  }
  return err.message || '请求无法完成';
};

/**
 * 将 Nest Service 层可预期的业务异常统一映射为带明确错误码和下一步引导的 McpDomainError。
 * 未预期系统异常原样向上抛出，由平台记录日志并返回安全通用提示。
 */
export const mapServiceErrorToMcp = (err: unknown, nextStepHint?: string): never => {
  if (err instanceof McpDomainError) throw err;
  const suffix = nextStepHint ? `；${nextStepHint}` : '';

  if (err instanceof UnauthorizedException) {
    throw new McpDomainError(`${extractHttpExceptionMessage(err)}，请确认已登录有效飞书账号`, {
      code: 'MCP_USER_REQUIRED',
    });
  }
  if (err instanceof NotFoundException) {
    throw new McpDomainError(`${extractHttpExceptionMessage(err)}${suffix}`, {
      code: 'NOT_FOUND',
    });
  }
  if (err instanceof ForbiddenException) {
    const msg = extractHttpExceptionMessage(err);
    const isPriceDenied = msg.includes('报价金额') || msg.includes('含价') || msg.includes('看价');
    throw new McpDomainError(`${msg}${suffix}`, {
      code: isPriceDenied ? 'PRICE_ACCESS_DENIED' : 'FORBIDDEN',
    });
  }
  if (err instanceof BadRequestException) {
    throw new McpDomainError(`${extractHttpExceptionMessage(err)}${suffix}`, {
      code: 'INVALID_INPUT',
    });
  }
  if (err instanceof ConflictException) {
    throw new McpDomainError(`${extractHttpExceptionMessage(err)}${suffix}`, {
      code: 'CONFLICT',
    });
  }
  throw err;
};

export const encodeOffsetCursor = (offset: number): string =>
  Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url');

export const decodeOffsetCursor = (cursor?: string): number => {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      offset?: unknown;
    };
    if (
      typeof parsed?.offset === 'number' &&
      Number.isInteger(parsed.offset) &&
      parsed.offset >= 0
    ) {
      return parsed.offset;
    }
  } catch {
    // fall through to McpDomainError
  }
  throw new McpDomainError('分页游标 cursor 格式无效，请省略 cursor 从首页重新查询', {
    code: 'INVALID_CURSOR',
  });
};
