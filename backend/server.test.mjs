import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
let serverProcess;
let baseUrl;

async function getAvailablePort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

before(async () => {
  const port = await getAvailablePort();
  baseUrl = `http://127.0.0.1:${port}`;
  serverProcess = spawn(process.execPath, ["backend/server.mjs"], {
    cwd: projectRoot,
    env: { ...process.env, PORT: String(port), NODE_ENV: "test" },
    stdio: ["ignore", "pipe", "pipe"],
  });

  await new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(
      () => reject(new Error("API server did not start.")),
      10_000,
    );
    serverProcess.stdout.on("data", (chunk) => {
      output += chunk.toString();
      if (output.includes(`listening on http://localhost:${port}`)) {
        clearTimeout(timeout);
        resolve();
      }
    });
    serverProcess.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    serverProcess.once("exit", () => {
      clearTimeout(timeout);
      reject(new Error("API server exited during startup."));
    });
  });
});

after(async () => {
  if (!serverProcess || serverProcess.exitCode !== null) return;
  serverProcess.kill();
  await once(serverProcess, "exit");
});

test("serves the website with runtime Supabase config", async () => {
  const response = await fetch(baseUrl);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.match(html, /window\.PGHUB_SUPABASE_URL=/);
  assert.match(html, /window\.PGHUB_SUPABASE_ANON_KEY=/);
  assert.doesNotMatch(html, /sb_secret_|SUPABASE_SECRET_KEY|service_role/i);
  assert.doesNotMatch(html, /PGHUB_RUNTIME_CONFIG/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
});

test("requires a verified Supabase session for private API routes", async () => {
  const responses = await Promise.all([
    fetch(`${baseUrl}/api/me`),
    fetch(`${baseUrl}/api/me`, {
      headers: { Authorization: "Bearer invalid" },
    }),
    fetch(`${baseUrl}/api/bookings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }),
    fetch(`${baseUrl}/api/owner/listings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }),
    fetch(`${baseUrl}/api/admin/listings`),
    fetch(`${baseUrl}/api/payments/razorpay/order`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }),
    fetch(`${baseUrl}/api/notifications/email`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        to: "victim@example.com",
        subject: "test",
        text: "test",
      }),
    }),
  ]);
  assert.deepEqual(
    responses.map((response) => response.status),
    [401, 401, 401, 401, 401, 401, 401],
  );
  await Promise.all(responses.map((response) => response.body.cancel()));
});

test("readiness checks database and Supabase Auth without returning secrets", async () => {
  const response = await fetch(`${baseUrl}/api/health`);
  const health = await response.json();
  assert.ok([200, 503].includes(response.status));
  assert.equal(typeof health.checks.database, "boolean");
  assert.equal(typeof health.checks.supabaseAuth, "boolean");
  assert.equal(typeof health.checks.supabaseStorage, "boolean");
  assert.doesNotMatch(
    JSON.stringify(health),
    /secret|publishable|service.role/i,
  );
});

test("listing reads return inventory or a clear database-unavailable response", async () => {
  const response = await fetch(`${baseUrl}/api/listings`);
  const payload = await response.json();
  assert.ok([200, 503].includes(response.status));
  if (response.status === 200) assert.ok(Array.isArray(payload.listings));
  else
    assert.match(payload.error, /database is unavailable|not been migrated/i);
});

test("rejects cross-origin requests", async () => {
  const response = await fetch(`${baseUrl}/api/integrations/status`, {
    headers: { Origin: "https://untrusted.example" },
  });
  assert.equal(response.status, 403);
  await response.body.cancel();
});

test("rejects oversized payment webhooks", async () => {
  const response = await fetch(`${baseUrl}/api/payments/razorpay/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "x".repeat(256_001),
  });
  assert.equal(response.status, 413);
  await response.body.cancel();
});

test("rate-limits repeated integration requests", async () => {
  let lastResponse;
  for (let request = 0; request < 121; request += 1) {
    lastResponse = await fetch(`${baseUrl}/api/integrations/status`);
    await lastResponse.body.cancel();
  }
  assert.equal(lastResponse.status, 429);
});
