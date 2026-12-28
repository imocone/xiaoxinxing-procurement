import { ExceptionFilter, Catch, ArgumentsHost, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { BusinessException } from '../interfaces/exception.interface';
import { HTTP_STATUS_TO_RESPONSE_CODE_MAP, ResponseCode } from '../constants/api_response_code';
import { ApiErrorResponse } from '../interfaces/api_response.interface';

// 全局异常过滤器，用于捕获所有未处理的异常
function extractPgErrorCode(exception: unknown): string | null {
  if (typeof exception !== 'object' || exception === null) return null;
  const rec = exception as { code?: unknown; cause?: unknown };
  if (typeof rec.code === 'string') return rec.code;
  if (typeof rec.cause === 'object' && rec.cause !== null) {
    const causeCode = (rec.cause as { code?: unknown }).code;
    if (typeof causeCode === 'string') return causeCode;
  }
  return null;
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
     
    // 如果响应头已发送，则不处理
    if (response.headersSent) {
      return;
    }

    let errorResponse: Omit<ApiErrorResponse, 'httpStatus'>;
    let httpStatus: HttpStatus;
    const pgCode = extractPgErrorCode(exception);

    if (exception instanceof BusinessException) {
      // 业务异常
      httpStatus = exception.httpStatus;
      errorResponse = {
        error: {
          code: exception.code,
          message: exception.message,
          details: exception.details,
          fieldErrors: exception.fieldErrors,
          timestamp: Date.now(),
        },
      };
    } else if (exception instanceof HttpException) {
      // HTTP异常
      httpStatus = exception.getStatus() as HttpStatus;
      const exceptionResponse = exception.getResponse();

      errorResponse = {
        error: {
          code: HTTP_STATUS_TO_RESPONSE_CODE_MAP[httpStatus],
          message: typeof exceptionResponse === 'string' ? exceptionResponse : exception.message,
          details: typeof exceptionResponse === 'object' ? JSON.stringify(exceptionResponse) : undefined,
          timestamp: Date.now(),
        },
      };
    } else if (pgCode === '22P02') {
      // Postgres invalid_text_representation：路径/查询参数与列类型不匹配（最常见是非法 UUID）
      httpStatus = HttpStatus.NOT_FOUND;
      errorResponse = {
        error: {
          code: ResponseCode.NOT_FOUND,
          message: '资源不存在或标识格式无效',
          timestamp: Date.now(),
        },
      };
    } else if (pgCode === '23505') {
      // Postgres unique_violation：并发/重复业务键冲突
      httpStatus = HttpStatus.CONFLICT;
      errorResponse = {
        error: {
          code: ResponseCode.CONFLICT,
          message: '记录已存在或触发唯一性约束冲突，请刷新后核对',
          timestamp: Date.now(),
        },
      };
    } else if (pgCode === '23503') {
      // Postgres foreign_key_violation：关联对象不存在或仍被业务单据引用
      httpStatus = HttpStatus.BAD_REQUEST;
      errorResponse = {
        error: {
          code: ResponseCode.BAD_REQUEST,
          message: '关联的业务对象不存在或已被下游记录引用，无法执行此操作',
          timestamp: Date.now(),
        },
      };
    } else if (pgCode === '22001') {
      // Postgres string_data_right_truncation：字段超出数据库长度限制
      httpStatus = HttpStatus.BAD_REQUEST;
      errorResponse = {
        error: {
          code: ResponseCode.BAD_REQUEST,
          message: '输入文本超出字段长度上限，请精简后重试',
          timestamp: Date.now(),
        },
      };
    } else {
      // 未知异常：服务端记录日志，生产环境严禁向客户端暴露 stack / cause 内部信息
      const isDev = process.env.NODE_ENV === 'development';
      const errObj = exception instanceof Error ? exception : null;
      this.logger.error(errObj?.message || '未捕获的服务端异常', errObj?.stack);
      httpStatus = HttpStatus.INTERNAL_SERVER_ERROR;
      errorResponse = {
        error: {
          code: ResponseCode.INTERNAL_ERROR,
          message: '服务器内部错误',
          ...(isDev && errObj
            ? {
                stack: errObj.stack,
                cause: errObj.cause ? String(errObj.cause) : undefined,
              }
            : {}),
          timestamp: Date.now(),
        },
      };
    }

    response.status(httpStatus).json(errorResponse);
  }
}
