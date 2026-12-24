import { NextRequest, NextResponse } from "next/server";
import { runExternalDrainBatch } from "@/lib/description-chain";
import { runExternalMatchDrainBatch } from "@/lib/match-chain";
import { runExternalSyncResumeBatch } from "@/lib/sync-chain";
import { runExternalDetailPolylineDrainBatch } from "@/lib/detail-polyline";
import { randomUUID } from "node:crypto";
import { pool } from "@/lib/db";
import { ADMIN_USER_ID } from "@/lib/admin";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Entry point for an EXTERNAL scheduler (cron-job.org or similar), not for
// anything inside this app — see description-chain.ts's runExternalDrainBatch
// for the full root-cause writeup (2026-08-27). The self-dispatching drain
// chain (continue-description-drain) hits Vercel's own loop-detection
// protection (HTTP 508) after 4-5 hops, deterministically, because each hop
// calls itself via HTTP to trigger the next one. An external scheduler
// hitting this route on a fixed interval sends independent requests with no
// shared invocation lineage, so that protection never engages — each call
// just does one bounded batch (looping across as many users as fit in ~50s)
// and returns, synchronously, with a summary in the response body so the
// scheduler's own run history shows real progress instead of an opaque 200.
//
// GET (not POST) specifically because external cron services vary in how
// easily they support a JSON POST body — this endpoint needs none, so GET
// keeps setup to "URL + one header" for whatever service ends up calling it.
//
// Trail matching added to this same call, 2026-09-07: the reactive match
// chain only fires off a sync or dashboard visit, and the daily cron drain
// is a single small hop once a day — a user who does neither (confirmed:
// Luke Davis sat at 236/1,182 trails checked for two full days, untouched)
// never got any further matching progress at all between those triggers.
// Piggybacking one small matching batch onto every description-drain call
// means matching now advances on the exact same external cadence as
// descriptions, with no separate scheduler to set up (originally ~2min,
// widened to a 24-hour 10-minute cadence 2026-09-22 — see drain.yml).
//
// Sync resume added to this same call, 2026-09-22, same reasoning again:
// the reactive sync chain (sync-chain.ts's runSyncChunkAndChain) only fires
// off the browser's first sync click, and is itself capped at a handful of
// hops precisely BECAUSE self-dispatch chains hit Vercel's own
// loop-detection wall (see that file's MAX_CHAIN_HOPS comment) — a large
// sync, or a chain that dies for any reason (dispatch failure, a deploy
// restarting mid-chain), previously just sat at sync_status='syncing'
// until either the daily cron (resume-stuck-syncs, Hobby-plan-limited to
// once a day) or the next dashboard visit's 60s self-heal nudge happened to
// notice. This closes that gap the same way matching's did: one bounded
// runSyncChunk call for whichever sync has gone stalest, on the same
// external cadence already proven for the other two.
//
// TOTAL_REQUEST_BUDGET_MS added 2026-09-08, the day after the above
// shipped: two real production calls came back as Vercel's own raw
// FUNCTION_INVOCATION_TIMEOUT (504) at the full 60s maxDuration, each
// leaving an orphaned MATCH_SQL query still running against the database
// afterward (confirmed via pg_stat_activity — 2m34s and 1m10s, well past
// when the calling function had already been killed). runExternalDrainBatch
// (descriptions) was never the problem — three separate real calls in the
// same window each completed in ~5s — it was matching's own soft,
// unenforced budget (see runExternalMatchDrainBatch's comment). Rather
// than give matching a second fixed budget and hope the two never overrun
// TOGETHER, this measures how long descriptions actually took and gives
// matching only whatever's left of one shared 45s ceiling (15s margin
// under Vercel's 60s maxDuration, for response serialization / cold-start
// overhead) — mathematically bounding the COMBINED total, not just each
// phase independently. If descriptions alone already ate most of the
// budget, matching is skipped entirely for this call rather than starting
// an attempt with too little time to matter; it'll get picked up on the
// next call a couple of minutes later, same as any other candidate that
// doesn't get to run this round.
// Unchanged total (2026-09-22) — the sync-resume phase below is carved out
// of this SAME envelope, not added on top of it. Extending the overall
// ceiling instead of subdividing it further is exactly how the
// FUNCTION_INVOCATION_TIMEOUT regression above happened in the first place;
// a third phase gets a third slice of the same budget, not a bigger pie.
// Detail-polyline drain added 2026-09-30 as a fourth phase, same carved-out-
// of-the-same-envelope reasoning as sync-resume's own addition above (see
// its comment) — this phase's call volume is low (only activities over
// 50km ever queue for it) and low-priority relative to the other three, so
// it goes last and simply gets skipped when nothing's left of the shared
// budget rather than earning any dedicated slice.
// Raised 45s -> 250s on moving to Vercel Pro (300s maxDuration),
// 2026-10-30 — same shared-envelope design, same ~50s margin reasoning
// as the original 15s-under-60s, scaled up. The GitHub Actions caller
// (drain.yml) waits up to 295s and never runs two calls at once.
const TOTAL_REQUEST_BUDGET_MS = 250_000;
const MIN_USEFUL_MATCH_BUDGET_MS = 3_000;
const MIN_USEFUL_SYNC_RESUME_BUDGET_MS = 3_000;
const MIN_USEFUL_DETAIL_POLYLINE_BUDGET_MS = 3_000;

export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret) {
    const auth = request.headers.get("authorization");
    // ?secret= query param accepted alongside the Authorization header
    // (2026-09-23) — a plain link (e.g. tapped from the "kick this along"
    // link in the new-signup alert email, see settings/route.ts) can't set
    // a custom header, so this is what lets that link actually work from a
    // phone without needing curl/Postman. Same CRON_SECRET value, no new
    // secret to provision; GitHub Actions' header-based call is unaffected.
    const querySecret = request.nextUrl.searchParams.get("secret");
    if (auth !== `Bearer ${cronSecret}` && querySecret !== cronSecret) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
  } else {
    console.warn("[internal/drain-batch] CRON_SECRET not set — endpoint is unauthenticated");
  }

  // One run at a time (2026-10-30). Vercel Cron now calls this every
  // 5 minutes (GitHub Actions stays as a backup), but a run can take ~250s, so
  // without this several runs would overlap and race on the same users —
  // e.g. two description drains writing the same activities. Lease is a
  // single atomic insert into sync_log: it succeeds only if no other run has
  // started within LEASE_SECONDS without logging a matching finish. A run
  // killed before finishing just holds the lease until it expires.
  const runId = randomUUID();
  const { rows: leaseRows } = await pool.query<{ id: string }>(
    `INSERT INTO sync_log (user_id, event, detail)
     SELECT $1, 'drain_batch_started', jsonb_build_object('runId', $2::text)
     WHERE NOT EXISTS (
       SELECT 1 FROM sync_log s
       WHERE s.user_id = $1
         AND s.event = 'drain_batch_started'
         AND s.created_at > NOW() - INTERVAL '${DRAIN_LEASE_SECONDS} seconds'
         AND NOT EXISTS (
           SELECT 1 FROM sync_log f
           WHERE f.user_id = $1
             AND f.event = 'drain_batch_finished'
             AND f.created_at >= s.created_at
             AND f.detail->>'runId' = s.detail->>'runId'
         )
     )
     RETURNING id`,
    [ADMIN_USER_ID, runId]
  );
  if (leaseRows.length === 0) {
    return NextResponse.json({ skipped: true, reason: "another drain-batch run is still in progress" });
  }

  try {
    return await runDrainPhases();
  } finally {
    await pool
      .query(
        `INSERT INTO sync_log (user_id, event, detail) VALUES ($1, 'drain_batch_finished', jsonb_build_object('runId', $2::text))`,
        [ADMIN_USER_ID, runId]
      )
      .catch((err) => console.error("[internal/drain-batch] Failed to release lease:", err.message));
  }
}

// Just over the 300s maxDuration, so a lease from a run that was killed
// mid-way can never block the next run for longer than one function lifetime.
const DRAIN_LEASE_SECONDS = 305;

// Sync-resume phase sizing (2026-10-30). Runs FIRST: users stuck mid-sync
// (or retried after an error) need to reach sync_status='complete' before
// matching will touch them at all (see matchNextBatch's guard), so there's
// no point spending the run on matching while they wait. Up to
// MAX_SYNC_RESUMES_PER_RUN different users, one after another, each capped
// at SYNC_RESUME_PER_USER_MS, with the whole phase capped at
// SYNC_RESUME_PHASE_BUDGET_MS so descriptions/matching still get at least
// ~100s of the 250s envelope.
const MAX_SYNC_RESUMES_PER_RUN = 3;
const SYNC_RESUME_PER_USER_MS = 60_000;
const SYNC_RESUME_PHASE_BUDGET_MS = 150_000;

async function runDrainPhases(): Promise<NextResponse> {
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;

  // ── 1. Sync resumes ────────────────────────────────────────────────────
  // Each resume refreshes that user's sync_progress_at as its chunk starts,
  // so the next pick naturally moves on to a different stale user; the
  // pickedIds check is a safety net against re-running the same one.
  const syncResumes: Awaited<ReturnType<typeof runExternalSyncResumeBatch>>[] = [];
  const pickedIds = new Set<string>();
  for (let i = 0; i < MAX_SYNC_RESUMES_PER_RUN; i++) {
    const remainingInPhase = SYNC_RESUME_PHASE_BUDGET_MS - elapsed();
    if (remainingInPhase < MIN_USEFUL_SYNC_RESUME_BUDGET_MS) break;
    const resume = await runExternalSyncResumeBatch(Math.min(SYNC_RESUME_PER_USER_MS, remainingInPhase));
    if (!resume.candidateId) break; // nobody left to resume
    if (pickedIds.has(resume.candidateId)) break;
    pickedIds.add(resume.candidateId);
    syncResumes.push(resume);
  }

  // ── 2. Descriptions (usually a few seconds) ────────────────────────────
  const descriptions = await runExternalDrainBatch();

  // ── 3. Matching — whatever's left of the shared envelope ───────────────
  const remainingAfterDescriptions = TOTAL_REQUEST_BUDGET_MS - elapsed();
  if (remainingAfterDescriptions < MIN_USEFUL_MATCH_BUDGET_MS) {
    return NextResponse.json({
      syncResumes,
      descriptions,
      matching: { skipped: true, reason: "insufficient time remaining after description phase" },
      detailPolyline: { skipped: true, reason: "insufficient time remaining after description phase" },
    });
  }
  // Keep matching, batch after batch, until the budget runs out (2026-10-30)
  // — previously one 30-trail batch per run, then the rest of the run went
  // to low-priority GPS traces, so a user with ~600 unchecked trails needed
  // hours. Each call logs a sweep for its user, so the picker rotates to the
  // next least-recently-swept user on the following iteration. Stops early
  // when nobody needs matching, a batch times out, or a batch checks nothing.
  const matchingBatches: Awaited<ReturnType<typeof runExternalMatchDrainBatch>>[] = [];
  for (;;) {
    const remaining = TOTAL_REQUEST_BUDGET_MS - elapsed();
    if (remaining < MIN_USEFUL_MATCH_BUDGET_MS) break;
    const batch = await runExternalMatchDrainBatch(remaining);
    matchingBatches.push(batch);
    if (!batch.candidateId || batch.timedOut || batch.checkedThisBatch === 0) break;
  }
  const matching = {
    batches: matchingBatches.length,
    checked: matchingBatches.reduce((s, b) => s + b.checkedThisBatch, 0),
    matched: matchingBatches.reduce((s, b) => s + b.matchedThisBatch, 0),
    users: Array.from(new Set(matchingBatches.map((b) => b.candidateId).filter(Boolean))),
    lastBatch: matchingBatches[matchingBatches.length - 1] ?? null,
  };

  // ── 4. Detail polylines — lowest priority, only if time is left ────────
  const remainingAfterMatching = TOTAL_REQUEST_BUDGET_MS - elapsed();
  if (remainingAfterMatching < MIN_USEFUL_DETAIL_POLYLINE_BUDGET_MS) {
    return NextResponse.json({
      syncResumes,
      descriptions,
      matching,
      detailPolyline: { skipped: true, reason: "insufficient time remaining after matching phase" },
    });
  }
  const detailPolyline = await runExternalDetailPolylineDrainBatch(remainingAfterMatching);
  return NextResponse.json({ syncResumes, descriptions, matching, detailPolyline });
}
