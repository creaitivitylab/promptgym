import { NextResponse, type NextRequest } from "next/server";
import { countTokens } from "@/lib/engine/tokens";
import { createClient } from "@/lib/supabase/server";

const MAX_CHARS = 50_000;

/** Context token counter for the config editor: the same o200k count the engine uses for the budget. */
export async function POST(request: NextRequest) {
  const {
    data: { user },
  } = await createClient().auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const body = (await request.json().catch(() => null)) as { text?: unknown } | null;
  if (typeof body?.text !== "string") return NextResponse.json({ error: "Expected { text }" }, { status: 400 });
  if (body.text.length > MAX_CHARS) return NextResponse.json({ error: "Text too long" }, { status: 413 });
  return NextResponse.json({ tokens: countTokens(body.text) });
}
