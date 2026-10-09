import { NextResponse, type NextRequest } from "next/server";
import { AttemptError, startAttempt } from "@/lib/attempts";
import { createClient } from "@/lib/supabase/server";

/** Create an attempt. Returns { id } at once; the run continues in the background and the client polls. */
export async function POST(request: NextRequest) {
  const {
    data: { user },
  } = await createClient().auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const body = (await request.json().catch(() => null)) as { slug?: unknown; config?: unknown } | null;
  try {
    const started = await startAttempt(user.id, body?.slug, body?.config);
    return NextResponse.json(started, { status: 201 });
  } catch (err) {
    if (err instanceof AttemptError) return NextResponse.json({ error: err.message }, { status: err.status });
    console.error(JSON.stringify({ event: "attempt_start_error", error: String(err) }));
    return NextResponse.json({ error: "Something went wrong. Please try again." }, { status: 500 });
  }
}
