import { createClient } from "@supabase/supabase-js";

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabasePublishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

export const supabaseConfigured = Boolean(
  supabaseUrl && supabasePublishableKey && !supabasePublishableKey.includes("replace_me"),
);

export const supabase = supabaseConfigured
  ? createClient(supabaseUrl, supabasePublishableKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    })
  : null;

export function getErrorMessage(error) {
  if (error?.code === "PGRST205" || error?.code === "42P01") {
    return "PgHub's database tables are not installed yet. Follow the Supabase setup instructions in DEPLOYMENT.md.";
  }
  if (error?.code === "42501" || error?.code === "PGRST301") {
    return "Supabase denied this action. Check the account role and database policies.";
  }
  return error?.message || "The request could not be completed. Please try again.";
}
