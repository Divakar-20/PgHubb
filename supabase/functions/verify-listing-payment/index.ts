import { createClient } from "npm:@supabase/supabase-js@2.117.2";
import { requireUser, serviceRoleKey } from "../_shared/auth.ts";
import { jsonResponse, preflight, readJson, requiredSecret } from "../_shared/http.ts";
import { razorpayRequest, verifyHmacSha256 } from "../_shared/razorpay.ts";

Deno.serve(async (request: Request) => {
  const options = preflight(request);
  if (options) return options;
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  try {
    const user = await requireUser(request);
    const body = await readJson(request);
    const { listingId, orderId, paymentId, signature } = body;
    if (![listingId, orderId, paymentId, signature].every((value) => typeof value === "string" && value.length <= 256)) {
      return jsonResponse({ error: "Payment verification details are incomplete." }, 400);
    }
    const razorpaySecret = requiredSecret("RAZORPAY_KEY_SECRET");
    if (!await verifyHmacSha256(razorpaySecret, `${orderId}|${paymentId}`, signature)) {
      return jsonResponse({ error: "Razorpay payment signature is invalid." }, 400);
    }
    const admin = createClient(
      requiredSecret("SUPABASE_URL"),
      serviceRoleKey(),
      { auth: { persistSession: false, autoRefreshToken: false } },
    );
    const { data: payment, error: paymentError } = await admin
      .from("listing_payments")
      .select("id,listing_id,owner_id,provider_order_id,provider_payment_id,amount_paise,currency,status")
      .eq("provider_order_id", orderId)
      .eq("listing_id", listingId)
      .eq("owner_id", user.id)
      .maybeSingle();
    if (paymentError) throw paymentError;
    if (
      !payment
      || !["created", "paid"].includes(payment.status)
      || payment.amount_paise !== 49900
      || payment.currency !== "INR"
      || (payment.status === "paid" && payment.provider_payment_id !== paymentId)
    ) {
      return jsonResponse({ error: "No matching pending ₹499 listing payment was found." }, 404);
    }
    const { data: listing, error: listingError } = await admin
      .from("listings")
      .select("id,status,listing_fee_paise")
      .eq("id", listingId)
      .eq("owner_id", user.id)
      .maybeSingle();
    if (listingError) throw listingError;
    if (!listing || listing.status !== "pending_payment" || listing.listing_fee_paise !== 49900) {
      return jsonResponse({ error: "This listing is no longer awaiting payment." }, 409);
    }
    const providerPayment = await razorpayRequest(`/payments/${encodeURIComponent(paymentId)}`);
    if (
      providerPayment.order_id !== orderId
      || Number(providerPayment.amount) !== 49900
      || providerPayment.currency !== "INR"
      || providerPayment.status !== "captured"
    ) {
      return jsonResponse({ error: "Razorpay has not confirmed a captured ₹499 payment for this order." }, 409);
    }
    const { data: confirmedListingId, error: confirmError } = await admin.rpc("complete_listing_payment", {
      p_order_id: orderId,
      p_payment_id: paymentId,
      p_event_id: null,
    });
    if (confirmError) throw confirmError;
    return jsonResponse({ ok: true, listingId: confirmedListingId, status: "pending_review" });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Payment could not be verified.";
    console.error("verify-listing-payment failed:", message);
    const status = message.includes("required") || message.includes("not configured") ? 503
      : message.includes("access token") ? 401 : 500;
    return jsonResponse({ error: message }, status);
  }
});
