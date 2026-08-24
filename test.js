const crypto = require('crypto');
const app = require('./index');
const http = require('http');

async function runTests() {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  const baseUrl = `http://localhost:${port}`;

  console.log(`Test server running on ${baseUrl}`);
  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    try {
      await fn();
      console.log(`[PASS] ${name}`);
      passed++;
    } catch (err) {
      console.error(`[FAIL] ${name}:`, err.message);
      failed++;
    }
  }

  // 1. Health check
  await test('GET / returns online status', async () => {
    const res = await fetch(`${baseUrl}/`);
    const data = await res.json();
    if (res.status !== 200 || data.status !== 'online') {
      throw new Error(`Expected status 200 and online status, got ${res.status}: ${JSON.stringify(data)}`);
    }
  });

  // 2. Config check
  await test('GET /config returns razorpayKeyId', async () => {
    const res = await fetch(`${baseUrl}/config`);
    const data = await res.json();
    if (res.status !== 200 || !data.razorpayKeyId) {
      throw new Error(`Expected razorpayKeyId, got ${JSON.stringify(data)}`);
    }
  });

  // 3. Create order validation
  await test('POST /create-order rejects invalid amount', async () => {
    const res = await fetch(`${baseUrl}/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: -5 }),
    });
    if (res.status !== 400) {
      throw new Error(`Expected 400, got ${res.status}`);
    }
  });

  // 4. Create order real call
  let createdOrderId = null;
  await test('POST /create-order creates Razorpay order', async () => {
    const res = await fetch(`${baseUrl}/create-order`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 50, notes: { busNumber: 'KA-01-F-1234', seat: '12A' } }),
    });
    const data = await res.json();
    if (res.status !== 201 || !data.success || !data.order?.id) {
      throw new Error(`Order creation failed: ${JSON.stringify(data)}`);
    }
    createdOrderId = data.order.id;
    console.log(`       Created order ID: ${createdOrderId}`);
  });

  // 5. Verify payment with valid signature
  await test('POST /verify-payment validates correct signature', async () => {
    const orderId = createdOrderId || 'order_mock12345';
    const paymentId = 'pay_mock12345';
    const secret = process.env.RAZORPAY_KEY_SECRET;

    const signature = crypto
      .createHmac('sha256', secret)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    const res = await fetch(`${baseUrl}/verify-payment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: signature,
      }),
    });
    const data = await res.json();
    if (res.status !== 200 || !data.verified) {
      throw new Error(`Verification failed: ${JSON.stringify(data)}`);
    }
  });

  // 6. Verify payment with invalid signature
  await test('POST /verify-payment rejects invalid signature', async () => {
    const res = await fetch(`${baseUrl}/verify-payment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        razorpay_order_id: 'order_test',
        razorpay_payment_id: 'pay_test',
        razorpay_signature: 'invalid_signature_hex',
      }),
    });
    const data = await res.json();
    if (res.status !== 400 || data.verified === true) {
      throw new Error(`Expected 400 rejection, got: ${res.status}`);
    }
  });

  // 7. Webhook signature verification
  await test('POST /webhook accepts verified webhook event', async () => {
    const webhookPayload = JSON.stringify({
      event: 'payment.captured',
      payload: {
        payment: {
          entity: {
            id: 'pay_test9876',
            amount: 5000,
            currency: 'INR',
          },
        },
      },
    });

    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET;
    const webhookSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(Buffer.from(webhookPayload))
      .digest('hex');

    const res = await fetch(`${baseUrl}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-razorpay-signature': webhookSignature,
      },
      body: webhookPayload,
    });
    const data = await res.json();
    if (res.status !== 200 || data.status !== 'ok') {
      throw new Error(`Webhook verification failed: ${JSON.stringify(data)}`);
    }
  });

  // 8. Order lookup
  if (createdOrderId) {
    await test(`GET /order/${createdOrderId} retrieves order details`, async () => {
      const res = await fetch(`${baseUrl}/order/${createdOrderId}`);
      const data = await res.json();
      if (res.status !== 200 || !data.success || data.order?.id !== createdOrderId) {
        throw new Error(`Order fetch failed: ${JSON.stringify(data)}`);
      }
    });
  }

  server.close();
  console.log(`\nTests completed: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});
