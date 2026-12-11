import {
  ConflictException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import {
  FulfillmentStatus,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  Prisma,
} from '.prisma/client/commerce';
import { CommercePrismaService } from '../../prisma/commerce-prisma.service';
import { MockPaymentScenario } from './dto/mock-payment.dto';
import { authorizeMockPayment } from './mock-payment-policy';

@Injectable()
export class MockPaymentService {
  private readonly logger = new Logger(MockPaymentService.name);

  constructor(
    private readonly prisma: CommercePrismaService,
    private readonly config: ConfigService,
  ) {}

  async attempt(
    orderId: string,
    userId: string | undefined,
    scenario: MockPaymentScenario,
    requestId?: string,
  ) {
    authorizeMockPayment(this.config, userId, orderId);
    const conflict = () => new ConflictException('MOCK_PAYMENT_ORDER_CONFLICT');

    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const [lockedOrder] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "OnlineOrder"
          WHERE id = ${orderId}::uuid AND "userId" = ${userId}::uuid
          FOR UPDATE
        `;
          if (!lockedOrder) {
            throw new NotFoundException('MOCK_PAYMENT_NOT_FOUND');
          }
          const order = await tx.onlineOrder.findUniqueOrThrow({
            where: { id: orderId },
            include: { payments: true },
          });
          if (
            order.payments.some((payment) => payment.provider !== 'MOCK_DEMO')
          ) {
            throw new NotFoundException('MOCK_PAYMENT_NOT_FOUND');
          }
          const [payment] = order.payments;
          if (
            order.status !== OrderStatus.PENDING ||
            order.fulfillmentStatus !== FulfillmentStatus.UNFULFILLED ||
            order.payments.length !== 1 ||
            payment.method !== PaymentMethod.E_WALLET ||
            !order.grandTotal.equals(payment.amount) ||
            order.paymentStatus !== payment.status
          ) {
            throw conflict();
          }

          const snapshot = {
            orderId,
            paymentId: payment.id,
            amount: order.grandTotal.toFixed(2),
            currency: 'VND',
          };
          const transactionNo = `MOCK-DEMO-${payment.id}`;
          if (payment.status === PaymentStatus.PAID) {
            if (
              scenario === MockPaymentScenario.Failure ||
              payment.transactionNo !== transactionNo ||
              !payment.paidAt
            ) {
              throw conflict();
            }
            return {
              ...snapshot,
              outcome: 'PAID',
              paymentStatus: PaymentStatus.PAID,
              transactionNo,
              paidAt: payment.paidAt.toISOString(),
            };
          }

          if (
            payment.status !== PaymentStatus.PENDING ||
            payment.transactionNo !== null ||
            payment.paidAt !== null
          ) {
            throw conflict();
          }
          if (scenario === MockPaymentScenario.Failure) {
            return {
              ...snapshot,
              outcome: 'DECLINED',
              paymentStatus: PaymentStatus.PENDING,
              transactionNo: null,
              paidAt: null,
            };
          }

          const paidAt = new Date();
          await tx.payment.update({
            where: { id: payment.id },
            data: { status: PaymentStatus.PAID, transactionNo, paidAt },
          });
          const updated = await tx.onlineOrder.updateMany({
            where: {
              id: orderId,
              status: OrderStatus.PENDING,
              fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
              paymentStatus: PaymentStatus.PENDING,
            },
            data: { paymentStatus: PaymentStatus.PAID },
          });
          if (updated.count !== 1) throw conflict();

          return {
            ...snapshot,
            outcome: 'PAID',
            paymentStatus: PaymentStatus.PAID,
            transactionNo,
            paidAt: paidAt.toISOString(),
          };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
      );
    } catch (error: unknown) {
      if (error instanceof HttpException) throw error;
      const correlationId =
        requestId && /^[a-z0-9-]{1,64}$/i.test(requestId)
          ? requestId
          : randomUUID();
      this.logger.error({
        message: 'Mock payment transaction failed',
        correlationId,
      });
      throw new InternalServerErrorException();
    }
  }
}
