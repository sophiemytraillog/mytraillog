import { pool } from "./db";
import { getValidAccessToken } from "./strava";
import { sendNotificationEmail } from "./email";

export type DepartureReason = "self_service" | "trial_expired" | "strava_deauth";

const REASON_LABELS: Record<DepartureReason, string> = {
  self_service: "Deleted their account in the app",
  trial_expired: "Trial expired, removed automatically after the grace period",
  strava_deauth: "Revoked access on Strava",
};

export function departureReasonLabel(reason: string | null): string {
  return (reason && REASON_LABELS[reason as DepartureReason]) || "Unknown";
}

/**
 * What we know about a user at the moment they leave. The identifying fields
 * (name, contactEmail) only exist in memory long enough to go into the owner
 * notification email: they are never written to deleted_users, because the
 * privacy policy promises immediate deletion on disconnect.
 */
export interface Departure {
  stravaId: string;
  name: string;
  contactEmail: string | null;
  joinedAt: Date;
  activityCount: number;
  trailMatchCount: number;
  reason: DepartureReason;
}

/**
 * Deletes one user row (cascading to all their data) and records the
 * anonymous departure stats into deleted_users, in one transaction.
 * Getting this split wrong in either direction is a real problem:
 * recorded-but-not-deleted would wrongly deny a still-live account its
 * trial if something else re-triggered signup, and deleted-but-not-recorded
 * would let a genuinely-deleted account get a free second trial on reconnect
 * (see strava/callback/route.ts's deleted_users check, 2026-09-30).
 *
 * Returns null when there was no such user (already deleted, e.g. Strava's
 * deauth webhook arriving after an in-app delete that had already removed
 * the row): nothing recorded, nothing to notify.
 */
export async function deleteUserAndRecordDeparture(
  who: { userId: string } | { stravaId: number | string },
  reason: DepartureReason
): Promise<Departure | null> {
  const [whereSql, param] =
    "userId" in who ? ["id = $1", who.userId] : ["strava_id = $1", String(who.stravaId)];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: [user] } = await client.query<{
      id: string;
      strava_id: string;
      first_name: string | null;
      last_name: string | null;
      username: string | null;
      contact_email: string | null;
      created_at: Date;
    }>(
      `SELECT id, strava_id, first_name, last_name, username, contact_email, created_at
       FROM users WHERE ${whereSql} FOR UPDATE`,
      [param]
    );
    if (!user) {
      await client.query("ROLLBACK");
      return null;
    }

    // Both counts are index scans on user_id (idx_activities_user_id and
    // user_trail_progress's user_id), fast enough to run inside the Strava
    // webhook's 2-second response window.
    const { rows: [counts] } = await client.query<{ activity_count: number; trail_match_count: number }>(
      `SELECT
         (SELECT COUNT(*) FROM activities WHERE user_id = $1)::int AS activity_count,
         (SELECT COUNT(DISTINCT trail_id) FROM user_trail_progress WHERE user_id = $1)::int AS trail_match_count`,
      [user.id]
    );

    await client.query(
      `INSERT INTO deleted_users (strava_id, deleted_at, joined_at, activity_count, trail_match_count, reason)
       VALUES ($1, NOW(), $2, $3, $4, $5)
       ON CONFLICT (strava_id) DO UPDATE SET
         deleted_at        = NOW(),
         joined_at         = EXCLUDED.joined_at,
         activity_count    = EXCLUDED.activity_count,
         trail_match_count = EXCLUDED.trail_match_count,
         reason            = EXCLUDED.reason`,
      [user.strava_id, user.created_at, counts.activity_count, counts.trail_match_count, reason]
    );

    // users cascades (ON DELETE CASCADE) to activities, user_trail_progress,
    // user_trail_manual_segments, sync_log, trail_match_checks, and
    // activity_trail_matches — see schema.sql. trail_requests uses
    // ON DELETE SET NULL by design: past trail suggestions stay visible for
    // admin follow-up, anonymised, rather than being deleted outright.
    await client.query("DELETE FROM users WHERE id = $1", [user.id]);
    await client.query("COMMIT");
    console.log(`[account-deletion] Deleted user ${user.id} (${reason})`);

    return {
      stravaId: user.strava_id,
      name:
        [user.first_name, user.last_name].filter(Boolean).join(" ") ||
        user.username ||
        `Strava athlete ${user.strava_id}`,
      contactEmail: user.contact_email,
      joinedAt: new Date(user.created_at),
      activityCount: counts.activity_count,
      trailMatchCount: counts.trail_match_count,
      reason,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function formatDuration(from: Date, to: Date): string {
  const days = Math.max(0, Math.floor((to.getTime() - from.getTime()) / 86_400_000));
  if (days === 0) return "less than a day";
  if (days < 60) return `${days} day${days === 1 ? "" : "s"}`;
  const months = Math.floor(days / 30.44);
  return `${months} months (${days} days)`;
}

/** Owner notification email: the only place a departed user's name and email go. */
export function notifyDeparture(d: Departure): Promise<void> {
  const now = new Date();
  const joined = d.joinedAt.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  return sendNotificationEmail(`User disconnected: ${d.name}`, [
    `${d.name} has left My Trail Log.`,
    `How they left: ${departureReasonLabel(d.reason)}`,
    `User for: ${formatDuration(d.joinedAt, now)} (joined ${joined})`,
    `Trails matched: ${d.trailMatchCount}`,
    `Activities synced: ${d.activityCount}`,
    `Contact email: ${d.contactEmail ?? "not provided"}`,
    `Strava profile: https://www.strava.com/athletes/${d.stravaId}`,
    "Their data has been deleted. This email is the only copy of their name and email.",
  ]);
}

/**
 * Revokes the Strava grant and deletes all of a user's data. Shared by the
 * self-service /api/account/delete route and the trial-expiry auto-cleanup
 * (see trial-lifecycle.ts), so there's exactly one place that knows how to
 * fully remove an account.
 */
export async function revokeStravaAndDeleteUser(
  userId: string,
  reason: Exclude<DepartureReason, "strava_deauth">
): Promise<{ deleted: boolean }> {
  // Read the token BEFORE deleting (it lives on the user row), but call
  // Strava's deauthorize only AFTER our own delete has committed.
  // Deauthorizing fires Strava's athlete-delete webhook; if that arrived
  // while our row still existed, the webhook would delete the user first,
  // our transaction would then find nothing, and the in-app delete would
  // report failure to the user despite their data being gone.
  let token: string | null = null;
  try {
    token = await getValidAccessToken(userId);
  } catch (err) {
    console.warn(`[account-deletion] Could not get Strava token for user ${userId}:`, err);
  }

  let departure: Departure | null;
  try {
    departure = await deleteUserAndRecordDeparture({ userId }, reason);
  } catch (err) {
    console.error(`[account-deletion] Failed to delete data for user ${userId}:`, err);
    return { deleted: false };
  }

  if (!departure) {
    // Row already gone (deleted by another path in the meantime): the
    // user's data isn't there, which is what the caller wants.
    console.log(`[account-deletion] User ${userId} was already deleted`);
    return { deleted: true };
  }

  // Best-effort: revoke the Strava grant so it also shows as removed on
  // Strava's own "My Apps" page. A failure here (token already
  // expired/invalid, Strava briefly down) doesn't undo the deletion of the
  // user's own data, which is the part we fully control.
  if (token) {
    try {
      const res = await fetch("https://www.strava.com/oauth/deauthorize", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ access_token: token }),
      });
      if (!res.ok) {
        console.warn(`[account-deletion] Strava deauthorize returned HTTP ${res.status} for user ${userId}`);
      }
    } catch (err) {
      console.warn(`[account-deletion] Strava deauthorize failed for user ${userId}:`, err);
    }
  }

  // sendNotificationEmail never throws (see email.ts).
  await notifyDeparture(departure);
  return { deleted: true };
}
