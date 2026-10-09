import "server-only";
import { createClient } from "@supabase/supabase-js";
import { supabaseUrl } from "./env";

let admin: ReturnType<typeof createClient> | null = null;

/** Service-role client: bypasses RLS. Server only, for writes to attempts/usage_daily and the quota functions. */
export function adminClient() {
  if (!admin) {
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not set");
    admin = createClient(supabaseUrl(), key, { auth: { persistSession: false, autoRefreshToken: false } });
  }
  return admin;
}
