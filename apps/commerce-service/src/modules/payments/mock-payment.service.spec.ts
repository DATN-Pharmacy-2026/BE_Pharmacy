import { ConfigService } from '@nestjs/config';
import { Prisma } from '.prisma/client/commerce';
import { CommercePrismaService } from '../../prisma/commerce-prisma.service';
import { MockPaymentScenario } from './dto/mock-payment.dto';
import { MockPaymentService } from './mock-payment.service';

const orderId = '10000000-0000-4000-8000-000000000001';
const userId = '10000000-0000-4000-8000-000000000011';
const paymentId = '10000000-0000-4000-8000-000000000021';

describe('MockPaymentService', () => {
  const tx = {
    $queryRaw: jest.fn(),
    onlineOrder: { findUniqueOrThrow: jest.fn(), updateMany: jest.fn() },
    payment: { update: jest.fn() },
  };
  const prisma = { $transaction: jest.fn() };
  const config = new ConfigService({
    app: { nodeEnv: 'test' },
    mockPayment: { enabled: true, userIds: [userId], orderIds: [orderId] },
  });
  const service = new MockPaymentService(
    prisma as unknown as CommercePrismaService,
    config,
  );
  const pendingPayment = {
    id: paymentId,
    provider: 'MOCK_DEMO',
    method: 'E_WALLET',
    status: 'PENDING',
    amount: new Prisma.Decimal(125000),
    transactionNo: null,
    paidAt: null,
  };
  const pendingOrder = {
    status: 'PENDING',
    fulfillmentStatus: 'UNFULFILLED',
    paymentStatus: 'PENDING',
    grandTotal: pendingPayment.amount,
    payments: [pendingPayment],
  };

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.$transaction.mockImplementation(
      (run: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
        run(tx as unknown as Prisma.TransactionClient),
    );
    tx.$queryRaw.mockResolvedValue([{ id: orderId }]);
    tx.onlineOrder.findUniqueOrThrow.mockResolvedValue(pendingOrder);
    tx.onlineOrder.updateMany.mockResolvedValue({ count: 1 });
  });

  it('declines without a write and can then pay the same order', async () => {
    await expect(
      service.attempt(orderId, userId, MockPaymentScenario.Failure),
    ).resolves.toEqual({
      orderId,
      paymentId,
      amount: '125000.00',
      currency: 'VND',
      outcome: 'DECLINED',
      paymentStatus: 'PENDING',
      transactionNo: null,
      paidAt: null,
    });
    expect(tx.payment.update).not.toHaveBeenCalled();
    expect(tx.onlineOrder.updateMany).not.toHaveBeenCalled();
    const result = await service.attempt(
      orderId,
      userId,
      MockPaymentScenario.Success,
    );
    expect(result).toMatchObject({
      orderId,
      paymentId,
      amount: '125000.00',
      outcome: 'PAID',
      paymentStatus: 'PAID',
      transactionNo: `MOCK-DEMO-${paymentId}`,
    });
    expect(tx.payment.update).toHaveBeenCalledWith({
      where: { id: paymentId },
      data: {
        status: 'PAID',
        transactionNo: result.transactionNo,
        paidAt: new Date(result.paidAt ?? ''),
      },
    });
    expect(tx.onlineOrder.updateMany).toHaveBeenCalledWith({
      where: {
        id: orderId,
        status: 'PENDING',
        fulfillmentStatus: 'UNFULFILLED',
        paymentStatus: 'PENDING',
      },
      data: { paymentStatus: 'PAID' },
    });
  });

  it('replays the saved success and rejects failure after payment', async () => {
    const paidAt = new Date('2026-01-01T00:00:00.000Z');
    tx.onlineOrder.findUniqueOrThrow.mockResolvedValue({
      ...pendingOrder,
      paymentStatus: 'PAID',
      payments: [
        {
          ...pendingPayment,
          status: 'PAID',
          transactionNo: `MOCK-DEMO-${paymentId}`,
          paidAt,
        },
      ],
    });
    await expect(
      service.attempt(orderId, userId, MockPaymentScenario.Success),
    ).resolves.toMatchObject({ outcome: 'PAID', paidAt: paidAt.toISOString() });
    await expect(
      service.attempt(orderId, userId, MockPaymentScenario.Failure),
    ).rejects.toThrow('MOCK_PAYMENT_ORDER_CONFLICT');
    expect(tx.payment.update).not.toHaveBeenCalled();
  });

  it('rejects unavailable configuration before using the database', async () => {
    const disabled = new MockPaymentService(
      prisma as unknown as CommercePrismaService,
      new ConfigService({
        app: { nodeEnv: 'production' },
        mockPayment: { enabled: true },
      }),
    );
    await expect(
      disabled.attempt(orderId, userId, MockPaymentScenario.Success),
    ).rejects.toThrow('MOCK_PAYMENT_UNAVAILABLE');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects a nonowner even when both IDs are allowlisted', async () => {
    tx.$queryRaw.mockResolvedValue([]);
    await expect(
      service.attempt(orderId, userId, MockPaymentScenario.Success),
    ).rejects.toThrow('MOCK_PAYMENT_NOT_FOUND');
    expect(tx.onlineOrder.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it('rejects an order without a payment', async () => {
    tx.onlineOrder.findUniqueOrThrow.mockResolvedValue({
      ...pendingOrder,
      payments: [],
    });
    await expect(
      service.attempt(orderId, userId, MockPaymentScenario.Success),
    ).rejects.toThrow('MOCK_PAYMENT_ORDER_CONFLICT');
    expect(tx.payment.update).not.toHaveBeenCalled();
  });
});
