import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import type { QueryResultRow } from "pg";
import { pool } from "@/lib/db";
import { ADMIN_USER_ID } from "@/lib/admin";
import { departureReasonLabel } from "@/lib/account-deletion";
import KickUserButton from "./KickUserButton";
import ResyncButton from "./ResyncButton";
import SystemHealthButton from "./SystemHealthButton";

// Keep in sync with DAILY_UPDATE_BUDGET in src/lib/trail-descriptions.ts —
// backfill_api_usage is the only Strava call counter this app keeps; there's no
// tracking of total daily calls across sync/webhook/etc., only this one feature's
// self-imposed share of Strava's app-wide quota.
const BACKFILL_DAILY_UPDATE_LIMIT = 750;

export const dynamic = "force-dynamic";

interface TotalsRow {
  total_users: string;
  total_activities: string;
  total_matches: string;
}

interface NewUsersRow {
  new_week: string;
  new_month: string;
}

interface PopularTrailRow {
  name: string;
  slug: string;
  user_count: string;
}

interface RequestedTrailRow {
  trail_name: string;
  region: string | null;
  request_count: string;
  last_requested: string;
}

interface ApiUsageRow {
  calls_used: number;
}

interface UserCountsRow {
  active_users: string;
  disconnected_all_time: string;
}

// Anonymous by design: deleted_users holds no name or email (see schema.sql).
// The owner notification email sent at departure carries those instead.
interface DisconnectedRow {
  deleted_at: string;
  joined_at: string | null;
  activity_count: number | null;
  trail_match_count: number | null;
  reason: string | null;
}

interface UserRow {
  id: string;
  first_name: string | null;
  last_name: string | null;
  created_at: string;
  last_dashboard_visit: string | null;
  activity_count: string;
  trail_match_count: string;
  trails_checked: string;
  trails_total: string;
  sync_status: string;
  stale_sync: boolean;
  has_geometry: boolean;
}

function formatDate(d: string | Date): string {
  return new Date(d).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function formatTenure(joined: string | null, left: string): string {
  if (!joined) return "-";
  const days = Math.max(0, Math.floor((new Date(left).getTime() - new Date(joined).getTime()) / 86_400_000));
  return days === 0 ? "< 1 day" : `${days} day${days === 1 ? "" : "s"}`;
}

function StatCard({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="bg-white border border-[#E5DED4] rounded-2xl px-4 py-3.5">
      <p className="text-[#8A7F72] text-xs mb-1.5">{label}</p>
      <p className="text-2xl font-bold text-[#2C2520] tabular-nums leading-none">{value}</p>
      {sub && <p className="text-[#8A7F72]/70 text-xs mt-1.5">{sub}</p>}
    </div>
  );
}

async function loadAdminData() {
  // One checked-out client with a 2-minute limit instead of the main pool's
  // 30s default (see db.ts): this is an internal page, and while background
  // matching is hammering the database its queries can legitimately take
  // longer than 30s. Better slow than an error page.
  const client = await pool.connect();
  try {
  await client.query("SET statement_timeout = '120000'");
  const query = <T extends QueryResultRow>(sql: string) => client.query<T>(sql);

  // Sequential, not Promise.all — DATABASE_URL's sslmode=require is treated
  // as verify-full by newer pg versions, which only reliably cooperates with
  // this pool's rejectUnauthorized:false override one connection at a time.
  // Every other page in this app awaits its queries in sequence for the same
  // reason; firing several at once against a cold pool intermittently threw
  // "self-signed certificate in certificate chain".
  const totalsResult = await query<TotalsRow>(
    `SELECT
       (SELECT COUNT(*) FROM users)               AS total_users,
       (SELECT COUNT(*) FROM activities)           AS total_activities,
       (SELECT COUNT(*) FROM user_trail_progress)  AS total_matches`
  );
  const newUsersResult = await query<NewUsersRow>(
    `SELECT
       COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')  AS new_week,
       COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days') AS new_month
     FROM users`
  );
  const popularTrailsResult = await query<PopularTrailRow>(
    `SELECT t.name, t.slug, COUNT(DISTINCT utp.user_id) AS user_count
     FROM user_trail_progress utp
     JOIN trails t ON t.id = utp.trail_id
     WHERE utp.completion_percentage > 0
     GROUP BY t.id, t.name, t.slug
     ORDER BY user_count DESC, t.name ASC
     LIMIT 10`
  );
  const requestedTrailsResult = await query<RequestedTrailRow>(
    `SELECT trail_name, MAX(region) AS region, COUNT(*) AS request_count, MAX(created_at) AS last_requested
     FROM trail_requests
     GROUP BY trail_name
     ORDER BY request_count DESC, last_requested DESC
     LIMIT 10`
  );
  const userCountsResult = await query<UserCountsRow>(
    `SELECT
       (SELECT COUNT(*) FROM users)         AS active_users,
       (SELECT COUNT(*) FROM deleted_users) AS disconnected_all_time`
  );
  const disconnectedResult = await query<DisconnectedRow>(
    `SELECT deleted_at, joined_at, activity_count, trail_match_count, reason
     FROM deleted_users
     WHERE deleted_at >= NOW() - INTERVAL '30 days'
     ORDER BY deleted_at DESC`
  );
  const apiUsageResult = await query<ApiUsageRow>(
    `SELECT calls_used FROM backfill_api_usage WHERE usage_date = CURRENT_DATE`
  );
  // Two separate LEFT JOINs straight to users (one to activities, one to
  // user_trail_progress) multiply against each other before GROUP BY
  // collapses them — for a user with 4,017 activities and 170 matched
  // trails that's 683,000+ intermediate rows just for one account, ~1.9M
  // across all users, each one evaluating a.geometry (PostGIS data). That
  // blew Postgres's work_mem and spilled a temp file large enough to hit
  // "No space left on device" (error 53100) in production — not a real
  // disk-capacity issue (the whole DB is 151MB), just this query's fan-out.
  // Pre-aggregating each table separately first means each join side is
  // already one row per user, so there's nothing left to multiply.
  //
  // has_geometry is an EXISTS, not a COUNT(*) FILTER (WHERE geometry IS NOT
  // NULL): the count had to read the whole 275MB activities heap and took
  // 55s while matching was running (2026-11-02), past the page's timeout.
  // The page only needs "any geometry at all" for its anomaly flag, which
  // the user_id index answers after the first row. The plain per-user count
  // is an index-only scan on idx_activities_user_id (~1s under load).
  const usersResult = await query<UserRow>(
    `SELECT u.id, u.first_name, u.last_name, u.created_at, u.last_dashboard_visit, u.sync_status,
            (u.sync_status = 'syncing' AND u.sync_progress_at < NOW() - INTERVAL '3 minutes') AS stale_sync,
            COALESCE(ac.activity_count, 0)::text AS activity_count,
            EXISTS (SELECT 1 FROM activities a WHERE a.user_id = u.id AND a.geometry IS NOT NULL) AS has_geometry,
            COALESCE(tc.trail_match_count, 0)::text AS trail_match_count,
            -- Matching progress: trails with a trail_match_checks row out of
            -- all current trails. Fully matched when checked = total. Only
            -- counts checks for trails that still exist, so a deleted trail
            -- can't push checked above total.
            COALESCE(mc.trails_checked, 0)::text AS trails_checked,
            (SELECT COUNT(*) FROM trails)::text AS trails_total
     FROM users u
     LEFT JOIN (
       SELECT user_id, COUNT(*) AS activity_count
       FROM activities
       GROUP BY user_id
     ) ac ON ac.user_id = u.id
     LEFT JOIN (
       SELECT user_id, COUNT(DISTINCT trail_id) AS trail_match_count
       FROM user_trail_progress
       GROUP BY user_id
     ) tc ON tc.user_id = u.id
     LEFT JOIN (
       SELECT c.user_id, COUNT(DISTINCT c.trail_id) AS trails_checked
       FROM trail_match_checks c
       JOIN trails t ON t.id = c.trail_id
       GROUP BY c.user_id
     ) mc ON mc.user_id = u.id
     -- Least recently active first, so lapsed users sit at the top. NULL
     -- (no visit since tracking began) counts as least active of all.
     ORDER BY u.last_dashboard_visit ASC NULLS FIRST, u.created_at DESC`
  );

  const totals = totalsResult.rows[0];
  const newUsers = newUsersResult.rows[0];
  const popularTrails = popularTrailsResult.rows;
  const requestedTrails = requestedTrailsResult.rows;
  const callsUsedToday = apiUsageResult.rows[0]?.calls_used ?? 0;
  const users = usersResult.rows;
  const userCounts = userCountsResult.rows[0];
  const recentlyDisconnected = disconnectedResult.rows;
  return { totals, newUsers, popularTrails, requestedTrails, callsUsedToday, users, userCounts, recentlyDisconnected };
  } finally {
    client.release();
  }
}

export default async function AdminPage() {
  const userId = cookies().get("strava_user_id")?.value;
  if (userId !== ADMIN_USER_ID) notFound();

  const { totals, newUsers, popularTrails, requestedTrails, callsUsedToday, users, userCounts, recentlyDisconnected } =
    await loadAdminData();

  return (
    <div className="min-h-screen bg-[#FAF8F5] px-6 py-10">
      <div className="max-w-5xl mx-auto">
        <h1 className="text-2xl font-bold text-[#2C2520] tracking-tight mb-1">Admin</h1>
        <p className="text-[#2C2520] text-sm font-medium tabular-nums mb-1">
          {userCounts.active_users} active users / {userCounts.disconnected_all_time} disconnected all time
        </p>
        <p className="text-[#8A7F72] text-sm mb-4">Internal stats - visible only to your account.</p>

        {/* ── System Health ─────────────────────────────────────────── */}
        <div className="mb-8">
          <SystemHealthButton />
        </div>

        {/* ── Stat cards ─────────────────────────────────────────── */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 mb-10">
          <StatCard label="Total users" value={totals.total_users} />
          <StatCard label="New users (7d)" value={newUsers.new_week} />
          <StatCard label="New users (30d)" value={newUsers.new_month} />
          <StatCard label="Activities synced" value={totals.total_activities} />
          <StatCard label="Trail matches" value={totals.total_matches} />
          <StatCard
            label="Backfill API calls today"
            value={`${callsUsedToday}/${BACKFILL_DAILY_UPDATE_LIMIT * 2}`}
            sub="Description-update backlog only - shared across all users"
          />
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-10">
          {/* ── Most popular trails ──────────────────────────────── */}
          <div className="bg-white border border-[#E5DED4] rounded-2xl overflow-hidden">
            <div className="px-4 py-3 border-b border-[#E5DED4]">
              <p className="text-[#8A7F72] text-xs font-semibold tracking-widest uppercase">
                Most popular trails
              </p>
            </div>
            <div className="divide-y divide-[#E5DED4]">
              {popularTrails.length === 0 && (
                <p className="text-[#8A7F72] text-sm px-4 py-4">No trail progress recorded yet.</p>
              )}
              {popularTrails.map((t, i) => (
                <div key={t.slug} className="flex items-center justify-between px-4 py-2.5">
                  <span className="text-sm text-[#2C2520] truncate mr-3">
                    <span className="text-[#8A7F72] tabular-nums mr-2">{i + 1}.</span>
                    {t.name}
                  </span>
                  <span className="text-sm text-[#8A7F72] tabular-nums shrink-0">
                    {t.user_count} user{t.user_count === "1" ? "" : "s"}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* ── Most requested trails ────────────────────────────── */}
          <div className="bg-white border border-[#E5DED4] rounded-2xl overflow-hidden">
            <div className="px-4 py-3 border-b border-[#E5DED4]">
              <p className="text-[#8A7F72] text-xs font-semibold tracking-widest uppercase">
                Most requested trails
              </p>
            </div>
            <div className="divide-y divide-[#E5DED4]">
              {requestedTrails.length === 0 && (
                <p className="text-[#8A7F72] text-sm px-4 py-4">No trail requests yet.</p>
              )}
              {requestedTrails.map((t, i) => (
                <div key={t.trail_name} className="flex items-center justify-between px-4 py-2.5">
                  <span className="text-sm text-[#2C2520] truncate mr-3">
                    <span className="text-[#8A7F72] tabular-nums mr-2">{i + 1}.</span>
                    {t.trail_name}
                    {t.region && <span className="text-[#8A7F72]/70"> - {t.region}</span>}
                  </span>
                  <span className="text-sm text-[#8A7F72] tabular-nums shrink-0">
                    {t.request_count}×
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* ── Recently disconnected ─────────────────────────────── */}
        <div className="bg-white border border-[#E5DED4] rounded-2xl overflow-hidden mb-10">
          <div className="px-4 py-3 border-b border-[#E5DED4]">
            <p className="text-[#8A7F72] text-xs font-semibold tracking-widest uppercase">
              Recently disconnected - last 30 days ({recentlyDisconnected.length})
            </p>
            <p className="text-[#8A7F72]/70 text-xs mt-1">
              Anonymous by design - names and emails arrive in the notification email when someone leaves.
            </p>
          </div>
          {recentlyDisconnected.length === 0 ? (
            <p className="text-[#8A7F72] text-sm px-4 py-4">No one has disconnected in the last 30 days.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-[#8A7F72] text-xs border-b border-[#E5DED4]">
                    <th className="px-4 py-2 font-medium">Left</th>
                    <th className="px-4 py-2 font-medium">Joined</th>
                    <th className="px-4 py-2 font-medium">User for</th>
                    <th className="px-4 py-2 font-medium text-right">Activities</th>
                    <th className="px-4 py-2 font-medium text-right">Trails matched</th>
                    <th className="px-4 py-2 font-medium">How they left</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E5DED4]">
                  {recentlyDisconnected.map((d, i) => (
                    <tr key={`${d.deleted_at}-${i}`}>
                      <td className="px-4 py-2.5 text-[#2C2520]">{formatDate(d.deleted_at)}</td>
                      <td className="px-4 py-2.5 text-[#8A7F72]">{d.joined_at ? formatDate(d.joined_at) : "-"}</td>
                      <td className="px-4 py-2.5 text-[#8A7F72]">{formatTenure(d.joined_at, d.deleted_at)}</td>
                      <td className="px-4 py-2.5 text-[#2C2520] text-right tabular-nums">{d.activity_count ?? "-"}</td>
                      <td className="px-4 py-2.5 text-[#2C2520] text-right tabular-nums">{d.trail_match_count ?? "-"}</td>
                      <td className="px-4 py-2.5 text-[#8A7F72]">
                        {d.reason ? departureReasonLabel(d.reason) : "Not recorded (before tracking)"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* ── All users ─────────────────────────────────────────── */}
        <div className="bg-white border border-[#E5DED4] rounded-2xl overflow-hidden">
          <div className="px-4 py-3 border-b border-[#E5DED4]">
            <p className="text-[#8A7F72] text-xs font-semibold tracking-widest uppercase">
              All users ({users.length})
            </p>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[#8A7F72] text-xs border-b border-[#E5DED4]">
                  <th className="px-4 py-2 font-medium">Name</th>
                  <th className="px-4 py-2 font-medium">Joined</th>
                  <th className="px-4 py-2 font-medium">Last active</th>
                  <th className="px-4 py-2 font-medium">Sync status</th>
                  <th className="px-4 py-2 font-medium text-right">Activities</th>
                  <th className="px-4 py-2 font-medium text-right">Trails matched</th>
                  <th className="px-4 py-2 font-medium text-right">Trails checked</th>
                  <th className="px-4 py-2 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5DED4]">
                {users.map((u) => {
                  // Same anomaly this whole page exists to catch: activities
                  // with real geometry but nothing matched to any trail.
                  const anomaly = u.has_geometry && parseInt(u.trail_match_count) === 0;
                  return (
                    <tr key={u.id} id={`user-${u.id}`}>
                      <td className="px-4 py-2.5 text-[#2C2520]">
                        {u.first_name} {u.last_name}
                      </td>
                      <td className="px-4 py-2.5 text-[#8A7F72]">{formatDate(u.created_at)}</td>
                      <td className="px-4 py-2.5 text-[#8A7F72] whitespace-nowrap">
                        {u.last_dashboard_visit ? formatDate(u.last_dashboard_visit) : "Not recorded"}
                      </td>
                      <td className="px-4 py-2.5">
                        {u.stale_sync ? (
                          <span className="text-[#C4652A] font-medium">stuck syncing</span>
                        ) : (
                          <span className="text-[#8A7F72]">{u.sync_status}</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-[#2C2520] text-right tabular-nums">
                        {u.activity_count}
                      </td>
                      <td className={`px-4 py-2.5 text-right tabular-nums ${anomaly ? "text-[#C4652A] font-medium" : "text-[#2C2520]"}`}>
                        {u.trail_match_count}
                      </td>
                      {/* Matching progress — green once every trail has been
                          checked, muted grey while still in progress. */}
                      <td
                        className={`px-4 py-2.5 text-right tabular-nums whitespace-nowrap ${
                          parseInt(u.trails_checked) >= parseInt(u.trails_total) ? "text-[#4A7C59] font-medium" : "text-[#8A7F72]"
                        }`}
                        title={parseInt(u.trails_checked) >= parseInt(u.trails_total) ? "Fully matched" : "Matching in progress"}
                      >
                        {parseInt(u.trails_checked).toLocaleString("en-GB")}/{parseInt(u.trails_total).toLocaleString("en-GB")}
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-3 flex-wrap">
                          <KickUserButton userId={u.id} />
                          <ResyncButton userId={u.id} />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
