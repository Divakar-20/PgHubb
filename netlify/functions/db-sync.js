/**
 * Netlify Function: /api/db-sync
 *
 * Centralizes full Supabase persistence across User, PG Owner, and Admin portals
 * using server-side SUPABASE_SECRET_KEY so secrets stay off the frontend bundle.
 * All admin endpoints verify HMAC-signed adminToken; user/owner account endpoints
 * verify Supabase Auth Bearer JWT; payment persistence verifies Razorpay HMAC signature.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import dotenv from "dotenv";
import { sendSmtpEmail } from "./smtp-mailer.js";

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

async function notifyAdminEvent(sb, { notifKey, title, bodyText, emailSubject, emailBody }) {
  const adminEmail = getPrimaryAdminEmail();
  const today = new Date().toISOString().split("T")[0];
  const tasks = [];

  if (sb && adminEmail) {
    tasks.push(
      sb.from("notifications").upsert({
        notif_key: notifKey || `notif_adm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        profile_id: adminEmail,
        recipient_email: adminEmail,
        title: String(title || "PgHub Admin Alert").slice(0, 160),
        body: String(bodyText || "").slice(0, 2000),
        is_warning: false,
        is_read: false,
        notif_date: today
      }, { onConflict: "notif_key" })
    );
  }

  if (adminEmail && emailSubject) {
    tasks.push(
      sendSmtpEmail({
        to: adminEmail,
        subject: emailSubject,
        text: emailBody || bodyText || title
      }).catch((err) => {
        console.warn("Admin SMTP alert failed (non-fatal):", err?.message || err);
      })
    );
  }

  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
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

function json(statusCode, payload) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  };
}

function cleanEmail(val) {
  return String(val || "").trim().toLowerCase();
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

  const { data, error } = await sb.auth.getUser(jwt);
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
        return json(200, { ok: true, configured: true, favorites: [], bookings: [], notifications: [], ownerListings: [], ownerBookings: [] });
      }
      const actor = await authorizeActor(sb, event, body, requestedEmail);
      if (!actor.ok) {
        return json(actor.statusCode, { ok: false, error: actor.error });
      }
      const email = actor.email || requestedEmail;

      const ownerListingFilter = actor.user?.id
        ? sb.from("listings").select("*").or(`owner_email.eq.${email},owner_id.eq.${actor.user.id}`).order("created_at", { ascending: false })
        : sb.from("listings").select("*").eq("owner_email", email).order("created_at", { ascending: false });

      const [favRes, bookingsRes, notifRes, ownerListingsRes, ownerBookingsRes] = await Promise.all([
        sb.from("user_favorites").select("listing_id").eq("account_email", email),
        sb.from("bookings").select("*").eq("resident_email", email).order("created_at", { ascending: false }),
        sb.from("notifications").select("*").or(`recipient_email.eq.${email},profile_id.eq.${email}`).order("created_at", { ascending: false }),
        ownerListingFilter,
        sb.from("bookings").select("*").eq("owner_email", email).order("created_at", { ascending: false })
      ]);
      if (bookingsRes.error && !bookingsRes.data && ownerListingsRes.error && !ownerListingsRes.data) {
        return json(200, { ok: false, configured: true, error: bookingsRes.error.message });
      }
      return json(200, {
        ok: true,
        configured: true,
        favorites: (favRes.data || []).map(r => r.listing_id),
        bookings: bookingsRes.data || [],
        notifications: notifRes.data || [],
        ownerListings: ownerListingsRes.data || [],
        ownerBookings: ownerBookingsRes.data || []
      });
    }

    if (action === "admin_state") {
      if (!verifyAdminRequest(body, event)) {
        return json(403, { ok: false, error: "Admin authorization required." });
      }
      const [listingsRes, bookingsRes, paymentsRes, feedbacksRes, notifsRes, profilesRes] = await Promise.all([
        sb.from("listings").select("*").order("created_at", { ascending: false }),
        sb.from("bookings").select("*").order("created_at", { ascending: false }),
        sb.from("payments").select("*").order("created_at", { ascending: false }),
        sb.from("platform_feedbacks").select("*").order("created_at", { ascending: false }),
        sb.from("notifications").select("*").order("created_at", { ascending: false }),
        sb.from("profiles").select("id, email, phone, role, owner_applied_at, owner_approved_at, created_at").order("created_at", { ascending: false })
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
        profiles: profilesRes.data || []
      });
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

      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(l.id || ""));
      let existingListing = null;
      if (isUuid) {
        const { data: prev } = await sb.from("listings").select("*").eq("id", l.id).maybeSingle();
        if (prev) existingListing = prev;
      }
      const isEdit = Boolean(l.isEdit || (existingListing && !actor.isAdmin));

      const row = {
        ...(isUuid ? { id: l.id } : {}),
        ...(verifiedOwnerUuid ? { owner_id: verifiedOwnerUuid } : (existingListing?.owner_id ? { owner_id: existingListing.owner_id } : {})),
        owner_email: verifiedOwnerEmail,
        owner_contact: l.ownerContact || existingListing?.owner_contact || {},
        title: String(l.title || existingListing?.title || "PG Accommodation").slice(0, 160),
        location: String(l.location || existingListing?.location || "Tamil Nadu").slice(0, 240),
        room_type: String(l.roomType || existingListing?.room_type || "Single Room").slice(0, 80),
        price: Number(l.price || existingListing?.price) || 5000,
        rules: String(l.rules !== undefined ? l.rules : (existingListing?.rules || "")).slice(0, 4000),
        attributes: {
          ...(existingListing?.attributes || {}),
          ...(l.attributes || {}),
          images: l.imgs || l.images || existingListing?.attributes?.images || [],
          facilities: l.facilities || l.attributes?.facilities || existingListing?.attributes?.facilities || [],
          reviews: l.reviews !== undefined ? l.reviews : (existingListing?.attributes?.reviews || ""),
          rating: l.rating || existingListing?.attributes?.rating || 5,
          isFeatured: l.isFeatured !== undefined ? Boolean(l.isFeatured) : Boolean(existingListing?.is_featured),
          listingPlanLabel: l.listingPlanLabel || existingListing?.attributes?.listingPlanLabel || "1 Month (Launch Offer)",
          ...(l.expiresAt || l.attributes?.expiresAt || existingListing?.attributes?.expiresAt ? { expiresAt: l.expiresAt || l.attributes?.expiresAt || existingListing?.attributes?.expiresAt } : {}),
          ...(l.renewedAt || l.attributes?.renewedAt || existingListing?.attributes?.renewedAt ? { renewedAt: l.renewedAt || l.attributes?.renewedAt || existingListing?.attributes?.renewedAt } : {})
        },
        listing_plan: existingListing && isEdit ? existingListing.listing_plan : (l.listingPlan || "month_1"),
        listing_duration_months: existingListing && isEdit ? existingListing.listing_duration_months : Number(l.listingDurationMonths || 1),
        feature_duration: existingListing && isEdit ? existingListing.feature_duration : (l.featureDuration || "None"),
        is_featured: existingListing && isEdit ? existingListing.is_featured : Boolean(l.isFeatured),
        visible_on_portal: actor.isAdmin ? Boolean(l.visibleOnPortal) : false,
        status: actor.isAdmin ? (l.status || "pending_review") : "pending_review",
        listing_fee_paise: existingListing && isEdit ? existingListing.listing_fee_paise : Number(l.listingFeePaise || 900),
        listing_fee_label: existingListing && isEdit ? existingListing.listing_fee_label : (l.listingFee || "₹9 Paid (Launching Offer)"),
        paid_at: existingListing && isEdit ? (existingListing.paid_at || new Date().toISOString()) : new Date().toISOString()
      };
      const { data, error } = await sb.from("listings").upsert(row).select().single();
      if (error) return json(400, { ok: false, error: error.message });

      if (!actor.isAdmin || l.status === "pending_review") {
        const notifTitle = isEdit
          ? `📝 PG Listing Edited & Pending Review: ${row.title}`
          : `🏢 New PG Listing Pending Review: ${row.title}`;
        const notifBody = isEdit
          ? `Owner ${verifiedOwnerEmail} (${row.owner_contact?.phone || "No phone"}) updated details for "${row.title}" (Rent: ₹${row.price}/mo). Review & re-approve in Admin -> PG Listings.`
          : `Owner ${verifiedOwnerEmail} (${row.owner_contact?.phone || "No phone"}) submitted "${row.title}" (${row.room_type}, ${row.location}) at ₹${row.price}/mo (${row.attributes.listingPlanLabel} · ${row.listing_fee_label}). Review & publish in Admin -> PG Listings.`;
        const emailSubj = isEdit
          ? `[PgHub Alert] PG Listing Details Edited: ${row.title}`
          : `[PgHub Alert] New PG Listing Submitted: ${row.title}`;

        await notifyAdminEvent(sb, {
          notifKey: isEdit ? `notif_adm_pg_edit_${data.id}_${Date.now()}` : `notif_adm_pg_${data.id}`,
          title: notifTitle,
          bodyText: notifBody,
          emailSubject: emailSubj,
          emailBody: [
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

      const p = body.payment || {};
      const rzpCheck = verifyRazorpaySignature({
        razorpayOrderId: p.razorpayOrderId || body.razorpayOrderId,
        razorpayPaymentId: p.rzpId || p.id || body.razorpayPaymentId,
        razorpaySignature: p.razorpaySignature || body.razorpaySignature
      });
      if (!rzpCheck.ok) {
        return json(rzpCheck.statusCode, { ok: false, error: rzpCheck.error });
      }

      const planMonths = Math.max(1, Number(body.listingDurationMonths || 1));
      const newPlan = String(body.listingPlan || `month_${planMonths}`);
      const newPlanLabel = String(body.listingPlanLabel || `${planMonths} Month(s) (Launch Offer)`);
      const renewFeePaise = Math.max(900, Number(body.listingFeePaise || 900));
      const renewFeeLabel = String(body.listingFee || `₹${Math.round(renewFeePaise / 100)} Renewed`);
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
          paid_date: p.date || new Date().toISOString().split("T")[0]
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

      await notifyAdminEvent(sb, {
        notifKey: `notif_adm_ren_${listingId || Date.now()}_${Date.now()}`,
        title: `🔄 PG Listing Renewed: ${existingTitle}`,
        bodyText: `Owner ${verifiedOwner} renewed "${existingTitle}" (${newPlanLabel}, ${renewFeeLabel}). New expiry: ${nextExpiresAt ? String(nextExpiresAt).split("T")[0] : "Extended"}.`,
        emailSubject: `[PgHub Alert] Listing Renewed: ${existingTitle}`,
        emailBody: [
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
      });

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
          paid_date: p.date || new Date().toISOString().split("T")[0]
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

      await notifyAdminEvent(sb, {
        notifKey: `notif_adm_feat_${listingId || Date.now()}_${Date.now()}`,
        title: `⚡ PG Listing Featured: ${existingTitle}`,
        bodyText: `Owner ${verifiedOwner} activated Feature On for "${existingTitle}" (${featDuration}). Valid until: ${nextFeatureExpiresAt ? String(nextFeatureExpiresAt).split("T")[0] : "Extended"}.`,
        emailSubject: `[PgHub Alert] Listing Featured: ${existingTitle}`,
        emailBody: [
          `Hello PgHub Admin,`,
          ``,
          `A PG Owner has activated Feature On for their listing:`,
          `- Property: ${existingTitle}`,
          `- Owner Email: ${verifiedOwner}`,
          `- Feature Duration: ${featDuration}`,
          `- Valid Until: ${nextFeatureExpiresAt || "Extended"}`,
          `- Razorpay Payment ID: ${p.rzpId || p.id || "N/A"}`
        ].join("\n")
      });

      return json(200, { ok: true, listing: updatedListing, featureExpiresAt: nextFeatureExpiresAt });
    }

    if (action === "admin_moderate_listing") {
      if (!verifyAdminRequest(body, event)) {
        return json(403, { ok: false, error: "Admin authorization required." });
      }
      const { listingId, status, visibleOnPortal, reason, notification } = body;
      const updates = {
        status,
        visible_on_portal: Boolean(visibleOnPortal),
        ...(status === "published" ? { published_at: new Date().toISOString(), moderation_reason: null } : {}),
        ...(reason ? { moderation_reason: reason } : {})
      };
      let res = null;
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(listingId || ""))) {
        res = await sb.from("listings").update(updates).eq("id", listingId).select().maybeSingle();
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
      return json(200, { ok: true, listing: res?.data || null });
    }

    if (action === "admin_delete_listing") {
      if (!verifyAdminRequest(body, event)) {
        return json(403, { ok: false, error: "Admin authorization required." });
      }
      const { listingId } = body;
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(listingId || ""))) {
        await sb.from("bookings").update({ listing_id: null }).eq("listing_id", listingId);
        await sb.from("listing_images").delete().eq("listing_id", listingId);
        const { error } = await sb.from("listings").delete().eq("id", listingId);
        if (error) return json(400, { ok: false, error: error.message });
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

      const bookingRow = {
        booking_ref: String(b.bookingId || `BK-${Date.now()}`),
        ...(listingUuid ? { listing_id: listingUuid } : {}),
        ...(residentUuid ? { resident_id: residentUuid } : {}),
        listing_id_text: String(b.pg?.id || ""),
        listing_title: b.pg?.title || "PG Accommodation",
        room_type: b.pg?.roomType || "Single Room",
        resident_email: verifiedResidentEmail,
        owner_email: cleanEmail(b.pg?.ownerId),
        months: Number(b.months || 1),
        rent_amount: rentAmt,
        platform_fee: platformFee,
        owner_payout_amount: rentAmt,
        total_amount: totalPaid,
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
          tx_id: String(p.id),
          booking_ref: bookingRow.booking_ref,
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
          paid_date: p.date || new Date().toISOString().split("T")[0]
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

      await notifyAdminEvent(sb, {
        notifKey: `notif_adm_bk_${bookingRow.booking_ref}`,
        title: `🎉 New Room Booking: ${bookingRow.listing_title}`,
        bodyText: `Resident ${bookingRow.resident_name || verifiedResidentEmail} (+91 ${bookingRow.resident_phone || "N/A"}) booked "${bookingRow.listing_title}" (${bookingRow.room_type}). Paid: ₹${totalPaid} (Rent ₹${rentAmt} + ₹${platformFee} Fee). Ref: ${bookingRow.booking_ref}. Owner: ${bookingRow.owner_email}.`,
        emailSubject: `[PgHub Alert] New Booking ₹${totalPaid} — ${bookingRow.listing_title}`,
        emailBody: [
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
      });

      const ownerTarget = bookingRow.owner_email;
      if (ownerTarget && ownerTarget.includes("@") && !ownerTarget.endsWith("@pghub.com") && ownerTarget !== getPrimaryAdminEmail()) {
        await sendSmtpEmail({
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
            `Thank you for partnering with PgHub!`
          ].join("\n")
        }).catch(() => {});
      }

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
        paid_date: p.date || new Date().toISOString().split("T")[0]
      };
      const { error } = await sb.from("payments").upsert(payRow, { onConflict: "tx_id" });
      if (error) return json(400, { ok: false, error: error.message });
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
        await sb.from("notifications").update({ is_read: true, read_at: nowIso }).eq("is_read", false);
      } else {
        await sb.from("notifications").update({ is_read: true, read_at: nowIso }).eq("recipient_email", actor.email || email);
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
      await sb.from("notifications").delete().eq("recipient_email", actor.email || email);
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
