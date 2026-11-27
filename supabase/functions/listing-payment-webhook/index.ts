import { createClient } from "npm:@supabase/supabase-js@2.117.2";
import { serviceRoleKey } from "../_shared/auth.ts";
import { jsonResponse, preflight, requiredSecret } from "../_shared/http.ts";
import { verifyHmacSha256 } from "../_shared/razorpay.ts";

Deno.serve(async (request: Request) => {
  const options = preflight(request);
  if (options) return options;
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  try {
    const rawBody = await request.text();
    const signature = request.headers.get("x-razorpay-signature") || "";
    const webhookSecret = requiredSecret("RAZORPAY_WEBHOOK_SECRET");
    if (!await verifyHmacSha256(webhookSecret, rawBody, signature)) {
      return jsonResponse({ error: "Razorpay webhook signature is invalid." }, 401);
    }
    const event = JSON.parse(rawBody);
    const eventId = request.headers.get("x-razorpay-event-id");
    const payment = event?.payload?.payment?.entity;
    if (!eventId || typeof eventId !== "string" || !payment?.order_id || !payment?.id) {
      return jsonResponse({ error: "Razorpay webhook event is incomplete." }, 400);
    }
    const admin = createClient(
      requiredSecret("SUPABASE_URL"),
      serviceRoleKey(),
      { auth: { persistSession: false, autoRefreshToken: false } },
    );
    const { data: record, error: lookupError } = await admin
      .from("listing_payments")
      .select("listing_id,provider_payment_id,amount_paise,currency,status")
      .eq("provider_order_id", payment.order_id)
      .maybeSingle();
    if (lookupError) throw lookupError;
    if (!record) return jsonResponse({ ok: true, ignored: true });

    if (event.event === "payment.captured") {
      if (
        Number(payment.amount) !== record.amount_paise
        || payment.currency !== record.currency
        || record.amount_paise !== 49900
      ) {
        return jsonResponse({ error: "Captured payment amount or currency does not match the listing order." }, 400);
      }
      const { error: confirmError } = await admin.rpc("complete_listing_payment", {
        p_order_id: payment.order_id,
        p_payment_id: payment.id,
        p_event_id: eventId,
      });
      if (confirmError) throw confirmError;
    } else if (event.event === "payment.failed" && record.status === "created") {
      const { error: failError } = await admin
        .from("listing_payments")
        .update({ status: "failed" })
        .eq("provider_order_id", payment.order_id)
        .eq("status", "created");
      if (failError) throw failError;
    }
    return jsonResponse({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "The payment webhook could not be processed.";
    console.error("listing-payment-webhook failed:", message);
    return jsonResponse({ error: message }, 500);
  }
});
