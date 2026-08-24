require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const Razorpay = require('razorpay');

const app = express();

app.use(cors());
// Parse JSON and preserve raw body for webhook signature verification
app.use(
  express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);

const hasRazorpayCredentials = Boolean(
  process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET
);

const razorpay = hasRazorpayCredentials
  ? new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    })
  : null;

// Middleware to ensure Razorpay is configured
const ensureRazorpay = (req, res, next) => {
  if (!razorpay) {
    return res.status(503).json({
      error: 'Razorpay is not configured. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to .env.',
    });
  }
  next();
};

/**
 * Health check endpoint
 */
app.get('/', (req, res) => {
  res.json({
    status: 'online',
    message: 'Smart Bus backend is running',
    razorpayConfigured: hasRazorpayCredentials,
    timestamp: new Date().toISOString(),
  });
});

/**
 * Public configuration endpoint for client apps (Flutter / Web)
 */
app.get('/config', (req, res) => {
  res.json({
    razorpayKeyId: process.env.RAZORPAY_KEY_ID || null,
    currency: 'INR',
  });
});

/**
 * Create a new Razorpay Order for ticket booking
 */
app.post('/create-order', ensureRazorpay, async (req, res) => {
  try {
    const amount = Number(req.body?.amount);
    const receipt = req.body?.receipt || `ticket_${Date.now()}`;
    const notes = req.body?.notes || {};

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({
        error: 'A valid positive amount in INR is required.',
      });
    }

    const amountInPaise = Math.round(amount * 100);
    if (amountInPaise < 100) {
      return res.status(400).json({
        error: 'The amount must be at least 1 INR.',
      });
    }

    const order = await razorpay.orders.create({
      amount: amountInPaise,
      currency: 'INR',
      receipt: receipt,
      notes: notes,
    });

    res.status(201).json({
      success: true,
      order,
    });
  } catch (error) {
    console.error('Error creating order:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to create order',
    });
  }
});

/**
 * Verify Razorpay payment signature after client completes checkout
 */
app.post('/verify-payment', ensureRazorpay, async (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    } = req.body || {};

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({
        success: false,
        error: 'razorpay_order_id, razorpay_payment_id, and razorpay_signature are required.',
      });
    }

    // HMAC-SHA256 signature calculation
    const body = `${razorpay_order_id}|${razorpay_payment_id}`;
    const expectedSignature = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(body)
      .digest('hex');

    const isValidSignature = expectedSignature === razorpay_signature;

    if (!isValidSignature) {
      return res.status(400).json({
        success: false,
        verified: false,
        error: 'Invalid payment signature. Payment verification failed.',
      });
    }

    // Fetch confirmed payment details from Razorpay
    let paymentDetails = null;
    try {
      paymentDetails = await razorpay.payments.fetch(razorpay_payment_id);
    } catch (fetchErr) {
      console.warn('Could not fetch payment details after verification:', fetchErr.message);
    }

    res.json({
      success: true,
      verified: true,
      message: 'Payment verified successfully',
      paymentId: razorpay_payment_id,
      orderId: razorpay_order_id,
      payment: paymentDetails,
    });
  } catch (error) {
    console.error('Error verifying payment:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Payment verification encountered an internal error',
    });
  }
});

/**
 * Fetch payment status and details
 */
app.get('/payment/:paymentId', ensureRazorpay, async (req, res) => {
  try {
    const { paymentId } = req.params;
    const payment = await razorpay.payments.fetch(paymentId);
    res.json({
      success: true,
      payment,
    });
  } catch (error) {
    console.error(`Error fetching payment ${req.params.paymentId}:`, error);
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.error?.description || error.message || 'Failed to fetch payment',
    });
  }
});

/**
 * Fetch order details and related payments
 */
app.get('/order/:orderId', ensureRazorpay, async (req, res) => {
  try {
    const { orderId } = req.params;
    const order = await razorpay.orders.fetch(orderId);
    let payments = [];
    try {
      const paymentsResponse = await razorpay.orders.fetchPayments(orderId);
      payments = paymentsResponse.items || [];
    } catch (err) {
      console.warn(`Could not fetch payments for order ${orderId}:`, err.message);
    }

    res.json({
      success: true,
      order,
      payments,
    });
  } catch (error) {
    console.error(`Error fetching order ${req.params.orderId}:`, error);
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.error?.description || error.message || 'Failed to fetch order',
    });
  }
});

/**
 * Issue a full or partial refund for a payment
 */
app.post('/refund', ensureRazorpay, async (req, res) => {
  try {
    const { payment_id, amount, notes, reason } = req.body || {};

    if (!payment_id) {
      return res.status(400).json({
        success: false,
        error: 'payment_id is required to initiate a refund.',
      });
    }

    const refundPayload = {
      notes: {
        reason: reason || 'Ticket cancellation',
        ...notes,
      },
    };

    // If amount is provided in INR, convert to paise
    if (amount !== undefined && amount !== null) {
      const numAmount = Number(amount);
      if (!Number.isFinite(numAmount) || numAmount <= 0) {
        return res.status(400).json({
          success: false,
          error: 'A valid positive refund amount in INR is required.',
        });
      }
      refundPayload.amount = Math.round(numAmount * 100);
    }

    const refund = await razorpay.payments.refund(payment_id, refundPayload);

    res.json({
      success: true,
      message: 'Refund initiated successfully',
      refund,
    });
  } catch (error) {
    console.error('Error processing refund:', error);
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.error?.description || error.message || 'Failed to process refund',
    });
  }
});

/**
 * Webhook handler for asynchronous Razorpay events
 */
app.post('/webhook', (req, res) => {
  try {
    const webhookSecret =
      process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET;

    const signature = req.headers['x-razorpay-signature'];

    if (!signature) {
      return res.status(400).json({
        success: false,
        error: 'Missing x-razorpay-signature header',
      });
    }

    // Verify webhook signature
    const rawBodyBuffer = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
    const expectedSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(rawBodyBuffer)
      .digest('hex');

    if (expectedSignature !== signature) {
      console.warn('Invalid webhook signature received');
      return res.status(400).json({
        success: false,
        error: 'Invalid webhook signature',
      });
    }

    const event = req.body?.event;
    const payload = req.body?.payload;

    console.log(`Received verified Razorpay webhook event: ${event}`);

    // Handle distinct webhook events
    switch (event) {
      case 'payment.captured': {
        const payment = payload?.payment?.entity;
        console.log(`Payment captured: ${payment?.id}, Amount: ${payment?.amount / 100} INR`);
        // e.g., Confirm ticket in database, send confirmation SMS/Email
        break;
      }
      case 'payment.failed': {
        const payment = payload?.payment?.entity;
        console.log(`Payment failed: ${payment?.id}, Reason: ${payment?.error_description}`);
        // e.g., Mark ticket reservation as failed/cancelled
        break;
      }
      case 'order.paid': {
        const order = payload?.order?.entity;
        console.log(`Order fully paid: ${order?.id}`);
        break;
      }
      case 'refund.processed': {
        const refund = payload?.refund?.entity;
        console.log(`Refund processed: ${refund?.id}, Amount: ${refund?.amount / 100} INR`);
        break;
      }
      default:
        console.log(`Unhandled webhook event type: ${event}`);
    }

    // Acknowledge receipt to Razorpay
    res.status(200).json({ status: 'ok' });
  } catch (error) {
    console.error('Webhook error:', error);
    res.status(500).json({
      success: false,
      error: 'Webhook processing error',
    });
  }
});

const PORT = process.env.PORT || 3001;

if (require.main === module) {
  app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
}

module.exports = app;