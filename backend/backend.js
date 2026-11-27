import dotenv from "dotenv";
import { createHmac, timingSafeEqual } from "node:crypto";
import nodemailer from "nodemailer";
import Razorpay from "razorpay";

dotenv.config();

function isConfigured(value) {
  return Boolean(
    value && !value.startsWith("your_") && !value.startsWith("replace_"),
  );
}

const smtpConfigured =
  isConfigured(process.env.SMTP_USER) && isConfigured(process.env.SMTP_PASS);
const razorpayConfigured =
  isConfigured(process.env.RAZORPAY_KEY_ID) &&
  isConfigured(process.env.RAZORPAY_KEY_SECRET);

const mailTransporter = smtpConfigured
  ? nodemailer.createTransport({
      host: process.env.SMTP_HOST || "smtp.gmail.com",
      port: Number(process.env.SMTP_PORT || 465),
      secure: process.env.SMTP_SECURE !== "false",
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    })
  : null;

const razorpayClient = razorpayConfigured
  ? new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    })
  : null;

export function getIntegrationStatus() {
  return {
    smtp: {
      configured: Boolean(mailTransporter),
      host: process.env.SMTP_HOST || "smtp.gmail.com",
    },
    razorpay: {
      configured: Boolean(razorpayClient),
      keyIdPresent: isConfigured(process.env.RAZORPAY_KEY_ID),
    },
  };
}

export async function verifySmtp() {
  if (!mailTransporter) throw new Error("SMTP is not configured.");
  await mailTransporter.verify();
}

export async function sendEmail({ to, subject, text }) {
  if (!mailTransporter) throw new Error("SMTP is not configured.");
  return mailTransporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to,
    subject,
    text,
  });
}

export async function createRazorpayOrder({
  amount,
  currency = "INR",
  receipt,
}) {
  if (!razorpayClient) throw new Error("Razorpay is not configured.");
  const amountInPaise = Math.round(Number(amount) * 100);
  if (!Number.isInteger(amountInPaise) || amountInPaise < 100) {
    throw new Error("Amount must be at least INR 1.00.");
  }
  return razorpayClient.orders.create({
    amount: amountInPaise,
    currency,
    receipt: receipt || `pghub_${Date.now()}`,
  });
}

export function verifyRazorpayPaymentSignature({
  orderId,
  paymentId,
  signature,
}) {
  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!secret || !orderId || !paymentId || !signature) return false;
  const expected = createHmac("sha256", secret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
  const expectedBuffer = Buffer.from(expected, "hex");
  const actualBuffer = Buffer.from(signature, "hex");
  return (
    expectedBuffer.length === actualBuffer.length &&
    timingSafeEqual(expectedBuffer, actualBuffer)
  );
}

export function verifyRazorpayWebhookSignature(body, signature) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret || !signature) return false;
  const expectedBuffer = createHmac("sha256", secret).update(body).digest();
  const actualBuffer = Buffer.from(signature, "hex");
  return (
    expectedBuffer.length === actualBuffer.length &&
    timingSafeEqual(expectedBuffer, actualBuffer)
  );
}
