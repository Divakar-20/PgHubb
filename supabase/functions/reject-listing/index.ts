import { createClient } from "npm:@supabase/supabase-js@2.117.2";
import { requireAdmin, serviceRoleKey } from "../_shared/auth.ts";
import { jsonResponse, preflight, readJson, requiredSecret } from "../_shared/http.ts";
import { razorpayRequest } from "../_shared/razorpay.ts";

Deno.serve(async (request: Request) => {
  const options = preflight(request);
  if (options) return options;
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  try {
    await requireAdmin(request);
    const body = await readJson(request);
    if (typeof body.listingId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.listingId)) {
      return jsonResponse({ error: "A valid listingId is required." }, 400);
    }
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!reason || reason.length > 2000) {
      return jsonResponse({ error: "A rejection reason of 1–2000 characters is required." }, 400);
    }
    const admin = createClient(
      requiredSecret("SUPABASE_URL"),
      serviceRoleKey(),
      { auth: { persistSession: false, autoRefreshToken: false } },
    );
    const { data: listing, error: listingError } = await admin
      .from("listings")
      .select("id,status,paid_at,listing_fee_paise")
      .eq("id", body.listingId)
      .maybeSingle();
    if (listingError) throw listingError;
    if (!listing || listing.status !== "pending_review" || !listing.paid_at || listing.listing_fee_paise !== 49900) {
      return jsonResponse({ error: "Only a paid listing awaiting review can be rejected." }, 409);
    }
    const { data: paymentId, error: claimError } = await admin.rpc("begin_listing_refund", {
      p_listing_id: listing.id,
    });
    if (claimError) throw claimError;
    if (!paymentId) throw new Error("The captured Razorpay payment identifier is missing.");

    const refund = await razorpayRequest(`/payments/${encodeURIComponent(paymentId)}/refund`, {
      method: "POST",
      headers: { "X-Refund-Idempotency": listing.id },
      body: JSON.stringify({
        amount: 49900,
        receipt: `pghub_${listing.id.replaceAll("-", "").slice(0, 28)}`,
        notes: { listing_id: listing.id },
      }),
    });
    const { data: refundId, error: completeError } = await admin.rpc("complete_listing_refund", {
      p_listing_id: listing.id,
      p_refund_id: refund.id,
      p_reason: reason,
    });
    if (completeError) throw completeError;
    return jsonResponse({ ok: true, listingId: listing.id, refundId, refundStatus: refund.status });
  } catch (error) {
    const message = error instanceof Error ? error.message : "The listing could not be rejected and refunded.";
    console.error("reject-listing failed:", message);
    const status = message.includes("required") || message.includes("not configured") ? 503
      : message.includes("access token") ? 401 : 500;
    return jsonResponse({ error: message }, status);
  }
});
