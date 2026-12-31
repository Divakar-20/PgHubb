import { createClient } from "@supabase/supabase-js";
export { createClient as createSupabaseClient };

const supabaseUrl = String(import.meta.env.VITE_SUPABASE_URL || "").trim();
const supabasePublishableKey = String(import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || "").trim();
const hasValidHttpUrl = /^https?:\/\/[^*\s]+$/i.test(supabaseUrl);

export const supabaseConfigured = Boolean(
  hasValidHttpUrl &&
    supabasePublishableKey &&
    !supabasePublishableKey.includes("replace_me") &&
    !supabasePublishableKey.startsWith("****"),
);

let clientInstance = null;
if (supabaseConfigured) {
  try {
    clientInstance = createClient(supabaseUrl, supabasePublishableKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
  } catch (err) {
    console.warn("Supabase client initialization skipped:", err?.message || err);
  }
}
export const supabase = clientInstance;

export function getErrorMessage(error) {
  if (error?.code === "PGRST205" || error?.code === "42P01") {
    return "PgHub's database tables are not installed yet. Follow the Supabase setup instructions in DEPLOYMENT.md.";
  }
  if (error?.code === "42501" || error?.code === "PGRST301") {
    return "Supabase denied this action. Check the account role and database policies.";
  }
  return error?.message || "The request could not be completed. Please try again.";
}
