import { HttpService } from '@nestjs/axios';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { GlobalExceptionFilter, ResponseInterceptor } from '@app/common';
import {
  fixtureDatabase,
  mockPaymentFixtures,
} from '../../../scripts/fixtures/mock-payment';
import { JwtStrategy } from '../src/auth/jwt.strategy';
import { CheckoutController } from '../src/modules/checkout/checkout.controller';
import { CheckoutService } from '../src/modules/checkout/checkout.service';
import { PaymentsModule } from '../src/modules/payments/payments.module';
import { CommercePrismaModule } from '../src/prisma/commerce-prisma.module';
import { CommercePrismaService } from '../src/prisma/commerce-prisma.service';

const { a, b, c } = mockPaymentFixtures;
const paymentPermission = 'customer.payment.create';
const jwtSecret = randomUUID();

interface AttemptBody {
  message?: string;
  transactionNo: string | null;
  paidAt: string | null;
}

interface CheckoutBody {
  order: { id: string };
  cart: { id: string };
}

describe('Mock payment with Commerce HTTP and PostgreSQL', () => {
  let app: INestApplication;
  let prisma: CommercePrismaService;
  let baseUrl: string;
  const config = new ConfigService({
    app: { nodeEnv: 'test' },
    auth: { jwtAccessSecret: jwtSecret },
    mockPayment: {
      enabled: true,
      userIds: [a.userId, b.userId],
      orderIds: [a.orderId, b.orderId],
    },
  });
  const operation = jest.fn<Promise<unknown>, [string]>();
  const jwt = new JwtService({ secret: jwtSecret });

  function token(sub: string, permissions: string[], isSystemAdmin = false) {
    return jwt.sign({ sub, permissions, isSystemAdmin, tokenType: 'access' });
  }
  const owner = token(a.userId, [paymentPermission]);
  const buyerB = token(b.userId, [paymentPermission]);

  async function post<T>(path: string, body: object, bearer?: string) {
    const response = await fetch(`${baseUrl}/api/${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as T };
  }

  function snapshot(orderId = a.orderId) {
    return prisma.onlineOrder.findUniqueOrThrow({
      where: { id: orderId },
      include: { payments: true, items: true },
    });
  }

  function attempt(
    body: object,
    bearer: string | undefined,
    orderId = a.orderId,
  ) {
    return post<AttemptBody>(
      `payments/orders/${orderId}/mock-attempts`,
      body,
      bearer,
    );
  }

  beforeAll(async () => {
    prisma = new CommercePrismaService({
      datasourceUrl: fixtureDatabase('COMMERCE_DATABASE_URL', 'commerce'),
    });
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        CommercePrismaModule,
        PaymentsModule,
      ],
      controllers: [CheckoutController],
      providers: [
        JwtStrategy,
        CheckoutService,
        { provide: HttpService, useValue: { axiosRef: { post: operation } } },
      ],
    })
      .overrideProvider(ConfigService)
      .useValue(config)
      .overrideProvider(CommercePrismaService)
      .useValue(prisma)
      .compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(new GlobalExceptionFilter());
    app.useGlobalInterceptors(new ResponseInterceptor());
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
  });

  it('checks JWT, explicit permission, object ownership, fixture membership and DTO', async () => {
    const before = await snapshot();
    const request = { scenario: 'SUCCESS' };
    const cases = [
      [401, undefined],
      [401, 'invalid-token'],
      [403, token(a.userId, [])],
      [403, token(a.userId, [], true)],
      [404, buyerB],
      [404, token(b.userId, [paymentPermission, 'order.view'], true)],
    ] as const;
    for (const [status, bearer] of cases) {
      expect((await attempt(request, bearer)).status).toBe(status);
    }
    expect((await attempt(request, owner, randomUUID())).body.message).toBe(
      'MOCK_PAYMENT_NOT_FOUND',
    );
    expect((await attempt(request, owner, 'not-a-uuid')).status).toBe(400);
    for (const body of [{}, { scenario: 'other' }, { ...request, amount: 1 }]) {
      expect((await attempt(body, owner)).status).toBe(400);
    }
    expect(await snapshot()).toEqual(before);
  });

  it.each([
    ['test', false],
    ['production', true],
  ])(
    'rejects both mock entry points with runtime %s and flag %s',
    async (runtime, flag) => {
      const before = await snapshot();
      config.set('app.nodeEnv', runtime);
      config.set('mockPayment.enabled', flag);
      try {
        expect(await attempt({ scenario: 'SUCCESS' }, owner)).toMatchObject({
          status: 404,
          body: { message: 'MOCK_PAYMENT_UNAVAILABLE' },
        });
        expect(
          await post(
            'checkout',
            {
              paymentMethod: 'MOCK',
              customerName: 'Khách Demo A',
              customerPhone: '0000000000',
              shippingAddress: 'Địa chỉ fixture, Kho thử nghiệm',
            },
            token(a.userId, ['customer.order.create']),
          ),
        ).toMatchObject({
          status: 404,
          body: { message: 'MOCK_PAYMENT_UNAVAILABLE' },
        });
        expect(operation).not.toHaveBeenCalled();
        expect(await snapshot()).toEqual(before);
      } finally {
        config.set('app.nodeEnv', 'test');
        config.set('mockPayment.enabled', true);
      }
    },
  );

  it('rejects canceled fixtures and amount mismatches', async () => {
    const before = await snapshot();
    await prisma.onlineOrder.update({
      where: { id: a.orderId },
      data: { status: 'CANCELLED' },
    });
    try {
      expect(await attempt({ scenario: 'SUCCESS' }, owner)).toMatchObject({
        status: 409,
        body: { message: 'MOCK_PAYMENT_ORDER_CONFLICT' },
      });
    } finally {
      await prisma.onlineOrder.update({
        where: { id: a.orderId },
        data: { status: before.status },
      });
    }
    await prisma.payment.update({
      where: { id: before.payments[0].id },
      data: { amount: 1 },
    });
    try {
      expect((await attempt({ scenario: 'SUCCESS' }, owner)).status).toBe(409);
      expect((await snapshot()).paymentStatus).toBe('PENDING');
    } finally {
      await prisma.payment.update({
        where: { id: before.payments[0].id },
        data: { amount: before.payments[0].amount },
      });
    }
  });

  it('rejects missing payments and non-demo providers on allowlisted orders', async () => {
    const before = await snapshot();
    const [payment] = before.payments;
    await prisma.payment.update({
      where: { id: payment.id },
      data: { provider: 'MOCK' },
    });
    try {
      expect(await attempt({ scenario: 'SUCCESS' }, owner)).toMatchObject({
        status: 404,
        body: { message: 'MOCK_PAYMENT_NOT_FOUND' },
      });
    } finally {
      await prisma.payment.update({
        where: { id: payment.id },
        data: { provider: payment.provider },
      });
    }

    const missingId = randomUUID();
    await prisma.onlineOrder.create({
      data: {
        id: missingId,
        orderNo: 'MOCK-DEMO-NO-PAYMENT',
        userId: a.userId,
        customerName: before.customerName,
        customerPhone: before.customerPhone,
        shippingAddress: before.shippingAddress,
        status: 'PENDING',
        paymentStatus: 'PENDING',
        fulfillmentStatus: 'UNFULFILLED',
        subtotal: before.subtotal,
        discountTotal: before.discountTotal,
        shippingFee: before.shippingFee,
        grandTotal: before.grandTotal,
      },
    });
    config.set('mockPayment.orderIds', [a.orderId, b.orderId, missingId]);
    try {
      const unpaid = await snapshot(missingId);
      expect(
        await attempt({ scenario: 'SUCCESS' }, owner, missingId),
      ).toMatchObject({
        status: 409,
        body: { message: 'MOCK_PAYMENT_ORDER_CONFLICT' },
      });
      expect(await snapshot(missingId)).toEqual(unpaid);
    } finally {
      config.set('mockPayment.orderIds', [a.orderId, b.orderId]);
    }
  });

  it('rolls back the payment if the order update fails in PostgreSQL', async () => {
    const before = await snapshot();
    await prisma.$executeRaw`
      CREATE FUNCTION mock_payment_fail_paid_update() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'controlled fixture write failure'; END; $$;
    `;
    try {
      await prisma.$executeRaw`
        CREATE TRIGGER mock_payment_fail_paid_update
        BEFORE UPDATE OF "paymentStatus" ON "OnlineOrder"
        FOR EACH ROW WHEN (NEW."paymentStatus" = 'PAID')
        EXECUTE FUNCTION mock_payment_fail_paid_update()
      `;
      expect(await attempt({ scenario: 'SUCCESS' }, owner)).toMatchObject({
        status: 500,
        body: { message: 'Internal server error' },
      });
      expect(await snapshot()).toEqual(before);
    } finally {
      await prisma.$executeRaw`DROP TRIGGER IF EXISTS mock_payment_fail_paid_update ON "OnlineOrder"`;
      await prisma.$executeRaw`DROP FUNCTION mock_payment_fail_paid_update()`;
    }
  });

  it('keeps A pending on failure and pays the same single payment on retry', async () => {
    const before = await snapshot();
    expect(await attempt({ scenario: 'FAILURE' }, owner)).toMatchObject({
      status: 200,
      body: {
        orderId: a.orderId,
        outcome: 'DECLINED',
        paymentStatus: 'PENDING',
        amount: '125000.00',
        transactionNo: null,
        paidAt: null,
      },
    });
    expect(await snapshot()).toEqual(before);
    expect(await attempt({ scenario: 'SUCCESS' }, owner)).toMatchObject({
      status: 200,
      body: {
        orderId: a.orderId,
        outcome: 'PAID',
        amount: '125000.00',
        paymentId: before.payments[0].id,
      },
    });
    expect(await snapshot()).toMatchObject({
      status: before.status,
      fulfillmentStatus: before.fulfillmentStatus,
      paymentStatus: 'PAID',
      grandTotal: before.grandTotal,
      items: before.items,
      payments: [
        expect.objectContaining({ id: before.payments[0].id, status: 'PAID' }),
      ],
    });
    expect(operation).not.toHaveBeenCalled();
  });

  it('serializes two successes for B and returns the saved snapshot on retry', async () => {
    const before = await snapshot(b.orderId);
    const succeed = () => attempt({ scenario: 'SUCCESS' }, buyerB, b.orderId);
    const [first, second] = await Promise.all([succeed(), succeed()]);
    expect(second.status).toBe(200);
    expect(first).toMatchObject({
      status: 200,
      body: { orderId: b.orderId, amount: '80000.00', outcome: 'PAID' },
    });
    expect(second.body).toEqual(first.body);
    expect((await succeed()).body).toEqual(first.body);
    expect(
      (await attempt({ scenario: 'FAILURE' }, buyerB, b.orderId)).status,
    ).toBe(409);
    expect(await snapshot(b.orderId)).toMatchObject({
      status: before.status,
      fulfillmentStatus: before.fulfillmentStatus,
      paymentStatus: 'PAID',
      payments: [
        expect.objectContaining({
          id: before.payments[0].id,
          status: 'PAID',
          transactionNo: first.body.transactionNo,
          paidAt: new Date(first.body.paidAt ?? ''),
        }),
      ],
    });
  });

  it.each([false, true])(
    'checks out normally via COD with the feature flag %s',
    async (flag) => {
      config.set('mockPayment.enabled', flag);
      operation.mockReset();
      operation.mockImplementation((url: string) => {
        if (url.endsWith('/verify-cart')) {
          return Promise.resolve({
            data: { available: true, warehouseId: c.warehouseId },
          });
        }
        if (url.endsWith('/reserve')) return Promise.resolve({ data: {} });
        throw new Error('Unexpected Operation request');
      });
      const cart = await prisma.cart.findFirstOrThrow({
        where: { userId: c.userId, status: 'ACTIVE' },
      });
      if (flag) {
        await prisma.cartItem.create({
          data: {
            cartId: cart.id,
            productId: c.productId,
            quantity: 1,
            unitPrice: c.amount,
          },
        });
      }
      const count = await prisma.onlineOrder.count({
        where: { userId: c.userId },
      });
      const checkout = {
        paymentMethod: 'COD',
        cartId: cart.id,
        branchId: c.branchId,
        customerName: 'Khách Demo C',
        customerPhone: '0000000000',
        shippingAddress: 'Địa chỉ fixture, Kho thử nghiệm',
      };
      const customer = token(c.userId, [
        'customer.order.create',
        paymentPermission,
      ]);
      if (flag) {
        expect(
          await post(
            'checkout',
            { ...checkout, paymentMethod: 'MOCK' },
            customer,
          ),
        ).toMatchObject({
          status: 404,
          body: { message: 'MOCK_PAYMENT_NOT_FOUND' },
        });
      }
      const result = await post<CheckoutBody>('checkout', checkout, customer);
      expect(result).toMatchObject({
        status: 201,
        body: {
          order: {
            status: 'PENDING',
            paymentStatus: 'PENDING',
            grandTotal: '42000',
          },
          payment: { method: 'COD', status: 'PENDING' },
        },
      });
      const orderId: string = result.body.order.id;
      expect(
        await prisma.onlineOrder.count({ where: { userId: c.userId } }),
      ).toBe(count + 1);
      expect(await snapshot(orderId)).toMatchObject({
        assignedWarehouseId: c.warehouseId,
        items: [
          expect.objectContaining({ productId: c.productId, quantity: 1 }),
        ],
        payments: [
          expect.objectContaining({ method: 'COD', status: 'PENDING' }),
        ],
      });
      expect(
        operation.mock.calls.map(([url]) => new URL(url).pathname),
      ).toEqual([
        '/api/public-inventory/verify-cart',
        '/api/internal-inventory/online-orders/reserve',
      ]);
      const newCart = await prisma.cart.findUniqueOrThrow({
        where: { id: result.body.cart.id },
        include: { items: true },
      });
      expect(newCart.id).not.toBe(cart.id);
      expect(newCart.items).toEqual([]);
      if (flag) {
        expect(
          await attempt({ scenario: 'SUCCESS' }, customer, orderId),
        ).toMatchObject({
          status: 404,
          body: { message: 'MOCK_PAYMENT_NOT_FOUND' },
        });
      }
    },
  );

  async function createCheckoutCart(userId: string) {
    return prisma.cart.create({
      data: {
        userId,
        branchId: c.branchId,
        status: 'ACTIVE',
        items: {
          create: { productId: c.productId, quantity: 1, unitPrice: c.amount },
        },
      },
    });
  }

  function verifiedStock() {
    return { data: { available: true, warehouseId: c.warehouseId } };
  }

  const checkoutDetails = {
    branchId: c.branchId,
    customerName: 'Khách Demo A',
    customerPhone: '0000000000',
    shippingAddress: 'Địa chỉ fixture, Kho thử nghiệm',
  };

  it.each([
    ['VNPAY', 'PENDING'],
    ['MOMO', 'PENDING'],
    ['MOCK', 'PAID'],
  ])(
    'preserves the Checkout DTO and payment state for %s in fixtures',
    async (paymentMethod, paymentStatus) => {
      const cart = await createCheckoutCart(a.userId);
      operation.mockReset();
      operation
        .mockResolvedValueOnce(verifiedStock())
        .mockResolvedValueOnce({ data: {} });
      const result = await post<CheckoutBody>(
        'checkout',
        {
          ...checkoutDetails,
          cartId: cart.id,
          paymentMethod,
        },
        token(a.userId, ['customer.order.create']),
      );
      expect(result).toMatchObject({
        status: 201,
        body: { payment: { provider: paymentMethod, status: paymentStatus } },
      });
      expect(operation).toHaveBeenCalledTimes(2);
    },
  );

  it('keeps the COD reservation failure behavior', async () => {
    const cart = await createCheckoutCart(c.userId);
    operation.mockReset();
    operation
      .mockResolvedValueOnce(verifiedStock())
      .mockRejectedValueOnce(new Error('fixture reservation failure'));
    const result = await post(
      'checkout',
      {
        ...checkoutDetails,
        cartId: cart.id,
        paymentMethod: 'COD',
        customerName: 'Khách Demo C',
        clientRequestId: 'mock-payment-reservation-failure',
      },
      token(c.userId, ['customer.order.create']),
    );
    expect(result).toMatchObject({ status: 502 });
    const order = await prisma.onlineOrder.findFirstOrThrow({
      where: {
        userId: c.userId,
        note: { contains: 'mock-payment-reservation-failure' },
      },
      include: { payments: true },
    });
    expect(order).toMatchObject({
      status: 'CANCELLED',
      paymentStatus: 'PENDING',
      payments: [expect.objectContaining({ method: 'COD', status: 'PENDING' })],
    });
  });
});
