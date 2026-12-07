/* Achieved push server — Cloudflare Worker + D1.
 *
 * The app syncs its reminder schedule here (activity name, goal name,
 * commitment time, Day 1 date and completed dates). Once a minute the cron
 * trigger sends a Web Push for every reminder that is due in the device's own
 * timezone, inside the activity's 30-day cycle, not yet completed that day,
 * and not already sent. Nothing else is stored.
 */
import { sendPush } from './webpush.js';
import { LIBRARY, planDay, pickActivity, socialProof, buildPayload, cleanPrefs } from './discoveries.js';

const DAYS = 30;
const CATCH_UP_MINUTES = 10;   // cron runs can be late; still send within this window
const MAX_REMINDERS = 200;
const PUSH_HOSTS = [
  'web.push.apple.com',
  'fcm.googleapis.com',
  'updates.push.services.mozilla.com',
];

// ---------------------------------------------------------------- helpers

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });

function corsHeaders(req, env) {
  const origin = req.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!allowed.includes(origin)) return null;
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

const isStr = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const isTime = (v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const isDateKey = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + 'T00:00:00Z'));

function isTimeZone(tz) {
  if (!isStr(tz, 64)) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

function allowedEndpoint(endpoint, env) {
  try {
    const u = new URL(endpoint);
    const extra = (env.EXTRA_PUSH_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (extra.includes(u.host)) return true; // local testing only
    return u.protocol === 'https:' && (PUSH_HOSTS.includes(u.hostname) || u.hostname.endsWith('.notify.windows.com'));
  } catch { return false; }
}

async function sha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Calendar date `n` days after a YYYY-MM-DD key (pure date math, no timezone). */
function addDays(key, n) {
  const [y, m, d] = key.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

/** Local date key and minutes-since-midnight for an instant in a timezone. */
function localNow(instant, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

const toMinutes = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

// ---------------------------------------------------------------- validation

function validSubscription(sub, env) {
  return sub && typeof sub === 'object'
    && isStr(sub.endpoint, 1000) && allowedEndpoint(sub.endpoint, env)
    && sub.keys && isStr(sub.keys.p256dh, 200) && isStr(sub.keys.auth, 100);
}

function cleanReminders(list) {
  if (!Array.isArray(list) || list.length > MAX_REMINDERS) return null;
  const out = [];
  for (const r of list) {
    if (!r || !isStr(r.activityId, 64) || !isStr(r.goalId, 64) || !isTime(r.time) || !isDateKey(r.startDate)) return null;
    const completed = Array.isArray(r.completedDates) ? r.completedDates.filter(isDateKey).slice(0, DAYS) : [];
    out.push({
      activityId: r.activityId,
      goalId: r.goalId,
      goalName: String(r.goalName || '').slice(0, 80),
      activityName: String(r.activityName || '').slice(0, 80),
      time: r.time,
      startDate: r.startDate,
      completedDates: completed,
    });
  }
  return out;
}

// ---------------------------------------------------------------- API

async function authDevice(env, deviceId, deviceSecret) {
  if (!isStr(deviceId, 64) || !isStr(deviceSecret, 128) || deviceSecret.length < 32) return { error: 'bad device' };
  const hash = await sha256Hex(deviceSecret);
  const row = await env.DB.prepare('SELECT secret_hash FROM devices WHERE id = ?').bind(deviceId).first();
  if (row && row.secret_hash !== hash) return { error: 'forbidden' };
  return { hash, exists: !!row };
}

async function handleSync(body, env, cors) {
  const auth = await authDevice(env, body.deviceId, body.deviceSecret);
  if (auth.error) return json({ error: auth.error }, auth.error === 'forbidden' ? 403 : 400, cors);
  if (!validSubscription(body.subscription, env)) return json({ error: 'bad subscription' }, 400, cors);
  if (!isTimeZone(body.timeZone)) return json({ error: 'bad timeZone' }, 400, cors);
  const reminders = cleanReminders(body.reminders);
  if (!reminders) return json({ error: 'bad reminders' }, 400, cors);

  const now = new Date().toISOString();
  const stmts = [
    env.DB.prepare(`INSERT INTO devices (id, secret_hash, subscription, time_zone, updated_at)
                    VALUES (?1, ?2, ?3, ?4, ?5)
                    ON CONFLICT(id) DO UPDATE SET subscription = ?3, time_zone = ?4, updated_at = ?5`)
      .bind(body.deviceId, auth.hash, JSON.stringify(body.subscription), body.timeZone, now),
    env.DB.prepare('DELETE FROM reminders WHERE device_id = ?').bind(body.deviceId),
    ...reminders.map((r) => env.DB.prepare(
      `INSERT INTO reminders (device_id, activity_id, goal_id, goal_name, activity_name, time, start_date, completed_dates)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(body.deviceId, r.activityId, r.goalId, r.goalName, r.activityName, r.time, r.startDate, JSON.stringify(r.completedDates))),
  ];
  // Daily Discoveries preferences (optional: older app versions don't send them).
  const prefs = cleanPrefs(body.discoveries);
  if (prefs) {
    stmts.push(env.DB.prepare(`INSERT INTO discovery_prefs (device_id, enabled, added, dismissed, updated_at)
                               VALUES (?1, ?2, ?3, ?4, ?5)
                               ON CONFLICT(device_id) DO UPDATE SET enabled = ?2, added = ?3, dismissed = ?4, updated_at = ?5`)
      .bind(body.deviceId, prefs.enabled ? 1 : 0, JSON.stringify(prefs.added), JSON.stringify(prefs.dismissed), now));
  }
  await env.DB.batch(stmts);
  return json({ ok: true, scheduled: reminders.length, discoveries: prefs ? prefs.enabled : undefined, syncedAt: now }, 200, cors);
}

async function handleUnregister(body, env, cors) {
  const auth = await authDevice(env, body.deviceId, body.deviceSecret);
  if (auth.error) return json({ error: auth.error }, auth.error === 'forbidden' ? 403 : 400, cors);
  await deleteDevice(env, body.deviceId);
  return json({ ok: true }, 200, cors);
}

async function deleteDevice(env, deviceId) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM reminders WHERE device_id = ?').bind(deviceId),
    env.DB.prepare('DELETE FROM sent WHERE device_id = ?').bind(deviceId),
    env.DB.prepare('DELETE FROM discovery_prefs WHERE device_id = ?').bind(deviceId),
    env.DB.prepare('DELETE FROM discovery_sent WHERE device_id = ?').bind(deviceId),
    env.DB.prepare('DELETE FROM devices WHERE id = ?').bind(deviceId),
  ]);
}

// ---------------------------------------------------------------- cron

export async function runDue(env, instant = new Date()) {
  if (!env.VAPID_PRIVATE_JWK || !env.VAPID_PUBLIC_KEY || !env.VAPID_SUBJECT) {
    // Misconfigured: claim nothing, so reminders are sent once the secret is set.
    console.error('runDue skipped: VAPID configuration missing');
    return { error: 'vapid-config-missing' };
  }
  const vapid = { publicKey: env.VAPID_PUBLIC_KEY, privateJwk: env.VAPID_PRIVATE_JWK, subject: env.VAPID_SUBJECT };
  const { results } = await env.DB.prepare(
    `SELECT r.*, d.subscription, d.time_zone FROM reminders r JOIN devices d ON d.id = r.device_id`).all();
  const report = { checked: results.length, sent: 0, skipped: 0, failed: 0, removed: 0 };
  const gone = new Set();

  for (const r of results) {
    if (gone.has(r.device_id)) continue;
    const local = localNow(instant, r.time_zone);
    const end = addDays(r.start_date, DAYS - 1);
    const due = toMinutes(r.time);
    const inCycle = local.date >= r.start_date && local.date <= end;
    const inWindow = local.minutes >= due && local.minutes < due + CATCH_UP_MINUTES;
    const completed = JSON.parse(r.completed_dates || '[]').includes(local.date);
    if (!inCycle || !inWindow || completed) { report.skipped++; continue; }

    // Claim (device, activity, date) atomically so overlapping runs never double-send.
    const claim = await env.DB.prepare(
      'INSERT OR IGNORE INTO sent (device_id, activity_id, date, sent_at) VALUES (?, ?, ?, ?)')
      .bind(r.device_id, r.activity_id, local.date, instant.toISOString()).run();
    if (!claim.meta || claim.meta.changes !== 1) { report.skipped++; continue; }

    const day = Math.round((Date.parse(local.date) - Date.parse(r.start_date)) / 86400000) + 1;
    const payload = {
      title: 'Your commitment starts now.',
      body: `${r.activity_name} · ${r.goal_name}\nHave you honoured today's commitment?`,
      tag: `${r.activity_id}:${local.date}`,
      url: `./#/a/${encodeURIComponent(r.goal_id)}/${encodeURIComponent(r.activity_id)}`,
      activityId: r.activity_id, goalId: r.goal_id, date: local.date, day,
    };
    try {
      const res = await sendPush(JSON.parse(r.subscription), payload, vapid);
      if (res.status === 404 || res.status === 410) {
        gone.add(r.device_id);
        await deleteDevice(env, r.device_id);
        report.removed++;
      } else if (res.status >= 200 && res.status < 300) {
        report.sent++;
      } else {
        throw new Error(`push service ${res.status} ${res.text}`);
      }
    } catch (err) {
      // Release the claim so the next run (still inside the window) retries.
      await env.DB.prepare('DELETE FROM sent WHERE device_id = ? AND activity_id = ? AND date = ?')
        .bind(r.device_id, r.activity_id, local.date).run();
      report.failed++;
      console.error('push failed', r.activity_id, String(err));
    }
  }

  // Housekeeping: forget send records older than 40 days.
  const cutoff = new Date(instant.getTime() - 40 * 86400000).toISOString();
  await env.DB.prepare('DELETE FROM sent WHERE sent_at < ?').bind(cutoff).run();
  return report;
}

// ---------------------------------------------------------------- Daily Discoveries

export async function runDiscoveries(env, instant = new Date()) {
  const report = { checked: 0, sent: 0, skipped: 0, failed: 0, removed: 0 };
  if (!env.VAPID_PRIVATE_JWK || !env.VAPID_PUBLIC_KEY || !env.VAPID_SUBJECT) return { error: 'vapid-config-missing' };
  const vapid = { publicKey: env.VAPID_PUBLIC_KEY, privateJwk: env.VAPID_PRIVATE_JWK, subject: env.VAPID_SUBJECT };
  const { results } = await env.DB.prepare(
    `SELECT p.device_id, p.added, p.dismissed, d.subscription, d.time_zone
       FROM discovery_prefs p JOIN devices d ON d.id = p.device_id WHERE p.enabled = 1`).all();
  const catchUp = LIBRARY.rules.catchUpMinutes;
  const nowMs = instant.getTime();

  for (const r of results) {
    report.checked++;
    const local = localNow(instant, r.time_zone);
    const plan = await planDay(r.device_id, local.date);
    const due = plan.find((p) => local.minutes >= p.minute && local.minutes < p.minute + catchUp);
    if (!due) continue;

    // What was already sent: today, and within the repeat/rolling windows.
    const since = new Date(nowMs - LIBRARY.rules.noRepeatDays * 86400000).toISOString();
    const { results: sent } = await env.DB.prepare(
      'SELECT date, slot, activity_id, sent_at FROM discovery_sent WHERE device_id = ? AND sent_at >= ?')
      .bind(r.device_id, since).all();
    if (sent.some((s) => s.date === local.date && s.slot === due.slot)) continue; // this window is done
    const delivered = sent.filter((s) => s.activity_id);
    const last24 = delivered.filter((s) => nowMs - Date.parse(s.sent_at) < 86400000);
    const lastAt = delivered.reduce((m, s) => Math.max(m, Date.parse(s.sent_at)), 0);
    const tooMany = last24.length >= LIBRARY.rules.maxPer24h;
    const tooSoon = lastAt && nowMs - lastAt < LIBRARY.rules.minGapMinutes * 60000;

    let activity = null;
    if (!tooMany && !tooSoon) {
      activity = await pickActivity({
        deviceId: r.device_id, date: local.date, slot: due.slot, now: nowMs,
        added: new Set(JSON.parse(r.added || '[]')),
        dismissed: JSON.parse(r.dismissed || '{}'),
        sentToday: new Set(delivered.filter((s) => s.date === local.date).map((s) => s.activity_id)),
        sentRecent: new Set(delivered.map((s) => s.activity_id)),
      });
    }
    // Claim the window atomically (a skipped window is recorded too, so it isn't retried every minute).
    const claim = await env.DB.prepare(
      'INSERT OR IGNORE INTO discovery_sent (device_id, date, slot, activity_id, sent_at) VALUES (?, ?, ?, ?, ?)')
      .bind(r.device_id, local.date, due.slot, activity ? activity.id : null, instant.toISOString()).run();
    if (!claim.meta || claim.meta.changes !== 1) continue;
    if (!activity) { report.skipped++; continue; }

    const countRow = await env.DB.prepare(
      'SELECT count(*) AS n FROM discovery_prefs p, json_each(p.added) j WHERE j.value = ?').bind(activity.id).first();
    const proof = socialProof(activity.id, countRow ? countRow.n : 0, local.date);
    const payload = buildPayload(activity, { date: local.date, slot: due.slot, instant, timeZone: r.time_zone, proof });
    try {
      const res = await sendPush(JSON.parse(r.subscription), payload, vapid);
      if (res.status === 404 || res.status === 410) { await deleteDevice(env, r.device_id); report.removed++; }
      else if (res.status >= 200 && res.status < 300) report.sent++;
      else throw new Error(`push service ${res.status} ${res.text}`);
    } catch (err) {
      // Release the claim so the next run (still inside the catch-up window) retries.
      await env.DB.prepare('DELETE FROM discovery_sent WHERE device_id = ? AND date = ? AND slot = ?')
        .bind(r.device_id, local.date, due.slot).run();
      report.failed++;
      console.error('discovery push failed', activity.id, String(err));
    }
  }
  const cutoff = new Date(nowMs - 40 * 86400000).toISOString();
  await env.DB.prepare('DELETE FROM discovery_sent WHERE sent_at < ?').bind(cutoff).run();
  return report;
}

// ---------------------------------------------------------------- entry

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/health') return json({ ok: true });
    // Local testing only: DEV_TEST_HOOKS is set in .dev.vars, never in production.
    if (env.DEV_TEST_HOOKS === '1' && url.pathname === '/__run-due') {
      const t = new Date(url.searchParams.get('time'));
      return json({ reminders: await runDue(env, t), discoveries: await runDiscoveries(env, t) });
    }
    const cors = corsHeaders(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: cors ? 204 : 403, headers: cors || {} });
    if (!cors) return json({ error: 'origin not allowed' }, 403);
    if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405, cors);

    let body;
    try {
      const text = await req.text();
      if (text.length > 100000) return json({ error: 'too large' }, 413, cors);
      body = JSON.parse(text);
    } catch {
      return json({ error: 'bad json' }, 400, cors);
    }
    try {
      if (url.pathname === '/sync') return await handleSync(body, env, cors);
      if (url.pathname === '/unregister') return await handleUnregister(body, env, cors);
    } catch (err) {
      // e.g. database unavailable: answer with CORS headers so the app can show the error.
      console.error('request failed', url.pathname, String(err && err.message || err));
      return json({ error: 'server error' }, 500, cors);
    }
    return json({ error: 'not found' }, 404, cors);
  },

  async scheduled(event, env, ctx) {
    const t = new Date(event.scheduledTime);
    ctx.waitUntil(runDue(env, t).then((r) => console.log('cron', JSON.stringify(r))));
    ctx.waitUntil(runDiscoveries(env, t).then((r) => console.log('discoveries', JSON.stringify(r)))
      .catch((err) => console.error('discoveries failed', String(err))));
  },
};
