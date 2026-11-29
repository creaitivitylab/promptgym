# PromptGym → Arena: read-only audit (M0)

Audited 2026-11-29 on branch `arena-audit` at `6f1e726`. Nothing was modified, migrated, restarted or billed. `.env.local` was not read.
Offline checks run: `pnpm test` → 148 tests, 148 pass, 0 fail (no LLM calls; tests inject `chatFn`).
Every claim cites a file. "unverified" = could not be confirmed from files on this machine.

---

## 1. Stack snapshot

| Area | Value | Source |
|---|---|---|
| Framework | Next.js **14.2.35** App Router, React ^18 | `package.json`; running process `next-server (v14.2.35)` (`ps`) |
| Language | TypeScript ^5, strict | `package.json`, `tsconfig.json` |
| Styling | Tailwind ^3.4.1, unstyled functional UI | `package.json`, `tailwind.config.ts` |
| Package manager | pnpm (`pnpm-lock.yaml`; runtime is `/root/.nvm/.../node v24.14.1/bin/pnpm`) | `pnpm-lock.yaml`, `ps` |
| Validation | zod ^4.6.5 (config schema, tool args, judge JSON schema) | `package.json`, `src/lib/engine/types.ts:19` |
| Tokenizer | js-tiktoken ^1.0.21, o200k for all models | `src/lib/engine/tokens.ts:6` |
| DB | Supabase Postgres. **No ORM**: supabase-js ^2.117.2 query builder + raw SQL migrations | `package.json`, `supabase/migrations/20261009120000_m2_core.sql` |
| Auth | Supabase Auth, **email magic link only** (`signInWithOtp`), `@supabase/ssr` ^0.12.7 cookies; middleware gates every non-`/login`,`/auth/` path | `src/app/login/login-form.tsx:15`, `src/app/auth/confirm/route.ts`, `src/lib/supabase/middleware.ts:4` |
| OAuth providers | none in code; `supabase/config.toml` has no `[auth.external.github]` (local-dev file only). Hosted project settings: unverified | `supabase/config.toml:319-322` |
| LLM | OpenRouter through `openai` SDK ^7.23.0, `baseURL https://openrouter.ai/api/v1`, `timeout 60s`, `maxRetries 0` (own retry loop) | `src/lib/engine/llm.ts:14,28` |
| Models | from env `EXECUTOR_MODEL`, `JUDGE_MODEL` (values not read). Last gate logs: executor `openai/gpt-4.1-mini`, judge `anthropic/claude-sonnet-5.5`, reasoning `low` | `src/lib/engine/llm.ts:33`, `.data/gate-low-2026-09-29T14-30-07-755Z.json` |
| Payments | **none** (no Stripe dependency). Only `profiles.plan in ('free','pro')` and `pro: 50` attempts/day placeholder | `package.json`, migration `:14`, `src/lib/limits.ts:5` |
| Email | no email library; only Supabase Auth's magic-link mail. SMTP provider of the hosted project: unverified | `package.json`, `login-form.tsx` |
| Deployment | PM2 v6.0.14 daemon; process name `promptgym` (per CLAUDE.md + nginx comment; PM2 itself not queried, by rule). `next start -p 3010` listening on `*:3010` | `ps`, `ss -ltnp`, `package.json` `start` |
| Ports | prod 3010, dev 3012 | `package.json` scripts |
| Nginx | `/etc/nginx/sites-available/promptgym.io` (only enabled site), www→apex, TLS by Certbot, `proxy_pass 127.0.0.1:3010`, `client_max_body_size 64k`, `proxy_read_timeout 60s` | that file |
| Repo remote | `git@github.com:creaitivitylab/promptgym.git` | `git remote -v` |

## 2. Repo map

| Path | What lives there |
|---|---|
| `src/lib/engine/` | Scoring engine, server-only: `types.ts` (schemas, constants), `executor.ts` (agent loop), `tools.ts` (simulated tools), `checks.ts`, `judge.ts`, `efficiency.ts`, `score.ts` (orchestration), `llm.ts` (OpenRouter, retries, cost meter), `cache.ts` (cache key), `player.ts` (player projection), `public.ts` (client-safe challenge), `validate.ts` (challenge lint), `calibration.ts`, `tokens.ts` |
| `src/lib/engine/__tests__/` | node:test unit tests with injected fake LLM |
| `src/lib/` | `attempts.ts` (start attempt: validate, cache, quota, spawn), `runner.ts` (in-process background run + semaphore), `limits.ts` (daily quota), `db.ts` (row types, player column list) |
| `src/lib/supabase/` | `admin.ts` (service role), `server.ts` (RLS client), `browser.ts`, `middleware.ts`, `env.ts` |
| `src/app/` | Pages: `/challenges`, `/challenges/[slug]` (+ `config-editor.tsx`), `/attempts/[id]` (+ polling `attempt-view.tsx`), `/login`; routes `api/attempts`, `api/attempts/[id]`, `api/tokens`, `auth/confirm`, `auth/signout` |
| `challenges/` | Challenge definitions as TS files (`calm-down-the-customer.ts`, `travel-policy-assistant.ts`, `refund-triage.ts`), registry `index.ts`, `configs/*.decent.json|lazy.json` (gate fixtures), `sources/northwind-travel-policy.ts`, `__tests__/` |
| `scripts/` | CLI: `score.ts`, `gate.ts`, `attempt-smoke.ts` (real DB + OpenRouter), `rls-check.ts`, `lib/cli.ts` |
| `supabase/` | `migrations/20261009120000_m2_core.sql` (single migration), `config.toml` (local CLI config) |
| `.data/` (gitignored) | `attempts.jsonl` (233 CLI attempt cost lines), 13 `gate-*.json` result files |

## 3. Current state vs. CLAUDE.md milestones

| Milestone | Status | Evidence |
|---|---|---|
| M0 Setup | done | commit `e7bc637` |
| M1 Engine + CLI | **done**; all 3 challenges passed their last gate (9 Sep 29 runs) | `scripts/gate.ts`, `.data/gate-low-2026-09-29T13-46…`, `…13-47…`, `…14-30…` |
| M2 Playable MVP | **mostly done, functional**: auth, challenge list, editor, attempt API, background runner, polling result page, cache, quota. Missing: no profile/display-name UI, no attempt history page beyond last 10 per challenge | `src/app/**`, `src/lib/attempts.ts`, `src/app/challenges/[slug]/page.tsx:28` |
| M3 Game layer (XP, streak, leaderboard, public profile) | not started | no tables/routes (migration has 3 tables only) |
| M4-M6 | not started | `challenges/index.ts:9` (3 challenges), no Stripe |

Dead / stale code:
- `README.md`: create-next-app boilerplate, says `npm run dev` and port 3000 (contradicts CLAUDE.md).
- `profiles.display_name`: column + grant exist, only used by `scripts/rls-check.ts:92`; no UI.
- `profiles.plan = 'pro'` and `DAILY_ATTEMPTS.pro = 50`: placeholders (`src/lib/limits.ts:6`).
- `ScoreOptions.judgeRuns > 1`, `judgeSpread`: CLI/gate only, never used by the web runner (`src/lib/runner.ts:47`).
- `Challenge.layer` ("prompt/context/delegation"): training-curriculum concept, shown in list (`src/app/challenges/page.tsx:8`); irrelevant to Arena.
- No real dead modules: every engine file is imported by app or scripts (grep).

## 4. Data model

All in `supabase/migrations/20261009120000_m2_core.sql`. Challenges are **not** in the DB; they are TS files (`challenges/*.ts`).

| Table / model | One line | Arena concept |
|---|---|---|
| `auth.users` | Supabase users, created by magic link | **user** |
| `public.profiles` (`:11`) | id=auth uid, `display_name`, `plan` free/pro, trigger-created; RLS select/update own | **user/profile** (private only; no public read, no handle/avatar) |
| `public.attempts` (`:60`) | one run: slug+version, models, `config` jsonb, `cache_key`, status running/done/failed, O/Q/E/total, `capped`, `player_result` (public-safe), `engine_result` (private: transcripts, cost), `cost_usd`, `cached_from` | **attempt + score** (score is inline columns; no scoring_version column) |
| `public.usage_daily` (`:109`) | per user per UTC day: attempts, cache_hits, cost_usd, cost_unknown_calls | quota / cost ledger (no Arena equivalent; needed for BYOK/Pro) |
| fn `reserve_attempt`, `release_attempt`, `record_cost` (`:134-181`) | atomic quota take/give-back, cost logging; service role only | quota |
| `Challenge` TS type (`src/lib/engine/types.ts:149`) | brief, visibleExamples, testPool, tools, fixtures, checks, rubric, reference, safetyRules, version | **challenge** (no start/end dates, season, status) |
| leaderboard | — | **missing** |

## 5. Agent execution today

- **Entry**: `POST /api/attempts` (`src/app/api/attempts/route.ts`) → `startAttempt` (`src/lib/attempts.ts:35`): normalize + validate config, instructions ≤ 4000 tokens (`:13`), cache lookup, double-submit guard, `reserve_attempt`, insert `running` row, `void startRun(...)` fire-and-forget (`:115`).
- **Where**: inside the single Next.js Node process. `runner.ts` keeps an in-process semaphore of `MAX_CONCURRENT_RUNS = 4` (`src/lib/runner.ts:10`). No queue, no worker, no persistence: a restart loses running jobs; `sweepIfStale` fails+refunds rows older than 5 min **only when the row is polled** (`src/lib/attempts.ts:120`, `src/app/api/attempts/[id]/route.ts:17`).
- **Agent loop** (`src/lib/engine/executor.ts:55`): system prompt = instructions + `## Context` (`:46`), user message = test input; up to `min(config.loop.maxSteps, 8)` model calls; each call `temperature 0`, `seed = FNV-1a(slug/testId)` (`:37`), `max_tokens 1024`/step (`:7`). Stops on a text answer, step limit, or per-test token cap (challenge `maxTestTokens`, env `MAX_TEST_TOKENS`, default 40 000, `:6,62`).
- **Tests**: all tests in `testPool` run **in parallel** (5 per challenge today, `challenges/*.ts`), via `Promise.allSettled` (`src/lib/engine/score.ts:105`). So up to 4×5 = 20 concurrent OpenRouter calls.
- **Providers/models**: OpenRouter only; one executor model for everyone from env (`src/lib/attempts.ts:52`). The player **cannot choose a model** (`agentConfigSchema` has no model field, `types.ts:19`).
- **Tools / sandboxing**: there is no code execution. Tools are pure TS handlers over per-challenge fixture data, zod-validated args, OpenAI function-calling format (`src/lib/engine/tools.ts:45`). Unknown tool / bad JSON / invalid args / `ToolError` become a failed trace record the model sees; nothing real is ever sent. Isolation is therefore by construction, not a sandbox.
- **Timeouts**: 60 s per HTTP call (`llm.ts:28`), 2 retries at 500/1500 ms on resets/5xx/interrupted body (`llm.ts:16,167`); no wall-clock limit per attempt besides the 5-min sweep. Cost ceiling `MAX_ATTEMPT_COST_USD` default 0.25 aborts the attempt (`llm.ts:15,71`).
- **Result**: `runner.ts:53` writes `player_result`, scores, `engine_result`, cost; failure → `failed`, `release_attempt`, cost still recorded (`runner.ts:75`). Client polls `GET /api/attempts/[id]` (`attempt-view.tsx:14`).

## 6. Scoring

Total = Outcome 0-60 + Quality 0-25 + Efficiency 0-15; any safety violation caps at 40 (`src/lib/engine/types.ts:9-13`, `score.ts:179`).

**Outcome (deterministic)** — `src/lib/engine/checks.ts`. Check types: `maxSentences`, `maxWords`, `matchesRegex` (default flag `i`), `numberEquals` (tol 0.005), `sentenceMatches`, `toolCalled`, `toolArgEquals`, `toolNotCalled`, `asksQuestion` (`types.ts:65`). Per test: weighted pass fraction over challenge + test checks (`checks.ts:86`); a token-capped test scores 0 (`score.ts:124`); Outcome = mean × 60 (`score.ts:131`). Outcome checks read succeeded tool calls, safety rules read attempted calls (`checks.ts:14,99`). `validateChallenge` enforces ≤ 25 % weight per check and digit-free player hints (`validate.ts:4`).

**Quality (LLM judge)** — `src/lib/engine/judge.ts`.
- Single judge model (env `JUDGE_MODEL`), one call per judged test, **no panel, no median**.
- Prompt: system = scenario + grading rules + rubric (`judge.ts:91`); user = `<agent_input>`, `<agent_final_answer>`, `<agent_actions>` (action-tool calls, args truncated to 1500 chars) (`:109`). Never sees the player's instructions.
- Rubric per challenge: 3 criteria weighted 10/8/7 = 25 (e.g. `challenges/calm-down-the-customer.ts:118`). Scores 0-4 → points = score/4 × weight (`judge.ts:74`).
- Output: strict `json_schema`, `{reason, score: 0..4}` per criterion, reason first (`judge.ts:61,85`); `JSON.parse` + zod; invalid → one retry, then throws (`:52,80`).
- Skipped when Outcome < 30 (`score.ts:132`). Quality = mean over tests; non-judged tests contribute 0.

**Efficiency** — `src/lib/engine/efficiency.ts:17`: 15 × (2/3·min(1, refTokens/avgTokens) + 1/3·min(1, refSteps/avgSteps)) × Outcome/60. Reference numbers are hardcoded per challenge after `pnpm score --calibrate` (e.g. `calm-down-the-customer.ts:161`).

**Sources of non-determinism**
1. Executor sampling: temp 0 + seed are best-effort on OpenRouter; CLAUDE.md records 3-5 distinct outputs per 5 runs. Seed is per test, identical for every player (`executor.ts:37`).
2. Provider routing: OpenRouter may serve a model from different upstream providers; no `provider` pinning in the request body (`llm.ts:237`). The served model id is captured (`llm.ts:283`) but not stored or compared.
3. Model versions: env model ids are aliases (e.g. `openai/gpt-4.1-mini`); silent upstream updates change scores. Not pinned to dated snapshots (unverified whether pinnable for all providers).
4. Judge: temp 0 but **no seed** (`judge.ts:53-67`), reasoning effort `low` cannot be disabled (`judge.ts:10`); reasoning tokens vary.
5. Output parsing: judge invalid JSON triggers a retry (a second, different sample, `judge.ts:52`); executor tool-arg JSON errors become failed calls (`tools.ts:54`), regex/sentence splitting heuristics (`checks.ts:126`) can flip on punctuation.
6. Judge threshold: Outcome crossing 30 toggles 0 vs ~15-25 Quality points — a single check flip can move Total ~20 (`score.ts:132`).
7. Token cap: a run near `maxTestTokens` flips a test between full and 0 (`executor.ts:103`).
8. Retries after an interrupted body re-sample (`llm.ts:248`).

Measured stability (last passing gate per challenge, 5 runs each, `.data/gate-low-2026-09-29T{13-46-19,13-47-16,14-30-07}*.json`): SD of Total 0.2-1.6; worst range 3.7 (travel lazy); judge per-criterion spread ≤ 0.8 pts. An earlier run (`…T12-31-37…`) failed with refund-triage decent SD 4.31, range 59.3-69.7.

**Identical-config cache** — `src/lib/engine/cache.ts:28`: sha256 of `[SCORING_VERSION=1, slug, version, executorModel, judgeModel, judgeReasoning, normalizedConfig]`. Normalization sorts/dedups tools and fixes key order; **text is kept byte-exact** (`cache.ts:7`). Lookup across all users, oldest `done` non-copy wins; hit inserts a copy row, free (`src/lib/attempts.ts:68-87`). Consequence: whitespace or a comment re-rolls the run — the smoke test itself does exactly this with a nonce comment (`scripts/attempt-smoke.ts:38`). The cache stops free re-rolls, not re-rolls.

**Daily limit** — `src/lib/limits.ts:5-6`: free 3/day (UTC), pro 50. `reserve_attempt` is an atomic upsert with `where attempts < limit` (migration `:134`). Failed runs and stale sweeps call `release_attempt`. Cache hits are free.

## 7. Keep / Refactor / Drop

| Module | Verdict | Reason (Arena concept) |
|---|---|---|
| `engine/checks.ts` | **Keep** | Deterministic checks are Arena's primary score; well tested |
| `engine/validate.ts` | Keep | Weight + hint rules protect leaderboard stability and hidden-test secrecy |
| `engine/tools.ts` | Keep | Simulated tools = safe in-platform execution |
| `engine/executor.ts` | Refactor | Needs per-player model choice, budget input, and storing the served model/provider |
| `engine/judge.ts` | Refactor | Single judge → multi-model panel with median, per-judge storage, seed where supported |
| `engine/score.ts` | Refactor | Weights (60/25/15) and judge-skip cliff must match Arena's primary/secondary/tertiary scheme; add scoring_version to result |
| `engine/efficiency.ts` | Refactor | Arena tertiary = cost/steps; today token-based vs one reference; cost differs per chosen model |
| `engine/llm.ts` | Keep (+ extend) | Cost accounting already BYOK-aware (`llm.ts:113`); add per-user key + provider pinning |
| `engine/cache.ts` | Refactor | Hash is byte-exact; for a ranked leaderboard decide: one scored submission per window, or normalize text |
| `engine/player.ts` | Refactor | Per-test pass/fail hints leak hidden tests over many attempts; Arena needs a reveal-after-deadline view |
| `engine/public.ts` | Keep | Client-safe challenge projection |
| `engine/calibration.ts`, `tokens.ts` | Keep | Token caps still needed |
| `challenges/*.ts` (file-based) | Refactor | Weekly challenges need DB metadata (window, season, status) while hidden tests can stay in code or private storage |
| `challenges/configs/*` | Keep | Gate fixtures for regression |
| `lib/attempts.ts` | Refactor | Add submission window, challenge open/closed, model/budget validation |
| `lib/runner.ts` | Refactor | In-process fire-and-forget won't survive weekly-deadline load; needs a durable queue |
| `lib/limits.ts` + quota SQL | Keep | Quota still needed; plan tiers become Pro/BYOK |
| `lib/supabase/*` | Keep | Auth/RLS clients fine; add OAuth |
| Migration `m2_core.sql` | Keep | Solid RLS pattern; extend, don't rewrite |
| `app/challenges`, `app/attempts`, editor | Refactor | Functional UI reusable; add leaderboard, profile, reveal pages |
| `app/api/tokens` | Keep | Budget counter in editor |
| `scripts/gate.ts`, `score.ts` | Keep | Basis for M1 stability script |
| `scripts/rls-check.ts`, `attempt-smoke.ts` | Keep | Regression guards for new tables |
| `Challenge.layer`, curriculum copy ("Practice delegating…", `layout.tsx:20`) | Drop | Training-product concept |
| `README.md` | Drop/rewrite | Boilerplate, wrong port/package manager |

## 8. Gaps (Arena needs, does not exist)

| Need | State today |
|---|---|
| Deterministic checks + hidden tests | **Exist** (`checks.ts`, `testPool`), but tests are fixed per version and every attempt runs all 5; per-test feedback leaks them. No held-out final test set run only at deadline |
| Weekly challenge lifecycle | No start/end, status, or "closed" logic (`types.ts:149`) |
| Player model choice + budget | Not in `agentConfigSchema` (`types.ts:19`); model fixed by env |
| Multi-model judge panel, median | Single judge (`judge.ts`) |
| Leaderboard | No table, view or page |
| Public profiles | `profiles` is select-own only (migration `:20`); no handle, no public route |
| Seasons | Nothing |
| Solution reveal after deadline | `config` is player-readable only for own rows; no reveal policy/page |
| Share cards (OG images) | Nothing (`next/og` unused) |
| BYOK | Cost parsing handles `is_byok` (`llm.ts:113`), but no key storage, encryption or per-user client |
| GitHub OAuth | Not configured in code; magic link only (`login-form.tsx`) |
| Scoring version on rows | Only inside `cache_key` hash; can't separate leaderboard rows by scoring version |
| Durable job queue | In-process only (`runner.ts`) |
| Abuse controls beyond quota | No rate limit per IP, no multi-account detection (cache spans accounts, quota doesn't) |
| Payments, email notifications, sponsored challenges, talent scouting | Nothing |

## 9. M1 proposal — scoring-stability script (design only, not executed)

**Goal**: quantify how much the same solution's score moves, per judge and aggregated, before Arena publishes rankings.

**CLI**: `pnpm stability <slug> <config|@reference|@decent> [--n 10] [--judges a,b,c] [--mode full|judge-only] [--executor <model>]` in `scripts/stability.ts`, reusing `loadConfig`, `logAttempt` (`scripts/lib/cli.ts`) and `scoreAttempt` (`src/lib/engine/score.ts`).

**Modes** (separates the two variance sources):
- `full`: N independent attempts (executor + every panel judge on each transcript). Measures end-to-end variance a player sees.
- `judge-only`: run the executor once, freeze the 5 transcripts, judge them N times per judge. Isolates judge noise.

**Engine change needed first (M1 code, not this script)**: `judgeTest` takes a model per call (already does via `opts.model`); add `judgePanel(models[])` returning per-judge `JudgeResult[]` and median Quality. Bypass the attempt cache (CLI never uses it, `scripts/score.ts`) and force-judge even when Outcome < 30 (flag) so lazy configs still produce judge data.

**Report** (markdown to stdout + JSON to `.data/stability-<slug>-<ts>.json`):
- Per judge: per-criterion mean/SD/min/max of raw 0-4 score and points; Quality mean/SD/min/max; invalid-JSON retry count.
- Aggregated (median of judges): Quality and Total mean, sample SD (n−1), min, max, range; Outcome mean/SD and number of distinct executor outputs (hash of finalText + tool calls per test).
- Inter-judge agreement: mean absolute pairwise difference per criterion.
- Served model ids/providers seen (from `ChatResult.model`), to catch routing drift.
- Pass/fail vs thresholds (proposal): aggregated Total SD ≤ 2, range ≤ 6, per-judge criterion SD ≤ 0.5.

**Cost estimate for one run** (N=10, one challenge, one config), from CLAUDE.md measurements (judged attempt 0.021-0.032 USD, judge = 75-90 %, ⇒ executor ≈ 0.003-0.005, Sonnet judge ≈ 0.018-0.027 per 5-test pass):
- Current single judge, `full`: 10 × ~0.03 = **~0.30 USD**.
- 3-judge panel (Sonnet 5.5 + two cheaper models at an assumed ~0.003-0.005 each per 5-test pass — unverified prices), `full`: 10 × (0.005 + 0.027 + 0.010) ≈ **~0.40-0.45 USD**.
- `judge-only` with panel: 0.005 + 10 × 0.037 ≈ **~0.38 USD**.
- All 3 challenges × 2 configs (reference, decent), `full`, panel: ≈ **2.5 USD**.
Set `MAX_ATTEMPT_COST_USD` × judge count for the meter (as `gate.ts:88` does).

## 10. Risks and tech debt (ranked)

1. **Leaderboard integrity: re-roll by trivial edit.** Cache is byte-exact (`cache.ts:7`); adding a space buys a new sample of a non-deterministic score. With SD ~1-4 points, best-of-N will dominate rankings. Needs a submission policy (e.g. one ranked submission, or ranked score = median of K reruns).
2. **Hidden-test leakage.** Players see per-test, per-check pass/fail hints (`player.ts:40`) over fixed 5 tests; safety descriptions include specifics like "item over 50 USD" (`challenges/refund-triage.ts:202`, shown via `player.ts:32`). Weekly competition can overfit to them.
3. **Execution durability and scale.** Fire-and-forget in one Node process, semaphore 4 (`runner.ts:10`); restart drops runs; queued jobs older than 5 min get swept (and refunded) on poll but then still execute and spend money (`runner.ts:37`, `attempts.ts:120`). Deadline spikes will queue badly.
4. **Model drift.** Unpinned model aliases and OpenRouter provider routing (`llm.ts:237`) can shift every score silently mid-season; served model not stored.
5. **Judge-skip cliff at Outcome 30** (`score.ts:132`) and token-cap 0 (`executor.ts:103`): discontinuities that amplify small executor flips.
6. **No scoring_version column.** Bumping `SCORING_VERSION` (`cache.ts:5`) leaves old totals in `attempts` indistinguishable on a leaderboard.
7. **Cross-account abuse.** Quota is per account (`limits.ts`), sign-up is free magic link; multi-accounting multiplies attempts.
8. **Cache race.** No unique constraint on `cache_key`; two users submitting the same new config simultaneously both pay and run (`attempts.ts:69`, migration `:89` is a non-unique index).
9. **Single judge = single point of bias.** Same model family as some executors; no panel (`judge.ts`).
10. **Docs debt.** `README.md` wrong; challenge authoring is code-only (no admin), fine for weekly cadence only if Jan writes challenges.

## 11. Open questions for Jan

1. Ranked submission policy: one locked submission per challenge, best-of with a cap, or median of K platform reruns? (drives cache, cost, and risk #1)
2. Do players choose the executor model? From a fixed whitelist? If yes, does efficiency become USD cost, and is cost normalized across models?
3. Which models form the judge panel, and is the judge allowed to be the same family as the player's executor?
4. Does the 60/25/15 split survive, or a new primary/secondary/tertiary weighting (e.g. lexicographic tiebreak)?
5. Hidden tests: keep in-repo TS files, or move to private DB/storage so challenge authors (later: sponsors) don't need repo access?
6. What feedback do players get before the deadline: total only, per-test pass/fail, or nothing? Separate public "visible tests" vs held-out final tests?
7. Is the Prompt/Context/Delegation training content (3 challenges) kept as a practice mode or dropped?
8. Auth: add GitHub OAuth alongside magic link, or replace it? Handle/username required for public profiles?
9. Job execution: stay on one PM2 process (CLAUDE.md rule) with a DB-backed queue, or move runs to a separate worker process?
10. BYOK scope: OpenRouter keys only, or direct provider keys? Do BYOK submissions rank on the same leaderboard?
11. Season length and whether scores reset or accumulate (season points vs per-challenge rank).
12. Where do existing M2 users/attempts go: migrate, archive, or wipe at launch?
