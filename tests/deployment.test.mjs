import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { verifyHmacSha256 } from "../supabase/functions/_shared/razorpay.ts";

const projectFile = (path) => new URL(`../${path}`, import.meta.url);

test("Netlify publishes the Vite build and redirects client-side routes", async () => {
  const config = await readFile(projectFile("netlify.toml"), "utf8");
  const html = await readFile(projectFile("index.html"), "utf8");
  assert.match(config, /command = "npm run build"/);
  assert.match(config, /publish = "dist"/);
  assert.match(config, /to = "\/index\.html"/);
  assert.match(html, /id="root"/);
  assert.match(html, /src="\/src\/main\.js"/);
});

test("Supabase migration protects rows and permits review only after payment", async () => {
  const migration = await readFile(
    projectFile("supabase/migrations/20261005060000_react_supabase_marketplace.sql"),
    "utf8",
  );
  for (const table of ["profiles", "listings", "listing_images", "listing_payments"]) {
    assert.match(migration, new RegExp(`alter table public\\.${table} enable row level security`, "i"));
  }
  assert.match(migration, /listing_fee_paise integer not null default 49900 check \(listing_fee_paise = 49900\)/i);
  assert.match(migration, /status = 'pending_payment'[\s\S]*?paid_at is null/i);
  assert.match(migration, /set status = 'pending_review', paid_at = now\(\)/i);
  assert.match(migration, /revoke all on function public\.complete_listing_payment[\s\S]*?from public, anon, authenticated/i);
  assert.match(migration, /grant execute on function public\.complete_listing_payment[\s\S]*?to service_role/i);
  assert.doesNotMatch(migration, /create policy listing_images_public_read/i);
});

test("Razorpay HMAC verification accepts only the original signed message", async () => {
  const secret = "test-only-secret";
  const message = "order_test|payment_test";
  const signature = createHmac("sha256", secret).update(message).digest("hex");
  assert.equal(await verifyHmacSha256(secret, message, signature), true);
  assert.equal(await verifyHmacSha256(secret, `${message}!`, signature), false);
  assert.equal(await verifyHmacSha256(secret, message, "not-a-signature"), false);
});

test("frontend config example is placeholders only and edge secrets stay server-side", async () => {
  const envExample = await readFile(projectFile(".env.example"), "utf8");
  const mainScript = await readFile(projectFile("src/main.js"), "utf8");
  assert.match(envExample, /VITE_SUPABASE_URL=https:\/\/your-project-ref\.supabase\.co/);
  assert.match(envExample, /VITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_replace_me/);
  assert.doesNotMatch(envExample, /SERVICE_ROLE|SECRET_KEY|RAZORPAY_KEY_SECRET/i);
  assert.match(mainScript, /supabase/);
  assert.doesNotMatch(mainScript, /\/api\//);
});
