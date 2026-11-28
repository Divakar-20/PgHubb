/**
 * Lightweight zero-dependency SMTP client over Node.js built-in net/tls.
 * Supports SMTPS (port 465) and STARTTLS (port 587) with AUTH LOGIN.
 */

import net from "node:net";
import tls from "node:tls";

function isConfigured(value) {
  return Boolean(value && !value.startsWith("your_") && !value.startsWith("replace_"));
}

export function isSmtpConfigured() {
  return isConfigured(process.env.SMTP_USER) && isConfigured(process.env.SMTP_PASS);
}

function readSmtpResponse(socket, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      cleanup();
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

function connectSocket({ host, port, useDirectTls, rejectUnauthorized }) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("SMTP connect timed out")), 5000);
    const onConnect = () => {
      clearTimeout(timer);
      socket.off("error", onErr);
      resolve(socket);
    };
    const onErr = (err) => {
      clearTimeout(timer);
      reject(err);
    };
    const socket = useDirectTls
      ? tls.connect({ host, port, servername: host, rejectUnauthorized }, onConnect)
      : net.connect({ host, port }, onConnect);
    socket.once("error", onErr);
  });
}

function upgradeStartTls(plainSocket, host, rejectUnauthorized) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("SMTP STARTTLS timed out")), 5000);
    const tlsSocket = tls.connect(
      { socket: plainSocket, servername: host, rejectUnauthorized },
      () => {
        clearTimeout(timer);
        resolve(tlsSocket);
      }
    );
    tlsSocket.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function sanitizeHeader(val) {
  return String(val || "").replace(/[\r\n]+/g, " ").trim();
}

export async function sendSmtpEmail({ to, subject, text, from }) {
  if (!isSmtpConfigured()) {
    return { sent: false, skipped: true, reason: "SMTP not configured" };
  }

  const host = (process.env.SMTP_HOST || "smtp.gmail.com").trim();
  const port = Number(process.env.SMTP_PORT || 465);
  const useDirectTls = process.env.SMTP_SECURE !== "false" && port !== 587;
  const user = process.env.SMTP_USER.trim();
  const pass = process.env.SMTP_PASS;
  const fromAddr = sanitizeHeader(from || process.env.SMTP_FROM || user);
  const toList = (Array.isArray(to) ? to : [to]).map(sanitizeHeader).filter(Boolean);
  if (toList.length === 0) return { sent: false, skipped: true, reason: "No recipients" };

  const rejectUnauthorized = process.env.SMTP_ALLOW_SELF_SIGNED !== "true";
  let socket = null;

  try {
    socket = await connectSocket({ host, port, useDirectTls, rejectUnauthorized });
    const greeting = await readSmtpResponse(socket);
    if (greeting.code !== 220) {
      throw new Error(`Unexpected SMTP greeting: ${greeting.code}`);
    }

    await sendCommand(socket, "EHLO pghub.dgatech.website", 250);

    if (!useDirectTls && process.env.SMTP_SECURE !== "false") {
      await sendCommand(socket, "STARTTLS", 220);
      socket = await upgradeStartTls(socket, host, rejectUnauthorized);
      await sendCommand(socket, "EHLO pghub.dgatech.website", 250);
    }

    await sendCommand(socket, "AUTH LOGIN", 334);
    await sendCommand(socket, Buffer.from(user, "utf8").toString("base64"), 334);
    await sendCommand(socket, Buffer.from(pass, "utf8").toString("base64"), 235);

    const envelopeFrom = (fromAddr.match(/<([^>]+)>/)?.[1] || user).trim();
    await sendCommand(socket, `MAIL FROM:<${envelopeFrom}>`, 250);
    for (const rcpt of toList) {
      const addr = (rcpt.match(/<([^>]+)>/)?.[1] || rcpt).trim();
      await sendCommand(socket, `RCPT TO:<${addr}>`, [250, 251]);
    }

    await sendCommand(socket, "DATA", 354);

    const encodedSubject = `=?UTF-8?B?${Buffer.from(sanitizeHeader(subject), "utf8").toString("base64")}?=`;
    const bodyLines = String(text || "")
      .replace(/\r?\n/g, "\r\n")
      .split("\r\n")
      .map((line) => (line.startsWith(".") ? "." + line : line))
      .join("\r\n");

    const message = [
      `From: PgHub Alerts <${envelopeFrom}>`,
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
    socket.write(message + "\r\n");
    const dataResp = await dataRespPromise;
    if (dataResp.code !== 250) {
      throw new Error(`SMTP DATA failed: ${dataResp.code} ${dataResp.message}`);
    }

    try {
      await sendCommand(socket, "QUIT", [221, 250]);
    } catch (_) {}

    return { sent: true };
  } finally {
    try {
      socket?.destroy();
    } catch (_) {}
  }
}
