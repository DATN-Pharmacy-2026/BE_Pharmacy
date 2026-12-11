import { ConfigService } from '@nestjs/config';
import { NotFoundException } from '@nestjs/common';

export function authorizeMockPayment(
  config: ConfigService,
  userId?: string,
  orderId?: string,
): void {
  if (
    config.get('app.nodeEnv') !== 'test' ||
    config.get('mockPayment.enabled') !== true
  ) {
    throw new NotFoundException('MOCK_PAYMENT_UNAVAILABLE');
  }

  if (
    !userId ||
    !config.get<string[]>('mockPayment.userIds')?.includes(userId) ||
    (orderId &&
      !config.get<string[]>('mockPayment.orderIds')?.includes(orderId))
  ) {
    throw new NotFoundException('MOCK_PAYMENT_NOT_FOUND');
  }
}
