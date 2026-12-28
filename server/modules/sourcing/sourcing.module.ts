import { ReviewController } from './review.controller';
import { LettersController } from './letters.controller';
import { Module } from '@nestjs/common';
import { SourcingController } from './sourcing.controller';
import { SourcingService } from './sourcing.service';

@Module({
  controllers: [ReviewController, LettersController, SourcingController],
  providers: [SourcingService],
  exports: [SourcingService],
})
export class SourcingModule {}
