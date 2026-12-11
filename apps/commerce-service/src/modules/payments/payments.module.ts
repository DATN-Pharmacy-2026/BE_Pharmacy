import { Module } from '@nestjs/common';
import { PaymentsController } from './payments.controller';
import { MockPaymentService } from './mock-payment.service';
import { PaymentsService } from './payments.service';

@Module({
  controllers: [PaymentsController],
  providers: [PaymentsService, MockPaymentService],
})
export class PaymentsModule {}
