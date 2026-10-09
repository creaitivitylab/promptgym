import { createBrowserClient } from "@supabase/ssr";

/** Supabase client for client components (auth only; game data goes through our API routes). */
export function createClient() {
  return createBrowserClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!);
}
