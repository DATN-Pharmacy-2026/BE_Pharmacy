# Mock payments in the isolated test stack

Start with fresh local PostgreSQL databases named `mock_payment_test_identity`, `mock_payment_test_commerce`, and `mock_payment_test_operation`. Initialize them with the existing Prisma schemas. Give the test stack only synthetic data, block outbound network access, and use a local email sink or disable the optional checkout email by leaving its template unconfigured. Keep Commerce private behind Gateway.

Set `NODE_ENV=test` and `MOCK_PAYMENT_ENABLED=true` for Commerce and the seed process. Supply `IDENTITY_DATABASE_URL`, `COMMERCE_DATABASE_URL` and `OPERATION_DATABASE_URL` for the dedicated databases on loopback. Pass a fixture password through `MOCK_PAYMENT_FIXTURE_PASSWORD` at runtime. The seed refuses to run again once fixture data exists.

```sh
npm run prisma:generate:all
npx ts-node scripts/fixtures/mock-payment.ts
```

Configure the Commerce allowlists from the seed manifest.

| Variable | Value |
| --- | --- |
| `MOCK_PAYMENT_FIXTURE_USERS` | `10000000-0000-4000-8000-000000000011,10000000-0000-4000-8000-000000000012` |
| `MOCK_PAYMENT_FIXTURE_ORDERS` | `10000000-0000-4000-8000-000000000001,10000000-0000-4000-8000-000000000002` |

Set `VITE_MOCK_PAYMENT_ENABLED=true` when building or starting FE against the test Gateway. Sign in with `mock.buyer.a@example.invalid` for decline and retry, `mock.buyer.b@example.invalid` for immediate success, and `mock.checkout@example.invalid` for COD. Each test run that writes fixtures needs its own fresh seed. Run the COD browser test once with the mock flag enabled and once with it disabled, with fresh fixtures for each run.

`POST /api/payments/orders/{orderId}/mock-attempts` accepts `{"scenario":"SUCCESS"}` or `{"scenario":"FAILURE"}` and requires `customer.payment.create` on an allowlisted order the caller owns. The response includes the persisted order and payment IDs, outcome, payment status, VND amount as a two-decimal string, transaction number and paid timestamp. A decline keeps the order unpaid and can be retried. Repeating a success returns the saved transaction and timestamp.

`MOCK_PAYMENT_ENABLED` defaults to false. Both the mock attempt endpoint and the legacy Checkout MOCK method return 404 when the flag is disabled or the runtime is outside `test`. Legacy Checkout MOCK additionally requires an allowlisted user.

Run the integration suite with a freshly seeded local Commerce database.

```sh
NODE_ENV=test npm test -- --runInBand --runTestsByPath apps/commerce-service/test/mock-payment.integration.spec.ts
```
