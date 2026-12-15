import { formatDist, unitLabel, type DistanceUnit } from "./distance";

// Pure text formatting for the trail block appended to Strava activity
// descriptions: no DB or network, so it can be tested on its own.
// trail-descriptions.ts's writeTrailDescription does the Strava I/O.

// Below this, an activity's "new ground" on a trail is treated as none at
// all — see the full rationale where trail-descriptions.ts re-exports it.
export const NEW_GROUND_THRESHOLD_M = 100;

export interface DescriptionTrail {
  name: string;
  completion_percentage: number;
  /** How much of the trail this activity covered, new or not. */
  activity_trail_distance_m: number;
  /** How much of that nothing earlier had covered. */
  new_trail_distance_m: number;
}

// activity_trail_distance_m and new_trail_distance_m come from two separate
// geometric computations, so new ground can very occasionally come out a
// touch larger than the covered distance. Never show "covered" smaller than
// "new".
function coveredDistance(m: DescriptionTrail): number {
  return Math.max(m.activity_trail_distance_m, m.new_trail_distance_m);
}

/**
 * One trail line (format agreed 2026-12-15):
 *   some new ground:  🥾 South Downs Way: 8.2km (5.4km new) · 67% complete
 *   all new ground:   🥾 South Downs Way: 8.2km · 67% complete
 *   no new ground:    🥾 South Downs Way: 67% complete
 * "All new" is judged at the displayed precision, so "8.2km (8.2km new)"
 * can never appear.
 */
export function formatTrailLine(m: DescriptionTrail, unit: DistanceUnit): string {
  const label = unitLabel(unit);
  const progress = `${Math.round(m.completion_percentage)}% complete`;
  if (m.new_trail_distance_m <= NEW_GROUND_THRESHOLD_M) {
    return `🥾 ${m.name}: ${progress}`;
  }
  const covered = formatDist(coveredDistance(m), unit);
  const fresh = formatDist(m.new_trail_distance_m, unit);
  return covered === fresh
    ? `🥾 ${m.name}: ${covered}${label} · ${progress}`
    : `🥾 ${m.name}: ${covered}${label} (${fresh}${label} new) · ${progress}`;
}

/**
 * The whole block: one line per trail, ordered by distance covered on that
 * trail (longest first), then the footer. No leading/trailing blank lines —
 * separating it from other description text is the caller's job.
 */
export function buildTrailBlock(trails: DescriptionTrail[], unit: DistanceUnit, host: string): string {
  const sorted = [...trails].sort((a, b) => coveredDistance(b) - coveredDistance(a));
  return `${sorted.map((t) => formatTrailLine(t, unit)).join("\n")}\nTracked by ${host}`;
}

/**
 * Removes every My Trail Log block from a description, wherever it sits —
 * not just one anchored to the end. Some users run other apps (e.g.
 * summitbag, Wandrer) that also append to the same description; once
 * another app's text lands after one of our blocks, an end-anchored strip
 * could never find that block again, leaving it orphaned mid-description
 * while a fresh block kept getting appended after the other app's text.
 *
 * Recognises, in either km or mi:
 *   - the current format (formatTrailLine + "Tracked by mytraillog.com")
 *   - the previous per-mode formats ("Name: P% total · C/Tkm", "Name: +D.Dkm
 *     new trail", "Name: +D.Dkm new trail (P% total · C/Tkm)"), the older
 *     per-trail-line format ("Name: D.Dkm (P% total · C/Tkm)") and the
 *     legacy "🥾 My Trail Log" header format, all with a bare
 *     "mytraillog.com" footer
 *   - the odd "mytraillog . com" spacing/trailing characters of older writes
 * so a description written in any earlier format is replaced, not
 * duplicated. Blank-line gaps left behind are collapsed.
 */
export function stripTrailBlocks(description: string): string {
  return description
    .replace(
      /(?:🥾[^\n]*?:[ \t]*(?:\d+(?:\.\d+)?[ \t]*(?:km|mi)(?:[ \t]*\(\d+(?:\.\d+)?[ \t]*(?:km|mi)[ \t]+new\))?[ \t]*·[ \t]*)?\d+%[ \t]*complete[ \t]*\r?\n)+[ \t]*Tracked by[ \t]+(?:www\.)?mytraillog[ \t]*\.?[ \t]*com[^\n]*\n?/gi,
      ""
    )
    .replace(/🥾 My Trail Log[\s\S]*?(?=\r?\n\r?\n|$)/g, "")
    .replace(
      /(?:[^\n]+:\s*(?:\+?\d+(?:\.\d+)?\s*(?:km|mi)(?:\s*new trail)?(?:\s*\([^\n]*\))?|\d+%\s*total\s*·\s*\d+(?:\.\d+)?\/\d+(?:\.\d+)?\s*(?:km|mi))\n)+mytraillog\s*\.?\s*com[^\n]*\n?/gi,
      ""
    )
    .replace(/[ \t]*(?:\r?\n){2,}/g, "\n\n")
    .trim();
}
