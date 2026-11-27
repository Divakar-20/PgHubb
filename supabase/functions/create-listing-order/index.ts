import { createClient } from "npm:@supabase/supabase-js@2.117.2";
import { requireUser, serviceRoleKey } from "../_shared/auth.ts";
import { jsonResponse, preflight, readJson, requiredSecret } from "../_shared/http.ts";
import { razorpayRequest, razorpayCredentials } from "../_shared/razorpay.ts";

Deno.serve(async (request: Request) => {
  const options = preflight(request);
  if (options) return options;
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  try {
    const user = await requireUser(request);
    const body = await readJson(request);
    if (typeof body.listingId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.listingId)) {
      return jsonResponse({ error: "A valid listingId is required." }, 400);
    }
    const admin = createClient(
      requiredSecret("SUPABASE_URL"),
      serviceRoleKey(),
      { auth: { persistSession: false, autoRefreshToken: false } },
    );
    const { data: listing, error: listingError } = await admin
      .from("listings")
      .select("id,owner_id,status,listing_fee_paise")
      .eq("id", body.listingId)
      .eq("owner_id", user.id)
      .eq("status", "pending_payment")
      .maybeSingle();
    if (listingError) throw listingError;
    if (!listing) return jsonResponse({ error: "This listing is not awaiting payment for your account." }, 404);
    if (listing.listing_fee_paise !== 49900) {
      return jsonResponse({ error: "The listing fee does not match the configured ₹499 fee." }, 409);
    }

    const receipt = `pghub_${listing.id.replaceAll("-", "").slice(0, 28)}`;
    const order = await razorpayRequest("/orders", {
      method: "POST",
      body: JSON.stringify({
        amount: listing.listing_fee_paise,
        currency: "INR",
        receipt,
        notes: { listing_id: listing.id, owner_id: user.id },
      }),
    });
    const { error: recordError } = await admin.rpc("record_listing_payment_order", {
      p_listing_id: listing.id,
      p_owner_id: user.id,
      p_order_id: order.id,
    });
    if (recordError) throw recordError;
    return jsonResponse({ order, keyId: razorpayCredentials().keyId });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not create the listing payment order.";
    console.error("create-listing-order failed:", message);
    const status = message.includes("required") || message.includes("not configured") ? 503
      : message.includes("access token") ? 401 : 500;
    return jsonResponse({ error: message }, status);
  }
});
