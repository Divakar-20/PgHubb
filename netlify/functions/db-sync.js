/**
 * Netlify Function: /api/db-sync
 *
 * Centralizes full Supabase persistence across User, PG Owner, and Admin portals
 * using server-side SUPABASE_SECRET_KEY so secrets stay off the frontend bundle.
 * All admin endpoints verify HMAC-signed adminToken; user/owner account endpoints
 * verify Supabase Auth Bearer JWT; payment persistence verifies Razorpay HMAC signature.
 */

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import dns from "node:dns";
import { createClient } from "@supabase/supabase-js";
import dotenv from "dotenv";
import { isSmtpConfigured, sendSmtpBatch, sendSmtpEmail } from "./smtp-mailer.js";

dns.setDefaultResultOrder("ipv4first");
dotenv.config();

const ADMIN_EMAILS = new Set([
  "darkgenisisapex@gmail.com",
  "darkgenesisapex@gmail.com",
  "admin@pghub.com",
  ...(process.env.ADMIN_EMAIL ? [process.env.ADMIN_EMAIL.toLowerCase().trim()] : [])
]);

function getPrimaryAdminEmail() {
  return cleanEmail(process.env.ADMIN_EMAIL || "darkgenisisapex@gmail.com");
}

function getContactSupportEmail() {
  return cleanEmail(process.env.CONTACT_EMAIL || process.env.SMTP_FROM || "tnpghub@gmail.com");
}

function getAdminInboxRecipients() {
  const inboxTarget = cleanEmail(process.env.ADMIN_NOTIFY_EMAIL || getContactSupportEmail() || "tnpghub@gmail.com");
  return Array.from(new Set([inboxTarget, "tnpghub@gmail.com"].filter(e => e && e.includes("@") && !e.endsWith("@pghub.com"))));
}

/** Send one or multiple emails sequentially over a single SMTP connection with logging. */
async function sendEmailsBatchLogged(entries) {
  const items = (Array.isArray(entries) ? entries : [entries]).filter(Boolean);
  if (items.length === 0) return [];
  const supportFrom = getContactSupportEmail() || "tnpghub@gmail.com";
  const payloads = items.map((e) => ({
    ...e,
    from: e?.from || supportFrom
  }));
  try {
    const results = await Promise.race([
      sendSmtpBatch(payloads),
      new Promise(resolve => setTimeout(() => resolve(payloads.map((p) => ({ sent: false, error: `SMTP batch (${p.label || "email"}) timed out (>9s)` }))), 9000))
    ]);
    results.forEach((res, idx) => {
      if (!res || res.sent !== true) {
        console.error(`[db-sync] SMTP FAILED (${payloads[idx]?.label || `batch_${idx}`}):`, res?.reason || res?.error || "unknown error", "to:", payloads[idx]?.to);
      }
    });
    return results;
  } catch (err) {
    console.error("[db-sync] SMTP BATCH EXCEPTION:", err?.message || err);
    return payloads.map(() => ({ sent: false, error: err?.message || String(err) }));
  }
}

/** Send email from tnpghub@gmail.com with a hard safety timeout and explicit error logging. */
async function sendEmailLogged(opts, label = "email") {
  const [res] = await sendEmailsBatchLogged([{ ...opts, label }]);
  return res || { sent: false, error: "Empty SMTP response" };
}

function buildAdminNotifRow(notifKey, title, bodyText) {
  const adminEmail = getPrimaryAdminEmail();
  if (!adminEmail) return null;
  return {
    notif_key: notifKey || `notif_adm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    profile_id: adminEmail,
    recipient_email: adminEmail,
    title: String(title || "PgHub Admin Alert").slice(0, 160),
    body: String(bodyText || "").slice(0, 2000),
    is_warning: false,
    is_read: false,
    notif_date: new Date().toISOString().split("T")[0]
  };
}

async function upsertAdminNotificationDb(sb, { notifKey, title, bodyText }) {
  const row = buildAdminNotifRow(notifKey, title, bodyText);
  if (!sb || !row) return;
  const r = await sb.from("notifications").upsert(row, { onConflict: "notif_key" });
  if (r?.error) console.warn("[db-sync] admin notif upsert failed:", r.error.message);
}

async function notifyAdminEvent(sb, { notifKey, title, bodyText, emailSubject, emailBody }) {
  const emailRecipients = getAdminInboxRecipients();
  const tasks = [upsertAdminNotificationDb(sb, { notifKey, title, bodyText })];
  if (emailRecipients.length > 0 && emailSubject) {
    tasks.push(
      sendEmailLogged({
        to: emailRecipients,
        subject: emailSubject,
        text: emailBody || bodyText || title
      }, `admin:${notifKey || "alert"}`)
    );
  }
  await Promise.allSettled(tasks);
}

function isConfigured(value) {
  return Boolean(value && !value.startsWith("your_") && !value.startsWith("replace_"));
}

function getAdminClient() {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const secretKey = process.env.SUPABASE_SECRET_KEY;
  if (!isConfigured(url) || !isConfigured(secretKey)) return null;
  return createClient(url, secretKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

function json(statusCode, payload, extraHeaders = {}) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json", ...extraHeaders },
    body: JSON.stringify(payload)
  };
}

function cleanEmail(val) {
  return String(val || "").trim().toLowerCase();
}

async function ensureOwnerRecord(sb, { email, profileId = null, name = "", phone = "", website = "", touchLogin = true } = {}) {
  const clean = cleanEmail(email);
  if (!sb || !clean || clean === "resident@pghub.com") return { ownerId: null, profileId: null, owner: null };
  const nowIso = new Date().toISOString();

  let resolvedProfileId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(profileId || ""))
    ? String(profileId)
    : null;

  if (!resolvedProfileId) {
    const { data: prof } = await sb.from("profiles").select("id, full_name, phone, role").eq("email", clean).limit(1);
    if (Array.isArray(prof) && prof[0]?.id) {
      resolvedProfileId = prof[0].id;
    }
  }

  const { data: existingOwners } = await sb
    .from("owners")
    .select("*")
    .ilike("email", clean)
    .limit(1);
  const existingOwner = Array.isArray(existingOwners) ? existingOwners[0] : null;
  const ownerId = existingOwner?.id || resolvedProfileId || randomUUID();

  const cleanPhone = String(phone || existingOwner?.phone || "").trim().slice(0, 32);
  const ownerRow = {
    id: ownerId,
    email: clean,
    name: String(name || existingOwner?.name || clean.split("@")[0] || "PG Owner").slice(0, 120),
    phone: cleanPhone || null,
    website: String(website || existingOwner?.website || "").trim().slice(0, 240) || null,
    profile_id: resolvedProfileId || existingOwner?.profile_id || null,
    status: existingOwner?.status || "active",
    ...(touchLogin ? { last_login_at: nowIso } : {}),
    updated_at: nowIso
  };

  let { data: savedOwner, error: ownerUpsertErr } = await sb.from("owners").upsert(ownerRow, { onConflict: "id" }).select().maybeSingle();
  if (ownerUpsertErr || !savedOwner) {
    console.warn("Owner upsert warning:", ownerUpsertErr?.message || "no row returned");
    const { data: retryByEmail } = await sb.from("owners").select("*").ilike("email", clean).limit(1);
    if (Array.isArray(retryByEmail) && retryByEmail[0]) {
      savedOwner = retryByEmail[0];
    } else {
      const safeRetryRow = { ...ownerRow, phone: null };
      const retryRes = await sb.from("owners").upsert(safeRetryRow, { onConflict: "email" }).select().maybeSingle();
      if (retryRes.error) {
        console.error("Owner record creation failed:", retryRes.error.message);
        return { ownerId: null, profileId: resolvedProfileId, owner: null, error: retryRes.error.message };
      }
      savedOwner = retryRes.data;
    }
  }

  if (resolvedProfileId) {
    const { data: curProf } = await sb.from("profiles").select("role, owner_applied_at").eq("id", resolvedProfileId).maybeSingle();
    if (curProf && curProf.role !== "admin") {
      await sb.from("profiles").update({
        role: "owner",
        account_type: "owner",
        ...(name ? { full_name: String(name).slice(0, 120) } : {}),
        ...(cleanPhone ? { phone: cleanPhone } : {}),
        owner_applied_at: curProf.owner_applied_at || nowIso,
        owner_approved_at: nowIso,
        updated_at: nowIso
      }).eq("id", resolvedProfileId);
    }
  }

  return { ownerId: savedOwner?.id || null, profileId: resolvedProfileId, owner: savedOwner || null, isNewOwner: !existingOwner };
}

async function refreshOwnerListingCount(sb, ownerId) {
  if (!sb || !ownerId) return;
  const { count } = await sb.from("listings").select("id", { count: "exact", head: true }).eq("pg_owner_id", ownerId);
  if (typeof count === "number") {
    await sb.from("owners").update({ total_listings: count, updated_at: new Date().toISOString() }).eq("id", ownerId);
  }
}

function getTokenSecret() {
  return process.env.ADMIN_SECRET_KEY || process.env.SUPABASE_SECRET_KEY || process.env.RAZORPAY_KEY_SECRET || "";
}

function safeEqualText(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return timingSafeEqual(bufA, bufB);
}

function verifyAdminToken(token, expectedEmail = "") {
  const secret = getTokenSecret();
  if (!secret || !token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = createHmac("sha256", secret).update(payload).digest("hex");
  if (!safeEqualText(sig, expectedSig)) return null;

  let parsed = null;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed.exp !== "number" || parsed.exp <= Date.now()) return null;

  const tokenEmail = cleanEmail(parsed.email);
  if (!ADMIN_EMAILS.has(tokenEmail)) return null;
  if (expectedEmail && cleanEmail(expectedEmail) !== tokenEmail) return null;
  return { email: tokenEmail };
}

function verifyAdminRequest(body, event = null) {
  const token =
    body?.adminToken ||
    event?.headers?.["x-admin-token"] ||
    event?.headers?.["X-Admin-Token"] ||
    "";
  return Boolean(verifyAdminToken(token, body?.adminEmail || ""));
}

function extractBearerToken(event) {
  const raw = event?.headers?.authorization || event?.headers?.Authorization || "";
  if (typeof raw !== "string") return "";
  const match = raw.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

async function authorizeActor(sb, event, body, claimedEmail = "") {
  if (verifyAdminRequest(body, event)) {
    const tokenEmail = cleanEmail(body?.adminEmail || "");
    return { ok: true, isAdmin: true, email: tokenEmail || "admin@pghub.com", user: null };
  }

  const jwt = extractBearerToken(event);
  if (!jwt) {
    return { ok: false, statusCode: 401, error: "Sign in required. Missing authentication token." };
  }

  let { data, error } = await sb.auth.getUser(jwt);
  if ((error || !data?.user) && /fetch|timeout|network|socket/i.test(String(error?.message || ""))) {
    await new Promise(r => setTimeout(r, 250));
    ({ data, error } = await sb.auth.getUser(jwt));
  }
  if (error || !data?.user) {
    return { ok: false, statusCode: 401, error: "Session expired or invalid. Please sign in again." };
  }

  const authedEmail = cleanEmail(data.user.email || data.user.phone || "");
  const normalizedClaim = cleanEmail(claimedEmail);
  if (normalizedClaim && authedEmail && normalizedClaim !== authedEmail) {
    return { ok: false, statusCode: 403, error: "Account authorization mismatch." };
  }

  return { ok: true, isAdmin: false, user: data.user, email: authedEmail || normalizedClaim };
}

function verifyRazorpaySignature({ razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!isConfigured(keySecret)) {
    return { ok: false, statusCode: 503, error: "Payment gateway secret is not configured on the server." };
  }
  if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
    return { ok: false, statusCode: 400, error: "Verified Razorpay order ID, payment ID, and signature are required." };
  }
  const expected = createHmac("sha256", keySecret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest("hex");
  if (!safeEqualText(razorpaySignature, expected)) {
    return { ok: false, statusCode: 400, error: "Razorpay payment signature verification failed." };
  }
  return { ok: true };
}

export const handler = async (event) => {
  const sb = getAdminClient();
  if (!sb) {
    return json(200, { ok: false, configured: false, offlineFallback: true });
  }

  try {
    if (event.httpMethod === "GET") {
      const action = event.queryStringParameters?.action || "bootstrap";
      if (action === "bootstrap") {
        const [listingsRes, fbRes, profilesRes] = await Promise.all([
          sb.from("listings").select("*").eq("visible_on_portal", true).order("created_at", { ascending: false }),
          sb.from("platform_feedbacks").select("*").order("created_at", { ascending: false }),
          sb.from("profiles").select("id", { count: "exact", head: true })
        ]);
        const errMsg = listingsRes.error?.message || fbRes.error?.message || profilesRes.error?.message;
        if (errMsg && !listingsRes.data) {
          return json(200, { ok: false, configured: true, error: errMsg });
        }
        return json(200, {
          ok: true,
          configured: true,
          listings: listingsRes.data || [],
          feedbacks: fbRes.data || [],
          userCount: profilesRes.count || 0
        }, {
          "Cache-Control": "public, max-age=10, s-maxage=30, stale-while-revalidate=60"
        });
      }
      return json(400, { ok: false, error: "Unsupported GET action." });
    }

    if (event.httpMethod !== "POST") {
      return json(405, { ok: false, error: "Method not allowed." });
    }

    const body = JSON.parse(event.body || "{}");
    const { action } = body;

    if (action === "account_state") {
      const requestedEmail = cleanEmail(body.email);
      if (!requestedEmail || requestedEmail === "resident@pghub.com") {
        return json(200, { ok: true, configured: true, favorites: [], bookings: [], payments: [], notifications: [], ownerListings: [], ownerBookings: [] });
      }
      const actor = await authorizeActor(sb, event, body, requestedEmail);
      if (!actor.ok) {
        return json(actor.statusCode, { ok: false, error: actor.error });
      }
      const email = actor.isAdmin ? (requestedEmail || actor.email) : (actor.email || requestedEmail);

      const ownerOrFilters = [`owner_email.ilike.${email}`];
      if (actor.user?.id) {
        ownerOrFilters.push(`owner_id.eq.${actor.user.id}`, `pg_owner_id.eq.${actor.user.id}`);
      }
      const { data: matchedOwners } = await sb.from("owners").select("id").ilike("email", email).limit(1);
      if (Array.isArray(matchedOwners) && matchedOwners[0]?.id) {
        ownerOrFilters.push(`owner_id.eq.${matchedOwners[0].id}`, `pg_owner_id.eq.${matchedOwners[0].id}`);
      }
      const ownerListingFilter = sb
        .from("listings")
        .select("*")
        .or(Array.from(new Set(ownerOrFilters)).join(","))
        .order("created_at", { ascending: false });

      const [favRes, bookingsRes, paymentsRes, notifRes, ownerListingsRes, ownerBookingsRes, profileRes] = await Promise.all([
        sb.from("user_favorites").select("listing_id").ilike("account_email", email),
        sb.from("bookings").select("*").ilike("resident_email", email).order("created_at", { ascending: false }),
        sb.from("payments").select("*").or(`payer_email.ilike.${email},owner_email.ilike.${email}`).order("created_at", { ascending: false }),
        sb.from("notifications").select("*").or(`recipient_email.ilike.${email},profile_id.ilike.${email}`).not("notif_key", "like", "notif_adm_%").order("created_at", { ascending: false }),
        ownerListingFilter,
        sb.from("bookings").select("*").ilike("owner_email", email).order("created_at", { ascending: false }),
        sb.from("profiles").select("id, full_name, welcome_email_sent_at").ilike("email", email).limit(1)
      ]);
      if (bookingsRes.error && !bookingsRes.data && ownerListingsRes.error && !ownerListingsRes.data) {
        return json(200, { ok: false, configured: true, error: bookingsRes.error.message });
      }

      let finalNotifications = notifRes.data || [];
      const welcomeKey = `notif_welcome_${email}`;
      const profileRow = Array.isArray(profileRes?.data) ? profileRes.data[0] : null;
      const isRealExternalAccount =
        !actor.isAdmin &&
        actor.email === email &&
        email.includes("@") &&
        !email.endsWith("@pghub.com");
      const hasWelcomeNotif = finalNotifications.some(n => n.notif_key === welcomeKey);
      const welcomeEmailAlreadySent = Boolean(profileRow?.welcome_email_sent_at);

      if (isRealExternalAccount && (!hasWelcomeNotif || !welcomeEmailAlreadySent)) {
        const displayName = actor.user?.user_metadata?.full_name || profileRow?.full_name || email.split("@")[0] || "Partner";
        const welcomeTitle = "👋 Welcome to PgHub Tamilnadu!";
        const welcomeBody = `Hello ${displayName}, welcome to PgHub Tamilnadu! Browse verified PG stays across Tamil Nadu with Zero Brokerage & ₹0 Platform Fee, or list your PG property anytime.`;
        if (!hasWelcomeNotif) {
          const welcomeRow = {
            notif_key: welcomeKey,
            profile_id: email,
            recipient_email: email,
            title: welcomeTitle,
            body: welcomeBody,
            is_warning: false,
            is_read: false,
            notif_date: new Date().toISOString().split("T")[0]
          };
          const { data: insertedWelcome } = await sb
            .from("notifications")
            .upsert(welcomeRow, { onConflict: "notif_key" })
            .select()
            .maybeSingle();
          if (insertedWelcome) {
            finalNotifications = [insertedWelcome, ...finalNotifications];
          }
        }
        const emailBatch = [];
        let claimedWelcomeProfileId = null;
        if (!welcomeEmailAlreadySent) {
          let canSendWelcome = true;
          if (profileRow?.id) {
            const { data: claimedRows } = await sb
              .from("profiles")
              .update({ welcome_email_sent_at: new Date().toISOString() })
              .eq("id", profileRow.id)
              .is("welcome_email_sent_at", null)
              .select("id");
            canSendWelcome = Array.isArray(claimedRows) && claimedRows.length > 0;
            if (canSendWelcome) claimedWelcomeProfileId = profileRow.id;
          }
          if (canSendWelcome) {
            emailBatch.push({
              label: `welcome:${email}`,
              to: email,
              subject: "[PgHub Tamilnadu] Welcome to PgHub! Your Account Is Ready",
              text: [
                `Hello ${displayName},`,
                ``,
                `Welcome to PgHub Tamilnadu — Verified PG Stays & Instant Room Booking!`,
                ``,
                `What you can do right now:`,
                `- Search & compare verified PG stays across Tamil Nadu with Zero Brokerage & ₹0 Platform Fee`,
                `- Book rooms online and download your official PgHub Online Room Booking Proof (PDF)`,
                `- List your PG property under "List your PG +" to reach students & working professionals`,
                ``,
                `Visit: https://pghub.dgatech.website`,
                `Support: tnpghub@gmail.com | +91 9176287736 / +91 8667063662`
              ].join("\n")
            });
          }
        }
        if (!hasWelcomeNotif) {
          await upsertAdminNotificationDb(sb, {
            notifKey: `notif_adm_usr_${email}`,
            title: `🆕 New User Joined PgHub: ${displayName}`,
            bodyText: `New member signed in: ${displayName} (${email}). Welcome notification & email triggered.`
          });
          emailBatch.push({
            label: `admin_welcome:${email}`,
            to: getAdminInboxRecipients(),
            subject: `[PgHub Alert] New User Joined: ${email}`,
            text: `Hello PgHub Admin,\n\nA new user signed in on PgHub Tamilnadu:\n- Name: ${displayName}\n- Email: ${email}\n- Time: ${new Date().toISOString()}`
          });
        }
        if (emailBatch.length > 0) {
          const mailResults = await sendEmailsBatchLogged(emailBatch);
          if (claimedWelcomeProfileId && mailResults[0]?.sent !== true) {
            await sb.from("profiles").update({ welcome_email_sent_at: null }).eq("id", claimedWelcomeProfileId);
          }
        }
      }

      return json(200, {
        ok: true,
        configured: true,
        favorites: (favRes.data || []).map(r => r.listing_id),
        bookings: bookingsRes.data || [],
        payments: paymentsRes.data || [],
        notifications: finalNotifications,
        ownerListings: ownerListingsRes.data || [],
        ownerBookings: ownerBookingsRes.data || []
      });
    }

    if (action === "admin_state") {
      if (!verifyAdminRequest(body, event)) {
        return json(403, { ok: false, error: "Admin authorization required." });
      }
      const [listingsRes, bookingsRes, paymentsRes, feedbacksRes, notifsRes, profilesRes, ownersRes] = await Promise.all([
        sb.from("listings").select("*").order("created_at", { ascending: false }),
        sb.from("bookings").select("*").order("created_at", { ascending: false }),
        sb.from("payments").select("*").order("created_at", { ascending: false }),
        sb.from("platform_feedbacks").select("*").order("created_at", { ascending: false }),
        sb.from("notifications").select("*").order("created_at", { ascending: false }),
        sb.from("profiles").select("id, email, full_name, phone, role, owner_applied_at, owner_approved_at, created_at").order("created_at", { ascending: false }),
        sb.from("owners").select("id, email, name, phone, website, status, total_listings, last_login_at, created_at").order("created_at", { ascending: false })
      ]);
      if (listingsRes.error && !listingsRes.data && bookingsRes.error && !bookingsRes.data) {
        return json(200, { ok: false, configured: true, error: listingsRes.error.message });
      }
      return json(200, {
        ok: true,
        configured: true,
        listings: listingsRes.data || [],
        bookings: bookingsRes.data || [],
        payments: paymentsRes.data || [],
        feedbacks: feedbacksRes.data || [],
        notifications: notifsRes.data || [],
        profiles: profilesRes.data || [],
        owners: ownersRes.data || []
      });
    }

    if (action === "sync_owner_profile") {
      const claimedEmail = cleanEmail(body.email);
      const actor = await authorizeActor(sb, event, body, claimedEmail);
      if (!actor.ok) {
        return json(actor.statusCode, { ok: false, error: actor.error });
      }
      const verifiedEmail = actor.isAdmin ? claimedEmail : actor.email;
      const verifiedUuid = actor.isAdmin
        ? (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(body.userUuid || "")) ? body.userUuid : null)
        : (actor.user?.id || null);
      const res = await ensureOwnerRecord(sb, {
        email: verifiedEmail,
        profileId: verifiedUuid,
        name: body.name || "",
        phone: body.phone || "",
        website: body.website || ""
      });
      if (verifiedEmail && verifiedEmail.includes("@") && !verifiedEmail.endsWith("@pghub.com")) {
        const ownerName = body.name || res?.owner?.name || verifiedEmail.split("@")[0] || "PG Partner";
        const ownerBatch = [];
        if (res.isNewOwner) {
          await upsertAdminNotificationDb(sb, {
            notifKey: `notif_adm_ownreg_${verifiedEmail}`,
            title: `🏢 New PG Owner Partner: ${ownerName}`,
            bodyText: `Owner account activated for ${ownerName} (${verifiedEmail}${body.phone ? ` · ${body.phone}` : ""}).`
          });
          ownerBatch.push({
            label: `admin_owner_reg:${verifiedEmail}`,
            to: getAdminInboxRecipients(),
            subject: `[PgHub Alert] New PG Owner Account: ${verifiedEmail}`,
            text: [
              `Hello PgHub Admin,`,
              ``,
              `A PG Owner account is active on PgHub Tamilnadu:`,
              `- Name: ${ownerName}`,
              `- Email: ${verifiedEmail}`,
              `- Phone: ${body.phone || "Not specified"}`,
              `- Time: ${new Date().toISOString()}`
            ].join("\n")
          });
        }
        const { data: prof } = await sb.from("profiles").select("id, welcome_email_sent_at").ilike("email", verifiedEmail).limit(1).maybeSingle();
        let claimedOwnerProfId = null;
        if (prof?.id && !prof?.welcome_email_sent_at) {
          const { data: claimedRows } = await sb
            .from("profiles")
            .update({ welcome_email_sent_at: new Date().toISOString() })
            .eq("id", prof.id)
            .is("welcome_email_sent_at", null)
            .select("id");
          if (Array.isArray(claimedRows) && claimedRows.length > 0) {
            claimedOwnerProfId = prof.id;
            ownerBatch.push({
              label: `welcome_owner:${verifiedEmail}`,
              to: verifiedEmail,
              subject: "[PgHub Tamilnadu] Welcome to PgHub Owner Partner Portal",
              text: [
                `Hello ${ownerName},`,
                ``,
                `Welcome to the PgHub Tamilnadu PG Owner Portal!`,
                `- List your PG with our Launch Price Offer (₹0 for 1 & 3 months, ₹9 for 6 months)`,
                `- Edit listing details anytime Free of Cost (₹0)`,
                `- Track bookings, payments, and renewals in one place`,
                ``,
                `Support: tnpghub@gmail.com | +91 9176287736 / +91 8667063662`,
                `Visit: https://pghub.dgatech.website`
              ].join("\n")
            });
          }
        }
        if (ownerBatch.length > 0) {
          const mailResList = await sendEmailsBatchLogged(ownerBatch);
          const ownerWelcomeRes = ownerBatch.findIndex(b => b.label.startsWith("welcome_owner:"));
          if (claimedOwnerProfId && ownerWelcomeRes !== -1 && mailResList[ownerWelcomeRes]?.sent !== true) {
            await sb.from("profiles").update({ welcome_email_sent_at: null }).eq("id", claimedOwnerProfId);
          }
        }
      }
      return json(200, { ok: true, owner: res.owner, ownerId: res.ownerId });
    }

    if (action === "save_listing") {
      const l = body.listing || {};
      const claimedOwner = cleanEmail(l.ownerId || body.ownerEmail);
      const actor = await authorizeActor(sb, event, body, claimedOwner);
      if (!actor.ok) {
        return json(actor.statusCode, { ok: false, error: actor.error });
      }
      const verifiedOwnerEmail = actor.isAdmin ? claimedOwner : actor.email;
      const verifiedOwnerUuid = actor.isAdmin
        ? (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(body.ownerUuid || "")) ? body.ownerUuid : null)
        : (actor.user?.id || null);
      const ensuredOwner = await ensureOwnerRecord(sb, {
        email: verifiedOwnerEmail,
        profileId: verifiedOwnerUuid,
        name: l.ownerContact?.name || l.attributes?.ownerContact?.name || "",
        phone: l.ownerContact?.phone || l.attributes?.ownerContact?.phone || "",
        website: l.ownerContact?.website || l.attributes?.ownerContact?.website || "",
        touchLogin: false
      });
      if (!ensuredOwner.ownerId) {
        return json(400, { ok: false, error: ensuredOwner.error || "Unable to link owner profile for listing." });
      }

      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(l.id || ""));
      let existingListing = null;
      if (isUuid) {
        const { data: prev } = await sb.from("listings").select("*").eq("id", l.id).maybeSingle();
        if (prev) existingListing = prev;
      } else if (l.attributes?.clientTempId) {
        const { data: prevByTemp } = await sb
          .from("listings")
          .select("*")
          .eq("attributes->>clientTempId", String(l.attributes.clientTempId))
          .order("created_at", { ascending: false })
          .limit(1);
        if (Array.isArray(prevByTemp) && prevByTemp[0]) existingListing = prevByTemp[0];
      } else if (l.id) {
        const { data: prevByOrigRows } = await sb
          .from("listings")
          .select("*")
          .eq("attributes->>originalListingId", String(l.id))
          .order("created_at", { ascending: false })
          .limit(1);
        if (Array.isArray(prevByOrigRows) && prevByOrigRows[0]) existingListing = prevByOrigRows[0];
      }
      const isEdit = Boolean(l.isEdit || existingListing);
      const targetRowId = isUuid ? l.id : (existingListing?.id || null);

      const titleText = String(l.title || existingListing?.title || "PG Accommodation").slice(0, 160);
      const locationText = String(l.location || existingListing?.location || "Tamil Nadu").slice(0, 240);
      const localityText = String(locationText.split(",")[0] || locationText || "Chennai").trim().slice(0, 160) || "Chennai";
      const mergedAttrs = {
        ...(existingListing?.attributes || {}),
        ...(l.attributes || {}),
        images: l.imgs || l.images || existingListing?.attributes?.images || [],
        facilities: l.facilities || l.attributes?.facilities || existingListing?.attributes?.facilities || [],
        reviews: l.reviews !== undefined ? l.reviews : (existingListing?.attributes?.reviews || ""),
        rating: l.rating || existingListing?.attributes?.rating || 5,
        isFeatured: l.isFeatured !== undefined ? Boolean(l.isFeatured) : Boolean(existingListing?.is_featured),
        listingPlanLabel: l.listingPlanLabel || existingListing?.attributes?.listingPlanLabel || "1 Month (Launch Offer)",
        ...(!isUuid && l.id ? { originalListingId: String(l.id) } : {}),
        ...(isEdit ? { isEditedListing: true, lastEditedAt: new Date().toISOString(), editFeeLabel: "Free of Cost (₹0)" } : {}),
        ...(l.expiresAt || l.attributes?.expiresAt || existingListing?.attributes?.expiresAt ? { expiresAt: l.expiresAt || l.attributes?.expiresAt || existingListing?.attributes?.expiresAt } : {}),
        ...(l.renewedAt || l.attributes?.renewedAt || existingListing?.attributes?.renewedAt ? { renewedAt: l.renewedAt || l.attributes?.renewedAt || existingListing?.attributes?.renewedAt } : {})
      };
      const rawGender = String(mergedAttrs.gender || existingListing?.gender || "Co-Living");
      const dbGender = /girl|women|ladies/i.test(rawGender) ? "Girls" : "Boys";
      const rawFood = String(mergedAttrs.food || existingListing?.food || "Included");
      const dbFood = /not\s*included|no\s*food|none/i.test(rawFood) ? "Not Included" : "Included";
      const effectiveFeePaise = existingListing && isEdit
        ? Math.max(0, Number(existingListing.listing_fee_paise ?? 0))
        : Math.max(0, Number(l.listingFeePaise ?? 0));
      const effectiveFeatured = existingListing && isEdit ? Boolean(existingListing.is_featured) : Boolean(l.isFeatured);

      const row = {
        ...(targetRowId ? { id: targetRowId } : {}),
        ...(ensuredOwner.ownerId ? { owner_id: ensuredOwner.ownerId, pg_owner_id: ensuredOwner.ownerId } : (existingListing?.owner_id ? { owner_id: existingListing.owner_id, pg_owner_id: existingListing.pg_owner_id || existingListing.owner_id } : {})),
        owner_email: verifiedOwnerEmail,
        owner_contact: l.ownerContact || existingListing?.owner_contact || {},
        name: titleText,
        title: titleText,
        locality: localityText,
        address: locationText,
        location: locationText,
        gender: dbGender,
        food: dbFood,
        description: String(mergedAttrs.reviews || existingListing?.description || `${titleText} - Verified PG Accommodation`).slice(0, 4000),
        lat: Number(l.lat || existingListing?.lat || 13.0827),
        lng: Number(l.lng || existingListing?.lng || 80.2707),
        plan_type: "year",
        plan_amount: Math.max(0, Math.round(effectiveFeePaise / 100)),
        featured: effectiveFeatured,
        discount_percent: Number(l.discountPercent ?? mergedAttrs.discountPercent ?? existingListing?.discount_percent ?? 0),
        rating: Number(l.rating ?? mergedAttrs.rating ?? existingListing?.rating ?? 5),
        expires_at: l.expiresAt || mergedAttrs.expiresAt || existingListing?.expires_at || null,
        room_type: String(l.roomType || existingListing?.room_type || "Single Room").slice(0, 80),
        price: Number(l.price || existingListing?.price) || 5000,
        rules: String(l.rules !== undefined ? l.rules : (existingListing?.rules || "")).slice(0, 4000),
        attributes: mergedAttrs,
        listing_plan: existingListing && isEdit ? existingListing.listing_plan : (l.listingPlan || "month_1"),
        listing_duration_months: existingListing && isEdit ? existingListing.listing_duration_months : Number(l.listingDurationMonths || 1),
        feature_duration: existingListing && isEdit ? existingListing.feature_duration : (l.featureDuration || "None"),
        is_featured: effectiveFeatured,
        visible_on_portal: isEdit ? false : (actor.isAdmin ? Boolean(l.visibleOnPortal) : false),
        status: isEdit ? "pending_review" : (actor.isAdmin ? (l.status || "pending_review") : "pending_review"),
        listing_fee_paise: effectiveFeePaise,
        listing_fee_label: existingListing && isEdit
          ? existingListing.listing_fee_label
          : (l.listingFee || (effectiveFeePaise === 0 ? "₹0 Free (Launch Price Offer)" : `₹${Math.round(effectiveFeePaise / 100)} Paid (Launch Price Offer)`)),
        paid_at: existingListing && isEdit ? (existingListing.paid_at || new Date().toISOString()) : new Date().toISOString()
      };
      const { data, error } = await sb.from("listings").upsert(row).select().single();
      if (error) return json(400, { ok: false, error: error.message });

      // Sync relational listing_images, owner's total_listings count, & notifications in parallel
      const postSaveTasks = [];
      const imgsList = Array.isArray(mergedAttrs.images) ? mergedAttrs.images : [];
      if (data?.id && imgsList.length > 0) {
        postSaveTasks.push(
          (async () => {
            await sb.from("listing_images").delete().eq("listing_id", data.id);
            await sb.from("listing_images").insert(
              imgsList.slice(0, 3).map((imgUrl, idx) => ({
                listing_id: data.id,
                url: String(imgUrl || "").slice(0, 1000000),
                public_url: String(imgUrl || "").slice(0, 1000000),
                position: idx,
                sort_order: idx
              }))
            );
          })().catch(() => {})
        );
      }
      if (ensuredOwner.ownerId) {
        postSaveTasks.push(refreshOwnerListingCount(sb, ensuredOwner.ownerId).catch(() => {}));
      }

      if (isEdit || !actor.isAdmin || l.status === "pending_review") {
        const notifTitle = isEdit
          ? `📝 Free Edit Pending Review: ${row.title}`
          : `🏢 New PG Listing Pending Review: ${row.title}`;
        const notifBody = isEdit
          ? `Owner ${verifiedOwnerEmail} (${row.owner_contact?.phone || "No phone"}) edited details for "${row.title}" Free of Cost (₹0) (Rent: ₹${row.price}/mo). Review & approve under Owner Applications / Property Review to update the Users page.`
          : `Owner ${verifiedOwnerEmail} (${row.owner_contact?.phone || "No phone"}) submitted "${row.title}" (${row.room_type}, ${row.location}) at ₹${row.price}/mo (${row.attributes.listingPlanLabel} · ${row.listing_fee_label}). Review & publish in Admin -> Property Review / Owner Applications.`;
        const emailSubj = isEdit
          ? `[PgHub Alert] PG Listing Details Edited: ${row.title}`
          : `[PgHub Alert] New PG Listing Submitted: ${row.title}`;

        const saveEmailBatch = [];
        postSaveTasks.push(
          upsertAdminNotificationDb(sb, {
            notifKey: isEdit ? `notif_adm_pg_edit_${data.id}_${Date.now()}` : `notif_adm_pg_${data.id}`,
            title: notifTitle,
            bodyText: notifBody
          })
        );
        saveEmailBatch.push({
          label: `admin_save:${data.id}`,
          to: getAdminInboxRecipients(),
          subject: emailSubj,
          text: [
            `Hello PgHub Admin,`,
            ``,
            isEdit
              ? `A PG Owner has updated property details for an existing listing (pending approval):`
              : `A PG Owner has submitted a new property listing for review:`,
            `- Property: ${row.title}`,
            `- Location: ${row.location}`,
            `- Room Type: ${row.room_type}`,
            `- Monthly Rent: ₹${row.price}`,
            `- Owner Email: ${verifiedOwnerEmail}`,
            `- Owner Phone: ${row.owner_contact?.phone || "Not specified"}`,
            `- Plan / Fee: ${row.attributes.listingPlanLabel} (${row.listing_fee_label})`,
            `- Status: Pending Admin Review`,
            ``,
            `Open Admin Console -> PG Listings to review & publish:`,
            `https://pghub.dgatech.website/#admin`
          ].join("\n")
        });

        // Also send confirmation notification + email directly to the PG Owner in the same SMTP batch
        if (verifiedOwnerEmail && verifiedOwnerEmail.includes("@")) {
          const ownNotifTitle = isEdit
            ? `📝 Edit Submitted for Review: ${row.title}`
            : `🏢 Listing Submitted for Review: ${row.title}`;
          const ownNotifBody = isEdit
            ? `Your Free of Cost (₹0) changes for "${row.title}" have been submitted for Admin review. Once approved, they will go live on PgHub.`
            : `Your PG listing "${row.title}" (${row.room_type}, ₹${row.price}/mo) has been saved to your account and submitted for Admin review.`;
          postSaveTasks.push(
            sb.from("notifications").upsert({
              notif_key: isEdit ? `notif_own_edit_${data.id}_${Date.now()}` : `notif_own_pg_${data.id}`,
              profile_id: verifiedOwnerEmail,
              recipient_email: verifiedOwnerEmail,
              title: ownNotifTitle.slice(0, 160),
              body: ownNotifBody.slice(0, 2000),
              is_warning: false,
              is_read: false,
              notif_date: new Date().toISOString().split("T")[0]
            }, { onConflict: "notif_key" })
          );

          if (!verifiedOwnerEmail.endsWith("@pghub.com")) {
            saveEmailBatch.push({
              label: `save_listing_owner:${verifiedOwnerEmail}`,
              to: verifiedOwnerEmail,
              subject: isEdit ? `[PgHub] Changes Submitted for "${row.title}"` : `[PgHub] Listing Received: "${row.title}" (Pending Admin Review)`,
              text: [
                `Hello PG Partner,`,
                ``,
                ownNotifBody,
                `- Property: ${row.title}`,
                `- Location: ${row.location}`,
                `- Monthly Rent: ₹${row.price}`,
                `- Plan: ${row.attributes.listingPlanLabel}`,
                ``,
                `Your listing always stays saved under your PgHub Owner account (${verifiedOwnerEmail}).`,
                `Support: tnpghub@gmail.com | +91 9176287736 / +91 8667063662`,
                `Thank you for partnering with PgHub!`
              ].join("\n")
            });
          }
        }
        postSaveTasks.push(sendEmailsBatchLogged(saveEmailBatch));
      }
      if (postSaveTasks.length > 0) {
        await Promise.allSettled(postSaveTasks);
      }

      return json(200, { ok: true, listing: data });
    }

    if (action === "renew_listing") {
      const listingId = String(body.listingId || "").trim();
      const claimedOwner = cleanEmail(body.ownerEmail);
      const actor = await authorizeActor(sb, event, body, claimedOwner);
      if (!actor.ok) {
        return json(actor.statusCode, { ok: false, error: actor.error });
      }

      const planMonths = Math.max(1, Number(body.listingDurationMonths || 1));
      const newPlan = String(body.listingPlan || `month_${planMonths}`);
      const newPlanLabel = String(body.listingPlanLabel || `${planMonths} Month(s) (Launch Price Offer)`);
      const requestedFeePaise = Math.max(0, Number(body.listingFeePaise ?? 0));
      const hasPaidFeatureAddon = Boolean(body.featureDuration && body.featureDuration !== "Keep" && body.featureDuration !== "None");
      const isFreeZeroRenewal = requestedFeePaise === 0 && (newPlan === "month_1" || newPlan === "month_3") && !hasPaidFeatureAddon;

      const p = body.payment || {};
      if (!isFreeZeroRenewal) {
        const rzpCheck = verifyRazorpaySignature({
          razorpayOrderId: p.razorpayOrderId || body.razorpayOrderId,
          razorpayPaymentId: p.rzpId || p.id || body.razorpayPaymentId,
          razorpaySignature: p.razorpaySignature || body.razorpaySignature
        });
        if (!rzpCheck.ok) {
          return json(rzpCheck.statusCode, { ok: false, error: rzpCheck.error });
        }
      }

      const renewFeePaise = isFreeZeroRenewal ? 0 : Math.max(900, requestedFeePaise || 900);
      const renewFeeLabel = String(body.listingFee || (renewFeePaise === 0 ? "₹0 Free (Launch Price Offer)" : `₹${Math.round(renewFeePaise / 100)} Renewed (Launch Price Offer)`));
      const renewedAt = body.renewedAt || new Date().toISOString();
      const verifiedOwner = actor.isAdmin ? claimedOwner : actor.email;

      let updatedListing = null;
      let existingTitle = String(body.propertyTitle || "PG Accommodation");
      let nextExpiresAt = body.expiresAt || null;

      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(listingId)) {
        const { data: existingRow, error: fetchErr } = await sb
          .from("listings")
          .select("*")
          .eq("id", listingId)
          .maybeSingle();

        if (fetchErr) return json(400, { ok: false, error: fetchErr.message });
        if (existingRow) {
          const rowOwnerEmail = cleanEmail(existingRow.owner_email);
          const rowOwnerId = String(existingRow.owner_id || "").trim();
          const matchesOwner = actor.isAdmin ||
            (rowOwnerEmail && rowOwnerEmail === verifiedOwner) ||
            (actor.user?.id && rowOwnerId === actor.user.id);
          if (!matchesOwner) {
            return json(403, { ok: false, error: "You can only renew your own PG listings." });
          }

          existingTitle = existingRow.title || existingTitle;
          const prevAttrs = existingRow.attributes && typeof existingRow.attributes === "object" ? existingRow.attributes : {};
          const prevMonths = Number(existingRow.listing_duration_months || 1);
          const prevBase = prevAttrs.expiresAt
            ? new Date(prevAttrs.expiresAt)
            : (() => {
                const d = new Date(existingRow.paid_at || existingRow.created_at || Date.now());
                d.setMonth(d.getMonth() + prevMonths);
                return d;
              })();
          const baseStart = !isNaN(prevBase.getTime()) && prevBase.getTime() > Date.now() ? prevBase : new Date();
          if (!nextExpiresAt) {
            const calcEnd = new Date(baseStart);
            calcEnd.setMonth(calcEnd.getMonth() + planMonths);
            nextExpiresAt = calcEnd.toISOString();
          }

          const featEnabled = body.isFeatured !== undefined ? Boolean(body.isFeatured) : Boolean(existingRow.is_featured);
          const nextFeatureDuration = body.featureDuration && body.featureDuration !== "Keep"
            ? String(body.featureDuration)
            : (existingRow.feature_duration || prevAttrs.featureDuration || "None");

          const updates = {
            listing_plan: newPlan,
            listing_duration_months: planMonths,
            is_featured: featEnabled,
            feature_duration: nextFeatureDuration,
            listing_fee_paise: renewFeePaise,
            listing_fee_label: renewFeeLabel,
            paid_at: renewedAt,
            attributes: {
              ...prevAttrs,
              listingPlanLabel: newPlanLabel,
              expiresAt: nextExpiresAt,
              renewedAt,
              isFeatured: featEnabled,
              featureDuration: nextFeatureDuration,
              lastRenewalTxId: String(p.rzpId || p.id || "")
            }
          };

          const { data: savedRow, error: updErr } = await sb
            .from("listings")
            .update(updates)
            .eq("id", listingId)
            .select()
            .single();
          if (updErr) return json(400, { ok: false, error: updErr.message });
          updatedListing = savedRow;
        }
      }

      if (p.id || p.rzpId) {
        const total = Number(p.amountNum || Math.round(renewFeePaise / 100));
        await sb.from("payments").upsert({
          type: "listing",
          txn_id: String(p.id || p.rzpId),
          tx_id: String(p.id || p.rzpId),
          category: "owner",
          payer_email: verifiedOwner,
          owner_email: verifiedOwner,
          property_title: existingTitle,
          purpose: p.type || `Listing Plan Renewal (${newPlanLabel})`,
          room_fee_inr: 0,
          platform_fee_inr: total,
          owner_payout_inr: 0,
          total_amount_inr: total,
          method: p.method || "Razorpay Verified Checkout",
          razorpay_payment_id: p.rzpId || p.id,
          razorpay_order_id: p.razorpayOrderId || null,
          status: "Success",
          payout_status: "Retained by PgHub",
          paid_date: p.date || new Date().toISOString().split("T")[0],
          paid_at: new Date().toISOString()
        }, { onConflict: "tx_id" });
      }

      if (body.notification) {
        const n = body.notification;
        await sb.from("notifications").upsert({
          notif_key: `notif_${n.id || Date.now()}`,
          profile_id: verifiedOwner,
          recipient_email: verifiedOwner,
          title: String(n.title || `Listing Renewed: ${existingTitle}`).slice(0, 160),
          body: String(n.msg || "").slice(0, 2000),
          is_warning: false,
          is_read: false,
          notif_date: n.date || new Date().toISOString().split("T")[0]
        }, { onConflict: "notif_key" });
      }

      const renewEmailBatch = [
        {
          label: `admin_renew:${listingId || "pg"}`,
          to: getAdminInboxRecipients(),
          subject: `[PgHub Alert] Listing Renewed: ${existingTitle}`,
          text: [
            `Hello PgHub Admin,`,
            ``,
            `A PG Owner has renewed their listing plan:`,
            `- Property: ${existingTitle}`,
            `- Owner Email: ${verifiedOwner}`,
            `- Plan: ${newPlanLabel}`,
            `- Fee Paid: ${renewFeeLabel}`,
            `- New Valid-Until Date: ${nextExpiresAt || "Extended"}`,
            `- Razorpay Payment ID: ${p.rzpId || p.id || "N/A"}`
          ].join("\n")
        }
      ];
      if (verifiedOwner && verifiedOwner.includes("@") && !verifiedOwner.endsWith("@pghub.com")) {
        renewEmailBatch.push({
          label: `renew_owner:${verifiedOwner}`,
          to: verifiedOwner,
          subject: `[PgHub] Listing Renewed — ${existingTitle}`,
          text: [
            `Hello PG Partner,`,
            ``,
            `Your PG listing "${existingTitle}" has been renewed successfully:`,
            `- Plan: ${newPlanLabel}`,
            `- Fee Paid: ${renewFeeLabel}`,
            `- Valid Until: ${nextExpiresAt ? String(nextExpiresAt).split("T")[0] : "Extended"}`,
            `- Razorpay Payment ID: ${p.rzpId || p.id || "N/A"}`,
            ``,
            `Support: tnpghub@gmail.com | +91 9176287736 / +91 8667063662`,
            `Thank you for partnering with PgHub!`
          ].join("\n")
        });
      }
      await Promise.allSettled([
        upsertAdminNotificationDb(sb, {
          notifKey: `notif_adm_ren_${listingId || Date.now()}_${Date.now()}`,
          title: `🔄 PG Listing Renewed: ${existingTitle}`,
          bodyText: `Owner ${verifiedOwner} renewed "${existingTitle}" (${newPlanLabel}, ${renewFeeLabel}). New expiry: ${nextExpiresAt ? String(nextExpiresAt).split("T")[0] : "Extended"}.`
        }),
        sendEmailsBatchLogged(renewEmailBatch)
      ]);

      return json(200, { ok: true, listing: updatedListing, expiresAt: nextExpiresAt });
    }

    if (action === "feature_listing") {
      const listingId = String(body.listingId || "").trim();
      const claimedOwner = cleanEmail(body.ownerEmail);
      const actor = await authorizeActor(sb, event, body, claimedOwner);
      if (!actor.ok) {
        return json(actor.statusCode, { ok: false, error: actor.error });
      }

      const p = body.payment || {};
      const rzpCheck = verifyRazorpaySignature({
        razorpayOrderId: p.razorpayOrderId || body.razorpayOrderId,
        razorpayPaymentId: p.rzpId || p.id || body.razorpayPaymentId,
        razorpaySignature: p.razorpaySignature || body.razorpaySignature
      });
      if (!rzpCheck.ok) {
        return json(rzpCheck.statusCode, { ok: false, error: rzpCheck.error });
      }

      const featMonths = Math.max(1, Number(body.featureMonths || 1));
      const featDuration = String(body.featureDuration || `${featMonths} Month${featMonths > 1 ? 's' : ''} Featured (Launch Offer)`);
      const featFeePaise = Math.max(900, Number(body.featureFeePaise || 4900));
      const featuredAt = body.featuredAt || new Date().toISOString();
      const verifiedOwner = actor.isAdmin ? claimedOwner : actor.email;

      let updatedListing = null;
      let existingTitle = String(body.propertyTitle || "PG Accommodation");
      let nextFeatureExpiresAt = body.featureExpiresAt || null;

      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(listingId)) {
        const { data: existingRow, error: fetchErr } = await sb
          .from("listings")
          .select("*")
          .eq("id", listingId)
          .maybeSingle();

        if (fetchErr) return json(400, { ok: false, error: fetchErr.message });
        if (existingRow) {
          const rowOwnerEmail = cleanEmail(existingRow.owner_email);
          const rowOwnerId = String(existingRow.owner_id || "").trim();
          const matchesOwner = actor.isAdmin ||
            (rowOwnerEmail && rowOwnerEmail === verifiedOwner) ||
            (actor.user?.id && rowOwnerId === actor.user.id);
          if (!matchesOwner) {
            return json(403, { ok: false, error: "You can only feature your own PG listings." });
          }

          existingTitle = existingRow.title || existingTitle;
          const prevAttrs = existingRow.attributes && typeof existingRow.attributes === "object" ? existingRow.attributes : {};
          const prevFeatEnd = prevAttrs.featureExpiresAt ? new Date(prevAttrs.featureExpiresAt) : null;
          const baseStart = prevFeatEnd && !isNaN(prevFeatEnd.getTime()) && prevFeatEnd.getTime() > Date.now()
            ? prevFeatEnd
            : new Date();
          if (!nextFeatureExpiresAt) {
            const calcEnd = new Date(baseStart);
            calcEnd.setMonth(calcEnd.getMonth() + featMonths);
            nextFeatureExpiresAt = calcEnd.toISOString();
          }

          const updates = {
            is_featured: true,
            feature_duration: featDuration,
            attributes: {
              ...prevAttrs,
              isFeatured: true,
              featureDuration: featDuration,
              featureExpiresAt: nextFeatureExpiresAt,
              featuredAt,
              lastFeatureTxId: String(p.rzpId || p.id || "")
            }
          };

          const { data: savedRow, error: updErr } = await sb
            .from("listings")
            .update(updates)
            .eq("id", listingId)
            .select()
            .single();
          if (updErr) return json(400, { ok: false, error: updErr.message });
          updatedListing = savedRow;
        }
      }

      if (p.id || p.rzpId) {
        const total = Number(p.amountNum || Math.round(featFeePaise / 100));
        await sb.from("payments").upsert({
          type: "listing",
          txn_id: String(p.id || p.rzpId),
          tx_id: String(p.id || p.rzpId),
          category: "owner",
          payer_email: verifiedOwner,
          owner_email: verifiedOwner,
          property_title: existingTitle,
          purpose: p.type || `Feature On (${featDuration})`,
          room_fee_inr: 0,
          platform_fee_inr: total,
          owner_payout_inr: 0,
          total_amount_inr: total,
          method: p.method || "Razorpay Verified Checkout",
          razorpay_payment_id: p.rzpId || p.id,
          razorpay_order_id: p.razorpayOrderId || null,
          status: "Success",
          payout_status: "Retained by PgHub",
          paid_date: p.date || new Date().toISOString().split("T")[0],
          paid_at: new Date().toISOString()
        }, { onConflict: "tx_id" });
      }

      if (body.notification) {
        const n = body.notification;
        await sb.from("notifications").upsert({
          notif_key: `notif_${n.id || Date.now()}`,
          profile_id: verifiedOwner,
          recipient_email: verifiedOwner,
          title: String(n.title || `Featured Boost Activated: ${existingTitle}`).slice(0, 160),
          body: String(n.msg || "").slice(0, 2000),
          is_warning: false,
          is_read: false,
          notif_date: n.date || new Date().toISOString().split("T")[0]
        }, { onConflict: "notif_key" });
      }

      const featEmailBatch = [
        {
          label: `admin_feat:${listingId || "pg"}`,
          to: getAdminInboxRecipients(),
          subject: `[PgHub Alert] Listing Featured: ${existingTitle}`,
          text: [
            `Hello PgHub Admin,`,
            ``,
            `A PG Owner has activated Feature On for their listing:`,
            `- Property: ${existingTitle}`,
            `- Owner Email: ${verifiedOwner}`,
            `- Feature Duration: ${featDuration}`,
            `- Valid Until: ${nextFeatureExpiresAt || "Extended"}`,
            `- Razorpay Payment ID: ${p.rzpId || p.id || "N/A"}`
          ].join("\n")
        }
      ];
      if (verifiedOwner && verifiedOwner.includes("@") && !verifiedOwner.endsWith("@pghub.com")) {
        featEmailBatch.push({
          label: `feature_owner:${verifiedOwner}`,
          to: verifiedOwner,
          subject: `[PgHub] Feature On Activated — ${existingTitle}`,
          text: [
            `Hello PG Partner,`,
            ``,
            `Feature On boost is now active for your PG "${existingTitle}":`,
            `- Feature Duration: ${featDuration}`,
            `- Valid Until: ${nextFeatureExpiresAt ? String(nextFeatureExpiresAt).split("T")[0] : "Extended"}`,
            `- Razorpay Payment ID: ${p.rzpId || p.id || "N/A"}`,
            ``,
            `Support: tnpghub@gmail.com | +91 9176287736 / +91 8667063662`,
            `Thank you for partnering with PgHub!`
          ].join("\n")
        });
      }
      await Promise.allSettled([
        upsertAdminNotificationDb(sb, {
          notifKey: `notif_adm_feat_${listingId || Date.now()}_${Date.now()}`,
          title: `⚡ PG Listing Featured: ${existingTitle}`,
          bodyText: `Owner ${verifiedOwner} activated Feature On for "${existingTitle}" (${featDuration}). Valid until: ${nextFeatureExpiresAt ? String(nextFeatureExpiresAt).split("T")[0] : "Extended"}.`
        }),
        sendEmailsBatchLogged(featEmailBatch)
      ]);

      return json(200, { ok: true, listing: updatedListing, featureExpiresAt: nextFeatureExpiresAt });
    }

    if (action === "admin_moderate_listing") {
      if (!verifyAdminRequest(body, event)) {
        return json(403, { ok: false, error: "Admin authorization required." });
      }
      const { listingId, status, visibleOnPortal, reason, notification } = body;
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(listingId || ""));
      let existingAttrs = {};
      if (isUuid) {
        const { data: ex } = await sb.from("listings").select("attributes").eq("id", listingId).maybeSingle();
        existingAttrs = ex?.attributes || {};
      } else if (listingId) {
        const { data: exRows } = await sb.from("listings").select("attributes").eq("attributes->>originalListingId", String(listingId)).limit(1);
        existingAttrs = exRows?.[0]?.attributes || {};
      }
      const nowIso = new Date().toISOString();
      const nextAttrs = {
        ...existingAttrs,
        ...(status === "published" ? { isEditedListing: false, publishedAt: nowIso } : {})
      };
      const updates = {
        status,
        visible_on_portal: Boolean(visibleOnPortal),
        attributes: nextAttrs,
        ...(status === "published" ? { published_at: nowIso, moderation_reason: null } : {}),
        ...(reason ? { moderation_reason: reason } : {})
      };
      let res = null;
      if (isUuid) {
        res = await sb.from("listings").update(updates).eq("id", listingId).select().limit(1);
      } else if (listingId) {
        res = await sb.from("listings").update(updates).eq("attributes->>originalListingId", String(listingId)).select().limit(1);
      }
      if (notification) {
        await sb.from("notifications").upsert({
          notif_key: `notif_${notification.id}`,
          profile_id: cleanEmail(notification.recipient),
          recipient_email: cleanEmail(notification.recipient),
          title: String(notification.title || "Admin Update").slice(0, 160),
          body: String(notification.msg || "").slice(0, 2000),
          is_warning: Boolean(notification.isWarning),
          is_read: false,
          notif_date: notification.date || new Date().toISOString().split("T")[0]
        }, { onConflict: "notif_key" });
      }
      const moderatedRow = Array.isArray(res?.data) ? (res.data[0] || null) : (res?.data || null);
      if (res?.error || !moderatedRow) {
        return json(res?.error ? 400 : 404, { ok: false, error: res?.error?.message || "Listing not found in Supabase database for moderation." });
      }
      const ownerRecipientEmail = cleanEmail(moderatedRow?.owner_email || notification?.recipient || "");
      const propTitle = moderatedRow?.title || "Your PG Listing";
      const isPublished = status === "published";
      const modBatch = [];
      let ownerBatchIdx = -1;
      if (ownerRecipientEmail && ownerRecipientEmail.includes("@") && !ownerRecipientEmail.endsWith("@pghub.com")) {
        ownerBatchIdx = modBatch.length;
        modBatch.push({
          label: `moderate_owner:${ownerRecipientEmail}`,
          to: ownerRecipientEmail,
          subject: isPublished ? `[PgHub] Approved & Live: ${propTitle}` : `[PgHub] Action Required: "${propTitle}" Hidden`,
          text: isPublished
            ? `Hello PG Partner,\n\nGreat news! Your property "${propTitle}" has been approved by Admin and is now live on PgHub for residents.\n\nManage anytime under Your Listed Properties (${ownerRecipientEmail}).\nSupport: tnpghub@gmail.com | +91 9176287736 / +91 8667063662`
            : `Hello PG Partner,\n\nYour property "${propTitle}" is currently hidden from resident search.\nReason: ${reason || "Requires update"}\n\nPlease edit your listing (Free of Cost) from your Owner Dashboard to resubmit.\nSupport: tnpghub@gmail.com | +91 9176287736 / +91 8667063662`
        });
      }
      modBatch.push({
        label: `admin_mod:${moderatedRow.id}`,
        to: getAdminInboxRecipients(),
        subject: `[PgHub Admin Audit] Listing ${isPublished ? "Approved & Live" : "Hidden"}: ${propTitle}`,
        text: [
          `Hello PgHub Admin,`,
          ``,
          `Moderation action completed on PgHub Tamilnadu:`,
          `- Property: ${propTitle}`,
          `- Owner Email: ${ownerRecipientEmail || "N/A"}`,
          `- New Status: ${status}`,
          ...(reason ? [`- Reason: ${reason}`] : []),
          `- Time: ${nowIso}`
        ].join("\n")
      });
      const [, modEmailResults] = await Promise.all([
        upsertAdminNotificationDb(sb, {
          notifKey: `notif_adm_mod_${moderatedRow.id}_${Date.now()}`,
          title: isPublished ? `✅ Listing Approved & Live: ${propTitle}` : `⚠️ Listing Hidden: ${propTitle}`,
          bodyText: `Property "${propTitle}" (Owner: ${ownerRecipientEmail || "N/A"}) was set to "${status}" (${isPublished ? "Live on User Page" : reason || "Hidden"}).`
        }),
        sendEmailsBatchLogged(modBatch)
      ]);
      const ownerEmailSent = ownerBatchIdx !== -1 && Boolean(modEmailResults?.[ownerBatchIdx]?.sent);
      return json(200, { ok: true, listing: moderatedRow, emailSent: ownerEmailSent });
    }

    if (action === "admin_renewal_attention") {
      if (!verifyAdminRequest(body, event)) {
        return json(403, { ok: false, error: "Admin authorization required." });
      }
      const { listingId, propertyTitle, ownerEmail, endDateStr, statusText, notification } = body;
      const nowIso = new Date().toISOString();
      const targetOwner = cleanEmail(ownerEmail || notification?.recipient || "");
      const safeTitle = String(propertyTitle || "Your PG Listing").slice(0, 160);

      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(listingId || ""))) {
        await sb.from("listings").update({ last_renewal_notified_at: nowIso }).eq("id", String(listingId));
      }

      if (notification || targetOwner) {
        const notifTitle = String(notification?.title || `⏳ Renewal Attention Needed: ${safeTitle}`).slice(0, 160);
        const notifBody = String(notification?.msg || `Your PG listing "${safeTitle}" is nearing its end of listing date (${endDateStr || "soon"}, ${statusText || "expiring soon"}). Please renew under Owner Dashboard -> Your Listed Properties so it stays live on PgHub.`).slice(0, 2000);
        await sb.from("notifications").upsert({
          notif_key: String(notification?.notifKey || `notif_own_renewal_${listingId || Date.now()}_${Date.now()}`),
          profile_id: targetOwner || getContactSupportEmail(),
          recipient_email: targetOwner || getContactSupportEmail(),
          title: notifTitle,
          body: notifBody,
          is_warning: true,
          is_read: false,
          notif_date: notification?.date || nowIso.split("T")[0]
        }, { onConflict: "notif_key" });
      }

      let emailResult = { sent: false, skipped: true, reason: "No owner email address" };
      if (targetOwner && targetOwner.includes("@") && !targetOwner.endsWith("@pghub.com")) {
        emailResult = await sendEmailLogged({
          to: targetOwner,
          subject: `[PgHub Renewal Attention] Renew "${safeTitle}" Before Listing Expires`,
          text: [
            `Hello PG Partner,`,
            ``,
            `This is an official Renewal Attention notice from PgHub Tamilnadu:`,
            `- Property: ${safeTitle}`,
            `- Validity End Date: ${endDateStr || "Nearing expiry"} (${statusText || "Expiring Soon"})`,
            ``,
            `Please renew your listing plan under Owner Dashboard -> Your Listed Properties -> Renew Plan so resident inquiries and bookings continue uninterrupted.`,
            ``,
            `Owner Portal: https://pghub.dgatech.website`,
            `Support: tnpghub@gmail.com | +91 9176287736 / +91 8667063662`
          ].join("\n")
        }, `renewal_attention:${targetOwner}`);
      }

      return json(200, {
        ok: true,
        notifiedAt: nowIso,
        emailSent: Boolean(emailResult?.sent),
        emailError: emailResult?.error || emailResult?.reason || null
      });
    }

    if (action === "admin_test_smtp") {
      if (!verifyAdminRequest(body, event)) {
        return json(403, { ok: false, error: "Admin authorization required." });
      }
      const targetEmail = cleanEmail(body.toEmail || getContactSupportEmail());
      const configured = isSmtpConfigured();
      if (!configured) {
        return json(200, {
          ok: false,
          smtpConfigured: false,
          targetEmail,
          error: "SMTP_USER or SMTP_PASS is not configured in server environment variables."
        });
      }
      const result = await sendEmailLogged({
        to: targetEmail,
        subject: `[PgHub Tamilnadu] Live Email Delivery Verified (${new Date().toISOString().split("T")[0]})`,
        text: [
          `Hello PgHub Team,`,
          ``,
          `This is a live SMTP verification email triggered from PgHub Admin Console.`,
          `- SMTP Sender: ${process.env.SMTP_USER || "tnpghub@gmail.com"}`,
          `- Contact Email: tnpghub@gmail.com`,
          `- Tested At: ${new Date().toISOString()}`,
          ``,
          `Transactional emails for Welcome, Listings, Approvals, Bookings, and Renewal Attention are working.`
        ].join("\n")
      }, `admin_test:${targetEmail}`);

      return json(200, {
        ok: Boolean(result?.sent),
        smtpConfigured: true,
        targetEmail,
        smtpUser: String(process.env.SMTP_USER || ""),
        error: result?.error || result?.reason || null
      });
    }

    if (action === "admin_delete_listing") {
      if (!verifyAdminRequest(body, event)) {
        return json(403, { ok: false, error: "Admin authorization required." });
      }
      const { listingId } = body;
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(listingId || ""))) {
        const { data: delRow } = await sb.from("listings").select("pg_owner_id").eq("id", listingId).maybeSingle();
        await sb.from("bookings").update({ listing_id: null }).eq("listing_id", listingId);
        await sb.from("listing_images").delete().eq("listing_id", listingId);
        const { error } = await sb.from("listings").delete().eq("id", listingId);
        if (error) return json(400, { ok: false, error: error.message });
        if (delRow?.pg_owner_id) {
          await refreshOwnerListingCount(sb, delRow.pg_owner_id).catch(() => {});
        }
      }
      return json(200, { ok: true });
    }

    if (action === "save_booking_and_payment") {
      const b = body.booking || {};
      const p = body.payment || {};
      const notifs = Array.isArray(body.notifications) ? body.notifications : [];
      const claimedResidentEmail = cleanEmail(b.accountEmail || b.resident?.email || p.payer);

      const actor = await authorizeActor(sb, event, body, claimedResidentEmail);
      if (!actor.ok) {
        return json(actor.statusCode, { ok: false, error: actor.error });
      }

      const rzpCheck = verifyRazorpaySignature({
        razorpayOrderId: p.razorpayOrderId || b.razorpayOrderId,
        razorpayPaymentId: p.rzpId || p.id || b.paymentId,
        razorpaySignature: p.razorpaySignature || body.razorpaySignature
      });
      if (!rzpCheck.ok) {
        return json(rzpCheck.statusCode, { ok: false, error: rzpCheck.error });
      }

      const listingUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(b.pg?.id || "")) ? b.pg.id : null;
      const residentUuid = actor.isAdmin
        ? (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(body.residentUuid || "")) ? body.residentUuid : null)
        : (actor.user?.id || null);
      const verifiedResidentEmail = actor.isAdmin ? claimedResidentEmail : actor.email;

      const rentAmt = Number(b.rentAmount || b.pg?.price || 0);
      const platformFee = Number(b.platformFee ?? 0);
      const totalPaid = Number(b.amountPaid || (rentAmt + platformFee));

      let bookingOwnerEmail = cleanEmail(b.pg?.ownerId);
      if (!bookingOwnerEmail && listingUuid) {
        const { data: listedOwnerRow } = await sb.from("listings").select("owner_email").eq("id", listingUuid).maybeSingle();
        bookingOwnerEmail = cleanEmail(listedOwnerRow?.owner_email);
      }
      const ensuredBookingOwner = bookingOwnerEmail
        ? await ensureOwnerRecord(sb, { email: bookingOwnerEmail, touchLogin: false })
        : { ownerId: null };

      const bookingRow = {
        booking_ref: String(b.bookingId || `BK-${Date.now()}`),
        txn_id: String(b.paymentId || p.rzpId || p.id || b.bookingId || `TXN-${Date.now()}`),
        ...(listingUuid ? { listing_id: listingUuid } : {}),
        ...(residentUuid ? { resident_id: residentUuid } : {}),
        ...(ensuredBookingOwner?.ownerId ? { pg_owner_id: ensuredBookingOwner.ownerId } : {}),
        listing_id_text: String(b.pg?.id || ""),
        listing_title: b.pg?.title || "PG Accommodation",
        room_type: b.pg?.roomType || "Single Room",
        resident_email: verifiedResidentEmail,
        owner_email: bookingOwnerEmail,
        months: Number(b.months || 1),
        room_amount: rentAmt,
        rent_amount: rentAmt,
        platform_fee: platformFee,
        owner_payout_amount: rentAmt,
        total_amount: totalPaid,
        guest_name: b.resident?.name || verifiedResidentEmail || "Resident",
        guest_phone: b.resident?.phone || "9999999999",
        resident_name: b.resident?.name || "",
        resident_phone: b.resident?.phone || "",
        resident_native: b.resident?.nativePlace || "",
        stay_purpose: b.resident?.purpose || "",
        stay_reason: b.resident?.reason || "",
        payment_id: b.paymentId || p.id || "",
        razorpay_order_id: p.razorpayOrderId || null,
        payout_status: "Allocated to PG Owner",
        status: "confirmed"
      };

      const { error: bkErr } = await sb.from("bookings").upsert(bookingRow, { onConflict: "booking_ref" });
      if (bkErr) return json(400, { ok: false, error: bkErr.message });

      if (p.id) {
        const payRow = {
          type: "listing",
          txn_id: String(p.id),
          tx_id: String(p.id),
          booking_ref: bookingRow.booking_ref,
          ...(listingUuid ? { listing_id: listingUuid } : {}),
          ...(ensuredBookingOwner?.ownerId ? { pg_owner_id: ensuredBookingOwner.ownerId } : {}),
          category: "resident",
          payer_email: verifiedResidentEmail,
          owner_email: bookingRow.owner_email,
          resident_name: p.residentName || bookingRow.resident_name,
          phone: p.phone || bookingRow.resident_phone,
          property_title: p.property || bookingRow.listing_title,
          room_type: p.roomType || bookingRow.room_type,
          purpose: p.type || "Room Booking (No Brokerage · ₹0 Platform Fee)",
          room_fee_inr: rentAmt,
          platform_fee_inr: platformFee,
          owner_payout_inr: rentAmt,
          total_amount_inr: totalPaid,
          method: p.method || "Razorpay Verified Checkout",
          razorpay_payment_id: p.rzpId || p.id,
          razorpay_order_id: p.razorpayOrderId || null,
          status: p.status || "Paid & Confirmed",
          payout_status: "Room Fee -> PG Owner | Zero Brokerage · ₹0 Platform Fee",
          paid_date: p.date || new Date().toISOString().split("T")[0],
          paid_at: new Date().toISOString()
        };
        await sb.from("payments").upsert(payRow, { onConflict: "tx_id" });
      }

      if (notifs.length > 0) {
        const allowedRecipients = new Set([verifiedResidentEmail, bookingRow.owner_email].filter(Boolean));
        const notifRows = notifs
          .filter(n => actor.isAdmin || allowedRecipients.has(cleanEmail(n.recipient)))
          .map(n => ({
            notif_key: `notif_${n.id}`,
            profile_id: cleanEmail(n.recipient),
            recipient_email: cleanEmail(n.recipient),
            title: String(n.title || "Notification").slice(0, 160),
            body: String(n.msg || "").slice(0, 2000),
            is_warning: Boolean(n.isWarning),
            is_read: Boolean(n.read),
            notif_date: n.date || new Date().toISOString().split("T")[0]
          }));
        if (notifRows.length > 0) {
          await sb.from("notifications").upsert(notifRows, { onConflict: "notif_key" });
        }
      }

      const bookingEmailBatch = [
        {
          label: `admin_booking:${bookingRow.booking_ref}`,
          to: getAdminInboxRecipients(),
          subject: `[PgHub Alert] New Booking ₹${totalPaid} — ${bookingRow.listing_title}`,
          text: [
            `Hello PgHub Admin,`,
            ``,
            `A new room booking has been paid & confirmed:`,
            `- Booking ID: ${bookingRow.booking_ref}`,
            `- PG Property: ${bookingRow.listing_title} (${bookingRow.room_type})`,
            `- Resident: ${bookingRow.resident_name || "Resident"} (${verifiedResidentEmail})`,
            `- Resident Phone: +91 ${bookingRow.resident_phone || "N/A"}`,
            `- Native Place: ${bookingRow.resident_native || "N/A"}`,
            `- Purpose / Notes: ${bookingRow.stay_purpose || ""} ${bookingRow.stay_reason ? `- ${bookingRow.stay_reason}` : ""}`,
            `- PG Owner Email: ${bookingRow.owner_email}`,
            `- Room Rent (Owner Share): ₹${rentAmt}`,
            `- Platform Fee (PgHub Share): ₹${platformFee}`,
            `- Total Paid: ₹${totalPaid}`,
            `- Razorpay Payment ID: ${bookingRow.payment_id || "N/A"}`,
            ``,
            `View in Admin Console -> Bookings / Payments:`,
            `https://pghub.dgatech.website/#admin`
          ].join("\n")
        }
      ];

      const ownerTarget = bookingRow.owner_email;
      if (ownerTarget && ownerTarget.includes("@") && !ownerTarget.endsWith("@pghub.com")) {
        bookingEmailBatch.push({
          label: `booking_owner:${ownerTarget}`,
          to: ownerTarget,
          subject: `[PgHub] New Confirmed Booking for ${bookingRow.listing_title}`,
          text: [
            `Hello PG Partner,`,
            ``,
            `Good news! A resident has booked a room at "${bookingRow.listing_title}" (${bookingRow.room_type}):`,
            `- Resident Name: ${bookingRow.resident_name || "Resident"}`,
            `- Phone: +91 ${bookingRow.resident_phone || "N/A"}`,
            `- Native Place: ${bookingRow.resident_native || "N/A"}`,
            `- Monthly Rent Share: ₹${rentAmt}`,
            `- Booking Reference: ${bookingRow.booking_ref}`,
            ``,
            `Support: tnpghub@gmail.com | +91 9176287736 / +91 8667063662`,
            `Thank you for partnering with PgHub!`
          ].join("\n")
        });
      }

      if (verifiedResidentEmail && verifiedResidentEmail.includes("@") && !verifiedResidentEmail.endsWith("@pghub.com")) {
        bookingEmailBatch.push({
          label: `booking_resident:${verifiedResidentEmail}`,
          to: verifiedResidentEmail,
          subject: `[PgHub] Room Booking Confirmed — ${bookingRow.listing_title}`,
          text: [
            `Hello ${bookingRow.resident_name || "Resident"},`,
            ``,
            `Your room booking on PgHub is confirmed (No Brokerage · ₹0 Platform Fee):`,
            `- PG Property: ${bookingRow.listing_title}`,
            `- Room Category: ${bookingRow.room_type}`,
            `- Rent Paid (100% to PG Owner): ₹${rentAmt}`,
            `- Platform Fee: ₹${platformFee}`,
            `- Booking Reference: ${bookingRow.booking_ref}`,
            ``,
            `Sign in to PgHub anytime to download your PDF booking proof.`,
            `Support: tnpghub@gmail.com | +91 9176287736 / +91 8667063662`
          ].join("\n")
        });
      }

      await Promise.allSettled([
        upsertAdminNotificationDb(sb, {
          notifKey: `notif_adm_bk_${bookingRow.booking_ref}`,
          title: `🎉 New Room Booking: ${bookingRow.listing_title}`,
          bodyText: `Resident ${bookingRow.resident_name || verifiedResidentEmail} (+91 ${bookingRow.resident_phone || "N/A"}) booked "${bookingRow.listing_title}" (${bookingRow.room_type}). Paid: ₹${totalPaid} (Rent ₹${rentAmt} + ₹${platformFee} Fee). Ref: ${bookingRow.booking_ref}. Owner: ${bookingRow.owner_email}.`
        }),
        sendEmailsBatchLogged(bookingEmailBatch)
      ]);

      return json(200, { ok: true });
    }

    if (action === "save_owner_payment") {
      const p = body.payment || {};
      const claimedOwner = cleanEmail(p.payer || p.ownerEmail);
      const actor = await authorizeActor(sb, event, body, claimedOwner);
      if (!actor.ok) {
        return json(actor.statusCode, { ok: false, error: actor.error });
      }

      const rzpCheck = verifyRazorpaySignature({
        razorpayOrderId: p.razorpayOrderId,
        razorpayPaymentId: p.rzpId || p.id,
        razorpaySignature: p.razorpaySignature || body.razorpaySignature
      });
      if (!rzpCheck.ok) {
        return json(rzpCheck.statusCode, { ok: false, error: rzpCheck.error });
      }

      const verifiedOwner = actor.isAdmin ? claimedOwner : actor.email;
      const total = Number(p.amountNum || 49);
      const payRow = {
        type: "listing",
        txn_id: String(p.id || `PAY-OWN-${Date.now()}`),
        tx_id: String(p.id || `PAY-OWN-${Date.now()}`),
        category: "owner",
        payer_email: verifiedOwner,
        owner_email: verifiedOwner,
        property_title: p.property || "PG Listing",
        purpose: p.type || "PG Listing Plan (Launch Offer)",
        room_fee_inr: 0,
        platform_fee_inr: total,
        owner_payout_inr: 0,
        total_amount_inr: total,
        method: p.method || "Razorpay Verified Checkout",
        razorpay_payment_id: p.rzpId || p.id,
        razorpay_order_id: p.razorpayOrderId || null,
        status: p.status || "Success",
        payout_status: "Retained by PgHub",
        paid_date: p.date || new Date().toISOString().split("T")[0],
        paid_at: new Date().toISOString()
      };
      const { error } = await sb.from("payments").upsert(payRow, { onConflict: "tx_id" });
      if (error) return json(400, { ok: false, error: error.message });

      await notifyAdminEvent(sb, {
        notifKey: `notif_adm_pay_${payRow.tx_id}`,
        title: `💳 New Owner Payment Received (₹${total}): ${payRow.property_title}`,
        bodyText: `Owner ${verifiedOwner} paid ₹${total} for "${payRow.property_title}" (${payRow.purpose}). Payment Ref: ${payRow.tx_id}.`,
        emailSubject: `[PgHub Alert] New Payment Received ₹${total} — ${payRow.property_title}`,
        emailBody: [
          `Hello PgHub Admin,`,
          ``,
          `A new owner payment was recorded on PgHub:`,
          `- Owner Email: ${verifiedOwner}`,
          `- Property: ${payRow.property_title}`,
          `- Purpose: ${payRow.purpose}`,
          `- Amount Paid: ₹${total}`,
          `- Payment Ref: ${payRow.tx_id}`,
          `- Status: ${payRow.status}`,
          ``,
          `Open Admin Console -> Payments:`,
          `https://pghub.dgatech.website/#admin`
        ].join("\n")
      });

      return json(200, { ok: true });
    }

    if (action === "save_feedback") {
      const f = body.feedback || {};
      const isOwnerFb = body.feedbackType === "owner";
      const row = {
        feedback_key: String(f.id || `fb_${Date.now()}`),
        feedback_type: isOwnerFb ? "owner" : "resident",
        author_name: String(f.name || f.owner || "Member").slice(0, 160),
        author_email: cleanEmail(f.owner || f.email || ""),
        stay_label: String(f.stay || "").slice(0, 240),
        rating: Math.min(5, Math.max(1, Number(f.rating || 5))),
        message: String(f.msg || "").slice(0, 2000),
        review_date: f.date || new Date().toISOString().split("T")[0],
        status: isOwnerFb ? "Pending" : "Published"
      };
      const { error } = await sb.from("platform_feedbacks").upsert(row, { onConflict: "feedback_key" });
      if (error) return json(400, { ok: false, error: error.message });

      await notifyAdminEvent(sb, {
        notifKey: `notif_adm_fb_${row.feedback_key}`,
        title: `💬 New ${isOwnerFb ? "Owner Feedback" : "Resident Review"} (${row.rating}★): ${row.author_name}`,
        bodyText: `${isOwnerFb ? "Owner" : "Resident"} ${row.author_name} (${row.author_email || "guest"})${row.stay_label ? ` on "${row.stay_label}"` : ""} rated ${row.rating}/5: "${row.message}"`,
        emailSubject: `[PgHub Alert] New ${isOwnerFb ? "Owner Feedback" : "Resident Comment"} (${row.rating}★) — ${row.author_name}`,
        emailBody: [
          `Hello PgHub Admin,`,
          ``,
          `Someone posted a new ${isOwnerFb ? "Owner feedback" : "Resident review/comment"} on PgHub:`,
          `- Type: ${isOwnerFb ? "PG Owner Feedback (Pending Approval)" : "Resident Review"}`,
          `- Author: ${row.author_name} (${row.author_email || "No email"})`,
          `- Stay / PG: ${row.stay_label || "General Platform"}`,
          `- Rating: ${row.rating} / 5 Stars`,
          `- Comment: "${row.message}"`,
          `- Date: ${row.review_date}`,
          `- Current Status: ${row.status}`,
          ``,
          `Manage in Admin Console -> Feedbacks:`,
          `https://pghub.dgatech.website/#admin`
        ].join("\n")
      });

      return json(200, { ok: true });
    }

    if (action === "admin_update_feedback") {
      if (!verifyAdminRequest(body, event)) {
        return json(403, { ok: false, error: "Admin authorization required." });
      }
      const { feedbackKey, status } = body;
      const { error } = await sb
        .from("platform_feedbacks")
        .update({ status })
        .eq("feedback_key", String(feedbackKey));
      if (error) return json(400, { ok: false, error: error.message });
      return json(200, { ok: true });
    }

    if (action === "toggle_favorite") {
      const email = cleanEmail(body.email);
      const listingId = String(body.listingId || "");
      if (!email || email === "resident@pghub.com" || !listingId) {
        return json(200, { ok: true, skipped: true });
      }
      const actor = await authorizeActor(sb, event, body, email);
      if (!actor.ok) {
        return json(actor.statusCode, { ok: false, error: actor.error });
      }
      const verifiedEmail = actor.email || email;
      if (body.active) {
        await sb.from("user_favorites").upsert({ account_email: verifiedEmail, listing_id: listingId }, { onConflict: "account_email,listing_id" });
      } else {
        await sb.from("user_favorites").delete().eq("account_email", verifiedEmail).eq("listing_id", listingId);
      }
      return json(200, { ok: true });
    }

    if (action === "mark_notifications_read") {
      const email = cleanEmail(body.email);
      if (!email && !body.allAdmin) return json(200, { ok: true });
      const actor = await authorizeActor(sb, event, body, email);
      if (!actor.ok) {
        return json(actor.statusCode, { ok: false, error: actor.error });
      }
      const nowIso = new Date().toISOString();
      if (actor.isAdmin && body.allAdmin) {
        await sb.from("notifications").update({ is_read: true, read_at: nowIso }).like("notif_key", "notif_adm_%").eq("is_read", false);
      } else {
        const targetEmail = cleanEmail(actor.email || email);
        await sb.from("notifications").update({ is_read: true, read_at: nowIso }).or(`recipient_email.ilike.${targetEmail},profile_id.ilike.${targetEmail}`).not("notif_key", "like", "notif_adm_%");
      }
      return json(200, { ok: true });
    }

    if (action === "clear_notifications") {
      const email = cleanEmail(body.email);
      if (!email) return json(200, { ok: true });
      const actor = await authorizeActor(sb, event, body, email);
      if (!actor.ok) {
        return json(actor.statusCode, { ok: false, error: actor.error });
      }
      const targetEmail = cleanEmail(actor.email || email);
      await sb.from("notifications").delete().or(`recipient_email.ilike.${targetEmail},profile_id.ilike.${targetEmail}`).not("notif_key", "like", "notif_adm_%");
      return json(200, { ok: true });
    }

    if (action === "save_notification") {
      const n = body.notification;
      if (!n || !n.recipient) return json(200, { ok: true });
      const recipientEmail = cleanEmail(n.recipient);
      const actor = await authorizeActor(sb, event, body, recipientEmail);
      if (!actor.ok) {
        return json(actor.statusCode, { ok: false, error: actor.error });
      }
      await sb.from("notifications").upsert({
        notif_key: `notif_${n.id || Date.now()}`,
        profile_id: recipientEmail,
        recipient_email: recipientEmail,
        title: String(n.title || "Notification").slice(0, 160),
        body: String(n.msg || "").slice(0, 2000),
        is_warning: Boolean(n.isWarning),
        is_read: Boolean(n.read),
        notif_date: n.date || new Date().toISOString().split("T")[0]
      }, { onConflict: "notif_key" });
      return json(200, { ok: true });
    }

    return json(400, { ok: false, error: `Unknown action: ${action}` });
  } catch (error) {
    console.error("db-sync error:", error.message);
    return json(500, { ok: false, error: error.message });
  }
};
