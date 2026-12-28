import { BadRequestException } from '@nestjs/common';
import type { ValidationResult } from '@server/domain/dto-validation';

export const unwrapValidation = <T>(res: ValidationResult<T>): T => {
  if (!res.ok) {
    throw new BadRequestException(res.error);
  }
  return res.value;
};
