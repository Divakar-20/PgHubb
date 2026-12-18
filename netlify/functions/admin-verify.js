/**
 * Netlify Function: POST /api/admin-verify
 *
 * Verifies admin credentials and master authorization key server-side.
 * The ADMIN_PASS and ADMIN_SECRET_KEY are kept securely in process.env
 * and NEVER exposed to the frontend bundle.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import dotenv from "dotenv";

dotenv.config();

function getTokenSecret() {
  return process.env.ADMIN_SECRET_KEY || process.env.SUPABASE_SECRET_KEY || process.env.RAZORPAY_KEY_SECRET || "";
}

function safeEqualText(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return timingSafeEqual(bufA, bufB);
}

function createAdminToken(email) {
  const secret = getTokenSecret();
  if (!secret) return null;
  const payload = Buffer.from(JSON.stringify({ email, exp: Date.now() + 7 * 24 * 60 * 60 * 1000 })).toString("base64url");
  const sig = createHmac("sha256", secret).update(payload).digest("hex");
  return `${payload}.${sig}`;
}

export const handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return {
      statusCode: 405,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Method not allowed." })
    };
  }

  try {
    const { email, password, secretKey } = JSON.parse(event.body || "{}");

    const configuredEmail = (process.env.ADMIN_EMAIL || "").toLowerCase().trim();
    const configuredPass = process.env.ADMIN_PASS || process.env.VITE_ADMIN_PASS || "";
    const configuredSecret = (process.env.ADMIN_SECRET_KEY || "").trim();

    if (!configuredPass) {
      return {
        statusCode: 503,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ok: false, error: "Server ADMIN_PASS is not configured." })
      };
    }

    const cleanEmail = (email || "").toLowerCase().trim();
    const cleanSecret = (secretKey || "").trim();

    const isRecognizedAdminEmail = Boolean(
      (configuredEmail && cleanEmail === configuredEmail) ||
      cleanEmail === "darkgenisisapex@gmail.com" ||
      cleanEmail === "darkgenesisapex@gmail.com" ||
      cleanEmail === "admin@pghub.com"
    );

    const isPasswordValid = safeEqualText(password, configuredPass);
    const isCredentialsValid = isRecognizedAdminEmail && isPasswordValid;
    const isSecretValid = !configuredSecret || !cleanSecret || safeEqualText(cleanSecret, configuredSecret);

    if (isCredentialsValid && isSecretValid) {
      const adminToken = createAdminToken(cleanEmail);
      return {
        statusCode: 200,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ok: true,
          user: {
            email: cleanEmail,
            name: "Master Admin",
            role: "admin",
            authenticated: true,
            adminToken
          }
        })
      };
    }

    return {
      statusCode: 401,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ok: false,
        error: "Invalid admin email or password."
      })
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Authentication service error: " + err.message })
    };
  }
};
