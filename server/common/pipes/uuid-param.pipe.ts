import {
  BadRequestException,
  Injectable,
  NotFoundException,
  type PipeTransform,
} from '@nestjs/common';
import { isUuidString, parseOptionalUuidQuery } from '@server/domain/uuid-validation';

/**
 * Path-parameter UUID pipe that preserves the existing 404 contract
 * (matching `GlobalExceptionFilter`'s PG 22P02 -> 404 mapping and `Layout.tsx`'s
 * invalid-project 404 fallback screen) while rejecting malformed UUIDs BEFORE any SQL runs.
 */
@Injectable()
export class ParseUuidNotFoundPipe implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    if (!isUuidString(value)) {
      throw new NotFoundException('资源不存在或标识格式无效');
    }
    return value;
  }
}

/**
 * Optional UUID query-parameter pipe (e.g. `?invitationId=`).
 * Treats omitted / empty string as `undefined`, and rejects malformed values or
 * repeated parameter arrays with HTTP 400 before hitting Postgres.
 */
@Injectable()
export class ParseOptionalUuidQueryPipe implements PipeTransform<unknown, string | undefined> {
  transform(value: unknown): string | undefined {
    const parsed = parseOptionalUuidQuery(value);
    if (!parsed.ok) {
      throw new BadRequestException('筛选参数标识格式无效');
    }
    return parsed.value;
  }
}
