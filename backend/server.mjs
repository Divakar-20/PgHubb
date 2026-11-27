import http from "node:http";
import {
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import { PrismaClient } from "@prisma/client";
import { createRemoteJWKSet, jwtVerify } from "jose";
import {
  createRazorpayOrder,
  getIntegrationStatus,
  sendEmail,
  verifyRazorpayPaymentSignature,
  verifyRazorpayWebhookSignature,
  verifySmtp,
} from "./backend.js";

const port = Number(process.env.PORT || 3000);
const supabaseUrl = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL)
  ?.replace(/\/+$/, "");
const supabasePublishableKey =
  process.env.SUPABASE_PUBLISHABLE_KEY ||
  process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
const supabaseStorageKey =
  process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
const storageBucket = process.env.SUPABASE_STORAGE_BUCKET || "pghub-listing-images";
const maxListingImageBytes = 4 * 1024 * 1024;
const jwksUrl =
  process.env.SUPABASE_JWKS_URL ||
  (supabaseUrl && `${supabaseUrl}/auth/v1/.well-known/jwks.json`);
const frontendUrl = process.env.APP_ORIGIN;
const isProduction = process.env.NODE_ENV === "production";
const allowedOrigins = new Set(
  [
    ...(!isProduction
      ? [
          "http://localhost:3000",
          "http://localhost:4173",
          "http://127.0.0.1:4173",
        ]
      : []),
    ...(process.env.ALLOWED_ORIGINS || "")
      .split(",")
      .map((origin) => origin.trim()),
    ...(frontendUrl ? [frontendUrl] : []),
  ]
    .filter(Boolean)
    .map((origin) => new URL(origin).origin),
);
const demoAccounts = {
  user: "demo@pghub.com",
  owner: "demo-owner@pghub.com",
  admin: "demo-admin@pghub.com",
};
const localDemoPassword = process.env.DEMO_LOGIN_PASSWORD || "Demo@123";
const localDemoAccounts = Object.fromEntries(
  Object.entries(demoAccounts).map(([role, email]) => [
    role,
    {
      email,
      role,
      passwordHash: hashPassword(localDemoPassword),
      active: true,
    },
  ]),
);
const prisma = new PrismaClient();
const requestWindows = new Map();
let storageBucketPromise;
const rateLimitCleanup = setInterval(() => {
  const now = Date.now();
  for (const [key, window] of requestWindows) {
    if (now - window.start >= 60_000) requestWindows.delete(key);
  }
}, 60_000);
rateLimitCleanup.unref();

if (!supabaseUrl || !supabasePublishableKey || !jwksUrl) {
  throw new Error(
    "SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY are required; configure SUPABASE_JWKS_URL if the default JWKS URL is not used.",
  );
}
if (isProduction && allowedOrigins.size === 0) {
  throw new Error(
    "APP_ORIGIN or ALLOWED_ORIGINS must be configured in production.",
  );
}
if (!/^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/i.test(storageBucket)) {
  throw new Error("SUPABASE_STORAGE_BUCKET must be a valid bucket identifier.");
}

const jwks = createRemoteJWKSet(new URL(jwksUrl));

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(response, status, body) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(body));
}

function checkRateLimit(request, key, maximum = 120) {
  const now = Date.now();
  const address = request.socket.remoteAddress || "unknown";
  const limitKey = `${address}:${key}`;
  const window = requestWindows.get(limitKey);
  if (!window || now - window.start >= 60_000) {
    requestWindows.set(limitKey, { start: now, count: 1 });
    return true;
  }
  window.count += 1;
  return window.count <= maximum;
}

function readBody(request, limit = 100_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) tooLarge = true;
      else chunks.push(chunk);
    });
    request.on("end", () => {
      if (tooLarge) {
        reject(new HttpError(413, "Request body is too large."));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    request.on("error", reject);
  });
}

async function readJson(request, limit = 100_000) {
  if (
    !request.headers["content-type"]
      ?.toLowerCase()
      .startsWith("application/json")
  ) {
    throw new HttpError(415, "Content-Type must be application/json.");
  }
  const body = await readBody(request, limit);
  try {
    return JSON.parse(body.toString("utf8") || "{}");
  } catch {
    throw new HttpError(400, "Request body must be valid JSON.");
  }
}

function isStorageConfigured() {
  return Boolean(
    supabaseStorageKey &&
      !/(your_|replace_)/i.test(supabaseStorageKey),
  );
}

function getStorageHeaders() {
  if (!isStorageConfigured()) {
    throw new HttpError(503, "Supabase Storage is not configured.");
  }
  return {
    apikey: supabaseStorageKey,
    Authorization: `Bearer ${supabaseStorageKey}`,
  };
}

async function ensureListingImagesBucket(createIfMissing = true) {
  if (!storageBucketPromise) {
    storageBucketPromise = (async () => {
      const headers = getStorageHeaders();
      const bucketUrl = `${supabaseUrl}/storage/v1/bucket/${encodeURIComponent(storageBucket)}`;
      let response = await fetch(bucketUrl, {
        headers,
        signal: AbortSignal.timeout(8000),
      });

      if (response.status === 404) {
        if (!createIfMissing) {
          throw new HttpError(
            503,
            "The PgHub listing image bucket has not been created yet.",
          );
        }
        response = await fetch(`${supabaseUrl}/storage/v1/bucket`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            id: storageBucket,
            name: storageBucket,
            public: true,
            file_size_limit: maxListingImageBytes,
            allowed_mime_types: ["image/jpeg", "image/png", "image/webp"],
          }),
          signal: AbortSignal.timeout(8000),
        });
        if (response.status === 409) {
          response = await fetch(bucketUrl, {
            headers,
            signal: AbortSignal.timeout(8000),
          });
        }
      }

      if (!response.ok) {
        throw new HttpError(
          503,
          "The PgHub listing image bucket is unavailable. Check the Supabase Storage configuration.",
        );
      }
      const bucket = await response.json();
      if (bucket.public !== true) {
        throw new HttpError(
          503,
          "The PgHub listing image bucket must allow public reads.",
        );
      }
      return true;
    })().catch((error) => {
      storageBucketPromise = null;
      throw error;
    });
  }
  return storageBucketPromise;
}

function decodeListingImage(dataUrl) {
  const match =
    typeof dataUrl === "string" &&
    /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(
      dataUrl,
    );
  if (!match) {
    throw new HttpError(
      400,
      "Images must be JPEG, PNG, or WebP files encoded as data URLs.",
    );
  }

  const extension = match[1] === "jpeg" ? "jpg" : match[1];
  const contentType = `image/${match[1]}`;
  const bytes = Buffer.from(match[2], "base64");
  if (
    !bytes.length ||
    bytes.length > maxListingImageBytes ||
    bytes.toString("base64") !== match[2]
  ) {
    throw new HttpError(400, "An image is empty, invalid, or exceeds 4 MB.");
  }

  const isJpeg =
    contentType === "image/jpeg" &&
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff;
  const isPng =
    contentType === "image/png" &&
    bytes.subarray(0, 8).equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
  const isWebp =
    contentType === "image/webp" &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP";
  if (!isJpeg && !isPng && !isWebp) {
    throw new HttpError(400, "The image file contents do not match its type.");
  }
  return { bytes, contentType, extension };
}

async function uploadListingImage(ownerId, dataUrl) {
  const { bytes, contentType, extension } = decodeListingImage(dataUrl);
  await ensureListingImagesBucket();
  const objectPath = `${ownerId}/${randomUUID()}.${extension}`;
  const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
  const response = await fetch(
    `${supabaseUrl}/storage/v1/object/${encodeURIComponent(storageBucket)}/${encodedPath}`,
    {
      method: "POST",
      headers: {
        ...getStorageHeaders(),
        "Content-Type": contentType,
        "x-upsert": "false",
      },
      body: bytes,
      signal: AbortSignal.timeout(20_000),
    },
  );
  if (!response.ok) {
    throw new HttpError(
      502,
      "Supabase Storage could not save the listing image. Please try again.",
    );
  }
  return {
    objectPath,
    publicUrl: `${supabaseUrl}/storage/v1/object/public/${encodeURIComponent(storageBucket)}/${encodedPath}`,
  };
}

async function removeListingImages(objectPaths) {
  if (!objectPaths.length) return;
  try {
    const response = await fetch(
      `${supabaseUrl}/storage/v1/object/${encodeURIComponent(storageBucket)}`,
      {
        method: "DELETE",
        headers: {
          ...getStorageHeaders(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ prefixes: objectPaths }),
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!response.ok) throw new Error("Storage cleanup request failed.");
  } catch {
    console.error(
      "Supabase Storage could not remove unlinked listing images.",
    );
  }
}

function safeEqualHex(expected, supplied) {
  if (!/^[a-f0-9]+$/i.test(supplied || "")) return false;
  const expectedBuffer = Buffer.from(expected, "hex");
  const suppliedBuffer = Buffer.from(supplied, "hex");
  return (
    expectedBuffer.length === suppliedBuffer.length &&
    timingSafeEqual(expectedBuffer, suppliedBuffer)
  );
}

function hashPassword(value) {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(value, salt, 64).toString("hex")}`;
}

function isDemoPasswordValid(password, passwordHash) {
  const [salt, storedKey] = passwordHash.split(":");
  if (!salt || !storedKey) return false;
  const derivedKey = scryptSync(password, salt, 64).toString("hex");
  return safeEqualHex(storedKey, derivedKey);
}

async function resolveDemoAccount(email, role) {
  try {
    return await prisma.demoAccount.findUnique({ where: { email } });
  } catch (error) {
    if (process.env.NODE_ENV === "production") {
      throw error;
    }
    if (localDemoAccounts[role]?.email === email) {
      console.warn(
        `[demo-login] Database unavailable; using local preview demo credentials for ${email}.`,
      );
      return localDemoAccounts[role];
    }
    return null;
  }
}

async function getVerifiedUser(request) {
  const authorization = request.headers.authorization || "";
  const token = authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : "";
  if (!token) return null;

  try {
    const { payload } = await jwtVerify(token, jwks, {
      issuer: `${supabaseUrl}/auth/v1`,
      audience: "authenticated",
    });
    if (!payload.sub) return null;
    return {
      id: payload.sub,
      email: typeof payload.email === "string" ? payload.email : null,
      phone: typeof payload.phone === "string" ? payload.phone : null,
      role: payload.app_metadata?.role || "resident",
    };
  } catch {
    return null;
  }
}

async function requireUser(request) {
  const user = await getVerifiedUser(request);
  if (!user)
    throw new HttpError(401, "A valid Supabase access token is required.");
  return user;
}

async function requireAdmin(request) {
  const user = await requireUser(request);
  if (user.role !== "admin")
    throw new HttpError(403, "Administrator access is required.");
  return user;
}

function getPublicIntegrationStatus() {
  return {
    ...getIntegrationStatus(),
    supabaseStorage: {
      configured: isStorageConfigured(),
      bucket: storageBucket,
    },
  };
}

async function ensureProfile(user, role = "resident") {
  return prisma.profile.upsert({
    where: { id: user.id },
    update: {
      ...(user.email ? { email: user.email } : {}),
      ...(user.phone ? { phone: user.phone } : {}),
    },
    create: {
      id: user.id,
      email: user.email,
      phone: user.phone,
      role,
    },
  });
}

function toPublicListing(listing) {
  const attributes = listing.attributes || {};
  return {
    id: listing.id,
    title: listing.title,
    location: listing.location,
    roomType: listing.roomType,
    price: Number(listing.price),
    rules: listing.rules,
    listingAttributes: attributes,
    facilities: attributes.facilities || [],
    rating: Number(attributes.rating || 0),
    reviews: attributes.reviews || "Verified accommodation listing.",
    isFeatured: Boolean(attributes.featured),
    visibleOnPortal: listing.status === "published",
    status: listing.status,
    listingDurationMonths:
      attributes.listingDurationMonths == null
        ? null
        : Number(attributes.listingDurationMonths),
    ownerId: listing.owner?.email || listing.ownerId,
    ownerContact: attributes.ownerContact || undefined,
    mapUrl: attributes.mapUrl || "",
    imgs: listing.images.map((image) => image.url),
  };
}

function validateBookingInput(input) {
  if (!/^[0-9a-f-]{36}$/i.test(input.listingId || "")) {
    throw new HttpError(400, "A valid listingId is required.");
  }
  const months = Number(input.months ?? 1);
  if (!Number.isInteger(months) || months < 1 || months > 24) {
    throw new HttpError(400, "Booking months must be an integer from 1 to 24.");
  }
  return { listingId: input.listingId, months };
}

function containsMarkup(value) {
  if (typeof value === "string") return /[<>]/.test(value);
  if (Array.isArray(value)) return value.some(containsMarkup);
  if (value && typeof value === "object") {
    return Object.values(value).some(containsMarkup);
  }
  return false;
}

function validateListingInput(input) {
  const fields = [
    ["title", 160],
    ["location", 240],
    ["roomType", 80],
  ];
  const listing = {};
  for (const [field, maximum] of fields) {
    const value = input[field];
    if (
      typeof value !== "string" ||
      !value.trim() ||
      value.length > maximum ||
      /[<>]/.test(value)
    ) {
      throw new HttpError(
        400,
        `${field} is required and must be ${maximum} characters or fewer.`,
      );
    }
    listing[field] = value.trim();
  }
  const price = Number(input.price);
  if (!Number.isFinite(price) || price < 500 || price > 1_000_000) {
    throw new HttpError(
      400,
      "Monthly price must be between INR 500 and INR 1,000,000.",
    );
  }
  if (
    typeof input.rules !== "string" ||
    input.rules.length > 4000 ||
    /<[^>]*>/.test(input.rules)
  ) {
    throw new HttpError(400, "Rules must be plain text up to 4000 characters.");
  }
  const images = input.images ?? [];
  if (
    !Array.isArray(images) ||
    images.length > 3 ||
    images.some((url) => {
      try {
        return new URL(url).protocol !== "https:";
      } catch {
        return true;
      }
    })
  ) {
    throw new HttpError(400, "Provide up to three valid HTTPS image URLs.");
  }
  const attributes = input.attributes ?? {};
  if (
    !attributes ||
    typeof attributes !== "object" ||
    Array.isArray(attributes) ||
    Buffer.byteLength(JSON.stringify(attributes)) > 10_000 ||
    containsMarkup(attributes)
  ) {
    throw new HttpError(400, "Listing attributes are invalid or too large.");
  }

  if (attributes.ownerContact !== undefined) {
    const contact = attributes.ownerContact;
    if (
      !contact ||
      typeof contact !== "object" ||
      Array.isArray(contact) ||
      typeof contact.name !== "string" ||
      contact.name.trim().length < 1 ||
      contact.name.length > 120 ||
      typeof contact.email !== "string" ||
      contact.email.length > 320 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.email) ||
      typeof contact.phone !== "string" ||
      contact.phone.length > 40 ||
      typeof contact.website !== "string" ||
      contact.website.length > 2048
    ) {
      throw new HttpError(400, "Owner contact details are invalid.");
    }
    let website;
    try {
      website = new URL(contact.website);
    } catch {
      throw new HttpError(400, "Owner website must be a valid HTTPS URL.");
    }
    if (
      website.protocol !== "https:" ||
      website.username ||
      website.password
    ) {
      throw new HttpError(400, "Owner website must be a valid HTTPS URL.");
    }
    attributes.ownerContact = { ...contact, website: website.toString() };
  }

  if (attributes.mapUrl !== undefined) {
    let mapUrl;
    try {
      mapUrl = new URL(attributes.mapUrl);
    } catch {
      throw new HttpError(400, "Listing map URL is invalid.");
    }
    if (
      mapUrl.protocol !== "https:" ||
      mapUrl.hostname !== "maps.google.com" ||
      !mapUrl.pathname.startsWith("/maps")
    ) {
      throw new HttpError(400, "Listing map URL is invalid.");
    }
    attributes.mapUrl = mapUrl.toString();
  }

  return { ...listing, price, rules: input.rules, images, attributes };
}

async function requireApprovedOwner(user) {
  const profile = await prisma.profile.findUnique({ where: { id: user.id } });
  if (profile?.role !== "owner" || !profile.ownerApprovedAt) {
    throw new HttpError(403, "An approved owner account is required.");
  }
  return profile;
}

async function settlePayment({ orderId, paymentId, eventId = null }) {
  const payment = await prisma.payment.findUnique({
    where: { providerOrderId: orderId },
    include: { booking: true },
  });
  if (!payment) throw new HttpError(404, "Payment order was not found.");
  if (payment.status === "paid") {
    if (payment.providerPaymentId !== paymentId) {
      throw new HttpError(
        409,
        "This order has already been paid with a different payment.",
      );
    }
    return payment.booking;
  }

  return prisma.$transaction(async (transaction) => {
    const updatedPayment = await transaction.payment.updateMany({
      where: { id: payment.id, status: "created" },
      data: {
        status: "paid",
        providerPaymentId: paymentId,
        ...(eventId ? { webhookEventId: eventId } : {}),
      },
    });
    if (!updatedPayment.count) {
      const currentPayment = await transaction.payment.findUnique({
        where: { id: payment.id },
        include: { booking: true },
      });
      if (
        currentPayment?.status === "paid" &&
        currentPayment.providerPaymentId === paymentId
      ) {
        return currentPayment.booking;
      }
      throw new HttpError(409, "This order has already been processed.");
    }

    const booking = await transaction.booking.update({
      where: { id: payment.bookingId },
      data: { status: "confirmed" },
      include: { listing: { select: { title: true, ownerId: true } } },
    });
    await transaction.notification.createMany({
      data: [
        {
          profileId: booking.residentId,
          title: "Booking confirmed",
          body: `Your booking for ${booking.listing.title} is confirmed.`,
        },
        {
          profileId: booking.listing.ownerId,
          title: "New room booking",
          body: `A resident has confirmed a booking for ${booking.listing.title}.`,
        },
      ],
    });
    return booking;
  });
}

async function serveFrontend(response) {
  const html = await readFile(
    new URL("../index.html", import.meta.url),
    "utf8",
  );
  const localPreview = process.env.NODE_ENV !== "production";
  const configScript = `<script>window.PGHUB_SUPABASE_URL=${JSON.stringify(supabaseUrl).replaceAll("<", "\\u003c")};window.PGHUB_SUPABASE_ANON_KEY=${JSON.stringify(supabasePublishableKey).replaceAll("<", "\\u003c")};window.PGHUB_DEMO_LOGIN_ENABLED=${localPreview};window.PGHUB_ALLOW_LOCAL_PREVIEW=${localPreview};</script>`;
  const page = html.replace("<!-- PGHUB_RUNTIME_CONFIG -->", configScript);
  response.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(page);
}

const server = http.createServer(async (request, response) => {
  const origin = request.headers.origin;
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Vary", "Origin");
  if (origin && allowedOrigins.has(origin)) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Credentials", "true");
  }

  if (origin && !allowedOrigins.has(origin)) {
    sendJson(response, 403, { error: "Origin is not allowed." });
    return;
  }
  if (request.method === "OPTIONS") {
    response.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, PATCH, DELETE, OPTIONS",
    );
    response.setHeader(
      "Access-Control-Allow-Headers",
      "authorization, content-type, x-razorpay-signature, x-razorpay-event-id",
    );
    response.writeHead(204);
    response.end();
    return;
  }

  const requestUrl = new URL(
    request.url,
    `http://${request.headers.host || "localhost"}`,
  );
  const { pathname } = requestUrl;
  if (
    !checkRateLimit(
      request,
      pathname,
      pathname === "/api/payments/razorpay/webhook"
        ? 300
        : pathname === "/api/owner/listings"
          ? 10
          : 120,
    )
  ) {
    sendJson(response, 429, {
      error: "Too many requests. Please try again shortly.",
    });
    return;
  }

  try {
    if (
      request.method === "GET" &&
      (pathname === "/" || pathname === "/index.html")
    ) {
      await serveFrontend(response);
      return;
    }

    if (request.method === "GET" && pathname === "/api/health") {
      const checks = {
        database: false,
        supabaseAuth: false,
        supabaseStorage: false,
      };
      try {
        await prisma.$queryRaw`SELECT 1`;
        checks.database = true;
      } catch {
        checks.database = false;
      }
      try {
        const result = await fetch(jwksUrl, {
          signal: AbortSignal.timeout(3000),
        });
        checks.supabaseAuth = result.ok;
      } catch {
        checks.supabaseAuth = false;
      }
      try {
        await ensureListingImagesBucket(false);
        checks.supabaseStorage = true;
      } catch {
        checks.supabaseStorage = false;
      }
      const ok =
        checks.database && checks.supabaseAuth && checks.supabaseStorage;
      sendJson(response, ok ? 200 : 503, {
        ok,
        service: "pghub-backend",
        checks,
        integrations: getPublicIntegrationStatus(),
      });
      return;
    }

    if (request.method === "GET" && pathname === "/api/integrations/status") {
      sendJson(response, 200, getPublicIntegrationStatus());
      return;
    }

    if (
      request.method === "POST" &&
      pathname === "/api/integrations/smtp/verify"
    ) {
      await requireAdmin(request);
      await verifySmtp();
      sendJson(response, 200, { ok: true, service: "smtp" });
      return;
    }

    if (request.method === "POST" && pathname === "/api/notifications/email") {
      if (!checkRateLimit(request, "email", 5)) {
        throw new HttpError(
          429,
          "Email send limit reached. Please try again later.",
        );
      }
      const user = await requireUser(request);
      if (!user.email)
        throw new HttpError(400, "A verified email address is required.");
      const { subject, text } = await readJson(request);
      if (
        typeof subject !== "string" ||
        subject.length < 1 ||
        subject.length > 120 ||
        typeof text !== "string" ||
        text.length < 1 ||
        text.length > 2000
      ) {
        throw new HttpError(
          400,
          "A subject (up to 120 characters) and message (up to 2000 characters) are required.",
        );
      }
      const result = await sendEmail({ to: user.email, subject, text });
      sendJson(response, 202, { ok: true, messageId: result.messageId });
      return;
    }

    if (request.method === "POST" && pathname === "/api/demo-login") {
      if (process.env.NODE_ENV === "production") {
        sendJson(response, 404, { error: "Not found" });
        return;
      }
      if (!checkRateLimit(request, "demo-login", 8)) {
        throw new HttpError(429, "Too many login attempts. Try again shortly.");
      }
      const { email, password, role } = await readJson(request);
      const expectedEmail = demoAccounts[role];
      if (!expectedEmail || email?.toLowerCase() !== expectedEmail) {
        throw new HttpError(401, "Invalid demo credentials.");
      }
      const account = await resolveDemoAccount(expectedEmail, role);
      if (
        !account ||
        !account.active ||
        !isDemoPasswordValid(password || "", account.passwordHash)
      ) {
        throw new HttpError(401, "Invalid demo credentials.");
      }
      sendJson(response, 200, {
        user: { email: expectedEmail, role, demo: true },
      });
      return;
    }

    if (request.method === "GET" && pathname === "/api/listings") {
      const listings = await prisma.listing.findMany({
        where: { status: "published" },
        include: {
          images: { orderBy: { position: "asc" } },
          owner: { select: { email: true } },
        },
        orderBy: [{ publishedAt: "desc" }, { createdAt: "desc" }],
      });
      sendJson(response, 200, { listings: listings.map(toPublicListing) });
      return;
    }

    const publicReviewsMatch = pathname.match(
      /^\/api\/listings\/([0-9a-f-]{36})\/reviews$/i,
    );
    if (request.method === "GET" && publicReviewsMatch) {
      const reviews = await prisma.review.findMany({
        where: { listingId: publicReviewsMatch[1], status: "published" },
        select: { rating: true, body: true, createdAt: true },
        orderBy: { createdAt: "desc" },
      });
      sendJson(response, 200, { reviews });
      return;
    }

    if (request.method === "GET" && pathname === "/api/me") {
      const user = await requireUser(request);
      const profile = await prisma.profile.findUnique({
        where: { id: user.id },
      });
      const role =
        user.role === "admin"
          ? "admin"
          : profile?.role === "owner" && profile.ownerApprovedAt
            ? "owner"
            : "user";
      sendJson(response, 200, { user: { ...user, role } });
      return;
    }

    if (request.method === "POST" && pathname === "/api/owner/apply") {
      const user = await requireUser(request);
      const existing = await prisma.profile.findUnique({
        where: { id: user.id },
      });
      if (existing?.role === "admin")
        throw new HttpError(
          403,
          "Administrator accounts cannot apply as owners.",
        );
      const profile = await prisma.profile.upsert({
        where: { id: user.id },
        update: {
          role: "owner",
          ownerAppliedAt: new Date(),
          ...(user.email ? { email: user.email } : {}),
          ...(user.phone ? { phone: user.phone } : {}),
        },
        create: {
          id: user.id,
          email: user.email,
          phone: user.phone,
          role: "owner",
          ownerAppliedAt: new Date(),
        },
      });
      await prisma.auditLog.create({
        data: {
          actorId: profile.id,
          action: "owner.application_submitted",
          targetType: "profile",
          targetId: profile.id,
        },
      });
      sendJson(response, 202, {
        status: profile.ownerApprovedAt ? "approved" : "pending_review",
      });
      return;
    }

    if (
      request.method === "GET" &&
      pathname === "/api/admin/owner-applications"
    ) {
      const admin = await requireAdmin(request);
      await ensureProfile(admin, "admin");
      const applications = await prisma.profile.findMany({
        where: {
          role: "owner",
          ownerAppliedAt: { not: null },
          ownerApprovedAt: null,
        },
        select: { id: true, email: true, phone: true, ownerAppliedAt: true },
        orderBy: { ownerAppliedAt: "asc" },
      });
      sendJson(response, 200, { applications });
      return;
    }

    const approveOwnerMatch = pathname.match(
      /^\/api\/admin\/owners\/([0-9a-f-]{36})\/approve$/i,
    );
    if (request.method === "POST" && approveOwnerMatch) {
      const admin = await requireAdmin(request);
      await ensureProfile(admin, "admin");
      const profile = await prisma.profile.findFirst({
        where: {
          id: approveOwnerMatch[1],
          role: "owner",
          ownerAppliedAt: { not: null },
        },
      });
      if (!profile)
        throw new HttpError(404, "Owner application was not found.");
      await prisma.$transaction([
        prisma.profile.update({
          where: { id: profile.id },
          data: { ownerApprovedAt: new Date() },
        }),
        prisma.auditLog.create({
          data: {
            actorId: admin.id,
            action: "owner.application_approved",
            targetType: "profile",
            targetId: profile.id,
          },
        }),
      ]);
      sendJson(response, 200, { ok: true, ownerId: profile.id });
      return;
    }

    if (request.method === "GET" && pathname === "/api/owner/listings") {
      const user = await requireUser(request);
      await requireApprovedOwner(user);
      const listings = await prisma.listing.findMany({
        where: { ownerId: user.id },
        include: {
          images: { orderBy: { position: "asc" } },
          owner: { select: { email: true } },
        },
        orderBy: { createdAt: "desc" },
      });
      sendJson(response, 200, { listings: listings.map(toPublicListing) });
      return;
    }

    if (request.method === "GET" && pathname === "/api/admin/listings") {
      const admin = await requireAdmin(request);
      await ensureProfile(admin, "admin");
      const listings = await prisma.listing.findMany({
        include: {
          images: { orderBy: { position: "asc" } },
          owner: { select: { email: true } },
        },
        orderBy: [{ status: "asc" }, { createdAt: "desc" }],
      });
      sendJson(response, 200, { listings: listings.map(toPublicListing) });
      return;
    }

    if (request.method === "POST" && pathname === "/api/owner/listings") {
      const user = await requireUser(request);
      await requireApprovedOwner(user);
      const submission = await readJson(request, 17_000_000);
      if (
        !Array.isArray(submission.images) ||
        submission.images.length < 1 ||
        submission.images.length > 3
      ) {
        throw new HttpError(
          400,
          "Upload between one and three listing images.",
        );
      }
      const input = validateListingInput({ ...submission, images: [] });
      const uploadedImages = [];
      let listing;
      try {
        for (const image of submission.images) {
          uploadedImages.push(await uploadListingImage(user.id, image));
        }
        listing = await prisma.listing.create({
          data: {
            ownerId: user.id,
            title: input.title,
            location: input.location,
            roomType: input.roomType,
            price: input.price,
            rules: input.rules,
            attributes: input.attributes,
            images: {
              create: uploadedImages.map(({ publicUrl }, position) => ({
                url: publicUrl,
                altText: input.title,
                position,
              })),
            },
          },
          include: { images: true, owner: { select: { email: true } } },
        });
      } catch (error) {
        await removeListingImages(
          uploadedImages.map(({ objectPath }) => objectPath),
        );
        throw error;
      }
      sendJson(response, 201, {
        listing: toPublicListing(listing),
        status: listing.status,
      });
      return;
    }

    const adminListingMatch = pathname.match(
      /^\/api\/admin\/listings\/([0-9a-f-]{36})\/(publish|hide)$/i,
    );
    if (request.method === "POST" && adminListingMatch) {
      const admin = await requireAdmin(request);
      await ensureProfile(admin, "admin");
      const [, listingId, action] = adminListingMatch;
      const listing = await prisma.listing.findUnique({
        where: { id: listingId },
        select: { id: true, ownerId: true, title: true, status: true },
      });
      if (!listing) throw new HttpError(404, "Listing was not found.");
      if (action === "hide") {
        const { reason } = await readJson(request);
        if (
          typeof reason !== "string" ||
          !reason.trim() ||
          reason.length > 2000
        ) {
          throw new HttpError(400, "A moderation reason is required.");
        }
        await prisma.$transaction([
          prisma.listing.update({
            where: { id: listing.id },
            data: { status: "hidden", publishedAt: null },
          }),
          prisma.notification.create({
            data: {
              profileId: listing.ownerId,
              title: `Listing hidden: ${listing.title}`,
              body: reason.trim(),
            },
          }),
          prisma.auditLog.create({
            data: {
              actorId: admin.id,
              action: "listing.hidden",
              targetType: "listing",
              targetId: listing.id,
              metadata: { reason: reason.trim() },
            },
          }),
        ]);
        sendJson(response, 200, { ok: true, listingId: listing.id });
        return;
      }

      await prisma.$transaction([
        prisma.listing.update({
          where: { id: listing.id },
          data: { status: "published", publishedAt: new Date() },
        }),
        prisma.auditLog.create({
          data: {
            actorId: admin.id,
            action: "listing.published",
            targetType: "listing",
            targetId: listing.id,
          },
        }),
      ]);
      sendJson(response, 200, { ok: true, listingId: listing.id });
      return;
    }

    const ownerListingMatch = pathname.match(
      /^\/api\/owner\/listings\/([0-9a-f-]{36})$/i,
    );
    if (ownerListingMatch && request.method === "PATCH") {
      const user = await requireUser(request);
      await requireApprovedOwner(user);
      const existing = await prisma.listing.findFirst({
        where: { id: ownerListingMatch[1], ownerId: user.id },
      });
      if (!existing)
        throw new HttpError(
          404,
          "This listing is not available to your account.",
        );
      const input = validateListingInput({
        ...existing,
        ...(await readJson(request)),
        images: (
          await prisma.listingImage.findMany({
            where: { listingId: existing.id },
            orderBy: { position: "asc" },
          })
        ).map((image) => image.url),
      });
      const listing = await prisma.listing.update({
        where: { id: existing.id },
        data: {
          title: input.title,
          location: input.location,
          roomType: input.roomType,
          price: input.price,
          rules: input.rules,
          attributes: input.attributes,
          status: "draft",
          publishedAt: null,
          images: {
            deleteMany: {},
            create: input.images.map((url, position) => ({
              url,
              altText: input.title,
              position,
            })),
          },
        },
        include: { images: true, owner: { select: { email: true } } },
      });
      sendJson(response, 200, {
        listing: toPublicListing(listing),
        status: listing.status,
      });
      return;
    }

    if (ownerListingMatch && request.method === "DELETE") {
      const user = await requireUser(request);
      await requireApprovedOwner(user);
      const result = await prisma.listing.updateMany({
        where: { id: ownerListingMatch[1], ownerId: user.id },
        data: { status: "hidden", publishedAt: null },
      });
      if (!result.count)
        throw new HttpError(
          404,
          "This listing is not available to your account.",
        );
      sendJson(response, 200, { ok: true });
      return;
    }

    if (request.method === "POST" && pathname === "/api/reviews") {
      const user = await requireUser(request);
      if (user.role !== "resident" && user.role !== "user")
        throw new HttpError(403, "Resident access is required.");
      const { bookingId, rating, body } = await readJson(request);
      if (
        !/^[0-9a-f-]{36}$/i.test(bookingId || "") ||
        !Number.isInteger(rating) ||
        rating < 1 ||
        rating > 5 ||
        typeof body !== "string" ||
        !body.trim() ||
        body.length > 2000 ||
        /<[^>]*>/.test(body)
      ) {
        throw new HttpError(
          400,
          "A booking, rating from 1 to 5, and plain-text review are required.",
        );
      }
      const booking = await prisma.booking.findFirst({
        where: { id: bookingId, residentId: user.id, status: "confirmed" },
      });
      if (!booking)
        throw new HttpError(403, "Only a completed booking can be reviewed.");
      const profile = await ensureProfile(user);
      const review = await prisma.review.create({
        data: {
          bookingId,
          listingId: booking.listingId,
          authorId: profile.id,
          rating,
          body: body.trim(),
        },
      });
      sendJson(response, 201, {
        review: { id: review.id, status: review.status },
      });
      return;
    }

    if (request.method === "GET" && pathname === "/api/notifications") {
      const user = await requireUser(request);
      await ensureProfile(user);
      const notifications = await prisma.notification.findMany({
        where: { profileId: user.id },
        orderBy: { createdAt: "desc" },
        take: 100,
      });
      sendJson(response, 200, { notifications });
      return;
    }

    const notificationReadMatch = pathname.match(
      /^\/api\/notifications\/([0-9a-f-]{36})\/read$/i,
    );
    if (request.method === "PATCH" && notificationReadMatch) {
      const user = await requireUser(request);
      const result = await prisma.notification.updateMany({
        where: { id: notificationReadMatch[1], profileId: user.id },
        data: { readAt: new Date() },
      });
      if (!result.count)
        throw new HttpError(404, "Notification was not found.");
      sendJson(response, 200, { ok: true });
      return;
    }

    if (request.method === "POST" && pathname === "/api/bookings") {
      const user = await requireUser(request);
      if (user.role !== "resident" && user.role !== "user")
        throw new HttpError(403, "Resident access is required to book.");
      if (!user.email && !user.phone)
        throw new HttpError(
          403,
          "A resident email or phone is required to book.",
        );
      const { listingId, months } = validateBookingInput(
        await readJson(request),
      );
      const listing = await prisma.listing.findFirst({
        where: { id: listingId, status: "published" },
      });
      if (!listing)
        throw new HttpError(404, "This listing is not available for booking.");
      const profile = await ensureProfile(user);
      const rentAmount = Number(listing.price) * months;
      const platformFee = Number(process.env.PLATFORM_BOOKING_FEE ?? 50);
      if (!Number.isFinite(platformFee) || platformFee < 0) {
        throw new HttpError(503, "Booking fees are not configured correctly.");
      }
      const booking = await prisma.booking.create({
        data: {
          residentId: profile.id,
          listingId,
          months,
          rentAmount,
          platformFee,
          totalAmount: rentAmount + platformFee,
        },
        include: { listing: true },
      });
      sendJson(response, 201, {
        booking: {
          id: booking.id,
          listingId: booking.listingId,
          title: booking.listing.title,
          months: booking.months,
          rentAmount: Number(booking.rentAmount),
          platformFee: Number(booking.platformFee),
          totalAmount: Number(booking.totalAmount),
          status: booking.status,
        },
      });
      return;
    }

    if (request.method === "GET" && pathname === "/api/bookings") {
      const user = await requireUser(request);
      const bookings = await prisma.booking.findMany({
        where: { residentId: user.id },
        include: {
          listing: { include: { images: { orderBy: { position: "asc" } } } },
          payments: true,
        },
        orderBy: { createdAt: "desc" },
      });
      sendJson(response, 200, { bookings });
      return;
    }

    if (
      request.method === "POST" &&
      pathname === "/api/payments/razorpay/order"
    ) {
      const user = await requireUser(request);
      const { bookingId } = await readJson(request);
      if (!/^[0-9a-f-]{36}$/i.test(bookingId || ""))
        throw new HttpError(400, "A valid bookingId is required.");
      const booking = await prisma.booking.findFirst({
        where: {
          id: bookingId,
          residentId: user.id,
          status: { in: ["pending_payment", "payment_failed"] },
        },
      });
      if (!booking)
        throw new HttpError(
          404,
          "A pending booking for this account was not found.",
        );
      if (!getIntegrationStatus().razorpay.configured)
        throw new HttpError(503, "Razorpay is not configured.");
      if (booking.status === "payment_failed") {
        await prisma.booking.update({
          where: { id: booking.id },
          data: { status: "pending_payment" },
        });
      }
      const payment = await prisma.payment.create({
        data: {
          bookingId,
          amount: booking.totalAmount,
          currency: "INR",
          status: "created",
        },
      });
      try {
        const order = await createRazorpayOrder({
          amount: Number(booking.totalAmount),
          currency: "INR",
          receipt: booking.id,
        });
        await prisma.payment.update({
          where: { id: payment.id },
          data: { providerOrderId: order.id },
        });
        sendJson(response, 201, {
          order,
          keyId: process.env.RAZORPAY_KEY_ID,
          bookingId,
        });
      } catch (error) {
        await prisma.payment.delete({ where: { id: payment.id } });
        throw error;
      }
      return;
    }

    if (
      request.method === "POST" &&
      pathname === "/api/payments/razorpay/verify"
    ) {
      const user = await requireUser(request);
      const { bookingId, orderId, paymentId, signature } =
        await readJson(request);
      if (
        ![bookingId, orderId, paymentId, signature].every(
          (value) => typeof value === "string" && value.length <= 256,
        )
      ) {
        throw new HttpError(
          400,
          "Payment verification details are incomplete.",
        );
      }
      if (!verifyRazorpayPaymentSignature({ orderId, paymentId, signature })) {
        throw new HttpError(400, "Payment signature could not be verified.");
      }
      const payment = await prisma.payment.findFirst({
        where: {
          providerOrderId: orderId,
          bookingId,
          booking: { residentId: user.id },
        },
      });
      if (!payment)
        throw new HttpError(
          404,
          "Payment does not belong to this account or booking.",
        );
      const booking = await settlePayment({ orderId, paymentId });
      sendJson(response, 200, {
        ok: true,
        bookingId: booking.id,
        status: booking.status,
      });
      return;
    }

    if (
      request.method === "POST" &&
      pathname === "/api/payments/razorpay/webhook"
    ) {
      const rawBody = await readBody(request, 256_000);
      const signature = request.headers["x-razorpay-signature"];
      if (!verifyRazorpayWebhookSignature(rawBody, signature)) {
        throw new HttpError(401, "Webhook signature could not be verified.");
      }
      let event;
      try {
        event = JSON.parse(rawBody.toString("utf8"));
      } catch {
        throw new HttpError(400, "Webhook body must be valid JSON.");
      }
      const eventId = request.headers["x-razorpay-event-id"];
      const entity = event.payload?.payment?.entity;
      if (!entity?.order_id || !entity?.id || !eventId)
        throw new HttpError(400, "Webhook event is incomplete.");
      if (event.event === "payment.captured") {
        const payment = await prisma.payment.findUnique({
          where: { providerOrderId: entity.order_id },
        });
        if (
          !payment ||
          Math.round(Number(payment.amount) * 100) !== Number(entity.amount) ||
          entity.currency !== payment.currency
        ) {
          throw new HttpError(
            400,
            "Webhook payment does not match the stored order.",
          );
        }
        await settlePayment({
          orderId: entity.order_id,
          paymentId: entity.id,
          eventId,
        });
      } else if (event.event === "payment.failed") {
        await prisma.$transaction(async (transaction) => {
          const payment = await transaction.payment.findUnique({
            where: { providerOrderId: entity.order_id },
          });
          if (!payment || payment.status === "paid") return;
          await transaction.payment.update({
            where: { id: payment.id },
            data: {
              status: "failed",
              providerPaymentId: entity.id,
              webhookEventId: eventId,
            },
          });
          await transaction.booking.update({
            where: { id: payment.bookingId },
            data: { status: "payment_failed" },
          });
        });
      }
      sendJson(response, 200, { ok: true });
      return;
    }

    sendJson(response, 404, { error: "Not found" });
  } catch (error) {
    if (error instanceof HttpError) {
      sendJson(response, error.status, { error: error.message });
      return;
    }
    if (
      error.message === "SMTP is not configured." ||
      error.message === "Razorpay is not configured."
    ) {
      sendJson(response, 503, { error: error.message });
      return;
    }
    if (
      error.name === "PrismaClientInitializationError" ||
      ["P1000", "P1001", "P2021"].includes(error.code)
    ) {
      sendJson(response, 503, {
        error: "The database is unavailable or has not been migrated.",
      });
      return;
    }
    console.error("PgHub request failed:", pathname, error.name || "Error");
    sendJson(response, 500, { error: "Internal server error" });
  }
});

server.listen(port, () => {
  console.log(`PgHub website and API listening on http://localhost:${port}`);
});
