import { createClient, type User } from "npm:@supabase/supabase-js@2.117.2";
import { requiredSecret } from "./http.ts";

function getSupabaseClient() {
  return createClient(
    requiredSecret("SUPABASE_URL"),
    Deno.env.get("SUPABASE_PUBLISHABLE_KEY")
      || Deno.env.get("SUPABASE_ANON_KEY")
      || requiredSecret("SUPABASE_ANON_KEY"),
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
}

export async function requireUser(request: Request): Promise<User> {
  const token = request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) throw new Error("A Supabase access token is required.");
  const { data, error } = await getSupabaseClient().auth.getUser(token);
  if (error || !data.user) throw new Error("A valid Supabase access token is required.");
  return data.user;
}

export async function requireAdmin(request: Request): Promise<User> {
  const user = await requireUser(request);
  if (user.app_metadata?.role !== "admin") {
    throw new Error("Administrator access is required.");
  }
  return user;
}

export function serviceRoleKey() {
  return Deno.env.get("SUPABASE_SECRET_KEY") || requiredSecret("SUPABASE_SERVICE_ROLE_KEY");
}
