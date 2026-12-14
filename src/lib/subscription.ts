// No imports here, deliberately — this file is shared by both server code
// (API routes, server components) AND client components (DashboardClient,
// TrailActions, SyncButton, UpdateDescriptionsButton all need
// hasBasicAccess/hasPremiumAccess to decide what to render). Pulling in
// db.ts's `pool` (a Node-only pg Pool) here would drag it into the client
// bundle the moment any client component imported this file. The one
// DB-touching helper (getSubscriptionStatus) lives in subscription-db.ts
// instead, server-only.

// Single source of truth for what each subscription_status can do — see
// schema.sql's trial-tracking comments for how these values get set.
// 'expired' is set in two ways: a returning athlete whose earlier trial
// account was deleted (strava/callback's deleted_users check), and a paid
// subscription being cancelled (/api/webhook/stripe on
// customer.subscription.deleted). The 14-day grace_period cron cleanup
// (trial-lifecycle.ts) deletes accounts outright instead.
export type SubscriptionStatus = "trial" | "active" | "expired" | "grace_period";

// ── Trial switch (2026-12-14) ──────────────────────────────────────────────
// false = free access for everyone with no expiry, until there are enough
// users to start charging. While false:
//   - hasBasicAccess / hasPremiumAccess below return true for every status
//   - new signups (strava/callback) start 'trial' with trial_ends_at NULL,
//     including returning athletes who'd otherwise start 'expired'
//   - trial-lifecycle.ts sends no reminder/expiry emails and runs no
//     grace_period transitions or cleanups
//   - /dashboard and /activate don't redirect 'expired' accounts to /subscribe
// Not changed: the activation email gate, the Stripe checkout/webhook, and
// description-cutoff.ts's rule that only activities recorded after signup
// get auto-described (backfilling history stays a manual, opt-in button,
// rather than the drain silently rewriting everyone's old Strava activities).
//
// To re-enable trials: set this to true, then give existing trial users an
// end date (their trial_ends_at was cleared to NULL on 2026-12-14, and a
// NULL end date never expires).
export const TRIALS_ENABLED = false;

// Trial and active (paid, or a founding beta tester) both get the "basic"
// feature set: sync, matching, new-activity descriptions, gap fill/mark
// complete, cycling toggle. grace_period and expired do not — per the
// 2026-09-30 request, everything they built during the trial stays fully
// viewable, but nothing new gets added and no mutating action is allowed.
export function hasBasicAccess(status: SubscriptionStatus | string | null | undefined): boolean {
  if (!TRIALS_ENABLED) return true;
  return status === "trial" || status === "active";
}

// Historical description backfill is the one feature trial users DON'T get
// — it's paid-only, unlike everything else hasBasicAccess covers.
export function hasPremiumAccess(status: SubscriptionStatus | string | null | undefined): boolean {
  if (!TRIALS_ENABLED) return true;
  return status === "active";
}
