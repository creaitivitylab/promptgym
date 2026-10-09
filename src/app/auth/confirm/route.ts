import type { EmailOtpType } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";

/** Magic link target ({{ .SiteURL }}/auth/confirm?token_hash=...&type=email). Works on any device. */
export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl;
  const tokenHash = searchParams.get("token_hash");
  const type = searchParams.get("type") as EmailOtpType | null;
  const next = searchParams.get("next");

  const redirectTo = request.nextUrl.clone();
  redirectTo.search = "";
  if (tokenHash && type) {
    const { error } = await createClient().auth.verifyOtp({ type, token_hash: tokenHash });
    if (!error) {
      // Only same-site paths, never an open redirect.
      redirectTo.pathname = next && next.startsWith("/") && !next.startsWith("//") ? next : "/challenges";
      return NextResponse.redirect(redirectTo);
    }
  }
  redirectTo.pathname = "/login";
  redirectTo.searchParams.set("error", "link");
  return NextResponse.redirect(redirectTo);
}
