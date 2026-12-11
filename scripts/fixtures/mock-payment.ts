import { hash } from 'bcrypt';
import { PrismaClient as CommerceClient } from '.prisma/client/commerce';
import { PrismaClient as IdentityClient } from '.prisma/client/identity';
import { PrismaClient as OperationClient } from '.prisma/client/operation';

const fixtureId = (suffix: string) =>
  `10000000-0000-4000-8000-0000000000${suffix}`;

export const mockPaymentFixtures = {
  a: { orderId: fixtureId('01'), userId: fixtureId('11'), amount: 125000 },
  b: { orderId: fixtureId('02'), userId: fixtureId('12'), amount: 80000 },
  c: {
    userId: fixtureId('13'),
    cartId: fixtureId('03'),
    branchId: fixtureId('41'),
    warehouseId: fixtureId('42'),
    productId: fixtureId('33'),
    amount: 42000,
  },
};

export function fixtureDatabase(variable: string, database: string) {
  const value = process.env[variable];
  if (process.env.NODE_ENV !== 'test' || !value) {
    throw new Error(`A dedicated test database is required for ${variable}`);
  }
  const url = new URL(value);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    url.pathname !== `/mock_payment_test_${database}` ||
    [...url.searchParams].some(
      ([key, val]) => key !== 'schema' || val !== 'public',
    )
  ) {
    throw new Error(`Invalid dedicated test database for ${variable}`);
  }
  return value;
}

async function seed() {
  if (process.env.MOCK_PAYMENT_ENABLED !== 'true') {
    throw new Error(
      'Enable mock payment in a dedicated test stack before seeding',
    );
  }
  const password = process.env.MOCK_PAYMENT_FIXTURE_PASSWORD;
  if (!password || password.length < 12) {
    throw new Error('A fixture password of at least 12 characters is required');
  }
  const commerce = new CommerceClient({
    datasourceUrl: fixtureDatabase('COMMERCE_DATABASE_URL', 'commerce'),
  });
  const identity = new IdentityClient({
    datasourceUrl: fixtureDatabase('IDENTITY_DATABASE_URL', 'identity'),
  });
  const operation = new OperationClient({
    datasourceUrl: fixtureDatabase('OPERATION_DATABASE_URL', 'operation'),
  });

  const { a, b, c } = mockPaymentFixtures;
  const users = [a, b, c];
  const phone = '0000000000';
  const address = 'Địa chỉ fixture, Kho thử nghiệm';
  const checkoutPermissions = [
    'customer.order.create',
    'customer.profile.view_self',
  ];

  try {
    const existing = await Promise.all([
      identity.user.count({
        where: { id: { in: users.map((user) => user.userId) } },
      }),
      commerce.onlineOrder.count({
        where: { userId: { in: users.map((user) => user.userId) } },
      }),
      commerce.cart.count({ where: { userId: c.userId } }),
      operation.branch.count({ where: { id: c.branchId } }),
    ]);
    if (existing.some(Boolean)) {
      throw new Error(
        'Fixture already exists. Start with fresh test databases',
      );
    }

    const passwordHash = await hash(password, 10);
    await identity.$transaction(async (tx) => {
      const roles = [
        {
          code: 'CUSTOMER',
          permissions: [
            'customer.order.view_self',
            'customer.payment.create',
            'customer.payment.view_self',
          ],
        },
        { code: 'MOCK_CHECKOUT', permissions: checkoutPermissions },
      ];
      for (const role of roles) {
        await tx.role.create({
          data: {
            code: role.code,
            name: role.code,
            scope: 'SYSTEM',
            rolePermissions: {
              create: role.permissions.map((code) => ({
                permission: {
                  create: {
                    code,
                    name: code,
                    module: code.slice(0, code.lastIndexOf('.')),
                    action: code.slice(code.lastIndexOf('.') + 1),
                  },
                },
              })),
            },
          },
        });
      }
      for (const [index, user] of users.entries()) {
        const label = 'ABC'[index];
        const username =
          index === 2 ? 'mock.checkout' : `mock.buyer.${label.toLowerCase()}`;
        await tx.user.create({
          data: {
            id: user.userId,
            username,
            email: `${username}@example.invalid`,
            fullName: `Khách Demo ${label}`,
            phone,
            passwordHash,
            status: 'ACTIVE',
            userRoles: {
              create: (index === 2
                ? ['CUSTOMER', 'MOCK_CHECKOUT']
                : ['CUSTOMER']
              ).map((code) => ({ role: { connect: { code } } })),
            },
          },
        });
      }
    });

    await operation.$transaction(async (tx) => {
      await tx.branch.create({
        data: {
          id: c.branchId,
          code: 'MOCK-PAYMENT',
          name: 'Chi nhánh thử nghiệm',
          address,
          status: 'ACTIVE',
          company: { create: { name: 'Dữ liệu thử nghiệm', status: 'ACTIVE' } },
          warehouses: {
            create: {
              id: c.warehouseId,
              code: 'MOCK-PAYMENT',
              name: 'Kho thử nghiệm',
              type: 'BRANCH',
              status: 'ACTIVE',
            },
          },
        },
      });
      const expiryDate = new Date('2099-12-31T00:00:00.000Z');
      await tx.batch.create({
        data: {
          productId: c.productId,
          batchNo: 'MOCK-BATCH-C',
          expiryDate,
          status: 'ACTIVE',
          inventoryItems: {
            create: {
              warehouseId: c.warehouseId,
              branchId: c.branchId,
              productId: c.productId,
              expiryDate,
              quantityOnHand: 10,
              quantityReserved: 0,
              quantityAvailable: 10,
            },
          },
        },
      });
    });

    await commerce.$transaction(async (tx) => {
      const category = await tx.category.create({
        data: { name: 'Sản phẩm demo', slug: 'mock-payment-fixtures' },
      });
      for (const [index, fixture] of users.entries()) {
        const label = 'ABC'[index];
        const product = await tx.product.create({
          data: {
            id: fixtureId(`3${index + 1}`),
            categoryId: category.id,
            sku: `MOCK-SKU-${label}`,
            slug: `mock-payment-${label.toLowerCase()}`,
            name: `Sản phẩm demo ${label}`,
            unit: 'hộp',
            status: 'ACTIVE',
            basePrice: fixture.amount,
          },
        });
        if ('orderId' in fixture) {
          await tx.onlineOrder.create({
            data: {
              id: fixture.orderId,
              orderNo: `MOCK-DEMO-00${index + 1}`,
              userId: fixture.userId,
              customerName: `Khách Demo ${label}`,
              customerPhone: phone,
              shippingAddress: address,
              status: 'PENDING',
              paymentStatus: 'PENDING',
              fulfillmentStatus: 'UNFULFILLED',
              subtotal: fixture.amount,
              grandTotal: fixture.amount,
              discountTotal: 0,
              shippingFee: 0,
              items: {
                create: {
                  productId: product.id,
                  sku: product.sku,
                  productNameSnapshot: product.name,
                  quantity: 1,
                  unitPrice: fixture.amount,
                  discountAmount: 0,
                  totalAmount: fixture.amount,
                },
              },
              payments: {
                create: {
                  method: 'E_WALLET',
                  provider: 'MOCK_DEMO',
                  status: 'PENDING',
                  amount: fixture.amount,
                },
              },
            },
          });
        } else {
          await tx.cart.create({
            data: {
              id: c.cartId,
              userId: c.userId,
              branchId: c.branchId,
              status: 'ACTIVE',
              items: {
                create: {
                  productId: product.id,
                  unitPrice: c.amount,
                  quantity: 1,
                },
              },
            },
          });
        }
      }
    });
    console.log('Created mock-payment fixtures A, B and C');
  } finally {
    await Promise.all([
      commerce.$disconnect(),
      identity.$disconnect(),
      operation.$disconnect(),
    ]);
  }
}

if (require.main === module) {
  seed().catch(() => {
    console.error(
      'Could not seed mock payment. Check test database setup and fixture inputs.',
    );
    process.exitCode = 1;
  });
}
