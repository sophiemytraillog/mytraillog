import { NextResponse } from "next/server";
import { waitUntil } from "@vercel/functions";
import { pool } from "@/lib/db";
import {
  getValidAccessToken,
  decodePolylineToWKT,
  selectPolyline,
  ALL_TRACKED_ACTIVITY_TYPES,
} from "@/lib/strava";
import { computeTrailProgress } from "@/lib/match-trails";
import {
  getActivityTrailMatches,
  writeTrailDescription,
  recordDescriptionUpdateFailure,
  ScopeError,
  type DescriptionMode,
} from "@/lib/trail-descriptions";
import { triggerDescriptionChain, triggerDrainIfNotRunToday } from "@/lib/description-chain";
import { triggerMatchChain } from "@/lib/match-chain";
import { logSyncEvent } from "@/lib/sync-log";
import { deleteUserAndRecordDeparture, notifyDeparture } from "@/lib/account-deletion";
import { hasBasicAccess } from "@/lib/subscription";
import { autoDescriptionCutoff } from "@/lib/description-cutoff";
import { isReadyForDescriptions } from "@/lib/description-readiness";

// A single trail's match computation can legitimately take well over a
// minute for an active user — ST_Union over hundreds/thousands of nearby
// activities is genuinely expensive at that scale (confirmed elsewhere:
// e.g. ~112s for one trail on a ~1,300-activity account). handleNewActivity
// used to await computeTrailProgress for ALL nearby trails, unbounded,
// before ever attempting the description write — for a power user this
// routinely exceeds whatever real execution budget Vercel gives this
// waitUntil()-deferred background task, killing the whole function before
// writeTrailDescription is ever reached. No error gets logged either: an
// abrupt kill doesn't run any catch block. Confirmed happening in practice:
// a user's evening run had genuine trail matches (activity_trail_matches
// populated correctly) but its Strava description was never touched.
// Race matching against this budget so description-writing always gets a
// chance to run — using whatever matches exist by then, complete or not.
// (Promise.race doesn't cancel the underlying query; matching keeps
// running and its results still land, just no longer blocking the write.)
const TRAIL_MATCHING_TIME_BUDGET_MS = 120_000;

function withTimeBudget<T>(promise: Promise<T>, ms: number): Promise<T | "timed_out"> {
  return Promise.race([
    promise,
    new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), ms)),
  ]);
}

interface StravaWebhookEvent {
  object_type: "activity" | "athlete";
  aspect_type: "create" | "update" | "delete";
  object_id: number;   // activity ID for activity events; athlete Strava ID for athlete events
  owner_id: number;    // always the athlete's Strava ID
  subscription_id: number;
  event_time: number;
  updates?: Record<string, string>;
}

// ── GET: Strava subscription validation ────────────────────────────────────────
// Strava sends this once when you register the webhook subscription.
// Must echo back hub.challenge to confirm ownership of the endpoint.
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const mode        = searchParams.get("hub.mode");
  const challenge   = searchParams.get("hub.challenge");
  const verifyToken = searchParams.get("hub.verify_token");

  if (
    mode === "subscribe" &&
    challenge &&
    verifyToken === process.env.STRAVA_WEBHOOK_VERIFY_TOKEN
  ) {
    return NextResponse.json({ "hub.challenge": challenge });
  }

  console.warn("[webhook/strava] Validation failed — wrong verify_token or missing params");
  return new Response("Forbidden", { status: 403 });
}

// ── POST: Event callback ───────────────────────────────────────────────────────
// Strava requires a 200 response within 2 seconds.
// Deauth events are processed synchronously (fast DB delete, must not be missed).
// New activity events are processed in the background (trail matching can be slow) —
// via waitUntil(), which lets handleNewActivity keep running after the response is
// sent, up to this configured ceiling. Vercel Hobby plan hard-caps function
// duration at 60s — this cannot be raised without a plan upgrade (same ceiling
// used by every other heavy route in this app, see vercel.json). Still not
// enough to let TRAIL_MATCHING_TIME_BUDGET_MS's background continuation
// actually finish for a power user (confirmed: 127-283s for 5-7 nearby
// trails), but every extra second here is a second less work update-descriptions'
// backlog scan has left to do later.
export const maxDuration = 300;

export async function POST(req: Request) {
  let event: StravaWebhookEvent;
  try {
    event = await req.json();
  } catch {
    return new Response("Bad Request", { status: 400 });
  }

  console.log("[webhook/strava] Event:", JSON.stringify(event));

  if (event.object_type === "athlete" && event.aspect_type === "delete") {
    await handleDeauth(event.object_id);
  } else if (event.object_type === "activity" && event.aspect_type === "create") {
    waitUntil(handleNewActivity(event.object_id, event.owner_id));
  } else if (event.object_type === "activity" && event.aspect_type === "delete") {
    waitUntil(handleDeletedActivity(event.object_id, event.owner_id));
  } else if (event.object_type === "activity" && event.aspect_type === "update") {
    waitUntil(handleUpdatedActivity(event.object_id, event.owner_id));
  }

  return new Response("EVENT_RECEIVED", { status: 200 });
}

// ── Deauthorisation ────────────────────────────────────────────────────────────
// Strava requires apps to delete all user data when access is revoked.
// deleteUserAndRecordDeparture deletes the user row (cascading to all their
// data) and records the athlete in deleted_users. Before 2026-12-03 this was
// a bare DELETE that never wrote deleted_users, so Strava-side revocations
// were invisible to /admin and could reconnect for a second free trial.
// The delete stays synchronous (must not be missed); the owner email goes
// out after the 200 via waitUntil, keeping inside Strava's 2s window.
// An in-app delete also triggers this event (it calls Strava's deauthorize),
// but by then the row is already gone, so this returns null: no double count
// and no second email.
async function handleDeauth(stravaAthleteId: number) {
  console.log(`[webhook/strava] Deauth for Strava athlete ${stravaAthleteId}`);
  try {
    const departure = await deleteUserAndRecordDeparture({ stravaId: stravaAthleteId }, "strava_deauth");
    console.log(
      `[webhook/strava] ${departure ? "Deleted" : "No"} user record for athlete ${stravaAthleteId}`
    );
    if (departure) waitUntil(notifyDeparture(departure));
  } catch (err) {
    console.error(`[webhook/strava] Deauth delete failed for athlete ${stravaAthleteId}:`, err);
    throw err;
  }
}

// ── Deleted activity ───────────────────────────────────────────────────────────
// Removes the activity from our DB and recomputes trail progress for any trails
// that were nearby, so completion percentages stay accurate.
async function handleDeletedActivity(activityId: number, stravaAthleteId: number) {
  console.log(`[webhook/strava] Delete activity ${activityId} for athlete ${stravaAthleteId}`);

  try {
    const { rows: [user] } = await pool.query<{ id: string }>(
      "SELECT id FROM users WHERE strava_id = $1",
      [stravaAthleteId]
    );
    if (!user) {
      console.log(`[webhook/strava] Athlete ${stravaAthleteId} not in our DB — ignoring`);
      return;
    }

    // Capture nearby trail IDs before deleting so we can do a targeted recompute
    const { rows: nearbyTrails } = await pool.query<{ id: string }>(
      `SELECT DISTINCT t.id
       FROM trails t
       JOIN activities a ON ST_DWithin(a.geometry::geography, t.geometry::geography, 50)
       WHERE a.strava_activity_id = $1 AND a.user_id = $2 AND a.geometry IS NOT NULL`,
      [activityId, user.id]
    );
    const trailIds = nearbyTrails.map(r => r.id);

    const { rowCount } = await pool.query(
      "DELETE FROM activities WHERE strava_activity_id = $1 AND user_id = $2",
      [activityId, user.id]
    );

    if ((rowCount ?? 0) === 0) {
      console.log(`[webhook/strava] Activity ${activityId} not in our DB — nothing to delete`);
      return;
    }

    console.log(
      `[webhook/strava] Deleted activity ${activityId}, recomputing ${trailIds.length} trail(s)…`
    );
    const matched = await computeTrailProgress(user.id, trailIds.length > 0 ? trailIds : undefined);
    console.log(`[webhook/strava] Recompute complete — ${matched} trail(s) updated`);
  } catch (err) {
    console.error(`[webhook/strava] Error deleting activity ${activityId}:`, err);
  }
}

// ── Updated activity ───────────────────────────────────────────────────────────
// Handles metadata changes (name, type) and the case where Strava sends an
// update event but the activity no longer exists (404) — treat that as a delete.
async function handleUpdatedActivity(activityId: number, stravaAthleteId: number) {
  console.log(`[webhook/strava] Update activity ${activityId} for athlete ${stravaAthleteId}`);

  try {
    const { rows: [user] } = await pool.query<{ id: string }>(
      "SELECT id FROM users WHERE strava_id = $1",
      [stravaAthleteId]
    );
    if (!user) return;

    // Only act if we have this activity in our DB
    const { rows: [existing] } = await pool.query<{ id: string }>(
      "SELECT id FROM activities WHERE strava_activity_id = $1 AND user_id = $2",
      [activityId, user.id]
    );
    if (!existing) {
      console.log(`[webhook/strava] Activity ${activityId} not in our DB — ignoring update`);
      return;
    }

    const accessToken = await getValidAccessToken(user.id);
    const res = await fetch(
      `https://www.strava.com/api/v3/activities/${activityId}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );

    // 404 means the activity was deleted on Strava — remove it from our DB
    if (res.status === 404) {
      console.log(`[webhook/strava] Activity ${activityId} returned 404 — treating as delete`);
      await handleDeletedActivity(activityId, stravaAthleteId);
      return;
    }

    if (!res.ok) {
      console.error(`[webhook/strava] Failed to fetch activity ${activityId}: HTTP ${res.status}`);
      return;
    }

    const activity = await res.json();
    const activityType: string = activity.sport_type || activity.type;

    // Type changed to something we no longer track — delete it and recompute
    if (!ALL_TRACKED_ACTIVITY_TYPES.has(activityType)) {
      console.log(
        `[webhook/strava] Activity ${activityId} type changed to "${activityType}" (not tracked) — deleting`
      );
      await handleDeletedActivity(activityId, stravaAthleteId);
      return;
    }

    // Otherwise update the stored name and type in case they changed
    await pool.query(
      `UPDATE activities SET name = $1, activity_type = $2 WHERE strava_activity_id = $3 AND user_id = $4`,
      [activity.name, activityType, activityId, user.id]
    );
    console.log(`[webhook/strava] Updated activity ${activityId} metadata (name/type)`);
  } catch (err) {
    console.error(`[webhook/strava] Error handling update for activity ${activityId}:`, err);
  }
}

// ── New activity ───────────────────────────────────────────────────────────────
// Fetches the full activity from Strava (needed for the polyline), stores it,
// then runs trail matching for the user.
async function handleNewActivity(activityId: number, stravaAthleteId: number) {
  console.log(
    `[webhook/strava] New activity ${activityId} for athlete ${stravaAthleteId}`
  );

  // Hoisted so the catch block below can still log and retry once we know
  // who this is for, even if the failure happens partway through — see the
  // catch block for why that matters.
  let resolvedUserId: string | null = null;

  try {
    const { rows: [user] } = await pool.query<{ id: string; subscription_status: string }>(
      "SELECT id, subscription_status FROM users WHERE strava_id = $1",
      [stravaAthleteId]
    );
    if (!user) {
      console.log(
        `[webhook/strava] Athlete ${stravaAthleteId} not in our DB - ignoring`
      );
      return;
    }
    resolvedUserId = user.id;

    // Strava still requires an ack for every event regardless of what we do
    // with it (the POST handler above already returned 200 before this
    // background function even started — see waitUntil), so skipping all
    // real work here costs nothing on Strava's side. Added 2026-09-30:
    // trial/subscription feature gating — a lapsed account (grace_period,
    // or eventually expired) shouldn't spend an API call, a DB write, or a
    // matching/description-writing pass on new activity data; everything
    // they built during the trial stays visible, nothing new gets added.
    if (!hasBasicAccess(user.subscription_status)) {
      console.log(`[webhook/strava] User ${user.id} has no basic access (${user.subscription_status}) - skipping processing`);
      return;
    }

    // Backup for the daily cron drain, which isn't reliable enough to
    // depend on alone (2026-08-25: zero cron-drain activity found in
    // sync_log across an entire overnight window, with no deploy or other
    // obvious cause — Vercel Hobby-plan cron scheduling itself just isn't
    // guaranteed). Every new activity from ANY user is a chance to notice
    // the day hasn't started yet and kick the drain off — same trigger the
    // dashboard already uses (description-chain.ts's
    // triggerDrainIfNotRunToday), just from a second, independent source.
    // Deliberately not gated on this user's own description preference —
    // the drain serves every opted-in user, not just whoever's webhook
    // happened to fire.
    waitUntil(triggerDrainIfNotRunToday());

    const accessToken = await getValidAccessToken(user.id);

    const res = await fetch(
      `https://www.strava.com/api/v3/activities/${activityId}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!res.ok) {
      console.error(
        `[webhook/strava] Failed to fetch activity ${activityId}: HTTP ${res.status}`
      );
      return;
    }
    const activity = await res.json();

    const activityType: string = activity.sport_type || activity.type;

    const { rows: [userPrefs] } = await pool.query<{
      strava_description_updates: boolean;
      description_mode: DescriptionMode;
      auto_description_since: Date | null;
      subscription_status: string | null;
      created_at: Date;
    }>(
      "SELECT strava_description_updates, description_mode, auto_description_since, subscription_status, created_at FROM users WHERE id = $1",
      [user.id]
    );

    if (!ALL_TRACKED_ACTIVITY_TYPES.has(activityType)) {
      console.log(
        `[webhook/strava] Skipping — type "${activityType}" not tracked`
      );
      return;
    }

    const rawPolyline = selectPolyline(activity.map);
    const wkt = decodePolylineToWKT(rawPolyline);
    const { rowCount } = await pool.query(
      `INSERT INTO activities (
         user_id, strava_activity_id, name, activity_type,
         distance, moving_time, start_date, polyline, geometry
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8,
           ST_GeomFromText($9, 4326))
       ON CONFLICT (strava_activity_id) DO NOTHING`,
      [
        user.id, activity.id, activity.name, activityType,
        activity.distance, activity.moving_time, activity.start_date,
        rawPolyline, wkt,
      ]
    );

    if ((rowCount ?? 0) === 0) {
      console.log(
        `[webhook/strava] Activity ${activityId} already in DB — skipping trail match`
      );
      return;
    }

    // Find only the trails near this activity and re-match just those —
    // much faster than re-matching every trail in the DB.
    const { rows: [savedAct] } = await pool.query<{ id: string }>(
      "SELECT id FROM activities WHERE strava_activity_id = $1 AND user_id = $2",
      [activityId, user.id]
    );

    if (!savedAct) return;

    const { rows: nearbyTrails } = await pool.query<{ id: string }>(
      `SELECT DISTINCT t.id
       FROM trails t
       JOIN activities a ON ST_DWithin(a.geometry::geography, t.geometry::geography, 50)
       WHERE a.id = $1 AND a.geometry IS NOT NULL`,
      [savedAct.id]
    );
    const trailIds = nearbyTrails.map(r => r.id);

    // Register these as description-backfill candidates immediately, from
    // the same cheap proximity check above — not gated behind the expensive
    // per-trail union computation below. Confirmed in production (Glen: 5
    // trails, David: 7) that computeTrailProgress can take 2-5 *minutes* for
    // a handful of nearby trails, far past anything a single invocation can
    // wait out. activity_trail_matches previously only got a row for a
    // trail as a side effect of that slow loop finishing that trail's
    // ACTIVITY_MATCH_SQL step — so when the invocation got cut off partway
    // through, later trails never became backfill candidates either,
    // making the activity invisible to BOTH the real-time write AND the
    // update-descriptions safety net that's supposed to catch what
    // real-time missed.
    if (trailIds.length > 0) {
      await pool.query(
        `INSERT INTO activity_trail_matches (activity_id, trail_id, user_id)
         SELECT $1, id, $2 FROM UNNEST($3::uuid[]) AS id
         ON CONFLICT (activity_id, trail_id) DO NOTHING`,
        [savedAct.id, user.id, trailIds]
      ).catch((err) => {
        console.error(`[webhook/strava] Failed to register backfill candidates for activity ${activityId}:`, err);
      });
    }

    // Premium-only history rule, same as the other automatic writers (see
    // description-cutoff.ts) — e.g. a trial user uploading an old activity
    // to Strava after signup doesn't get it auto-described.
    const autoSince = userPrefs ? autoDescriptionCutoff(userPrefs) : null;
    // Also skipped until the user is fully synced + matched
    // (description-readiness.ts) — the activity is still saved and matched
    // here, and stays pending for the background drain to describe later.
    const wantsDescriptionUpdate =
      (userPrefs?.strava_description_updates ?? false) &&
      (!autoSince || new Date(activity.start_date) >= autoSince) &&
      (await isReadyForDescriptions(user.id));

    console.log(
      `[webhook/strava] Saved activity ${activityId}, matching ${trailIds.length} nearby trail(s)…`
    );
    const matchResult = await withTimeBudget(
      computeTrailProgress(user.id, trailIds.length > 0 ? trailIds : undefined),
      TRAIL_MATCHING_TIME_BUDGET_MS
    );
    if (matchResult === "timed_out") {
      console.warn(
        `[webhook/strava] Trail matching for activity ${activityId} exceeded ${TRAIL_MATCHING_TIME_BUDGET_MS}ms — remaining trails keep processing in the background and will be picked up next time`
      );
    } else {
      console.log(
        `[webhook/strava] Trail matching complete — ${matchResult} trail(s) updated`
      );
    }

    // Optionally append trail info to the Strava activity description.
    // Skipped entirely (not attempted with a guessed value) when matching
    // timed out: getActivityTrailMatches only returns a trail once
    // user_trail_progress has a real row for it, and still-running
    // background matching hasn't landed those rows yet — confirmed in
    // production, this is exactly what silently blocked Glen's and David's
    // 'new_with_totals' writes despite both activities genuinely covering
    // several km of new ground. Since activity_trail_matches is now
    // registered unconditionally above, update-descriptions' backlog scan
    // will find and correctly write this once matching actually finishes,
    // instead of the write being lost here with a wrong answer.
    if (wantsDescriptionUpdate && matchResult !== "timed_out") {
      const matches = await getActivityTrailMatches(user.id, savedAct.id);
      if (matches.length > 0) {
        console.log(
          `[webhook/strava] Updating description for activity ${activityId}…`
        );
        await writeTrailDescription(
          user.id, savedAct.id, activityId, matches, userPrefs.description_mode ?? "full"
        )
          .catch(async (err) => {
            if (err instanceof ScopeError) {
              console.warn(`[webhook/strava] Scope error — user needs to reconnect: ${err.message}`);
              return;
            }
            console.error(`[webhook/strava] Description update failed:`, err);
            // Shares the same bounded-retry counter as update-descriptions'
            // backlog scan — an activity that fails here first still stops
            // getting retried once the backlog scan later picks it up, and
            // vice versa: if this call happens to be the one that crosses
            // the threshold, finalize it here too.
            const { giveUp } = await recordDescriptionUpdateFailure(user.id, savedAct.id).catch(() => ({ giveUp: false }));
            if (giveUp) {
              await pool.query(
                "UPDATE activities SET strava_description_updated = TRUE WHERE id = $1",
                [savedAct.id]
              ).catch(() => {});
            }
          });
      }
    }

    // Catches exactly the case the comment above describes: matching timed
    // out here, so the inline write above was skipped — and anything else
    // already pending for this user (from an earlier sync/webhook call that
    // hit the same timeout) that nothing has come back to retry. Fires
    // unconditionally whenever descriptions are wanted, not just on
    // timeout, since it's a cheap no-op when there's genuinely nothing
    // pending (see processDescriptionBatch's discovery query).
    if (wantsDescriptionUpdate) {
      waitUntil(triggerDescriptionChain(user.id, "webhook"));
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `[webhook/strava] Error processing activity ${activityId}:`,
      err
    );

    // Root cause this exists to fix (2026-08-22): this catch previously only
    // console.error'd — invisible outside Vercel's own logs, and nothing
    // ever came back to retry. Confirmed in production: Sophie Davis's
    // "Morning Run" registered as a trail-match candidate (the cheap
    // proximity insert above succeeded) but computeTrailProgress never
    // completed — most likely starved of a DB connection by the background
    // match/description drains hitting the same pooler limit (see
    // the batch pools in db.ts, added alongside this fix) — and the activity sat
    // with no progress, no description, and zero record that anything had
    // gone wrong. Only possible once we know who this is for (a failure
    // before the user lookup above has nothing to log against or retry).
    if (resolvedUserId) {
      logSyncEvent(resolvedUserId, "webhook_activity_error", { activityId, message });
      // Best-effort retry: re-run matching (picks up this activity's nearby
      // trails via the staleness check in matchNextBatch's candidate query)
      // and the description chain (writes it once matching lands). Same
      // "trigger the chain unconditionally, let it discover there's nothing
      // to do if that's true" pattern used elsewhere in this file.
      waitUntil(triggerMatchChain(resolvedUserId));
      waitUntil(triggerDescriptionChain(resolvedUserId, "webhook_error_retry"));
    }
  }
}
