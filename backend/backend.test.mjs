import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  verifyRazorpayPaymentSignature,
  verifyRazorpayWebhookSignature,
} from "./backend.js";

test("Razorpay payment signatures accept only the matching order and payment", () => {
  const previousSecret = process.env.RAZORPAY_KEY_SECRET;
  const secret = "test-payment-secret";
  const orderId = "order_test_123";
  const paymentId = "pay_test_456";
  process.env.RAZORPAY_KEY_SECRET = secret;
  const signature = createHmac("sha256", secret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");

  try {
    assert.equal(
      verifyRazorpayPaymentSignature({ orderId, paymentId, signature }),
      true,
    );
    assert.equal(
      verifyRazorpayPaymentSignature({
        orderId,
        paymentId: "pay_other",
        signature,
      }),
      false,
    );
    assert.equal(
      verifyRazorpayPaymentSignature({
        orderId,
        paymentId,
        signature: "invalid",
      }),
      false,
    );
  } finally {
    if (previousSecret === undefined) delete process.env.RAZORPAY_KEY_SECRET;
    else process.env.RAZORPAY_KEY_SECRET = previousSecret;
  }
});

test("Razorpay webhook signatures reject tampered payloads", () => {
  const previousSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  const secret = "test-webhook-secret";
  const body = Buffer.from('{"event":"payment.captured"}');
  process.env.RAZORPAY_WEBHOOK_SECRET = secret;
  const signature = createHmac("sha256", secret).update(body).digest("hex");

  try {
    assert.equal(verifyRazorpayWebhookSignature(body, signature), true);
    assert.equal(
      verifyRazorpayWebhookSignature(
        Buffer.from('{"event":"payment.failed"}'),
        signature,
      ),
      false,
    );
    assert.equal(verifyRazorpayWebhookSignature(body, "not-hex"), false);
  } finally {
    if (previousSecret === undefined)
      delete process.env.RAZORPAY_WEBHOOK_SECRET;
    else process.env.RAZORPAY_WEBHOOK_SECRET = previousSecret;
  }
});
