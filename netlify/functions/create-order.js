/**
 * Netlify Function: POST /api/create-order
 *
 * Creates a Razorpay order for any payment type (listing fee, booking, etc.)
 * Returns { order_id, amount, currency, key_id } to the frontend.
 *
 * The KEY_SECRET never leaves this server-side function.
 */

import Razorpay from "razorpay";
import dotenv from "dotenv";

dotenv.config();

function isConfigured(value) {
  return Boolean(value && !value.startsWith("your_") && !value.startsWith("replace_"));
}

export const handler = async (event) => {
  // Only accept POST
  if (event.httpMethod !== "POST") {
    return { statusCode: 405, body: JSON.stringify({ error: "Method not allowed." }) };
  }

  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;

  if (!isConfigured(keyId) || !isConfigured(keySecret)) {
    console.error("Razorpay credentials are not configured in environment variables.");
    return {
      statusCode: 503,
      body: JSON.stringify({
        error: "Payment gateway is not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in Netlify environment variables.",
      }),
    };
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return { statusCode: 400, body: JSON.stringify({ error: "Request body must be valid JSON." }) };
  }

  const rawAmount = Number(body.amount);
  if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
    return { statusCode: 400, body: JSON.stringify({ error: "A positive numeric amount (in INR) is required." }) };
  }

  // Amount in paise (multiply INR × 100)
  const amountPaise = Math.round(rawAmount * 100);
  if (amountPaise < 100) {
    return { statusCode: 400, body: JSON.stringify({ error: "Minimum payment amount is ₹1.00 (100 paise)." }) };
  }

  const currency = (typeof body.currency === "string" && body.currency.trim()) || "INR";
  const rawReceipt = (typeof body.receipt === "string" && body.receipt.trim()) || `pghub_${Date.now()}`;
  const receipt = rawReceipt.slice(0, 40);
  const rawNotes = body.notes && typeof body.notes === "object" ? body.notes : {};
  const notes = Object.fromEntries(
    Object.entries(rawNotes).slice(0, 14).map(([k, v]) => [String(k).slice(0, 64), String(v ?? "").slice(0, 240)])
  );

  // Attach transparent platform vs PG owner payout split metadata
  if (body.split && typeof body.split === "object") {
    if (body.split.roomFeeInr !== undefined) notes.room_fee_inr = String(body.split.roomFeeInr);
    if (body.split.platformFeeInr !== undefined) notes.platform_fee_inr = String(body.split.platformFeeInr);
    if (body.split.ownerEmail) notes.owner_email = String(body.split.ownerEmail).slice(0, 120);
    if (body.split.feeLabel) notes.fee_label = String(body.split.feeLabel).slice(0, 60);
  }

  const orderPayload = { amount: amountPaise, currency, receipt, notes };

  // Optional Razorpay Route transfer support when a PG owner linked account (acc_*) is configured
  if (Array.isArray(body.transfers) && body.transfers.length > 0) {
    const validTransfers = body.transfers.filter(
      (t) => t && typeof t.account === "string" && t.account.startsWith("acc_") && Number(t.amount) > 0
    );
    if (validTransfers.length > 0) {
      orderPayload.transfers = validTransfers;
    }
  }

  try {
    const razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret });
    const order = await razorpay.orders.create(orderPayload);

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        order_id: order.id,
        amount: order.amount,
        currency: order.currency,
        key_id: keyId,  // PUBLIC key only — safe to return
        split_recorded: Boolean(notes.platform_fee_inr || notes.room_fee_inr),
      }),
    };
  } catch (error) {
    const message = error?.error?.description || error?.message || "Razorpay order creation failed.";
    console.error("create-order error:", message);
    return { statusCode: 500, body: JSON.stringify({ error: message }) };
  }
};
