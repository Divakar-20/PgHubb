/**
 * Lightweight zero-dependency SMTP client over Node.js built-in net/tls.
 * Supports SMTPS (port 465) and STARTTLS (port 587) with AUTH LOGIN.
 */

import dns from "node:dns";
import net from "node:net";
import tls from "node:tls";
import dotenv from "dotenv";

dns.setDefaultResultOrder("ipv4first");
dotenv.config();

function isConfigured(value) {
  return Boolean(value && !value.startsWith("your_") && !value.startsWith("replace_"));
}

export function isSmtpConfigured() {
  const user = String(process.env.SMTP_USER || "").trim();
  const pass = String(process.env.SMTP_PASS || "").replace(/\s+/g, "");
  return isConfigured(user) && isConfigured(pass);
}

function readSmtpResponse(socket, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      cleanup();
      try { socket.destroy(); } catch (_) {}
      reject(new Error("SMTP response timed out"));
    }, timeoutMs);

    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split(/\r?\n/);
      // Check all complete lines except trailing partial
      for (let i = 0; i < lines.length - 1; i++) {
        const line = lines[i];
        if (/^\d{3}\s/.test(line)) {
          cleanup();
          resolve({ code: Number(line.slice(0, 3)), message: buffer.trim() });
          return;
        }
      }
    };

    const onError = (err) => {
      cleanup();
      reject(err);
    };

    const onClose = () => {
      cleanup();
      if (buffer) {
        resolve({ code: Number(buffer.slice(0, 3)) || 0, message: buffer.trim() });
      } else {
        reject(new Error("SMTP connection closed unexpectedly"));
      }
    };

    function cleanup() {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    }

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

async function sendCommand(socket, cmd, expectedCodes) {
  const allowed = Array.isArray(expectedCodes) ? expectedCodes : [expectedCodes];
  const respPromise = readSmtpResponse(socket);
  socket.write(cmd + "\r\n");
  const resp = await respPromise;
  if (!allowed.includes(resp.code)) {
    throw new Error(`SMTP error on "${cmd.split(" ")[0]}": ${resp.code} ${resp.message}`);
  }
  return resp;
}

async function resolveIpv4Host(host) {
  if (net.isIP(host)) return host;
  try {
    const ips = await dns.promises.resolve4(host);
    if (Array.isArray(ips) && ips.length > 0) return ips[0];
  } catch (_) {}
  try {
    const looked = await dns.promises.lookup(host, { family: 4 });
    if (looked?.address) return looked.address;
  } catch (_) {}
  return host;
}

async function connectSocket({ host, port, useDirectTls, rejectUnauthorized }) {
  const targetHost = await resolveIpv4Host(host);
  return new Promise((resolve, reject) => {
    let settled = false;
    const onConnect = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("error", onErr);
      resolve(socket);
    };
    const onErr = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch (_) {}
      reject(err);
    };
    const socket = useDirectTls
      ? tls.connect({ host: targetHost, port, servername: host, rejectUnauthorized, family: 4 }, onConnect)
      : net.connect({ host: targetHost, port, family: 4 }, onConnect);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.off("error", onErr);
      try { socket.destroy(); } catch (_) {}
      reject(new Error(`SMTP connect timed out (${targetHost}:${port})`));
    }, 8000);
    socket.once("error", onErr);
  });
}

function upgradeStartTls(plainSocket, host, rejectUnauthorized) {
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect(
      { socket: plainSocket, servername: host, rejectUnauthorized },
      () => {
        clearTimeout(timer);
        resolve(tlsSocket);
      }
    );
    const timer = setTimeout(() => {
      try { tlsSocket.destroy(); } catch (_) {}
      try { plainSocket.destroy(); } catch (_) {}
      reject(new Error("SMTP STARTTLS timed out"));
    }, 2000);
    tlsSocket.once("error", (err) => {
      clearTimeout(timer);
      try { tlsSocket.destroy(); } catch (_) {}
      reject(err);
    });
  });
}

function sanitizeHeader(val) {
  return String(val || "").replace(/[\r\n]+/g, " ").trim();
}

/** Send 1 or more emails sequentially over a single authenticated SMTP TLS session. */
export async function sendSmtpBatch(messages) {
  const list = (Array.isArray(messages) ? messages : [messages]).filter(Boolean);
  if (list.length === 0) return [];
  if (!isSmtpConfigured()) {
    return list.map(() => ({ sent: false, skipped: true, reason: "SMTP not configured" }));
  }

  const host = (process.env.SMTP_HOST || "smtp.gmail.com").trim();
  const port = Number(process.env.SMTP_PORT || 465);
  const useDirectTls = process.env.SMTP_SECURE !== "false" && port !== 587;
  const user = String(process.env.SMTP_USER || "tnpghub@gmail.com").trim();
  const pass = String(process.env.SMTP_PASS || "").replace(/\s+/g, "");
  const defaultSender = String(process.env.SMTP_FROM || user || "tnpghub@gmail.com").trim();
  const rejectUnauthorized = process.env.SMTP_ALLOW_SELF_SIGNED !== "true";
  let socket = null;
  const results = list.map(() => ({ sent: false, error: "Not attempted" }));

  try {
    socket = await connectSocket({ host, port, useDirectTls, rejectUnauthorized });
    const greeting = await readSmtpResponse(socket);
    if (greeting.code !== 220) {
      throw new Error(`Unexpected SMTP greeting: ${greeting.code}`);
    }

    let ehloResp = await sendCommand(socket, "EHLO pghub.dgatech.website", 250);

    if (!useDirectTls && process.env.SMTP_SECURE !== "false") {
      await sendCommand(socket, "STARTTLS", 220);
      socket = await upgradeStartTls(socket, host, rejectUnauthorized);
      ehloResp = await sendCommand(socket, "EHLO pghub.dgatech.website", 250);
    }

    const supportsPlain = /\bAUTH[^\r\n]*\bPLAIN\b/i.test(ehloResp.message || "");
    if (supportsPlain) {
      const plainToken = Buffer.from(`\0${user}\0${pass}`, "utf8").toString("base64");
      try {
        await sendCommand(socket, `AUTH PLAIN ${plainToken}`, 235);
      } catch (_) {
        await sendCommand(socket, "AUTH LOGIN", 334);
        await sendCommand(socket, Buffer.from(user, "utf8").toString("base64"), 334);
        await sendCommand(socket, Buffer.from(pass, "utf8").toString("base64"), 235);
      }
    } else {
      await sendCommand(socket, "AUTH LOGIN", 334);
      await sendCommand(socket, Buffer.from(user, "utf8").toString("base64"), 334);
      await sendCommand(socket, Buffer.from(pass, "utf8").toString("base64"), 235);
    }

    for (let idx = 0; idx < list.length; idx++) {
      const msg = list[idx];
      const toList = (Array.isArray(msg.to) ? msg.to : [msg.to]).map(sanitizeHeader).filter(Boolean);
      if (toList.length === 0) {
        results[idx] = { sent: false, skipped: true, reason: "No recipients" };
        continue;
      }
      const fromAddr = sanitizeHeader(msg.from || defaultSender);
      const replyTo = sanitizeHeader(msg.replyTo || process.env.SMTP_REPLY_TO || defaultSender);
      const envelopeFrom = (fromAddr.match(/<([^>]+)>/)?.[1] || user).trim();

      try {
        if (idx > 0) {
          await sendCommand(socket, "RSET", 250);
        }
        await sendCommand(socket, `MAIL FROM:<${envelopeFrom}>`, 250);
        for (const rcpt of toList) {
          const addr = (rcpt.match(/<([^>]+)>/)?.[1] || rcpt).trim();
          await sendCommand(socket, `RCPT TO:<${addr}>`, [250, 251]);
        }
        await sendCommand(socket, "DATA", 354);

        const encodedSubject = `=?UTF-8?B?${Buffer.from(sanitizeHeader(msg.subject), "utf8").toString("base64")}?=`;
        const bodyLines = String(msg.text || "")
          .replace(/\r?\n/g, "\r\n")
          .split("\r\n")
          .map((line) => (line.startsWith(".") ? "." + line : line))
          .join("\r\n");

        const rawMsg = [
          `From: PgHub Tamilnadu <${envelopeFrom}>`,
          `Reply-To: ${replyTo}`,
          `To: ${toList.join(", ")}`,
          `Subject: ${encodedSubject}`,
          `Date: ${new Date().toUTCString()}`,
          `MIME-Version: 1.0`,
          `Content-Type: text/plain; charset=utf-8`,
          `Content-Transfer-Encoding: 8bit`,
          ``,
          bodyLines,
          `.`
        ].join("\r\n");

        const dataRespPromise = readSmtpResponse(socket);
        socket.write(rawMsg + "\r\n");
        const dataResp = await dataRespPromise;
        if (dataResp.code !== 250) {
          throw new Error(`SMTP DATA failed: ${dataResp.code} ${dataResp.message}`);
        }
        results[idx] = { sent: true, to: toList };
      } catch (itemErr) {
        results[idx] = { sent: false, error: itemErr?.message || String(itemErr), to: toList };
      }
    }

    try {
      await sendCommand(socket, "QUIT", [221, 250]);
    } catch (_) {}

    return results;
  } catch (err) {
    const connErr = err?.message || String(err);
    return results.map((r) => (r.sent ? r : { sent: false, error: connErr }));
  } finally {
    try {
      socket?.destroy();
    } catch (_) {}
  }
}

export async function sendSmtpEmail(opts) {
  const [res] = await sendSmtpBatch([opts]);
  return res || { sent: false, error: "Empty SMTP batch response" };
}
