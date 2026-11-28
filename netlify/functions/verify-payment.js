/**
 * Netlify Function: POST /api/verify-payment
 *
 * Verifies the Razorpay payment signature using HMAC-SHA256.
 * Algorithm: HMAC-SHA256(orderId + "|" + paymentId, RAZORPAY_KEY_SECRET)
 *
 * Returns { ok: true } on success, 400 on signature mismatch.
 * The KEY_SECRET never reaches the frontend.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import dotenv from "dotenv";

dotenv.config();

function isConfigured(value) {
  return Boolean(value && !value.startsWith("your_") && !value.startsWith("replace_"));
}

export const handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: JSON.stringify({ error: "Method not allowed." }) };
  }

  const keySecret = process.env.RAZORPAY_KEY_SECRET;

  if (!isConfigured(keySecret)) {
    console.error("RAZORPAY_KEY_SECRET is not configured.");
    return {
      statusCode: 503,
      body: JSON.stringify({ error: "Payment gateway is not configured on the server." }),
    };
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: "Request body must be valid JSON." }) };
  }

  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = body;

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return {
      statusCode: 400,
      body: JSON.stringify({
        error: "Missing required fields: razorpay_order_id, razorpay_payment_id, razorpay_signature.",
      }),
    };
  }

  // Constant-time HMAC comparison to prevent timing attacks
  try {
    const message = `${razorpay_order_id}|${razorpay_payment_id}`;
    const expectedHex = createHmac("sha256", keySecret).update(message).digest("hex");

    const expectedBuffer = Buffer.from(expectedHex, "hex");
    const actualBuffer = Buffer.from(razorpay_signature, "hex");

    const signaturesMatch =
      expectedBuffer.length === actualBuffer.length &&
      timingSafeEqual(expectedBuffer, actualBuffer);

    if (!signaturesMatch) {
      console.warn("Razorpay signature mismatch for order:", razorpay_order_id);
      return {
        statusCode: 400,
        body: JSON.stringify({ error: "Payment signature verification failed. Do not mark as paid." }),
      };
    }

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ok: true,
        orderId: razorpay_order_id,
        paymentId: razorpay_payment_id,
      }),
    };
  } catch (error) {
    console.error("verify-payment error:", error.message);
    return { statusCode: 500, body: JSON.stringify({ error: "Signature verification encountered an internal error." }) };
  }
};
