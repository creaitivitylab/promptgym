import type { PlayerResult } from "@/lib/engine/player";
import type { AgentConfig } from "@/lib/engine/types";

/** Columns a player may select from attempts (matches the column grant in the M2 migration). */
export const PLAYER_ATTEMPT_COLUMNS =
  "id, challenge_slug, challenge_version, config, status, player_result, total, capped, cached_from, error, created_at, finished_at";

export interface PlayerAttemptRow {
  id: string;
  challenge_slug: string;
  challenge_version: number;
  config: AgentConfig;
  status: "running" | "done" | "failed";
  player_result: PlayerResult | null;
  total: number | null;
  capped: boolean | null;
  cached_from: string | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
}

export type Plan = "free" | "pro";

/** GET /api/attempts/[id] response. */
export interface AttemptStatus {
  id: string;
  status: PlayerAttemptRow["status"];
  result: PlayerResult | null;
  error: string | null;
  cached: boolean;
}
