import { requiredSecret } from "./http.ts";

export function razorpayCredentials() {
  const keyId = requiredSecret("RAZORPAY_KEY_ID");
  const keySecret = requiredSecret("RAZORPAY_KEY_SECRET");
  return {
    keyId,
    authorization: `Basic ${btoa(`${keyId}:${keySecret}`)}`,
  };
}

export async function razorpayRequest(path: string, init: RequestInit = {}) {
  const { authorization } = razorpayCredentials();
  const response = await fetch(`https://api.razorpay.com/v1${path}`, {
    ...init,
    headers: {
      Authorization: authorization,
      "Content-Type": "application/json",
      ...init.headers,
    },
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reason = payload?.error?.description || `Razorpay returned HTTP ${response.status}.`;
    throw new Error(reason);
  }
  return payload;
}

export function verifyHmacSha256(secret: string, message: string, actual: string) {
  const encoder = new TextEncoder();
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  ).then(async (key) => {
    const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
    if (!/^[a-f0-9]{64}$/i.test(actual)) return false;
    const provided = Uint8Array.from(actual.match(/.{2}/g) || [], (byte) => Number.parseInt(byte, 16));
    if (provided.length !== expected.length) return false;
    let difference = 0;
    for (let index = 0; index < expected.length; index += 1) difference |= expected[index] ^ provided[index];
    return difference === 0;
  });
}
