/* Daily Discoveries: up to three tiny activities a day, one per window
 * (morning, afternoon, evening), each at a random time in the phone's own
 * timezone. The library and the rules live in /discoveries.json, shared with
 * the app.
 *
 * Randomness is seeded per device and day, so every cron run in a day agrees
 * on the same plan without storing it. What was actually sent is stored in
 * discovery_sent, and that is what the repetition rules are checked against.
 */
import LIBRARY from '../../discoveries.json';

export { LIBRARY };
export const SLOTS = ['morning', 'afternoon', 'evening'];
const BY_ID = new Map(LIBRARY.activities.map((a) => [a.id, a]));
export const isDiscoveryId = (id) => BY_ID.has(id);

const toMin = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

/** Minutes of the day inside quiet hours (which may wrap past midnight). */
export function isQuiet(minute, quiet = LIBRARY.quietHours) {
  if (!quiet) return false;
  const s = toMin(quiet.start), e = toMin(quiet.end);
  return s <= e ? minute >= s && minute < e : minute >= s || minute < e;
}

// ---------------------------------------------------------------- seeded randomness

async function seed(...parts) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('|')));
  return new DataView(d).getUint32(0);
}
function rng(seed32) { // mulberry32
  let a = seed32 >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The day's planned delivery minutes, one per window, each random within its
 * window, at least minGapMinutes after the previous one and outside quiet
 * hours. A window with no room left is skipped.
 */
export async function planDay(deviceId, date, lib = LIBRARY) {
  const rand = rng(await seed('plan', deviceId, date));
  const gap = lib.rules.minGapMinutes;
  const plan = [];
  let last = null;
  for (const slot of SLOTS) {
    const w = lib.windows[slot];
    const r = rand(); // drawn for every window so one skipped window doesn't shift the others
    if (!w) continue;
    const lo = Math.max(toMin(w.start), last === null ? 0 : last + gap);
    const hi = toMin(w.end); // exclusive
    if (lo >= hi) continue;
    const minute = lo + Math.floor(r * (hi - lo));
    if (isQuiet(minute, lib.quietHours)) continue;
    plan.push({ slot, minute });
    last = minute;
  }
  return plan;
}

/**
 * Pick an activity for a slot, or null when none is eligible.
 * - only activities recommended for this window
 * - never one the user has in their tracker (added)
 * - never one already sent today
 * - never one dismissed within dismissCooldownDays; later, a lower weight
 * - prefer ones not sent in the last noRepeatDays, when any are left
 */
export async function pickActivity({ deviceId, date, slot, added, dismissed, sentToday, sentRecent, now }, lib = LIBRARY) {
  const cooldownMs = lib.rules.dismissCooldownDays * 86400000;
  let eligible = lib.activities.filter((a) =>
    a.windows.includes(slot) && !added.has(a.id) && !sentToday.has(a.id) &&
    !(dismissed[a.id] && now - Date.parse(dismissed[a.id]) < cooldownMs));
  if (eligible.length === 0) return null;
  const fresh = eligible.filter((a) => !sentRecent.has(a.id));
  if (fresh.length) eligible = fresh;
  const weights = eligible.map((a) => (dismissed[a.id] ? lib.rules.dismissedWeight : 1));
  const total = weights.reduce((s, w) => s + w, 0);
  let x = rng(await seed('pick', deviceId, date, slot))() * total;
  for (let i = 0; i < eligible.length; i++) { x -= weights[i]; if (x < 0) return eligible[i]; }
  return eligible[eligible.length - 1];
}

/** Truthful social proof: a real count when enough devices added it, else neutral copy. */
export function socialProof(activityId, count, date, lib = LIBRARY) {
  const sp = lib.socialProof;
  if (count >= sp.minCount) return { text: sp.countTemplate.replace('{count}', String(count)), count };
  let h = 0;
  for (const ch of activityId + date) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return { text: sp.neutral[h % sp.neutral.length], count: 0 };
}

export function formatClock(instant, timeZone) {
  return new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' }).format(instant);
}

export function buildPayload(activity, { date, slot, instant, timeZone, proof }) {
  const time = formatClock(instant, timeZone);
  const hhmm = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .format(instant).replace(':', '');
  return {
    kind: 'discovery',
    title: 'Achieved · Daily Discovery',
    body: `${activity.instruction}\nIt’s ${time}. ${activity.nudge}\n${proof.text}`,
    tag: `discovery:${date}:${slot}`,
    url: `./#/discover/${encodeURIComponent(activity.id)}/${hhmm}/${proof.count}`,
    activityId: activity.id, date, slot, time,
  };
}

// ---------------------------------------------------------------- validation (sync)

/** Clean the app's discovery preferences, or null when absent/invalid. */
export function cleanPrefs(d) {
  if (!d || typeof d !== 'object') return null;
  const added = Array.isArray(d.added) ? [...new Set(d.added.filter(isDiscoveryId))] : [];
  const dismissed = {};
  if (d.dismissed && typeof d.dismissed === 'object') {
    for (const [id, at] of Object.entries(d.dismissed)) {
      if (isDiscoveryId(id) && typeof at === 'string' && !Number.isNaN(Date.parse(at))) dismissed[id] = new Date(at).toISOString();
    }
  }
  return { enabled: d.enabled === true, added, dismissed };
}
