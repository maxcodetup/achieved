/* ==========================================================================
   Achieved
   A goal is achieved through activities.
   An activity is achieved through 30 days of deliberate action.

   Data model (stored in localStorage under STORAGE_KEY):
   {
     version: 1,
     goals: [
       { id, name, activities: [ { id, name, days: [bool × 30],
           time?: 'HH:MM' | null,          // commitment time (local clock)
           startDate?: 'YYYY-MM-DD' | null, // local calendar date of Day 1
           completions?: { [day]: { at, timeZone, offsetMinutes, activityDate,
                                    scheduledTime, late } } } ] }
     ]
   }
   An activity with a time AND a start date is "scheduled": its days map to
   calendar dates and completion is locked until the commitment time.
   Activities without a time keep the original free-counter behaviour.

   History (stored separately under HISTORY_KEY, append-only):
   {
     version: 1,
     startedAt: ISO time history recording began,
     seq: last sequence number,
     events: [ { id, seq, at, category, type, source, goalId, goalName,
                 activityId?, activityName?, day?, from?, to?, ... } ]
   }
   category: 'completion' | 'goal' | 'activity' | 'commitment'
   source:   'manual' | 'automatic' | 'import'
   ========================================================================== */

(() => {
  'use strict';

  const STORAGE_KEY = 'achieved:data';
  const HISTORY_KEY = 'achieved:history';
  const SCHEMA_VERSION = 1;
  const DAYS = 30;
  const MAX_NAME = 80;

  const app = document.getElementById('app');
  let noticeTimer = null;

  // ------------------------------------------------------------------------
  // Utilities
  // ------------------------------------------------------------------------

  function uid() {
    // crypto.randomUUID only exists in secure contexts (https / localhost).
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    const rand = window.crypto && window.crypto.getRandomValues
      ? Array.from(window.crypto.getRandomValues(new Uint32Array(2)), (n) => n.toString(36)).join('')
      : Math.random().toString(36).slice(2);
    return Date.now().toString(36) + '-' + rand;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function cleanName(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
  }

  // ------------------------------------------------------------------------
  // Local date & time (always the device's own clock and timezone)
  // ------------------------------------------------------------------------

  const pad2 = (n) => String(n).padStart(2, '0');
  const isTime = (v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  function isDateKey(v) {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const [y, m, d] = v.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
  }
  const dateKey = (dt) => `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
  const todayKey = (now = new Date()) => dateKey(now);

  /** Local calendar date of day `index` (0-based). Built from y/m/d parts, so DST never shifts it. */
  function dayDateKey(startKey, index) {
    const [y, m, d] = startKey.split('-').map(Number);
    return dateKey(new Date(y, m - 1, d + index));
  }

  /** The local moment a day unlocks: its calendar date at the commitment time. */
  function unlockAt(startKey, index, time) {
    const [y, m, d] = startKey.split('-').map(Number);
    const [hh, mm] = time.split(':').map(Number);
    return new Date(y, m - 1, d + index, hh, mm, 0, 0);
  }

  function fmtClock(time) {
    const [hh, mm] = time.split(':').map(Number);
    return new Date(2000, 0, 1, hh, mm).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  }
  function fmtDayKey(key, withYear) {
    const [y, m, d] = key.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString('en-US',
      withYear ? { month: 'long', day: 'numeric', year: 'numeric' } : { month: 'short', day: 'numeric' });
  }

  function timeZoneInfo(now = new Date()) {
    let timeZone = '';
    try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (_) { /* ignore */ }
    return { timeZone, offsetMinutes: -now.getTimezoneOffset() };
  }

  // ------------------------------------------------------------------------
  // Persistence
  // ------------------------------------------------------------------------

  function emptyState() {
    return { version: SCHEMA_VERSION, goals: [] };
  }

  /** Coerce anything loaded from storage into a valid state, never throwing. */
  function normalize(data) {
    const state = emptyState();
    const goals = data && Array.isArray(data.goals) ? data.goals : [];
    const seen = new Set();
    const safeId = (id) => {
      let v = typeof id === 'string' && id ? id : uid();
      while (seen.has(v)) v = uid();
      seen.add(v);
      return v;
    };

    for (const g of goals) {
      if (!g || typeof g !== 'object') continue;
      const goal = {
        id: safeId(g.id),
        name: cleanName(g.name) || 'Untitled goal',
        activities: [],
      };
      const acts = Array.isArray(g.activities) ? g.activities : [];
      for (const a of acts) {
        if (!a || typeof a !== 'object') continue;
        const src = Array.isArray(a.days) ? a.days : [];
        const days = Array.from({ length: DAYS }, (_, i) => src[i] === true);
        const completions = {};
        if (a.completions && typeof a.completions === 'object') {
          for (const [k, v] of Object.entries(a.completions)) {
            const d = Number(k);
            if (Number.isInteger(d) && d >= 1 && d <= DAYS && days[d - 1] && v && typeof v === 'object') completions[d] = v;
          }
        }
        goal.activities.push({
          id: safeId(a.id),
          name: cleanName(a.name) || 'Untitled activity',
          days,
          time: isTime(a.time) ? a.time : null,
          startDate: isDateKey(a.startDate) ? a.startDate : null,
          completions,
        });
      }
      state.goals.push(goal);
    }
    return state;
  }

  function load() {
    let raw = null;
    try {
      raw = localStorage.getItem(STORAGE_KEY);
    } catch (err) {
      notice('Storage is unavailable. Changes will not be saved.');
      return emptyState();
    }
    if (raw == null) return emptyState();
    try {
      return normalize(JSON.parse(raw));
    } catch (err) {
      // Never silently destroy data: keep the unreadable copy aside.
      try { localStorage.setItem(STORAGE_KEY + ':unreadable:' + Date.now(), raw); } catch (_) { /* ignore */ }
      notice('Saved data could not be read. A copy was kept aside.');
      return emptyState();
    }
  }

  /**
   * Apply a change (and the history events it logs), persist both, and roll
   * everything back if persisting fails, so the screen never shows something
   * that isn't actually saved and history never records something that
   * didn't happen.
   */
  function commit(mutate, opts = {}) {
    const snapshot = JSON.stringify(state);
    const eventCount = historyLog.events.length;
    const seq = historyLog.seq;
    const rollback = () => {
      state = JSON.parse(snapshot);
      historyLog.events.length = eventCount; // drop only the unsaved new events
      historyLog.seq = seq;
      render();
    };

    mutate();

    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (err) {
      rollback();
      notice('Could not save. Your device storage may be full.');
      return false;
    }
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(historyLog));
    } catch (err) {
      try { localStorage.setItem(STORAGE_KEY, snapshot); } catch (_) { /* ignore */ }
      rollback();
      notice('Could not save. Your device storage may be full.');
      return false;
    }
    if (opts.sync !== false) scheduleSync();
    return true;
  }

  // ------------------------------------------------------------------------
  // History: append-only event log
  // ------------------------------------------------------------------------

  const CATEGORIES = [
    { key: 'completion', title: 'Task completion history', desc: 'Days completed, missed and corrected' },
    { key: 'goal', title: 'Goal updates history', desc: 'Goal created, renamed or deleted' },
    { key: 'activity', title: 'Activity updates history', desc: 'Activities added, renamed or deleted' },
    { key: 'commitment', title: 'Commitment history', desc: 'Commitment times, start dates and 30-day cycles' },
  ];
  const CATEGORY_KEYS = CATEGORIES.map((c) => c.key);

  let historyLog = null;

  function emptyHistory() {
    return { version: 1, startedAt: new Date().toISOString(), seq: 0, events: [] };
  }

  /** Returns the stored log, or null when there is none yet (or it was unreadable). */
  function loadHistory() {
    let raw = null;
    try { raw = localStorage.getItem(HISTORY_KEY); } catch (err) { return null; }
    if (raw == null) return null;
    try {
      const data = JSON.parse(raw);
      const events = (Array.isArray(data.events) ? data.events : []).filter(
        (e) => e && typeof e === 'object' && typeof e.id === 'string' && CATEGORY_KEYS.includes(e.category)
      );
      const maxSeq = events.reduce((m, e) => Math.max(m, Number(e.seq) || 0), 0);
      return {
        version: 1,
        startedAt: typeof data.startedAt === 'string' ? data.startedAt : new Date().toISOString(),
        seq: Math.max(Number(data.seq) || 0, maxSeq),
        events,
      };
    } catch (err) {
      try { localStorage.setItem(HISTORY_KEY + ':unreadable:' + Date.now(), raw); } catch (_) { /* ignore */ }
      notice('History could not be read. A copy was kept aside.');
      return null;
    }
  }

  /** Append one event. Must be called inside commit() so it is saved or rolled back. */
  function logEvent(fields) {
    historyLog.seq += 1;
    historyLog.events.push(Object.assign(
      { id: uid(), seq: historyLog.seq, at: new Date().toISOString(), source: 'manual' },
      fields
    ));
  }

  const goalRef = (goal) => ({ goalId: goal.id, goalName: goal.name });
  const activityRef = (goal, activity) =>
    ({ goalId: goal.id, goalName: goal.name, activityId: activity.id, activityName: activity.name });

  /**
   * First run with history: record what already exists as a clearly marked
   * baseline. Nothing about *when* earlier actions happened is known, so no
   * earlier timestamps are invented; every baseline event carries the time
   * of the import itself and source 'import'.
   */
  function createBaseline() {
    historyLog = emptyHistory();
    for (const goal of state.goals) {
      logEvent(Object.assign({ category: 'goal', type: 'imported', source: 'import',
        activityCount: goal.activities.length }, goalRef(goal)));
      for (const activity of goal.activities) {
        const ref = activityRef(goal, activity);
        const doneDays = activity.days.map((d, i) => (d ? i + 1 : 0)).filter(Boolean);
        logEvent(Object.assign({ category: 'activity', type: 'imported', source: 'import' }, ref));
        if (doneDays.length) {
          logEvent(Object.assign({ category: 'completion', type: 'imported', source: 'import', days: doneDays }, ref));
        }
        logEvent(Object.assign({ category: 'commitment', type: 'imported', source: 'import',
          completed: doneDays.length }, ref));
      }
    }
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(historyLog));
    } catch (err) {
      notice('History could not be saved. Your device storage may be full.');
    }
  }

  let state = load();
  historyLog = loadHistory();
  if (!historyLog) createBaseline();

  // Ask the browser to treat our storage as persistent (best effort).
  if (navigator.storage && typeof navigator.storage.persist === 'function') {
    navigator.storage.persist().catch(() => {});
  }

  // Keep multiple open tabs in sync.
  window.addEventListener('storage', (e) => {
    if (e.key === 'achieved:insight') { insight = loadInsight(); render(); return; }
    if (e.key === STORAGE_KEY || e.key === HISTORY_KEY) {
      state = load();
      historyLog = loadHistory() || historyLog;
      render();
    }
  });

  // ------------------------------------------------------------------------
  // Lookups
  // ------------------------------------------------------------------------

  const findGoal = (goalId) => state.goals.find((g) => g.id === goalId);

  function findActivity(goalId, activityId) {
    const goal = findGoal(goalId);
    return goal ? goal.activities.find((a) => a.id === activityId) : undefined;
  }

  const countDone = (activity) => activity.days.reduce((n, d) => n + (d ? 1 : 0), 0);

  const isScheduled = (a) => !!(a && isTime(a.time) && isDateKey(a.startDate));

  /**
   * The single source of truth for whether a day can change, used by both the
   * UI and the completion logic:
   *   'free'   – activity has no commitment time (original behaviour)
   *   'future' – the day's date hasn't come yet
   *   'locked' – it's the day, but before the commitment time
   *   'open'   – it's the day, at or after the commitment time
   *   'past'   – the day's date has passed (changes are retrospective corrections)
   */
  function dayStatus(a, index, now = new Date()) {
    if (!isScheduled(a)) return 'free';
    const key = dayDateKey(a.startDate, index);
    const today = todayKey(now);
    if (key > today) return 'future';
    if (key < today) return 'past';
    return now < unlockAt(a.startDate, index, a.time) ? 'locked' : 'open';
  }

  /** Index of today's day in the activity's cycle, or -1 when outside it. */
  function todayIndex(a, now = new Date()) {
    if (!isScheduled(a)) return -1;
    const today = todayKey(now);
    for (let i = 0; i < DAYS; i++) if (dayDateKey(a.startDate, i) === today) return i;
    return -1;
  }

  // ------------------------------------------------------------------------
  // Rendering
  // ------------------------------------------------------------------------

  const ICON_MORE =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.9"/><circle cx="12" cy="12" r="1.9"/><circle cx="19" cy="12" r="1.9"/></svg>';
  const ICON_PLUS =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';

  function countHtml(done) {
    return `<b>${done}</b>/${DAYS}`;
  }

  function dayCell(activity, i, now) {
    const on = activity.days[i];
    const st = dayStatus(activity, i, now);
    const cls = ['day'];
    if (on) cls.push('done');
    let label = `Day ${i + 1}`;
    if (st !== 'free') {
      const key = dayDateKey(activity.startDate, i);
      label += `, ${fmtDayKey(key)}`;
      const c = activity.completions && activity.completions[i + 1];
      if (on && c && c.late) { cls.push('late'); label += ', completed late'; }
      if (st === 'future') { cls.push('future'); label += ', upcoming'; }
      if (st === 'locked' || st === 'open') cls.push('today');
      if (st === 'locked' && !on) { cls.push('locked'); label += `, locked until ${fmtClock(activity.time)}`; }
      if (st === 'past' && !on) { cls.push('missed'); label += ', missed'; }
    }
    return `<button type="button" class="${cls.join(' ')}" data-action="toggle" data-day="${i}" ` +
      `aria-pressed="${on}" aria-label="${escapeHtml(label)}">${i + 1}</button>`;
  }

  /** "6:00 AM · Day 4 · Unlocks at 6:00 AM" style line for scheduled activities. */
  function scheduleLine(activity, now) {
    if (!isScheduled(activity)) return '';
    const time = fmtClock(activity.time);
    const today = todayKey(now);
    const first = activity.startDate;
    const last = dayDateKey(first, DAYS - 1);
    let status;
    if (today < first) status = `Starts ${fmtDayKey(first)}`;
    else if (today > last) status = `Ended ${fmtDayKey(last)}`;
    else {
      const i = todayIndex(activity, now);
      const st = dayStatus(activity, i, now);
      status = activity.days[i] ? `Day ${i + 1} · Completed today`
        : st === 'locked' ? `Day ${i + 1} · Unlocks at ${time}`
        : `Day ${i + 1} · Open now`;
      if (!activity.days[i] && st === 'open') {
        status += ' <button type="button" class="sched-action" data-action="complete-today">Mark complete</button>';
      }
    }
    return `<p class="activity-sched"><span class="sched-time">${time}</span><span class="sched-status">${status}</span></p>`;
  }

  function renderActivity(goal, activity) {
    const done = countDone(activity);
    const now = new Date();
    let cells = '';
    for (let i = 0; i < DAYS; i++) cells += dayCell(activity, i, now);
    return `
      <div class="activity" data-activity-id="${escapeHtml(activity.id)}">
        <div class="activity-head">
          <h3 class="activity-name">${escapeHtml(activity.name)}</h3>
          <span class="activity-count${done === DAYS ? ' complete' : ''}" aria-label="${done} of ${DAYS} days">${countHtml(done)}</span>
          <button type="button" class="menu-btn" data-action="activity-menu" aria-label="Options for ${escapeHtml(activity.name)}">${ICON_MORE}</button>
        </div>
        ${scheduleLine(activity, now)}
        ${planLineHtml(activity)}
        <div class="days" role="group" aria-label="${escapeHtml(activity.name)}: 30 days">${cells}</div>
        ${behaviourCardHtml(goal, activity)}
      </div>`;
  }

  /**
   * Consistency of one activity, counted in activity-days (one per activity per
   * date), from the same day classification the 30-day grid uses (dayStatus):
   *   completed – a completed day on or after the activity's first eligible date
   *   missed    – a day on or after it whose local calendar date has ended uncompleted
   * Never counted: future days; today while it is still pending (today counts
   * once it is completed, or as missed after it ends); days before Day 1; and
   * days dated before the activity was added, so choosing a past Day 1 never
   * creates retroactive misses (or retroactive credit). Activities without a
   * commitment time have no dates, so a miss can't be known: their completed
   * days are reported separately (unscheduledDone) and excluded from the rate.
   */
  function activityStats(a, now = new Date()) {
    if (!isScheduled(a)) return { completed: 0, missed: 0, unscheduledDone: countDone(a) };
    const since = trackedSince(a);
    const firstDate = since ? todayKey(new Date(since)) : '';
    let completed = 0, missed = 0;
    for (let i = 0; i < DAYS; i++) {
      const st = dayStatus(a, i, now);
      if (st === 'future') break;
      if (dayDateKey(a.startDate, i) < firstDate) continue;
      if (a.days[i]) completed++;
      else if (st === 'past') missed++;
    }
    return { completed, missed, unscheduledDone: 0 };
  }

  /**
   * Overall Consistency of a goal: completed ÷ eligible activity-days across all
   * of its current activities, where eligible = completed + missed. Five
   * activities on one date are five commitments. Deleted activities leave the
   * goal (their deletion dialog says their progress is deleted); History keeps
   * their record. pct is null when nothing is eligible yet ("Not started yet").
   */
  function goalStats(goal, now = new Date()) {
    let completed = 0, missed = 0, unscheduledDone = 0;
    for (const a of goal.activities) {
      const s = activityStats(a, now);
      completed += s.completed; missed += s.missed; unscheduledDone += s.unscheduledDone;
    }
    const total = completed + missed;
    let pct = null;
    if (total > 0) {
      // 100% only when every eligible commitment was fulfilled, 0% only when none
      // was: rounding never turns 199 of 200 into 100%, or 1 of 300 into 0%.
      pct = completed === total ? 100 : completed === 0 ? 0
        : Math.min(99, Math.max(1, Math.round((completed / total) * 100)));
    }
    // checkIns: every completed day shown on the Completed card, timed or not.
    return { total, completed, missed, unscheduledDone, checkIns: completed + unscheduledDone, pct };
  }

  const pctText = (s) => (s.pct === null ? '' : s.pct + '%');

  /** "14 of 23 eligible activity-day commitments fulfilled." or the not-started line. */
  function consistencyNote(s) {
    if (s.pct === null) {
      return s.unscheduledDone > 0 ? '' : 'Consistency appears once a day is completed or has ended.';
    }
    const text = `${s.completed} of ${s.total} eligible activity-day ${s.total === 1 ? 'commitment' : 'commitments'} fulfilled.`;
    return s.unscheduledDone > 0 ? text + ' Activities without a commitment time aren’t included.' : text;
  }

  // ------------------------------------------------------------------------
  // StartNowCard: the animated "Not started yet" card (CSS keyframes + SVG only).
  // One 7s loop (--sn-cycle): text, a boxer knocks a bag off its chain, "Start now.",
  // back to text. Static under reduced motion; paused offscreen (watchStartCards).
  // ------------------------------------------------------------------------

  const START_NOW_TEXT = {
    title: 'Not started yet',
    sub: 'Mark today as your beginning.',
    go: 'Start now.',
    hint: 'Tap to begin',
  };
  let snSeq = 0;

  function startNowCardHtml({ title, sub, go, hint }) {
    const n = ++snSeq; // unique gradient ids per instance
    const id = (k) => `sn-${k}-${n}`;
    const label = `${title}. ${sub}`;
    return `<div class="sn-card" data-state="idle" role="img" aria-label="${escapeHtml(label)}">
  <svg viewBox="0 0 400 232" aria-hidden="true" focusable="false">
    <defs>
      <radialGradient id="${id('gl')}" cx="38%" cy="58%" r="55%"><stop offset="0" stop-color="#bfe8c2" stop-opacity=".22"/><stop offset="1" stop-color="#bfe8c2" stop-opacity="0"/></radialGradient>
      <linearGradient id="${id('top')}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f45a42"/><stop offset="1" stop-color="#ef4a8c"/></linearGradient>
      <linearGradient id="${id('leg')}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#d4f19a"/><stop offset="1" stop-color="#6fc0d3"/></linearGradient>
      <linearGradient id="${id('bg2')}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#8fb3f3"/><stop offset="1" stop-color="#1414a0"/></linearGradient>
    </defs>
    <rect class="sn-glow" width="400" height="232" fill="url(#${id('gl')})"/>
    <g transform="translate(-40 0)">
      <g class="sn-scene">
        <ellipse cx="124" cy="212" rx="46" ry="5" fill="#000" opacity=".35"/>
        <g class="sn-bag">
          <g fill="none" stroke="#1c2620" stroke-width="2.2">
            <ellipse cx="272" cy="16" rx="3" ry="5"/><ellipse cx="272" cy="25" rx="5" ry="3"/>
            <path d="M268 29 L256 40 M276 29 L288 40"/>
          </g>
          <circle cx="272" cy="9" r="3.6" fill="#0f1411"/>
          <rect x="242" y="38" width="60" height="156" rx="30" fill="url(#${id('bg2')})"/>
          <path d="M242 70 V68 a30 30 0 0 1 60 0 V70 Z" fill="#1c2620"/>
          <path d="M242 164 h60 v0 a30 30 0 0 1 -60 0 Z" fill="#1c2620"/>
          <rect x="262" y="68" width="11" height="16" fill="#1c2620"/>
          <rect x="266" y="148" width="11" height="18" fill="#1c2620"/>
        </g>
        <g class="sn-body">
          <path d="M110 90 L120 108 L140 80" fill="none" stroke="#efb08b" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/>
          <path d="M104 126 L126 126 L112 200 L90 198 Z" fill="url(#${id('leg')})"/>
          <path d="M96 186 q4 6 10 4 M100 170 q4 4 8 2" stroke="#1c2620" stroke-width="1.2" fill="none"/>
          <rect x="90" y="196" width="22" height="6" rx="2" fill="#1c2620"/>
          <path d="M92 202 h16 q14 0 16 8 h-34 Z" fill="#f2b691"/>
          <path d="M116 124 L142 124 L158 196 L136 199 Z" fill="#e4f58a"/>
          <path d="M126 140 L150 150" stroke="#1c2620" stroke-width="1.2"/>
          <rect x="136" y="195" width="22" height="6" rx="2" fill="#1c2620"/>
          <path d="M138 201 h16 q14 0 16 8 h-34 Z" fill="#f2b691"/>
          <path d="M100 120 L146 120 L146 138 L100 136 Z" fill="#e4f58a"/>
          <path d="M100 84 Q102 76 112 78 L136 78 Q144 80 144 90 L146 124 L100 124 Z" fill="#f2b48f"/>
          <path d="M106 84 Q120 92 136 82 L142 124 L102 124 Z" fill="url(#${id('top')})"/>
          <rect x="120" y="68" width="10" height="14" fill="#f2b48f"/>
          <circle cx="130" cy="60" r="14" fill="#f2b48f"/>
          <path d="M115 60 Q113 42 131 44 Q143 46 142 54 Q132 51 126 54 L124 66 Q116 68 115 60 Z" fill="#111"/>
          <path d="M137 59 h4" stroke="#1c2620" stroke-width="1.6" stroke-linecap="round"/>
          <ellipse cx="148" cy="76" rx="11" ry="10" fill="#3e5ce0"/>
          <path d="M146 72 q4 2 4 7" stroke="#1c2620" stroke-width="1.2" fill="none"/>
          <rect class="sn-arm" x="128" y="83" width="96" height="12" rx="6" fill="#efb08b"/>
          <g class="sn-fist">
            <rect x="149" y="80" width="6" height="18" rx="2" fill="#8fb0ff"/>
            <ellipse cx="164" cy="89" rx="12" ry="11" fill="#3e5ce0"/>
            <path d="M160 84 q6 1 7 9" stroke="#1c2620" stroke-width="1.2" fill="none"/>
          </g>
        </g>
        <g class="sn-burst" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round"><path d="M244 76 l10 -10 M248 89 l16 0 M244 102 l10 10"/></g>
        <g class="sn-snap" stroke="#bfe8c2" stroke-width="2" stroke-linecap="round"><path d="M272 2 l-6 -6 M272 2 l6 -6 M266 6 l-8 0 M278 6 l8 0"/></g>
      </g>
    </g>
  </svg>
  <div class="sn-copy"><b>${escapeHtml(title)}</b><span>${escapeHtml(sub)}</span></div>
  <div class="sn-go" aria-hidden="true"><b>${escapeHtml(go)}</b><span>${escapeHtml(hint)}</span></div>
</div>`;
  }

  /** Pause StartNowCard loops while offscreen or the app is hidden (saves battery). */
  const snVisible = new WeakMap();
  const snApply = (c) => { c.dataset.paused = String(document.hidden || !snVisible.get(c)); };
  const snObserver = 'IntersectionObserver' in window
    ? new IntersectionObserver((es) => es.forEach((e) => { snVisible.set(e.target, e.isIntersecting); snApply(e.target); }), { threshold: 0.1 })
    : null;
  function watchStartCards() {
    if (!snObserver) return;
    snObserver.disconnect();
    document.querySelectorAll('.sn-card').forEach((c) => {
      if (!snVisible.has(c)) snVisible.set(c, true);
      snApply(c);
      snObserver.observe(c);
    });
  }
  document.addEventListener('visibilitychange', () => document.querySelectorAll('.sn-card').forEach(snApply));

  /** Tapping the card: the existing "mark today" flow (confirmation sheet, or why today can't be marked). */
  function startNow(goalId) {
    const goal = findGoal(goalId);
    if (!goal || !goal.activities.length) return;
    const dayFor = (a) => {
      if (!isScheduled(a)) return a.days.findIndex((d) => !d); // plain counters: the first open day
      const i = todayIndex(a);
      return i >= 0 ? i : 0; // before Day 1: toggleDay explains when it starts
    };
    if (goal.activities.length === 1) {
      const a = goal.activities[0];
      return toggleDay(goalId, a.id, dayFor(a));
    }
    openSheet({
      title: 'Mark today for which activity?',
      message: goal.name,
      actions: goal.activities.map((a) => ({ label: a.name, run: () => toggleDay(goalId, a.id, dayFor(a)) }))
        .concat([{ label: 'Cancel', style: 'cancel' }]),
    });
  }

  /**
   * "Not started yet" when nothing has been completed or genuinely missed (only
   * upcoming days, including today while it's in progress). Derived from the
   * activity data every time, never stored.
   */
  const notStarted = (s) => s.completed === 0 && s.missed === 0 && !s.unscheduledDone;

  /** The second card: an invitation to begin, or the Missed count. */
  function secondStatHtml(s) {
    if (notStarted(s)) {
      return `
          <button type="button" class="sn-tap" data-action="start-now" data-stat-card="start">${startNowCardHtml(START_NOW_TEXT)}</button>`;
    }
    return `
          <div class="stat stat-missed" data-stat-card="missed">
            <span class="stat-num" data-stat="missed">${s.missed}</span>
            <span class="stat-label">Missed</span>
            <span class="stat-sub">Activity-days missed</span>
          </div>`;
  }

  function renderGoalSummary(goal) {
    if (goal.activities.length === 0) return '';
    const s = goalStats(goal);
    return `
      <div class="goal-summary">
        <div class="stat-grid">
          <div class="stat stat-done">
            <span class="stat-num" data-stat="completed">${s.checkIns}</span>
            <span class="stat-label">Completed</span>
            <span class="stat-sub">Activity-days fulfilled</span>
          </div>
          ${secondStatHtml(s)}
        </div>
        <div class="fulfil">
          <div class="fulfil-row">
            <span>Overall Consistency</span>
            <span class="fulfil-pct${s.pct === null ? ' pending' : ''}" data-stat="pct-row">${s.pct === null ? 'Not started yet' : s.pct + '%'}</span>
          </div>
          <div class="bar" role="progressbar" aria-label="Overall Consistency" aria-valuemin="0" aria-valuemax="100"${s.pct === null ? ' aria-valuetext="Not started yet"' : ` aria-valuenow="${s.pct}"`}>
            <div class="bar-fill" style="width:${s.pct || 0}%"></div>
          </div>
          <p class="fulfil-note" data-stat="note"${consistencyNote(s) ? '' : ' hidden'}>${escapeHtml(consistencyNote(s))}</p>
        </div>
      </div>`;
  }

  /** Refresh a goal's summary numbers in place (keeps the bar animation). */
  function updateGoalSummary(goalEl, goal) {
    const s = goalStats(goal);
    // Swap the second card in place when the goal moves between "not started" and "missed".
    const card = goalEl.querySelector('[data-stat-card]');
    if (card && card.dataset.statCard !== (notStarted(s) ? 'start' : 'missed')) {
      const sn = card.querySelector('.sn-card');
      if (sn) sn.dataset.state = 'started'; // stop the loop at once
      card.outerHTML = secondStatHtml(s).trim();
      watchStartCards();
    }
    goalEl.querySelectorAll('[data-stat="completed"]').forEach((el) => { el.textContent = s.checkIns; });
    goalEl.querySelectorAll('[data-stat="missed"]').forEach((el) => { el.textContent = s.missed; });
    goalEl.querySelectorAll('[data-stat="pct"]').forEach((el) => { el.textContent = pctText(s); });
    goalEl.querySelectorAll('[data-stat="pct-row"]').forEach((el) => {
      el.textContent = s.pct === null ? 'Not started yet' : s.pct + '%';
      el.classList.toggle('pending', s.pct === null);
    });
    goalEl.querySelectorAll('[data-stat="note"]').forEach((el) => { el.textContent = consistencyNote(s); el.hidden = !el.textContent; });
    const bar = goalEl.querySelector('.bar');
    if (bar) {
      if (s.pct === null) { bar.removeAttribute('aria-valuenow'); bar.setAttribute('aria-valuetext', 'Not started yet'); }
      else { bar.setAttribute('aria-valuenow', s.pct); bar.removeAttribute('aria-valuetext'); }
      bar.querySelector('.bar-fill').style.width = (s.pct || 0) + '%';
    }
  }

  function renderGoal(goal) {
    const n = goal.activities.length;
    const meta = n === 0 ? 'No activities yet' : n === 1 ? '1 activity' : `${n} activities`;
    const pct = n === 0 ? '' : `<span class="goal-pct" data-stat="pct" aria-label="Overall Consistency">${pctText(goalStats(goal))}</span>`;
    return `
      <section class="goal" data-goal-id="${escapeHtml(goal.id)}">
        <div class="goal-head">
          <div class="goal-top">
            <div class="goal-titles">
              <h2 class="goal-name">${escapeHtml(goal.name)}</h2>
              <p class="goal-meta">${meta}</p>
            </div>
            ${pct}
            <button type="button" class="menu-btn" data-action="goal-menu" aria-label="Options for ${escapeHtml(goal.name)}">${ICON_MORE}</button>
          </div>
          ${renderGoalSummary(goal)}
        </div>
        ${goal.activities.map((a) => renderActivity(goal, a)).join('')}
        <button type="button" class="add-activity" data-action="add-activity">${ICON_PLUS}Add Activity</button>
      </section>`;
  }

  function renderHome() {
    if (state.goals.length === 0) {
      app.innerHTML = `
        <div class="empty">
          <h2>No goals yet</h2>
          <p>Set a goal, add the activities that will get you there, and mark each day you act.</p>
          <button type="button" class="primary-btn" data-action="new-goal">New Goal</button>
        </div>`;
      return;
    }
    cardCache = currentCard(); // one behavioural card at most, worked out once per render
    app.innerHTML = `<div id="reminder-slot">${bannerHtml()}</div><div id="discover-slot">${discoveryBannerHtml()}</div>` +
      state.goals.map(renderGoal).join('');
    cardCache = null;
    watchStartCards();
  }


  // ------------------------------------------------------------------------
  // Routing:  #/ (home) → #/history → #/history/<goalId> → #/history/<goalId>/<category>
  // ------------------------------------------------------------------------

  const ICON_HISTORY =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/></svg>';
  const ICON_BACK =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>';
  const ICON_CHEVRON =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';

  const topbarInner = document.querySelector('.topbar-inner');

  function getRoute() {
    const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map((p) => {
      try { return decodeURIComponent(p); } catch (_) { return p; }
    });
    if (parts[0] === 'a' && parts[1] && parts[2]) return { view: 'focus', goalId: parts[1], activityId: parts[2] };
    if (parts[0] === 'discover' && parts[1]) {
      return { view: 'discover', id: parts[1], time: /^\d{4}$/.test(parts[2] || '') ? parts[2] : null, count: Number(parts[3]) || 0 };
    }
    if (parts[0] === 'insights') return { view: 'insights' };
    if (parts[0] !== 'history') return { view: 'home' };
    if (!parts[1]) return { view: 'goals' };
    if (!parts[2] || !CATEGORY_KEYS.includes(parts[2])) return { view: 'goal', goalId: parts[1] };
    return { view: 'category', goalId: parts[1], category: parts[2] };
  }

  const hrefGoals = () => '#/history';
  const hrefGoal = (goalId) => '#/history/' + encodeURIComponent(goalId);
  const hrefCategory = (goalId, key) => hrefGoal(goalId) + '/' + key;

  function parentOf(route) {
    if (route.view === 'category') return { href: hrefGoal(route.goalId), label: historyGoal(route.goalId).name };
    if (route.view === 'goal' || route.view === 'insights') return { href: hrefGoals(), label: 'History' };
    return { href: '#/', label: 'Achieved' };
  }

  // In-app forward navigations, so the back arrow can pop real browser history.
  const navStack = [];

  function navigate(href) {
    const current = getRoute().view === 'home' ? '#/' : location.hash;
    if (href === location.hash) return;
    navStack.push(current);
    location.hash = href;
  }

  function goBack() {
    const parent = parentOf(getRoute()).href;
    const prev = navStack[navStack.length - 1];
    if (prev !== undefined && prev === parent) {
      navStack.pop();
      window.history.back();
    } else {
      // Opened directly (e.g. after a reload): go to the parent without growing history.
      navStack.length = 0;
      location.replace(parent);
    }
  }

  let lastView = location.hash;
  window.addEventListener('hashchange', () => {
    const route = getRoute();
    render();
    // Scroll to top when moving between pages (not when re-rendering the same one).
    const key = location.hash;
    if (key !== lastView) window.scrollTo(0, 0);
    lastView = key;
    if (route.view === 'home') navStack.length = 0;
  });

  // ------------------------------------------------------------------------
  // History views
  // ------------------------------------------------------------------------

  const fmtDate = (iso) =>
    new Date(iso).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
  const fmtTime = (iso) =>
    new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const q = (name) => `“${escapeHtml(name)}”`;

  function dayRanges(days) {
    const out = [];
    for (let i = 0; i < days.length; i++) {
      let j = i;
      while (j + 1 < days.length && days[j + 1] === days[j] + 1) j++;
      out.push(i === j ? String(days[i]) : `${days[i]}–${days[j]}`);
      i = j;
    }
    return out.join(', ');
  }

  /** Everything history knows about a goal, including deleted ones. */
  function historyGoal(goalId) {
    const live = findGoal(goalId);
    const events = historyLog.events.filter((e) => e.goalId === goalId);
    const latest = events.reduce((a, e) => (!a || e.seq > a.seq ? e : a), null);
    const created = events.find((e) => e.category === 'goal' && e.type === 'created');
    const imported = events.find((e) => e.category === 'goal' && e.type === 'imported');
    return {
      id: goalId,
      name: live ? live.name : latest ? latest.goalName : 'Unknown goal',
      deleted: !live,
      exists: !!live || events.length > 0,
      createdAt: created ? created.at : null,
      imported: !!imported,
      events,
      lastSeq: latest ? latest.seq : 0,
    };
  }

  function allHistoryGoals() {
    const ids = state.goals.map((g) => g.id);
    const deleted = [];
    for (const e of historyLog.events) {
      if (!ids.includes(e.goalId) && !deleted.includes(e.goalId)) deleted.push(e.goalId);
    }
    const deletedGoals = deleted.map(historyGoal).sort((a, b) => b.lastSeq - a.lastSeq);
    return ids.map(historyGoal).concat(deletedGoals);
  }

  function renderTopbar(route) {
    if (route.view === 'home' || route.view === 'focus') {
      topbarInner.innerHTML = `
        <h1 class="app-title">Achieved</h1>
        <div class="topbar-actions">
          <button class="icon-btn" type="button" data-action="open-history" aria-label="History">${ICON_HISTORY}</button>
          <button class="round-btn" type="button" data-action="new-goal" aria-label="New goal">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
          </button>
        </div>`;
      return;
    }
    const parent = parentOf(route);
    topbarInner.innerHTML = `
      <button class="back-btn" type="button" data-action="back" aria-label="Back to ${escapeHtml(parent.label)}">
        ${ICON_BACK}<span>${escapeHtml(parent.label)}</span>
      </button>`;
  }

  function renderHistoryGoals() {
    const goals = allHistoryGoals();
    const rows = goals.map((g) => {
      const withRecords = CATEGORY_KEYS.filter((k) => g.events.some((e) => e.category === k)).length;
      const created = g.createdAt
        ? `Created ${fmtDate(g.createdAt)}`
        : g.imported ? 'Created before history began' : 'Creation date unknown';
      return `
        <button type="button" class="row" data-action="nav" data-href="${escapeHtml(hrefGoal(g.id))}">
          <span class="row-main">
            <span class="row-title">${escapeHtml(g.name)}${g.deleted ? ' <span class="tag">Deleted</span>' : ''}</span>
            <span class="row-sub">${created}</span>
            <span class="row-sub">${plural(withRecords, 'category', 'categories')} with records</span>
          </span>
          <span class="row-chevron">${ICON_CHEVRON}</span>
        </button>`;
    }).join('');
    return `
      <h2 class="page-title">History</h2>
      <div class="list">
        <button type="button" class="row" data-action="nav" data-href="#/insights">
          <span class="row-main">
            <span class="row-title">My Insights</span>
            <span class="row-sub">What your own activity shows, and adjustments you’ve tried</span>
          </span>
          <span class="row-chevron">${ICON_CHEVRON}</span>
        </button>
      </div>
      ${goals.length
        ? `<div class="list">${rows}</div>`
        : '<p class="history-empty">No goals yet. History appears here as soon as you create one.</p>'}`;
  }

  function renderHistoryGoal(route) {
    const g = historyGoal(route.goalId);
    if (!g.exists) return '<h2 class="page-title">Not found</h2><p class="history-empty">This goal has no history.</p>';
    const rows = CATEGORIES.map((c) => {
      const n = g.events.filter((e) => e.category === c.key).length;
      return `
        <button type="button" class="row" data-action="nav" data-href="${escapeHtml(hrefCategory(g.id, c.key))}">
          <span class="row-main">
            <span class="row-title">${c.title}</span>
            <span class="row-sub">${n ? c.desc : 'No history yet'}</span>
          </span>
          <span class="row-count">${n}</span>
          <span class="row-chevron">${ICON_CHEVRON}</span>
        </button>`;
    }).join('');
    return `
      <h2 class="page-title">${escapeHtml(g.name)}</h2>
      <p class="page-sub">${g.deleted ? 'Deleted goal · history kept' : 'Goal history'}</p>
      <div class="list">${rows}</div>`;
  }

  /** "Activity date: December 6, 2026 · Scheduled 6:00 AM" for date-aware events. */
  function actDate(e) {
    if (!e.activityDate) return '';
    return `Activity date: ${fmtDayKey(e.activityDate, true)}` + (e.scheduledTime ? ` · Scheduled ${fmtClock(e.scheduledTime)}` : '');
  }

  const viaText = (e) => (e.via === 'adjustment' ? 'Changed by accepting a suggested adjustment' : '');

  /** Turn one event into { title, text, extra, tone }. */
  function describe(e) {
    const act = escapeHtml(e.activityName || '');
    const days = (n) => plural(n, 'day', 'days');
    switch (e.category + ':' + e.type) {
      case 'completion:day':
        return e.to === 'completed'
          ? { title: `${act} — Day ${e.day}`, text: 'Marked as completed', extra: actDate(e), tone: 'green' }
          : { title: `${act} — Day ${e.day}`, text: 'Changed from completed to not completed', extra: actDate(e), tone: 'grey' };
      case 'completion:corrected':
        return e.to === 'completed'
          ? { title: `${act} — Day ${e.day}`, text: 'Corrected from missed to completed (late)', extra: actDate(e), tone: 'green' }
          : { title: `${act} — Day ${e.day}`, text: 'Corrected from completed to missed', extra: actDate(e), tone: 'grey' };
      case 'completion:missed':
        return { title: `${act} — Day ${e.day}`, text: 'Missed', extra: actDate(e), tone: 'grey' };
      case 'completion:imported':
        return { title: act, text: `Already completed when history began: ${days(e.days.length)} (Day ${dayRanges(e.days)})`,
          extra: 'When these days were marked is unknown.', tone: 'green' };
      case 'goal:created':
        return { title: 'Goal created', text: q(e.goalName), tone: 'grey' };
      case 'goal:renamed':
        return { title: 'Goal renamed', text: `${q(e.from)} → ${q(e.to)}`, tone: 'grey' };
      case 'goal:deleted':
        return { title: 'Goal deleted', text: `${q(e.goalName)} with ${plural(e.activityCount || 0, 'activity', 'activities')}`, tone: 'grey' };
      case 'goal:imported':
        return { title: 'Goal existed before history began', text: `${q(e.goalName)} with ${plural(e.activityCount || 0, 'activity', 'activities')}`,
          extra: 'Creation date unknown.', tone: 'grey' };
      case 'activity:created':
        return { title: act, text: 'Activity created', tone: 'grey' };
      case 'activity:renamed':
        return { title: 'Activity renamed', text: `${q(e.from)} → ${q(e.to)}`, extra: viaText(e), tone: 'grey' };
      case 'activity:deleted':
        return { title: act, text: `Activity deleted${e.reason === 'goal-deleted' ? ' with its goal' : ''} · had ${e.completed || 0}/${DAYS} days completed`, tone: 'grey' };
      case 'activity:imported':
        return { title: act, text: 'Activity existed before history began', extra: 'Creation date unknown.', tone: 'grey' };
      case 'commitment:started':
        return { title: act, text: '30-day commitment started', tone: 'grey' };
      case 'commitment:time-set':
        return { title: act, text: `Commitment time set to ${fmtClock(e.to)}`,
          extra: e.startDate ? `Day 1: ${fmtDayKey(e.startDate, true)}` : '', tone: 'grey' };
      case 'commitment:time-changed':
        return { title: act, text: `Commitment time changed: ${fmtClock(e.from)} → ${fmtClock(e.to)}`, extra: viaText(e), tone: 'grey' };
      case 'commitment:time-removed':
        return { title: act, text: `Commitment time removed (was ${fmtClock(e.from)})`,
          extra: 'Days are plain counters again, with no time lock.', tone: 'grey' };
      case 'commitment:start-changed':
        return { title: act, text: `Day 1 date changed: ${fmtDayKey(e.from, true)} → ${fmtDayKey(e.to, true)}`, tone: 'grey' };
      case 'commitment:permission':
        return e.to === 'granted'
          ? { title: 'Notifications', text: 'Notification permission granted', tone: 'grey' }
          : { title: 'Notifications', text: `Notification permission ${e.to === 'denied' ? 'denied' : 'not granted'}`,
            extra: 'Reminders can’t be delivered until notifications are allowed.', tone: 'grey' };
      case 'commitment:reminder-created':
        return { title: act, text: `Daily reminder scheduled for ${fmtClock(e.time)}`,
          extra: `Every day, ${fmtDayKey(e.startDate, true)} – ${fmtDayKey(e.endDate, true)}`, tone: 'grey' };
      case 'commitment:reminder-updated':
        return { title: act, text: e.from.time !== e.to.time
            ? `Daily reminder updated: ${fmtClock(e.from.time)} → ${fmtClock(e.to.time)}`
            : 'Daily reminder updated',
          extra: e.from.startDate !== e.to.startDate
            ? `Day 1: ${fmtDayKey(e.from.startDate, true)} → ${fmtDayKey(e.to.startDate, true)}`
            : `Every day until ${fmtDayKey(e.endDate, true)}`, tone: 'grey' };
      case 'commitment:reminder-cancelled':
        return { title: act, text: `Daily reminder cancelled (${fmtClock(e.time)})`, extra: ({
          'deleted': 'The activity was deleted.',
          'time-removed': 'The commitment time was removed.',
          'cycle-ended': 'The 30-day cycle ended.',
          'notifications-off': 'Notifications were turned off.',
        })[e.reason] || '', tone: 'grey' };
      case 'commitment:cycle-ended':
        return { title: act, text: `30-day cycle ended · ${e.completed || 0}/${DAYS} days completed`,
          extra: `${fmtDayKey(e.startDate, true)} – ${fmtDayKey(e.endDate, true)}`, tone: e.completed === DAYS ? 'green' : 'grey' };
      case 'commitment:cycle-completed':
        return { title: act, text: `30-day cycle completed — Day ${e.day} was the last one marked`, tone: 'green' };
      case 'commitment:cycle-reopened':
        return { title: act, text: `30-day cycle no longer complete — Day ${e.day} was unmarked`, tone: 'grey' };
      case 'commitment:imported':
        return e.completed === DAYS
          ? { title: act, text: '30-day cycle already complete when history began', extra: 'Start and completion dates unknown.', tone: 'green' }
          : { title: act, text: `Commitment in progress when history began · ${e.completed || 0}/${DAYS} days`, extra: 'Start date unknown.', tone: 'grey' };
      default:
        return { title: escapeHtml(e.type || 'Event'), text: '', tone: 'grey' };
    }
  }

  function renderHistoryCategory(route) {
    const g = historyGoal(route.goalId);
    const cat = CATEGORIES.find((c) => c.key === route.category);
    const events = g.events.filter((e) => e.category === cat.key).sort((a, b) => b.seq - a.seq);

    let body = '';
    if (!events.length) {
      body = '<p class="history-empty">No history yet.</p>';
    } else {
      const groups = [];
      for (const e of events) {
        const label = fmtDate(e.at);
        const last = groups[groups.length - 1];
        if (last && last.label === label) last.items.push(e);
        else groups.push({ label, items: [e] });
      }
      body = groups.map((grp) => `
        <h3 class="date-head">${grp.label}</h3>
        <ol class="list events">
          ${grp.items.map((e) => {
            const d = describe(e);
            const meta = e.source === 'import'
              ? `Imported at ${fmtTime(e.at)}, when history recording began`
              : `Recorded at ${fmtTime(e.at)} · ${e.source === 'automatic' ? 'Automatic' : 'Manual'}`;
            return `
              <li class="event">
                <span class="event-dot ${d.tone}" aria-hidden="true"></span>
                <div class="event-body">
                  <p class="event-title">${d.title}</p>
                  ${d.text ? `<p class="event-text">${d.text}</p>` : ''}
                  ${d.extra ? `<p class="event-meta">${d.extra}</p>` : ''}
                  <p class="event-meta">${meta}</p>
                </div>
              </li>`;
          }).join('')}
        </ol>`).join('');
    }
    const note = cat.key === 'completion'
      ? '<p class="history-note">Activities without a commitment time use plain counters, so their events show only when they were recorded. Missed days are detected when Achieved is opened.</p>'
      : '';
    return `
      <h2 class="page-title">${cat.title}</h2>
      <p class="page-sub">${escapeHtml(g.name)}</p>
      ${body}
      ${note}`;
  }

  /** Scroll edge: the top bar shows its hairline only while content is scrolled underneath it. */
  const topbarEl = document.querySelector('.topbar');
  const updateScrollEdge = () => { if (topbarEl) topbarEl.classList.toggle('scrolled', window.scrollY > 2); };
  window.addEventListener('scroll', updateScrollEdge, { passive: true });
  updateScrollEdge();

  function render() {
    const route = getRoute();
    renderTopbar(route);
    document.body.classList.toggle('in-history', route.view !== 'home' && route.view !== 'focus');
    if (route.view === 'focus') return focusActivity(route.goalId, route.activityId);
    if (route.view === 'home') return renderHome();
    if (route.view === 'discover') return renderDiscovery(route);
    app.innerHTML = `<div class="history">${
      route.view === 'goals' ? renderHistoryGoals()
        : route.view === 'insights' ? renderInsights()
        : route.view === 'goal' ? renderHistoryGoal(route)
        : renderHistoryCategory(route)
    }</div>`;
  }

  // ------------------------------------------------------------------------
  // Sheets (menus, prompts, confirmations)
  // ------------------------------------------------------------------------

  let activeSheet = null;

  /**
   * openSheet({ variant: 'sheet' | 'alert', title, message, input, actions })
   * actions: [{ label, style: 'primary' | 'destructive' | 'cancel' | '', run(value) }]
   */
  function openSheet(opts) {
    closeSheet(true);

    const root = document.createElement('div');
    root.className = 'sheet-root' + (opts.variant === 'alert' ? ' alert' : '') + (opts.className ? ' ' + opts.className : '');
    root.innerHTML = `
      <div class="sheet-backdrop" data-sheet-cancel></div>
      <div class="sheet" role="dialog" aria-modal="true" aria-label="${escapeHtml(opts.title || '')}">
        ${opts.title ? `<p class="sheet-title">${escapeHtml(opts.title)}</p>` : ''}
        ${opts.message ? `<p class="sheet-message">${escapeHtml(opts.message)}</p>` : ''}
        ${opts.input ? `<input class="sheet-input" type="text" maxlength="${MAX_NAME}" autocomplete="off" autocapitalize="sentences" enterkeyhint="done" spellcheck="true">` : ''}
        ${opts.body || ''}
        <div class="sheet-actions">
          ${opts.actions.map((a, i) => `<button type="button" class="sheet-btn ${a.style || ''}" data-sheet-action="${i}">${escapeHtml(a.label)}</button>`).join('')}
        </div>
      </div>`;

    const input = root.querySelector('.sheet-input');
    const primaryIndex = opts.actions.findIndex((a) => a.style === 'primary');
    const primaryBtn = primaryIndex >= 0 ? root.querySelector(`[data-sheet-action="${primaryIndex}"]`) : null;

    const syncDisabled = () => {
      if (input && primaryBtn) primaryBtn.disabled = cleanName(input.value) === '';
    };

    const run = (index) => {
      const action = opts.actions[index];
      if (!action) return;
      const value = input ? cleanName(input.value) : undefined;
      if (input && action.style === 'primary' && !value) return;
      closeSheet();
      if (action.run) action.run(value, root);
    };

    root.addEventListener('click', (e) => {
      if (e.target.closest('[data-sheet-cancel]')) { closeSheet(); if (opts.onDismiss) opts.onDismiss(); return; }
      const btn = e.target.closest('[data-sheet-action]');
      if (btn && !btn.disabled) run(Number(btn.dataset.sheetAction));
    });

    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closeSheet(); if (opts.onDismiss) opts.onDismiss(); }
      if (e.key === 'Enter' && input && e.target === input && primaryIndex >= 0) {
        e.preventDefault();
        run(primaryIndex);
      }
    });

    document.body.appendChild(root);
    document.body.classList.add('sheet-open');
    activeSheet = { root, previousFocus: document.activeElement };

    if (input) {
      input.value = opts.input.value || '';
      input.placeholder = opts.input.placeholder || '';
      input.addEventListener('input', syncDisabled);
      syncDisabled();
      // Focus synchronously (inside the tap handler) so iOS shows the keyboard.
      input.focus();
      // Pre-select an existing name so typing replaces it.
      if (input.value) input.select();
    } else {
      const first = root.querySelector('.sheet-btn');
      if (first) first.focus({ preventScroll: true });
    }

    if (opts.onMount) opts.onMount(root);
    requestAnimationFrame(() => root.classList.add('visible'));
  }

  function closeSheet(immediate) {
    if (!activeSheet) return;
    const { root, previousFocus } = activeSheet;
    activeSheet = null;
    document.body.classList.remove('sheet-open');
    if (immediate) {
      root.remove();
    } else {
      root.classList.remove('visible');
      setTimeout(() => root.remove(), 220);
    }
    if (previousFocus && document.contains(previousFocus) && typeof previousFocus.focus === 'function') {
      previousFocus.focus({ preventScroll: true });
    }
  }

  function notice(text) {
    let el = document.querySelector('.notice');
    if (!el) {
      el = document.createElement('div');
      el.className = 'notice';
      el.setAttribute('role', 'alert');
      document.body.appendChild(el);
    }
    el.textContent = text;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => el.remove(), 4000);
  }

  // ------------------------------------------------------------------------
  // Actions
  // ------------------------------------------------------------------------

  function newGoal(opts = {}) {
    openSheet({
      variant: 'alert',
      title: 'New Goal',
      message: 'What do you want to achieve?',
      input: { placeholder: 'e.g. Become healthier' },
      actions: [
        {
          label: 'Create', style: 'primary',
          run: (name) => {
            const goal = { id: uid(), name, activities: [] };
            if (commit(() => {
              state.goals.push(goal);
              logEvent(Object.assign({ category: 'goal', type: 'created' }, goalRef(goal)));
            })) {
              if (opts.onCreated) return opts.onCreated(goal);
              render();
              const el = app.querySelector(`[data-goal-id="${CSS.escape(goal.id)}"]`);
              if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
          },
        },
        { label: 'Cancel', style: 'cancel' },
      ],
    });
  }

  /** Extra fields for the activity sheet: optional commitment time + start date. */
  function scheduleFields(activity) {
    const time = activity && isTime(activity.time) ? activity.time : '';
    const start = activity && isDateKey(activity.startDate) ? activity.startDate : todayKey();
    return `
      <div class="fields">
        <div class="field">
          <label class="field-label" for="f-time">Commitment time</label>
          <div class="field-row">
            <input id="f-time" class="field-input" type="time" name="time" value="${time}">
            <button type="button" class="field-clear" data-clear-time${time ? '' : ' hidden'}>Clear</button>
          </div>
        </div>
        <div class="field" data-start-field${time ? '' : ' hidden'}>
          <label class="field-label" for="f-start">Day 1 date</label>
          <input id="f-start" class="field-input" type="date" name="start" value="${start}">
        </div>
        <p class="field-hint" data-hint>${time
          ? 'Each day can be marked complete from this time onward.'
          : 'Optional. With a time, each day unlocks at that time on its date.'}</p>
      </div>`;
  }

  function mountScheduleFields(root) {
    const timeEl = root.querySelector('[name="time"]');
    const clearBtn = root.querySelector('[data-clear-time]');
    const startField = root.querySelector('[data-start-field]');
    const hint = root.querySelector('[data-hint]');
    const sync = () => {
      const has = isTime(timeEl.value);
      clearBtn.hidden = !has;
      startField.hidden = !has;
      hint.textContent = has
        ? 'Each day can be marked complete from this time onward.'
        : 'Optional. With a time, each day unlocks at that time on its date.';
    };
    timeEl.addEventListener('input', sync);
    timeEl.addEventListener('change', sync);
    clearBtn.addEventListener('click', () => { timeEl.value = ''; sync(); });
  }

  function readScheduleFields(root) {
    const time = root.querySelector('[name="time"]').value;
    const start = root.querySelector('[name="start"]').value;
    return {
      time: isTime(time) ? time : null,
      startDate: isDateKey(start) ? start : todayKey(),
    };
  }

  function addActivity(goalId, opts = {}) {
    const goal = findGoal(goalId);
    if (!goal) return;
    openSheet({
      variant: 'alert',
      title: 'New Activity',
      message: goal.name,
      input: { placeholder: 'e.g. Walk for 30 minutes', value: opts.name || '' },
      body: scheduleFields(null),
      onMount: mountScheduleFields,
      actions: [
        {
          label: 'Add', style: 'primary',
          run: (name, root) => {
            const sched = readScheduleFields(root);
            const activity = {
              id: uid(), name, days: Array(DAYS).fill(false), completions: {},
              time: sched.time, startDate: sched.time ? sched.startDate : null,
            };
            if (commit(() => {
              goal.activities.push(activity);
              const ref = activityRef(goal, activity);
              logEvent(Object.assign({ category: 'activity', type: 'created' }, ref));
              logEvent(Object.assign({ category: 'commitment', type: 'started' }, ref));
              if (activity.time) {
                logEvent(Object.assign({ category: 'commitment', type: 'time-set', from: null, to: activity.time,
                  startDate: activity.startDate }, ref, timeZoneInfo()));
              }
            })) {
              noteActivityCreated(goal, activity);
              if (opts.onAdded) return askObstacles(goal, activity, () => opts.onAdded(goal, activity));
              render();
              const el = app.querySelector(`[data-activity-id="${CSS.escape(activity.id)}"]`);
              if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
              askObstacles(goal, activity);
            }
          },
        },
        { label: 'Cancel', style: 'cancel' },
      ],
    });
  }

  function goalMenu(goalId) {
    const goal = findGoal(goalId);
    if (!goal) return;
    openSheet({
      title: goal.name,
      actions: [
        { label: 'Rename Goal', run: () => renameGoal(goalId) },
        { label: 'Delete Goal', style: 'destructive', run: () => confirmDeleteGoal(goalId) },
        { label: 'Cancel', style: 'cancel' },
      ],
    });
  }

  function activityMenu(goalId, activityId) {
    const activity = findActivity(goalId, activityId);
    if (!activity) return;
    openSheet({
      title: activity.name,
      actions: [
        { label: 'Edit Activity', run: () => editActivity(goalId, activityId) },
      ].concat(planFor(activityId) ? [{ label: 'Remove Plan', run: () => removePlan(goalId, activityId) }] : []).concat([
        { label: 'Delete Activity', style: 'destructive', run: () => confirmDeleteActivity(goalId, activityId) },
        { label: 'Cancel', style: 'cancel' },
      ]),
    });
  }

  function renameGoal(goalId) {
    const goal = findGoal(goalId);
    if (!goal) return;
    openSheet({
      variant: 'alert',
      title: 'Rename Goal',
      input: { value: goal.name },
      actions: [
        {
          label: 'Save', style: 'primary',
          run: (name) => {
            if (name === goal.name) return;
            if (commit(() => {
              logEvent(Object.assign({ category: 'goal', type: 'renamed', from: goal.name, to: name }, goalRef(goal)));
              goal.name = name;
            })) render();
          },
        },
        { label: 'Cancel', style: 'cancel' },
      ],
    });
  }

  /**
   * Change an activity's name and/or commitment time, logging each change to
   * History. Used by Edit Activity and by an accepted adjustment (via set),
   * so both record changes identically. Completed days are never touched.
   */
  function applyActivityChange(goal, activity, name, sched, extra = {}) {
    const oldTime = isTime(activity.time) ? activity.time : null;
    const oldStart = isDateKey(activity.startDate) ? activity.startDate : null;
    const newStart = sched.time ? sched.startDate : oldStart; // keep the date if the time is removed
    const changed = name !== activity.name || sched.time !== oldTime || (sched.time && newStart !== oldStart);
    if (!changed) return false;
    const ok = commit(() => {
      const ref = activityRef(goal, activity);
      if (name !== activity.name) {
        logEvent(Object.assign({ category: 'activity', type: 'renamed', from: activity.name, to: name }, ref, extra));
        activity.name = name;
        ref.activityName = name;
      }
      if (sched.time !== oldTime) {
        const type = !oldTime ? 'time-set' : !sched.time ? 'time-removed' : 'time-changed';
        logEvent(Object.assign({ category: 'commitment', type, from: oldTime, to: sched.time,
          startDate: newStart }, ref, timeZoneInfo(), extra));
      }
      if (sched.time && oldStart && newStart !== oldStart) {
        logEvent(Object.assign({ category: 'commitment', type: 'start-changed', from: oldStart, to: newStart }, ref, extra));
      }
      activity.time = sched.time;
      activity.startDate = newStart;
    });
    if (ok) { detectMissed(); rememberNames(goal, [activity]); }
    return ok;
  }

  function editActivity(goalId, activityId) {
    const activity = findActivity(goalId, activityId);
    if (!activity) return;
    openSheet({
      variant: 'alert',
      title: 'Edit Activity',
      input: { value: activity.name },
      body: scheduleFields(activity),
      onMount: mountScheduleFields,
      actions: [
        {
          label: 'Save', style: 'primary',
          run: (name, root) => {
            const goal = findGoal(goalId);
            if (applyActivityChange(goal, activity, name, readScheduleFields(root))) render();
          },
        },
        { label: 'Cancel', style: 'cancel' },
      ],
    });
  }

  function confirmDeleteGoal(goalId) {
    const goal = findGoal(goalId);
    if (!goal) return;
    const n = goal.activities.length;
    openSheet({
      title: `Delete “${goal.name}”?`,
      message: n === 0
        ? 'This goal will be permanently deleted.'
        : `This goal and its ${n === 1 ? 'activity' : n + ' activities'}, including all progress, will be permanently deleted.`,
      actions: [
        {
          label: 'Delete Goal', style: 'destructive',
          run: () => {
            if (commit(() => {
              // History is kept: deleting a goal only appends events.
              for (const a of goal.activities) {
                logEvent(Object.assign({ category: 'activity', type: 'deleted', source: 'automatic',
                  reason: 'goal-deleted', completed: countDone(a) }, activityRef(goal, a)));
              }
              logEvent(Object.assign({ category: 'goal', type: 'deleted', activityCount: n }, goalRef(goal)));
              state.goals = state.goals.filter((g) => g.id !== goalId);
            })) { rememberNames(goal, goal.activities); render(); }
          },
        },
        { label: 'Cancel', style: 'cancel' },
      ],
    });
  }

  function confirmDeleteActivity(goalId, activityId) {
    const goal = findGoal(goalId);
    const activity = findActivity(goalId, activityId);
    if (!goal || !activity) return;
    const done = countDone(activity);
    openSheet({
      title: `Delete “${activity.name}”?`,
      message: done > 0
        ? `Its progress (${done}/${DAYS} days) will be permanently deleted.`
        : 'This activity will be permanently deleted.',
      actions: [
        {
          label: 'Delete Activity', style: 'destructive',
          run: () => {
            if (commit(() => {
              logEvent(Object.assign({ category: 'activity', type: 'deleted', completed: done },
                activityRef(goal, activity)));
              goal.activities = goal.activities.filter((a) => a.id !== activityId);
            })) { rememberNames(goal, [activity]); render(); }
          },
        },
        { label: 'Cancel', style: 'cancel' },
      ],
    });
  }

  /**
   * Every way of changing a day goes through here. The time lock is enforced
   * in this logic (re-checked against the clock at the moment of the change),
   * not just by how the button looks.
   */
  function toggleDay(goalId, activityId, index, cell) {
    const activity = findActivity(goalId, activityId);
    if (!activity || index < 0 || index >= DAYS) return;

    // A completed day is permanent: an attempt to undo it is refused, never applied.
    if (activity.days[index]) { rejectUndo(cell); return; }

    const st = dayStatus(activity, index);
    if (st === 'future') {
      notice(`Day ${index + 1} is ${fmtDayKey(dayDateKey(activity.startDate, index))}. It can't be marked yet.`);
      return;
    }
    if (st === 'locked') {
      notice(`Day ${index + 1} unlocks at ${fmtClock(activity.time)}.`);
      return;
    }
    let message = 'Have you genuinely completed this activity?\n' +
      'Once confirmed, this day will be permanently marked as completed. You will not be able to undo this.';
    if (st === 'past') {
      message += `\n${fmtDayKey(dayDateKey(activity.startDate, index), true)} has passed, so History will record this as a late completion.`;
    }
    openSheet({
      variant: 'alert',
      title: 'Confirm completion?',
      message,
      actions: [
        { label: 'Cancel', style: 'cancel' },
        { label: 'Confirm', style: 'primary', run: () => completeDay(goalId, activityId, index) },
      ],
    });
  }

  /** Refuse an attempt to undo a completed day: red ring, haptic where possible, then an explanation. */
  let rejectTimer = null;
  function rejectUndo(cell) {
    rejectHaptic(); // first, while still inside the tap (browsers require a user gesture)
    if (cell) {
      cell.classList.remove('reject');
      void cell.offsetWidth; // restart the animation on repeated taps
      cell.classList.add('reject');
      cell.addEventListener('animationend', () => cell.classList.remove('reject'), { once: true });
    }
    if (rejectTimer) return;
    rejectTimer = setTimeout(() => {
      rejectTimer = null;
      openSheet({
        variant: 'alert',
        title: 'Completion locked',
        message: 'You cannot undo a completed day.\n' +
          'Achieved is designed to help you follow through on the goals you’ve set. Your completed days remain part of your progress.',
        actions: [{ label: 'Got it', style: 'primary' }],
      });
    }, cell ? 420 : 0);
  }

  /**
   * Short rejection haptic. Android/Chrome: Vibration API. iOS has no Vibration
   * API; on iOS 17.4–26.4 toggling a native switch control gives one light tick
   * (Apple removed this in iOS 26.5). Anywhere else this silently does nothing,
   * and the visual rejection carries the message on its own.
   */
  function rejectHaptic() {
    try {
      if (typeof navigator.vibrate === 'function') { navigator.vibrate([35, 60, 35]); return; }
      if (!isIOS()) return;
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.setAttribute('switch', '');
      input.tabIndex = -1;
      label.setAttribute('aria-hidden', 'true');
      label.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
      label.appendChild(input);
      document.body.appendChild(label);
      label.click();
      label.remove();
    } catch (e) { /* no haptics available */ }
  }

  /**
   * Mark a day completed, permanently. The only way a day's state changes.
   * Re-checks everything at the moment of confirmation: the time lock (the
   * clock may have moved while the dialog was open) and that the day isn't
   * already completed, so a double confirm can never record twice.
   */
  function completeDay(goalId, activityId, index) {
    const goal = findGoal(goalId);
    const activity = findActivity(goalId, activityId);
    if (!goal || !activity || activity.days[index]) return;
    const now = new Date();
    const st = dayStatus(activity, index, now);
    if (st === 'future' || st === 'locked') return;

    const before = countDone(activity);
    const ok = commit(() => {
      activity.days[index] = true;
      if (!activity.completions) activity.completions = {};
      const ref = activityRef(goal, activity);
      const tz = timeZoneInfo(now);
      const detail = isScheduled(activity)
        ? { activityDate: dayDateKey(activity.startDate, index), scheduledTime: activity.time }
        : {};
      activity.completions[index + 1] = Object.assign(
        { at: now.toISOString(), late: st === 'past', activityDate: detail.activityDate || null,
          scheduledTime: detail.scheduledTime || null }, tz);
      if (st === 'past') {
        logEvent(Object.assign({ category: 'completion', type: 'corrected', day: index + 1,
          from: 'missed', to: 'completed' }, ref, detail, tz));
      } else {
        logEvent(Object.assign({ category: 'completion', type: 'day', day: index + 1,
          from: 'not-completed', to: 'completed' }, ref, detail, tz));
      }
      if (countDone(activity) === DAYS && before < DAYS) {
        logEvent(Object.assign({ category: 'commitment', type: 'cycle-completed', source: 'automatic', day: index + 1 }, ref));
      }
    });
    if (!ok) return;

    // Refresh just this activity block and its goal summary.
    const el = app.querySelector(`[data-activity-id="${CSS.escape(activityId)}"]`);
    if (el) {
      el.outerHTML = renderActivity(goal, activity);
      const goalEl = app.querySelector(`[data-goal-id="${CSS.escape(goalId)}"]`);
      if (goalEl) updateGoalSummary(goalEl, goal);
    }
  }

  // ------------------------------------------------------------------------
  // Keeping day states current: missed days, cycle ends, unlock times
  // ------------------------------------------------------------------------

  /**
   * Classify passed, uncompleted days as missed and record ended cycles.
   * Runs whenever Achieved opens or becomes active. Each is recorded once.
   */
  function detectMissed(now = new Date()) {
    const seen = new Set();
    for (const e of historyLog.events) {
      if (e.category === 'completion' && e.type === 'missed') seen.add(`m|${e.activityId}|${e.day}|${e.activityDate}`);
      if (e.category === 'commitment' && e.type === 'cycle-ended') seen.add(`c|${e.activityId}|${e.startDate}`);
    }
    const today = todayKey(now);
    const pending = [];
    for (const goal of state.goals) {
      for (const a of goal.activities) {
        if (!isScheduled(a)) continue;
        for (let i = 0; i < DAYS; i++) {
          const key = dayDateKey(a.startDate, i);
          if (key >= today) break;
          if (!a.days[i] && !seen.has(`m|${a.id}|${i + 1}|${key}`)) {
            pending.push(Object.assign({ category: 'completion', type: 'missed', source: 'automatic', day: i + 1,
              from: 'upcoming', to: 'missed', activityDate: key, scheduledTime: a.time }, activityRef(goal, a)));
          }
        }
        const last = dayDateKey(a.startDate, DAYS - 1);
        if (last < today && !seen.has(`c|${a.id}|${a.startDate}`)) {
          pending.push(Object.assign({ category: 'commitment', type: 'cycle-ended', source: 'automatic',
            startDate: a.startDate, endDate: last, completed: countDone(a) }, activityRef(goal, a)));
        }
      }
    }
    if (pending.length) commit(() => pending.forEach((ev) => logEvent(ev)));
  }

  /** Fingerprint of everything time-dependent on screen; re-render when it changes. */
  function timeSignature(now = new Date()) {
    let sig = todayKey(now);
    for (const goal of state.goals) {
      for (const a of goal.activities) {
        if (isScheduled(a)) sig += '|' + a.id + ':' + todayIndex(a, now) + ':' + dayStatus(a, Math.max(0, todayIndex(a, now)), now);
      }
    }
    return sig;
  }

  /** Milliseconds until the next unlock time or midnight, whichever is first. */
  function msToNextBoundary(now = new Date()) {
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    let next = midnight.getTime();
    for (const goal of state.goals) {
      for (const a of goal.activities) {
        const i = todayIndex(a, now);
        if (i < 0) continue;
        const t = unlockAt(a.startDate, i, a.time).getTime();
        if (t > now.getTime() && t < next) next = t;
      }
    }
    return Math.max(250, next - now.getTime() + 250);
  }

  let lastSignature = '';
  let boundaryTimer = null;
  function refreshTimeState() {
    clearTimeout(boundaryTimer);
    if (document.visibilityState === 'hidden') return;
    const now = new Date();
    // setTimeout is capped (~24.8 days); this is always < 1 day.
    boundaryTimer = setTimeout(refreshTimeState, msToNextBoundary(now));
    const sig = timeSignature(now);
    if (sig === lastSignature) return;
    detectMissed(now);
    if (activeSheet) return; // try again on the next tick, after the dialog closes
    lastSignature = sig;
    render();
  }

  // ------------------------------------------------------------------------
  // Daily reminders (Web Push from the Achieved push server, see worker/)
  // The server stores only what it needs to send reminders: activity and goal
  // names, commitment times, Day 1 dates and completed dates.
  // ------------------------------------------------------------------------

  const PUSH_KEY = 'achieved:push';
  const CONFIG = window.ACHIEVED_CONFIG || {};
  const ICON_BELL =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>';
  let push = loadPush();
  let syncTimer = null;
  let syncing = false;

  function loadPush() {
    try {
      const p = JSON.parse(localStorage.getItem(PUSH_KEY) || 'null');
      if (p && typeof p === 'object') return Object.assign({ synced: {} }, p);
    } catch (_) { /* ignore */ }
    return { synced: {} };
  }
  function savePush() {
    try { localStorage.setItem(PUSH_KEY, JSON.stringify(push)); } catch (_) { /* ignore */ }
  }

  const isStandalone = () =>
    window.navigator.standalone === true || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  const isIOS = () =>
    /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const pushSupported = () =>
    'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext;

  /** 'unconfigured' | 'needs-install' | 'unsupported' | 'denied' | 'off' | 'on' — never optimistic. */
  function reminderState() {
    if (!CONFIG.pushServer || !CONFIG.vapidPublicKey) return 'unconfigured';
    if (!pushSupported()) return isIOS() && !isStandalone() ? 'needs-install' : 'unsupported';
    if (Notification.permission === 'denied') return 'denied';
    if (Notification.permission !== 'granted' || !push.endpoint || !push.deviceId) return 'off';
    return 'on';
  }

  const hasActiveSchedule = (now = new Date()) => state.goals.some((g) =>
    g.activities.some((a) => isScheduled(a) && dayDateKey(a.startDate, DAYS - 1) >= todayKey(now)));

  function bannerHtml() {
    if (!hasActiveSchedule()) return '';
    const box = (tone, title, text, action) => `
      <div class="reminder-banner ${tone}" role="status">
        <span class="reminder-icon">${ICON_BELL}</span>
        <span class="reminder-text"><strong>${title}</strong><span>${text}</span></span>
        ${action || ''}
      </div>`;
    switch (reminderState()) {
      case 'unconfigured':
        return box('muted', 'Daily reminders aren’t available yet', 'The reminder server hasn’t been set up.');
      case 'needs-install':
        return box('muted', 'Add Achieved to your Home Screen for reminders',
          'iPhone only allows notifications for Home Screen apps: Share → Add to Home Screen.');
      case 'unsupported':
        return box('muted', 'Reminders aren’t supported here', 'This browser can’t receive notifications.');
      case 'denied':
        return box('muted', 'Notifications are blocked',
          'Reminders need notifications. Allow them in Settings → Notifications → Achieved.');
      case 'off':
        if (Notification.permission === 'granted') {
          return box('', 'Daily reminders aren’t connected',
            'Notifications are allowed. Connect this device to receive a reminder at each commitment time.',
            '<button type="button" class="reminder-btn" data-action="enable-reminders">Connect</button>');
        }
        return box('', 'Daily reminders are off',
          'Notifications are needed to remind you at each commitment time.',
          '<button type="button" class="reminder-btn" data-action="enable-reminders">Turn On</button>');
      default:
        if (push.lastSyncOk === false) {
          return box('muted', 'Reminders couldn’t be updated', 'Achieved will retry when it’s online. Existing reminders still arrive.');
        }
        if (!push.lastSyncAt) return box('muted', 'Setting up reminders…', 'Sending your schedule to the reminder server.');
        return box('on', 'Daily reminders on', 'A notification arrives at each commitment time.');
    }
  }

  function renderBanner() {
    const slot = document.getElementById('reminder-slot');
    if (slot) slot.innerHTML = bannerHtml();
    const dslot = document.getElementById('discover-slot');
    if (dslot) dslot.innerHTML = discoveryBannerHtml();
  }

  function b64urlToBytes(str) {
    const s = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
    const bin = atob(s);
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  }
  const randomSecret = () =>
    Array.from(window.crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');

  const serverUrl = (path) => CONFIG.pushServer.replace(/\/+$/, '') + path;

  /** What the server needs: only activities whose 30-day cycle hasn't ended. */
  function reminderList(now = new Date()) {
    const today = todayKey(now);
    const list = [];
    for (const goal of state.goals) {
      for (const a of goal.activities) {
        if (!isScheduled(a) || dayDateKey(a.startDate, DAYS - 1) < today) continue;
        const completedDates = [];
        a.days.forEach((d, i) => { if (d) completedDates.push(dayDateKey(a.startDate, i)); });
        list.push({ activityId: a.id, goalId: goal.id, goalName: goal.name, activityName: a.name,
          time: a.time, startDate: a.startDate, completedDates });
      }
    }
    return list;
  }

  function scheduleSync(delay = 1200) {
    if (reminderState() !== 'on') return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncReminders, delay);
  }

  async function syncReminders() {
    if (reminderState() !== 'on') return;
    if (syncing) { scheduleSync(2000); return; }
    syncing = true;
    await loadLibrary();
    const reminders = reminderList();
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (!sub) { // the browser dropped the subscription: reminders are off, say so
        push.endpoint = null;
        savePush();
        return;
      }
      push.endpoint = sub.endpoint;
      const res = await fetch(serverUrl('/sync'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceId: push.deviceId, deviceSecret: push.deviceSecret, subscription: sub.toJSON(),
          timeZone: timeZoneInfo().timeZone, reminders, discoveries: discoveryPrefs() }),
      });
      if (!res.ok) throw new Error('Server responded ' + res.status);
      push.lastSyncOk = true;
      push.lastSyncAt = new Date().toISOString();
      push.lastError = null;
      recordScheduleChanges(reminders);
      savePush();
    } catch (err) {
      push.lastSyncOk = false;
      push.lastError = String((err && err.message) || err);
      savePush();
    } finally {
      syncing = false;
      if (getRoute().view === 'home') renderBanner();
    }
  }

  /** After the server confirms a schedule, record what changed in History. */
  function recordScheduleChanges(reminders) {
    const prev = push.synced || {};
    const next = {};
    const events = [];
    for (const r of reminders) {
      const sig = r.time + '|' + r.startDate;
      const ref = { goalId: r.goalId, goalName: r.goalName, activityId: r.activityId, activityName: r.activityName };
      next[r.activityId] = Object.assign({ sig, time: r.time, startDate: r.startDate }, ref);
      const p = prev[r.activityId];
      const endDate = dayDateKey(r.startDate, DAYS - 1);
      if (!p) {
        events.push(Object.assign({ category: 'commitment', type: 'reminder-created', source: 'automatic',
          time: r.time, startDate: r.startDate, endDate }, ref));
      } else if (p.sig !== sig) {
        events.push(Object.assign({ category: 'commitment', type: 'reminder-updated', source: 'automatic',
          from: { time: p.time, startDate: p.startDate }, to: { time: r.time, startDate: r.startDate }, endDate }, ref));
      }
    }
    for (const [id, p] of Object.entries(prev)) {
      if (next[id]) continue;
      const a = findActivity(p.goalId, id);
      const reason = !a ? 'deleted' : !isScheduled(a) ? 'time-removed' : 'cycle-ended';
      events.push(cancelledEvent(p, id, reason, a));
    }
    push.synced = next;
    if (events.length) commit(() => events.forEach((ev) => logEvent(ev)), { sync: false });
  }

  function cancelledEvent(p, activityId, reason, activity) {
    return { category: 'commitment', type: 'reminder-cancelled', source: 'automatic', reason, time: p.time,
      goalId: p.goalId, goalName: p.goalName, activityId, activityName: activity ? activity.name : p.activityName };
  }

  /** Record permission changes (once per change) for goals that have commitment times. */
  function recordPermission(permission) {
    if (push.lastPermission === permission) return;
    const first = push.lastPermission === undefined;
    push.lastPermission = permission;
    const events = [];
    if (!(first && permission === 'default')) {
      for (const goal of state.goals) {
        if (goal.activities.some(isScheduled)) {
          events.push(Object.assign({ category: 'commitment', type: 'permission', source: 'manual',
            to: permission }, goalRef(goal)));
        }
      }
    }
    if (permission !== 'granted' && push.synced && Object.keys(push.synced).length) {
      for (const [id, p] of Object.entries(push.synced)) {
        events.push(cancelledEvent(p, id, 'notifications-off', findActivity(p.goalId, id)));
      }
      push.synced = {};
      unregisterDevice();
    }
    savePush();
    if (events.length) commit(() => events.forEach((ev) => logEvent(ev)), { sync: false });
  }

  function unregisterDevice() {
    if (!push.deviceId || !CONFIG.pushServer) return;
    const body = JSON.stringify({ deviceId: push.deviceId, deviceSecret: push.deviceSecret });
    push.endpoint = null;
    savePush();
    fetch(serverUrl('/unregister'), { method: 'POST', headers: { 'content-type': 'application/json' }, body })
      .catch(() => { /* server forgets dead subscriptions on its own */ });
  }

  /** Called from the "Turn On" button (a user gesture, as iOS requires). */
  function enableReminders() {
    if (!pushSupported()) { renderBanner(); return; }
    if (Notification.permission === 'denied') { render(); return; } // the browser decided: never re-ask
    // Already granted (for example by Daily Reminders): reuse it, no prompt.
    const asked = Notification.permission === 'granted' ? Promise.resolve('granted') : Notification.requestPermission();
    asked.then(async (permission) => {
      recordPermission(permission);
      if (permission !== 'granted') { render(); return; }
      try {
        const reg = await navigator.serviceWorker.ready;
        let sub = await reg.pushManager.getSubscription();
        if (!sub) {
          sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(CONFIG.vapidPublicKey) });
        }
        if (!push.deviceId) { push.deviceId = uid(); push.deviceSecret = randomSecret(); }
        push.endpoint = sub.endpoint;
        push.lastSyncOk = undefined;
        push.lastSyncAt = null;
        savePush();
        render();
        await syncReminders();
      } catch (err) {
        push.endpoint = null;
        push.lastError = String((err && err.message) || err);
        savePush();
        notice('Reminders couldn’t be turned on: ' + push.lastError);
        render();
      }
    });
  }

  /** Notice if permission changed in iOS Settings while Achieved was closed. */
  function checkPermission() {
    if (!pushSupported() || push.lastPermission === undefined) return;
    if (Notification.permission !== push.lastPermission) {
      recordPermission(Notification.permission);
      if (getRoute().view === 'home') renderBanner();
    }
  }

  /** Opened from a notification: show the dashboard focused on that activity. */
  function focusActivity(goalId, activityId) {
    renderHome();
    window.history.replaceState(null, '', location.pathname + location.search + '#/');
    lastView = location.hash;
    const el = app.querySelector(`[data-activity-id="${CSS.escape(activityId)}"]`);
    if (!el) { notice('That activity no longer exists.'); return; }
    el.scrollIntoView({ block: 'center' });
    el.classList.add('focus');
    setTimeout(() => el.classList.remove('focus'), 2600);
  }

  // ------------------------------------------------------------------------
  // Daily Discoveries (beta)
  // Up to three tiny activity ideas a day, sent by the push server at random
  // times in the morning, afternoon and evening. The library and rules are in
  // discoveries.json. Tapping a notification opens #/discover/<id>/<HHMM>/<count>;
  // nothing is added or completed until the user chooses to.
  // Stored locally under achieved:discover (separate from goals and history).
  // ------------------------------------------------------------------------

  const DISCOVER_KEY = 'achieved:discover';
  const ICON_SPARK =
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M6 18l2.5-2.5M15.5 8.5L18 6"/></svg>';
  let discover = loadDiscover();
  let library = null;
  let libraryLoading = null;

  // enabled: true or false once the person chooses; absent until then, which means
  // "on whenever notifications are on for Achieved". Discoveries use the same browser
  // permission and push subscription as Daily Reminders: there is no second permission.
  // hidden: the dashboard banner the person closed (it returns only if the state changes).
  function loadDiscover() {
    const base = { added: {}, dismissed: {} };
    try {
      const d = JSON.parse(localStorage.getItem(DISCOVER_KEY) || 'null');
      if (d && typeof d === 'object') {
        // early beta format: { enabled: false, prompt: 'new' | 'dismissed' | 'accepted' }
        if (d.prompt === 'new' && d.enabled === false) delete d.enabled;
        if (d.prompt === 'dismissed' && !d.hidden) d.hidden = 'ask';
        delete d.prompt;
        return Object.assign(base, d);
      }
    } catch (_) { /* ignore */ }
    return base;
  }
  function saveDiscover() {
    try { localStorage.setItem(DISCOVER_KEY, JSON.stringify(discover)); } catch (_) { /* ignore */ }
  }
  function loadLibrary() {
    if (!libraryLoading) {
      libraryLoading = fetch('discoveries.json')
        .then((r) => (r.ok ? r.json() : null))
        .then((lib) => { library = lib && Array.isArray(lib.activities) ? lib : null; if (!library) libraryLoading = null; return library; })
        .catch(() => { libraryLoading = null; return null; });
    }
    return libraryLoading;
  }
  const findDiscovery = (id) => (library ? library.activities.find((a) => a.id === id) : null);
  const trackerName = (d) => d.instruction.replace(/\.$/, '');
  const sameName = (a, b) => a.trim().replace(/\.$/, '').toLowerCase() === b.trim().replace(/\.$/, '').toLowerCase();

  /** Where a discovery already is in the tracker: the activity it was added as, or one with the same name. */
  function trackedAs(d) {
    const rec = discover.added[d.id];
    if (rec) {
      const activity = findActivity(rec.goalId, rec.activityId);
      if (activity) return { goal: findGoal(rec.goalId), activity };
    }
    for (const goal of state.goals) {
      for (const activity of goal.activities) {
        if (sameName(activity.name, d.name) || sameName(activity.name, d.instruction)) return { goal, activity };
      }
    }
    return null;
  }

  /** What the push server needs: on/off, which ideas are in the tracker, which were dismissed. */
  function discoveryPrefs() {
    const added = library ? library.activities.filter((d) => trackedAs(d)).map((d) => d.id)
      : Object.keys(discover.added);
    return { enabled: discover.enabled !== false, added, dismissed: discover.dismissed };
  }

  /**
   * Where Daily Discoveries stand, from the one Achieved notification setup
   * (reminderState) plus the person's own on/off preference:
   * unavailable | off (their choice) | install | denied | connect (permission granted,
   * this device not connected for push) | ask (permission not asked yet) | on
   */
  function discoveryStatus() {
    const st = reminderState();
    if (st === 'unconfigured' || st === 'unsupported') return 'unavailable';
    if (discover.enabled === false) return 'off';
    if (st === 'needs-install') return 'install';
    if (st === 'denied') return 'denied';
    if (st === 'off') return Notification.permission === 'granted' ? 'connect' : 'ask';
    return 'on';
  }

  /** The dashboard banner for the current state, or null. key identifies it for "Not now". */
  function discoveryBanner() {
    const status = discoveryStatus();
    // When the reminders banner is showing, it already covers notification setup
    // (install, blocked, Turn On): never a second banner about the same permission.
    const remindersBanner = hasActiveSchedule();
    const btn = (action, label, quiet) =>
      `<button type="button" class="reminder-btn${quiet ? ' quiet' : ''}" data-action="${action}">${label}</button>`;
    let b = null;
    switch (status) {
      case 'install':
        if (!remindersBanner) b = { key: 'install', tone: 'muted',
          text: 'Add Achieved to your Home Screen (Share → Add to Home Screen) to receive up to three tiny activity ideas a day.' };
        break;
      case 'denied':
        // Only for someone who turned Discoveries on: they expect them and they can't arrive.
        if (!remindersBanner && discover.enabled === true) b = { key: 'denied', tone: 'muted',
          text: 'Notifications for Achieved are blocked, so discoveries can’t arrive. To receive them, allow notifications for Achieved in your browser or phone Settings.' };
        break;
      case 'connect':
        if (!remindersBanner) b = { key: 'connect', tone: '',
          text: 'Notifications are allowed, but this device isn’t connected to Achieved notifications yet.',
          action: btn('discover-on', 'Connect') };
        break;
      case 'ask':
        if (!remindersBanner) b = { key: 'ask', tone: '',
          text: 'Up to three tiny activity ideas a day, like a glass of water or a short stretch. Try one, and add it if you like it.',
          action: btn('discover-on', 'Turn On') };
        break;
      case 'on':
        if (discover.enabled === undefined) {
          b = { key: 'intro', tone: '', ok: true,
            text: 'Now on, with your existing Achieved notifications: up to three tiny activity ideas a day. Try one, and add it if you like it.',
            action: btn('discover-off', 'Turn off', true) };
        } else if (push.lastSyncOk === false && !remindersBanner) {
          b = { key: 'sync', tone: 'muted',
            text: 'Couldn’t reach the Achieved notification server. It will retry when you’re online.' };
        }
        break;
      default: // unavailable, or turned off by the person
        break;
    }
    if (!b || discover.hidden === b.key) return null;
    return b;
  }

  function discoveryBannerHtml() {
    const b = discoveryBanner();
    if (!b) return '';
    const close = b.ok
      ? '<button type="button" class="reminder-btn" data-action="discover-ack">OK</button>'
      : '<button type="button" class="reminder-btn quiet" data-action="discover-later">Not now</button>';
    return `
      <div class="reminder-banner discover-banner ${b.tone}" role="status" data-state="${b.key}">
        <span class="reminder-icon">${ICON_SPARK}</span>
        <span class="reminder-text"><strong>Daily Discoveries</strong><span>${b.text}</span></span>
        <span class="banner-actions">${b.action || ''}${close}</span>
      </div>`;
  }

  /** Turn on: a preference only, unless notifications aren't set up yet, then the existing Achieved flow. */
  function discoveryTurnOn() {
    discover.enabled = true;
    delete discover.hidden;
    saveDiscover();
    if (reminderState() === 'on') {
      scheduleSync(0);
      render();
      notice('Daily Discoveries are on. Up to three a day.');
      return;
    }
    if (reminderState() === 'denied') { render(); return; } // never re-ask: the banner explains Settings
    enableReminders(); // the same flow Daily Reminders use (asks the browser only if it hasn't been asked)
  }
  function discoveryNotNow() {
    const b = discoveryBanner();
    if (b) discover.hidden = b.key;
    saveDiscover();
    renderBanner();
  }
  function discoveryAck() {
    discover.enabled = true;
    discover.hidden = 'intro';
    saveDiscover();
    renderBanner();
  }
  function discoveryTurnOff() {
    discover.enabled = false;
    saveDiscover();
    scheduleSync(0);
    render();
    notice('Daily Discoveries are off.');
  }

  function windowsLabel(d) {
    const names = d.windows.map((w) => w[0].toUpperCase() + w.slice(1));
    return names.length > 1 ? names.slice(0, -1).join(', ') + ' or ' + names[names.length - 1].toLowerCase() : names[0];
  }
  function proofText(d, count) {
    const sp = library.socialProof;
    if (count >= sp.minCount) return sp.countTemplate.replace('{count}', String(count));
    let h = 0;
    for (const ch of d.id + todayKey()) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return sp.neutral[h % sp.neutral.length];
  }

  function renderDiscovery(route) {
    if (!library) {
      app.innerHTML = '<div class="history"><p class="history-empty">Loading…</p></div>';
      loadLibrary().then((lib) => {
        if (getRoute().view !== 'discover') return;
        if (lib) render();
        else app.innerHTML = '<div class="history"><p class="history-empty">This discovery can’t be shown while offline.</p></div>';
      });
      return;
    }
    const d = findDiscovery(route.id);
    if (!d) {
      app.innerHTML = '<div class="history"><h2 class="page-title">Not found</h2><p class="history-empty">This discovery isn’t available any more.</p></div>';
      return;
    }
    const time = route.time ? fmtClock(route.time.slice(0, 2) + ':' + route.time.slice(2)) : windowsLabel(d);
    const tracked = trackedAs(d);
    let actions;
    if (tracked) {
      actions = `<p class="discover-status">Already in your activities${tracked.goal ? ' · ' + escapeHtml(tracked.goal.name) : ''}</p>
        <button type="button" class="primary-btn discover-main" data-action="discover-show">Show in My Activities</button>`;
    } else {
      actions = `<button type="button" class="primary-btn discover-main" data-action="discover-add">Add to My Activities</button>` +
        (discover.dismissed[d.id]
          ? '<p class="discover-status">You marked this as not interested. You’ll see it less often.</p>'
          : '<button type="button" class="text-btn" data-action="discover-dismiss">Not interested</button>');
    }
    app.innerHTML = `
      <div class="history discover">
        <p class="discover-kicker">${ICON_SPARK}<span>Daily Discovery</span></p>
        <h2 class="page-title">${escapeHtml(d.name)}</h2>
        <p class="discover-instruction">${escapeHtml(d.instruction)}</p>
        <div class="list discover-facts">
          <div class="discover-fact"><span>${route.time ? 'Suggested at' : 'Suggested for'}</span><strong>${escapeHtml(time)}</strong></div>
          <div class="discover-fact"><span>${escapeHtml(proofText(d, route.count))}</span></div>
        </div>
        <div class="discover-actions">${actions}</div>
        <p class="discover-foot">${discoveryFoot()}</p>
      </div>`;
  }

  function discoveryFoot() {
    const link = (action, label) => `<button type="button" class="link-btn" data-action="${action}">${label}</button>`;
    switch (discoveryStatus()) {
      case 'on': return 'Daily Discoveries are on. ' + link('discover-off', 'Turn off');
      case 'denied': return 'Notifications for Achieved are blocked in Settings, so Daily Discoveries can’t arrive.';
      case 'install': return 'Add Achieved to your Home Screen to receive Daily Discoveries.';
      case 'unavailable': return 'Daily Discoveries aren’t available in this browser.';
      case 'connect': return 'This device isn’t connected to Achieved notifications. ' + link('discover-on', 'Connect');
      default: return 'Daily Discoveries are off. ' + link('discover-on', 'Turn on');
    }
  }

  function discoveryAdd() {
    const d = findDiscovery(getRoute().id);
    if (!d) return;
    if (trackedAs(d)) { render(); return; } // never a duplicate
    const onAdded = (goal, activity) => {
      discover.added[d.id] = { goalId: goal.id, activityId: activity.id, at: new Date().toISOString() };
      delete discover.dismissed[d.id];
      saveDiscover();
      scheduleSync(300);
      render();
      openSheet({
        variant: 'alert',
        title: 'Added to My Activities',
        message: `“${activity.name}” is now part of ${goal.name}.`,
        actions: [
          { label: 'View', style: 'primary', run: () => { location.hash = '#/a/' + encodeURIComponent(goal.id) + '/' + encodeURIComponent(activity.id); } },
          { label: 'Done', style: 'cancel' },
        ],
      });
    };
    const addTo = (goalId) => addActivity(goalId, { name: trackerName(d), onAdded });
    const viaNewGoal = () => newGoal({ onCreated: (goal) => addTo(goal.id) });
    if (state.goals.length === 0) { viaNewGoal(); return; }
    openSheet({
      title: 'Add to which goal?',
      message: d.name,
      actions: state.goals.map((g) => ({ label: g.name, run: () => addTo(g.id) }))
        .concat([{ label: 'New Goal…', run: viaNewGoal }, { label: 'Cancel', style: 'cancel' }]),
    });
  }

  function discoveryDismiss() {
    const d = findDiscovery(getRoute().id);
    if (!d) return;
    discover.dismissed[d.id] = new Date().toISOString();
    saveDiscover();
    scheduleSync(300);
    location.hash = '#/';
    notice('Got it. You’ll see this one less often.');
  }

  function discoveryShow() {
    const d = findDiscovery(getRoute().id);
    const t = d && trackedAs(d);
    location.hash = t ? '#/a/' + encodeURIComponent(t.goal.id) + '/' + encodeURIComponent(t.activity.id) : '#/';
  }

  loadLibrary();

  // ------------------------------------------------------------------------
  // Understand My Activity: the behavioural layer.
  //   First order  – what is happening: opportunities() reads the existing 30-day
  //                  data (completed and missed days); nothing is tracked twice.
  //   Second order – why: obstacles anticipated at creation, and a check-in after
  //                  repeated misses (the user's own words, never assumed).
  //   Third order  – how to influence it: one rule-based adjustment, applied only
  //                  when the user confirms it, then observed over the next days.
  //
  // Stored on this device only, under INSIGHT_KEY (never sent to the push server):
  // {
  //   version: 1, clearedAt?: ISO,
  //   activities: { [activityId]: {
  //     goalId, goalName, name,             // last known, so records outlive deletion
  //     createdAt: ISO | null,              // when the activity was added (null: before this feature)
  //     obstacles: { at, items: [key], other, skipped } | null,
  //     plan: { text, interventionId, at } | null,   // an accepted cue, shown on the activity
  //     checkins: [ { id, runStart, runEnd, count, shownAt, status: 'open'|'answered'|'dismissed',
  //                   answeredAt?, reason?, other? } ],
  //     interventions: [ { id, checkinId, reason, kind, at, status: 'suggested'|'accepted'|'kept'|'rejected',
  //                        decidedAt?, startAt?, change?: { from: {name,time}, to: {name,time} },
  //                        planText?, baseline?: { done, total }, outcome?: { at, done, total },
  //                        feedback?: { answer, at }, feedbackSkippedAt? } ],
  //     planRemovals: [ { at, text } ]
  //   } }
  // }
  // ------------------------------------------------------------------------

  const INSIGHT_KEY = 'achieved:insight';

  /** Tunable thresholds (change here to experiment). */
  const BEHAVIOUR = {
    missedInARow: 2,            // consecutive missed opportunities before a check-in
    checkinCooldownDays: 7,     // at most one check-in per activity in this many days
    evaluateAfter: 5,           // opportunities observed after an adjustment before asking how it went
    keptCooldownDays: 30,       // "Keep my current activity": don't offer that adjustment again for this long
    insightMinOpportunities: 10, // per group, before comparing groups
    changeMinOpportunities: 5,   // before and after a time change
    insightMinDifference: 20,    // percentage points
  };

  const OBSTACLES = [
    ['tired', 'I might feel tired.'],
    ['time', 'I might run out of time.'],
    ['forget', 'I might forget.'],
    ['distracted', 'I might get distracted.'],
    ['motivation', 'I might lose motivation.'],
    ['surroundings', 'My surroundings might make it difficult.'],
    ['demanding', 'The activity might feel too demanding.'],
    ['unsure', 'I’m not sure yet.'],
    ['other', 'Something else.'],
  ];
  const REASONS = [
    ['tired', 'I was too tired.'],
    ['time', 'I ran out of time.'],
    ['forgot', 'I forgot.'],
    ['not-feel', 'I didn’t feel like doing it.'],
    ['unexpected', 'Something unexpected happened.'],
    ['other', 'Something else.'],
  ];
  // Offered under "Something else", so every rule has a way to be reached.
  const MORE_REASONS = [
    ['distracted', 'I got distracted.'],
    ['surroundings', 'My surroundings made it difficult.'],
    ['demanding', 'It felt too demanding.'],
  ];
  const reasonLabel = (key) => (REASONS.concat(MORE_REASONS).find((r) => r[0] === key) || [key, 'Something else.'])[1];
  const obstacleLabel = (key) => (OBSTACLES.find((o) => o[0] === key) || [key, key])[1];
  const FEEDBACK = [
    ['much', 'Yes, much easier.'],
    ['little', 'A little easier.'],
    ['none', 'No difference.'],
    ['harder', 'It made things harder.'],
  ];
  const feedbackLabel = (key) => (FEEDBACK.find((f) => f[0] === key) || [key, key])[1];

  function emptyInsight() { return { version: 1, activities: {} }; }

  function loadInsight() {
    let raw = null;
    try { raw = localStorage.getItem(INSIGHT_KEY); } catch (_) { return emptyInsight(); }
    if (raw == null) return emptyInsight();
    try {
      const d = JSON.parse(raw);
      if (!d || typeof d.activities !== 'object' || !d.activities) return emptyInsight();
      for (const r of Object.values(d.activities)) {
        if (!Array.isArray(r.checkins)) r.checkins = [];
        if (!Array.isArray(r.interventions)) r.interventions = [];
        if (!Array.isArray(r.planRemovals)) r.planRemovals = [];
      }
      return { version: 1, clearedAt: typeof d.clearedAt === 'string' ? d.clearedAt : undefined, activities: d.activities };
    } catch (_) {
      try { localStorage.setItem(INSIGHT_KEY + ':unreadable:' + Date.now(), raw); } catch (__) { /* ignore */ }
      return emptyInsight();
    }
  }

  let insight = loadInsight();

  function saveInsight() {
    try { localStorage.setItem(INSIGHT_KEY, JSON.stringify(insight)); return true; } catch (_) {
      notice('Could not save. Your device storage may be full.');
      insight = loadInsight(); // never show what isn't saved
      return false;
    }
  }

  /** The record for an activity (created on first write), with its latest names. */
  function record(goal, activity) {
    let r = insight.activities[activity.id];
    if (!r) {
      r = insight.activities[activity.id] = { createdAt: null, obstacles: null, plan: null,
        checkins: [], interventions: [], planRemovals: [] };
    }
    r.goalId = goal.id; r.goalName = goal.name; r.name = activity.name;
    return r;
  }

  /** Keep behavioural records labelled with an activity's latest names (they outlive renames and deletion). */
  function rememberNames(goal, activities) {
    let any = false;
    for (const a of activities) if (insight.activities[a.id]) { record(goal, a); any = true; }
    if (any) saveInsight();
  }

  const planFor = (activityId) => { const r = insight.activities[activityId]; return r && r.plan ? r.plan : null; };

  function noteActivityCreated(goal, activity) {
    record(goal, activity).createdAt = new Date().toISOString();
    saveInsight();
  }

  // ---------------------------------------------------------------- first order: what is happening

  /** When the activity was added: its own record, else its History "created" event, else unknown (null). */
  function trackedSince(a) {
    const r = insight.activities[a.id];
    if (r && r.createdAt) return r.createdAt;
    const ev = historyLog.events.find((e) => e.activityId === a.id && e.category === 'activity' && e.type === 'created');
    return ev ? ev.at : null;
  }

  /**
   * Resolved opportunities of a scheduled activity, oldest first:
   * [{ i, date, time, at, done }]. Built only from the existing 30-day data:
   *  - completed days count as done;
   *  - days whose date has passed uncompleted (dayStatus 'past') count as missed;
   *  - future days, and today while still pending, never count;
   *  - days whose commitment moment came before the activity was added never
   *    count, so a Day 1 set in the past creates no retroactive misses here.
   * Activities without a commitment time have no dates, so no opportunities.
   */
  function opportunities(a, now = new Date()) {
    if (!isScheduled(a)) return [];
    const since = trackedSince(a);
    const sinceMs = since ? Date.parse(since) : -Infinity;
    const missedTimes = {};
    for (const e of historyLog.events) {
      if (e.activityId === a.id && e.category === 'completion' && e.type === 'missed' && e.activityDate) missedTimes[e.activityDate] = e.scheduledTime;
    }
    const out = [];
    for (let i = 0; i < DAYS; i++) {
      const st = dayStatus(a, i, now);
      if (st === 'future') break;
      const date = dayDateKey(a.startDate, i);
      const c = a.completions && a.completions[i + 1];
      const time = (c && isTime(c.scheduledTime) && c.scheduledTime) || (isTime(missedTimes[date]) && missedTimes[date]) || a.time;
      const at = unlockAt(a.startDate, i, time).getTime();
      if (at < sinceMs) continue;
      if (a.days[i]) out.push({ i, date, time, at, done: true });
      else if (st === 'past') out.push({ i, date, time, at, done: false });
    }
    return out;
  }

  const rateOf = (ops) => ({ done: ops.filter((o) => o.done).length, total: ops.length });
  const pct = (x) => (x.total ? Math.round((x.done / x.total) * 100) : 0);
  const yesterdayKey = (now) => dateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
  const word = (n) => WORDS[n] || String(n);

  /** The current run of consecutive missed opportunities, if it is recent (ends yesterday or later). */
  function missedRun(a, now = new Date()) {
    const ops = opportunities(a, now);
    let n = 0;
    for (let k = ops.length - 1; k >= 0 && !ops[k].done; k--) n++;
    if (!n) return null;
    const last = ops[ops.length - 1];
    if (last.date < yesterdayKey(now)) return null; // an old pattern (e.g. a cycle that ended long ago)
    return { count: n, start: ops[ops.length - n].date, end: last.date };
  }

  // ---------------------------------------------------------------- second order: why

  /** An accepted adjustment still waiting for enough days to evaluate. */
  function evaluating(r, a, now) {
    return r.interventions.find((iv) => iv.status === 'accepted' && !evaluation(iv, a, now).ready);
  }

  /**
   * Whether this activity should show a check-in now. Never before the
   * threshold, never twice for the same run of misses (answered, skipped or
   * already on screen), at most once per cooldown, never while an adjustment
   * is being observed, and never for a run older than a "Clear".
   */
  function checkinDue(a, now = new Date()) {
    const run = missedRun(a, now);
    if (!run || run.count < BEHAVIOUR.missedInARow) return null;
    if (insight.clearedAt && run.start <= dateKey(new Date(insight.clearedAt))) return null;
    const r = insight.activities[a.id];
    if (!r) return { run, checkin: null };
    const same = r.checkins.find((c) => c.runStart === run.start);
    if (same) return same.status === 'open' ? { run, checkin: same } : null;
    const last = r.checkins[r.checkins.length - 1];
    if (last && now - Date.parse(last.shownAt) < BEHAVIOUR.checkinCooldownDays * 86400000) return null;
    if (evaluating(r, a, now)) return null;
    return { run, checkin: null };
  }

  // ---------------------------------------------------------------- third order: how to influence it

  const UNITS = 'min|mins|minute|minutes|hour|hours|hr|hrs|step|steps|page|pages|km|kms|mile|miles|rep|reps|push-?ups|pushups|squats|times|glasses|words|laps|sets|chapters|breaths';
  /** "Walk for 20 minutes" → "Walk for 10 minutes"; null when there is no amount to halve. */
  function halveName(name) {
    const m = name.match(new RegExp(`(\\d+)(\\s*)(${UNITS})\\b`, 'i'));
    if (!m) return null;
    const n = Number(m[1]);
    if (n < 2) return null;
    return cleanName(name.slice(0, m.index) + Math.max(1, Math.round(n / 2)) + m[2] + m[3] + name.slice(m.index + m[0].length));
  }

  /** An earlier time for evening and afternoon commitments; a little later for early mornings. */
  function shiftedTime(time) {
    const h = Number(time.slice(0, 2));
    if (h >= 17) return { time: '13:00', earlier: true };
    if (h >= 12) return { time: '10:00', earlier: true };
    const later = Math.min(h + 2, 11);
    return later === h ? null : { time: pad2(later) + time.slice(2), earlier: false };
  }

  const ANCHORS = ['After breakfast', 'After lunch', 'When I get home', 'After brushing my teeth'];
  const CLEARERS = ['Put my phone in another room', 'Close other apps and tabs', 'Go somewhere quieter', 'Get everything ready beforehand'];

  /** Rule table: what the user said → adjustments to consider, in order. */
  const RULES = {
    tired: ['shift-time', 'smaller'],
    time: ['smaller', 'shift-time'],
    forgot: ['anchor'],
    'not-feel': ['smaller'],
    distracted: ['environment'],
    surroundings: ['environment', 'shift-time'],
    demanding: ['smaller'],
  };

  /** Build one concrete adjustment of `kind` for this activity, or null when it doesn't apply. */
  function buildAdjustment(kind, a, reason) {
    const q = (s) => `“${s}”`;
    if (kind === 'shift-time') {
      if (!isTime(a.time)) return null;
      const t = shiftedTime(a.time);
      if (!t) return null;
      const name = reason === 'tired' ? (halveName(a.name) || a.name) : a.name;
      return {
        kind, question: t.earlier ? 'Would an earlier time be easier?' : 'Would a slightly later time be easier?',
        text: `Try ${q(name)} at ${fmtClock(t.time)}` + (name !== a.name ? ` instead of ${q(a.name)} at ${fmtClock(a.time)}.` : ` instead of ${fmtClock(a.time)}.`),
        change: { from: { name: a.name, time: a.time }, to: { name, time: t.time } },
      };
    }
    if (kind === 'smaller') {
      const name = halveName(a.name);
      if (name) {
        return { kind, question: 'Would a shorter version be easier to keep?',
          text: `Try ${q(name)} for now. You can make it longer again whenever you like.`,
          change: { from: { name: a.name, time: a.time }, to: { name, time: a.time } } };
      }
      return { kind, question: 'Would a smaller start help?',
        text: 'Commit to just the first two minutes. Carry on only if you want to.',
        plan: { options: ['Start with just two minutes'] } };
    }
    if (kind === 'anchor') {
      return { kind, question: 'Would linking it to something you already do help?',
        text: 'Do it straight after something that already happens every day, such as lunch or getting home.',
        plan: { options: ANCHORS } };
    }
    if (kind === 'environment') {
      return { kind, question: 'Would changing your surroundings help?',
        text: 'Before you start, remove one distraction, or move somewhere it’s easier to begin.',
        plan: { options: CLEARERS } };
    }
    return null;
  }

  /**
   * Pick ONE adjustment for the reason given: the first rule that applies to
   * this activity and that the user hasn't turned down ("Not useful" never
   * again; "Keep my current activity" not for keptCooldownDays) and isn't
   * already being tried.
   */
  function chooseAdjustment(r, a, reason, now = new Date()) {
    for (const kind of RULES[reason] || []) {
      const past = r.interventions.filter((iv) => iv.kind === kind);
      if (past.some((iv) => iv.status === 'rejected')) continue;
      if (past.some((iv) => iv.status === 'kept' && now - Date.parse(iv.decidedAt) < BEHAVIOUR.keptCooldownDays * 86400000)) continue;
      if (past.some((iv) => iv.status === 'accepted' && !evaluation(iv, a, now).ready)) continue;
      const adj = buildAdjustment(kind, a, reason);
      if (adj) return adj;
    }
    return null;
  }

  // ---------------------------------------------------------------- evaluation

  /** The first `evaluateAfter` opportunities after an adjustment started. */
  function evaluation(iv, a, now = new Date()) {
    const n = BEHAVIOUR.evaluateAfter;
    if (!a || !iv.startAt) return { ready: false, seen: 0, need: n };
    const start = Date.parse(iv.startAt);
    const after = opportunities(a, now).filter((o) => o.at >= start).slice(0, n);
    if (after.length < n) return { ready: false, seen: after.length, need: n };
    return Object.assign({ ready: true, need: n }, rateOf(after));
  }

  function observedText(iv, done, total) {
    const b = iv.baseline;
    const before = b && b.total ? ` Before the change: ${b.done} of the previous ${b.total}.` : '';
    return `Completed on ${done} of the ${total} scheduled days since the change.${before}`;
  }

  // ---------------------------------------------------------------- which card to show

  let cardCache = null; // computed once per home render

  /**
   * At most one behavioural card on screen. In order: a suggestion waiting
   * for an answer, a follow-up that's ready, then a new check-in.
   */
  function currentCard(now = new Date()) {
    const live = [];
    for (const g of state.goals) for (const a of g.activities) live.push({ g, a });
    for (const { g, a } of live) {
      const r = insight.activities[a.id];
      const iv = r && r.interventions.find((x) => x.status === 'suggested');
      if (iv) return { type: 'suggestion', goalId: g.id, activityId: a.id, iv };
    }
    for (const { g, a } of live) {
      const r = insight.activities[a.id];
      if (!r) continue;
      for (const iv of r.interventions) {
        if (iv.status !== 'accepted' || iv.feedback || iv.feedbackSkippedAt) continue;
        const ev = evaluation(iv, a, now);
        if (!ev.ready) continue;
        if (!iv.outcome) { iv.outcome = { at: now.toISOString(), done: ev.done, total: ev.total }; saveInsight(); }
        return { type: 'followup', goalId: g.id, activityId: a.id, iv };
      }
    }
    for (const { g, a } of live) {
      const due = checkinDue(a, now);
      if (!due) continue;
      // A new check-in is recorded (shownAt) only when its card is actually drawn: behaviourCardHtml.
      return { type: 'checkin', goal: g, goalId: g.id, activityId: a.id, checkin: due.checkin, run: due.run };
    }
    return null;
  }

  const chip = (action, key, label, extra = '') =>
    `<button type="button" class="bh-chip"${action ? ` data-action="${action}"` : ''} data-key="${escapeHtml(key)}"${extra}>${escapeHtml(label)}</button>`;

  /** The card for this activity, if it's the one card on screen. */
  function behaviourCardHtml(goal, a) {
    const card = cardCache !== null ? cardCache : currentCard();
    if (!card || card.activityId !== a.id) return '';
    const name = `“${escapeHtml(a.name)}”`;
    if (card.type === 'checkin') {
      if (!card.checkin) { // first time on screen: record it, once
        const c = { id: uid(), runStart: card.run.start, runEnd: card.run.end, count: card.run.count,
          shownAt: new Date().toISOString(), status: 'open' };
        record(card.goal, a).checkins.push(c);
        if (!saveInsight()) return '';
        card.checkin = c;
      }
      const n = card.run.count;
      return `
        <div class="bh-card" data-bh-id="${escapeHtml(card.checkin.id)}" role="group" aria-label="Check-in">
          <p class="bh-kicker">Check-in</p>
          <p class="bh-title">${name} hasn’t happened on the last ${word(n)} scheduled days.</p>
          <p class="bh-text">Can you tell us what got in the way?</p>
          <div class="bh-chips">${REASONS.map(([k, l]) => chip(k === 'other' ? 'bh-other' : 'bh-reason', k, l)).join('')}</div>
          <div class="bh-more" hidden>
            <div class="bh-chips">${MORE_REASONS.map(([k, l]) => chip('bh-reason', k, l)).join('')}</div>
            <div class="bh-row">
              <input class="field-input bh-input" type="text" maxlength="${MAX_NAME}" placeholder="Or describe it (optional)" aria-label="What got in the way">
              <button type="button" class="reminder-btn" data-action="bh-other-send">Send</button>
            </div>
          </div>
          <div class="bh-foot"><button type="button" class="text-btn bh-skip" data-action="bh-skip">Skip</button></div>
        </div>`;
    }
    if (card.type === 'suggestion') {
      const iv = card.iv;
      const said = iv.reason === 'other' && iv.other ? `“${escapeHtml(iv.other)}”` : escapeHtml(reasonLabel(iv.reason));
      return `
        <div class="bh-card" data-bh-id="${escapeHtml(iv.id)}" role="group" aria-label="Suggested adjustment">
          <p class="bh-kicker">Suggestion</p>
          <p class="bh-title">${escapeHtml(iv.question)}</p>
          <p class="bh-text">${escapeHtml(iv.text)}</p>
          <p class="bh-note">You said: ${said} This is a suggestion, not a finding. Nothing changes unless you confirm it.</p>
          <div class="bh-actions">
            <button type="button" class="reminder-btn" data-action="bh-accept">Try this change</button>
            <button type="button" class="reminder-btn quiet" data-action="bh-keep">Keep my current activity</button>
            <button type="button" class="reminder-btn quiet" data-action="bh-reject">Not useful</button>
          </div>
        </div>`;
    }
    const iv = card.iv;
    return `
      <div class="bh-card" data-bh-id="${escapeHtml(iv.id)}" role="group" aria-label="Follow-up">
        <p class="bh-kicker">Follow-up</p>
        <p class="bh-title">${escapeHtml(changeSummary(iv))}</p>
        <p class="bh-text">${escapeHtml(observedText(iv, iv.outcome.done, iv.outcome.total))}</p>
        <p class="bh-note">This is what was observed. Other things may have played a part too.</p>
        <p class="bh-text"><strong>Did this change make the activity easier?</strong></p>
        <div class="bh-chips">${FEEDBACK.map(([k, l]) => chip('bh-feedback', k, l)).join('')}</div>
        <div class="bh-foot"><button type="button" class="text-btn bh-skip" data-action="bh-feedback-skip">Skip</button></div>
      </div>`;
  }

  function changeSummary(iv) {
    if (iv.change) {
      const f = iv.change.from, t = iv.change.to;
      const parts = [];
      if (f.name !== t.name) parts.push(`“${f.name}” → “${t.name}”`);
      if (f.time !== t.time) parts.push(`${fmtClock(f.time)} → ${fmtClock(t.time)}`);
      return `You changed ${parts.join(', ')} on ${fmtDayKey(dateKey(new Date(iv.startAt)))}.`;
    }
    return `You started a plan on ${fmtDayKey(dateKey(new Date(iv.startAt)))}: “${iv.planText}”.`;
  }

  /** The accepted plan, shown quietly under the activity's schedule. */
  function planLineHtml(a) {
    const p = planFor(a.id);
    return p ? `<p class="activity-plan"><span>Plan</span> ${escapeHtml(p.text)}</p>` : '';
  }

  // ---------------------------------------------------------------- actions

  function cardContext(el) {
    const actEl = el.closest('[data-activity-id]');
    const goalEl = el.closest('[data-goal-id]');
    const cardEl = el.closest('[data-bh-id]');
    if (!actEl || !goalEl || !cardEl) return null;
    const goal = findGoal(goalEl.dataset.goalId);
    const a = findActivity(goalEl.dataset.goalId, actEl.dataset.activityId);
    if (!goal || !a) return null;
    const r = record(goal, a);
    const id = cardEl.dataset.bhId;
    return { goal, a, r, el: cardEl, checkin: r.checkins.find((c) => c.id === id), iv: r.interventions.find((x) => x.id === id) };
  }

  /** Re-render only this activity (keeps scroll position and the goal summary animation). */
  function refreshActivity(goal, a) {
    const el = app.querySelector(`[data-activity-id="${CSS.escape(a.id)}"]`);
    if (!el) return render();
    cardCache = null;
    el.outerHTML = renderActivity(goal, a);
  }

  /** The user answered the check-in: record it (as given), then offer one adjustment, if any applies. */
  function answerCheckin(ctx, reason, other) {
    const now = new Date();
    const c = ctx.checkin;
    if (!c || c.status !== 'open') return;
    c.status = 'answered'; c.answeredAt = now.toISOString(); c.reason = reason;
    if (other) c.other = other;
    const adj = chooseAdjustment(ctx.r, ctx.a, reason, now);
    if (adj) {
      ctx.r.interventions.push(Object.assign({ id: uid(), checkinId: c.id, reason, other: other || undefined,
        at: now.toISOString(), status: 'suggested' }, adj, adj.plan ? { plan: undefined, planOptions: adj.plan.options } : {}));
    } else {
      c.noSuggestion = true;
    }
    if (!saveInsight()) return;
    refreshActivity(ctx.goal, ctx.a);
    if (!adj) notice('Thanks. That’s noted in My Insights.');
  }

  function decide(ctx, status) {
    const iv = ctx.iv;
    if (!iv || iv.status !== 'suggested') return;
    iv.status = status; iv.decidedAt = new Date().toISOString();
    if (!saveInsight()) return;
    refreshActivity(ctx.goal, ctx.a);
    notice(status === 'rejected' ? 'Thanks. Achieved won’t suggest this again.' : 'Okay. Your activity stays as it is.');
  }

  /** Mark an adjustment as started and record what things looked like just before it. */
  function startAdjustment(r, a, iv, extra) {
    const now = new Date();
    const before = opportunities(a, now).filter((o) => o.at < now.getTime()).slice(-BEHAVIOUR.evaluateAfter);
    Object.assign(iv, { status: 'accepted', decidedAt: now.toISOString(), startAt: now.toISOString(),
      baseline: rateOf(before) }, extra);
    return saveInsight();
  }

  /** "Try this change": nothing changes until the user confirms it in this dialog. */
  function acceptAdjustment(ctx) {
    const { goal, a, r, iv } = ctx;
    if (!iv || iv.status !== 'suggested') return;
    if (iv.change) {
      if (!isScheduled(a)) { notice('This activity no longer has a commitment time, so this change can’t be applied.'); return; }
      const to = iv.change.to;
      openSheet({
        variant: 'alert',
        className: 'bh-sheet',
        title: 'Change this activity?',
        message: `Your completed days and History stay exactly as they are. You can change it back any time with Edit Activity.`,
        input: { value: to.name },
        body: `
          <div class="fields">
            <div class="field">
              <label class="field-label" for="bh-time">Commitment time</label>
              <input id="bh-time" class="field-input" type="time" name="bh-time" value="${to.time}">
            </div>
            <p class="field-hint">Was ${escapeHtml(`“${a.name}” at ${fmtClock(a.time)}`)}.</p>
          </div>`,
        actions: [
          {
            label: 'Apply change', style: 'primary',
            run: (name, root) => {
              const tv = root.querySelector('[name="bh-time"]').value;
              const time = isTime(tv) ? tv : a.time;
              const from = { name: a.name, time: a.time };
              if (name === a.name && time === a.time) { notice('Nothing was changed.'); return; }
              if (!applyActivityChange(goal, a, name, { time, startDate: a.startDate }, { via: 'adjustment' })) return;
              startAdjustment(r, a, iv, { change: { from, to: { name, time } } });
              record(goal, a);
              saveInsight();
              render();
              notice(`Changed. Achieved will look at the next ${word(BEHAVIOUR.evaluateAfter)} scheduled days.`);
            },
          },
          { label: 'Cancel', style: 'cancel' },
        ],
      });
      return;
    }
    // A plan: the commitment itself doesn't change; the user picks or writes the cue.
    const options = iv.planOptions || [];
    openSheet({
      variant: 'alert',
      className: 'bh-sheet',
      title: iv.kind === 'anchor' ? 'Link it to something you already do' : iv.kind === 'environment' ? 'What will you change first?' : 'Your plan',
      message: 'Pick one, or write your own. It appears under the activity as a reminder to yourself.',
      input: { value: options.length === 1 ? options[0] : '', placeholder: iv.kind === 'anchor' ? 'e.g. After lunch' : 'Your plan' },
      body: options.length > 1 ? `<div class="bh-chips bh-pick">${options.map((o) => chip('', o, o)).join('')}</div>` : '',
      onMount: (root) => {
        const input = root.querySelector('.sheet-input');
        root.querySelectorAll('.bh-pick .bh-chip').forEach((b) => b.addEventListener('click', () => {
          input.value = b.dataset.key;
          input.dispatchEvent(new Event('input'));
          root.querySelectorAll('.bh-pick .bh-chip').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
        }));
      },
      actions: [
        {
          label: 'Start', style: 'primary',
          run: (text) => {
            if (!startAdjustment(r, a, iv, { planText: text })) return;
            r.plan = { text, interventionId: iv.id, at: iv.startAt };
            saveInsight();
            refreshActivity(goal, a);
            notice(`Plan saved. Achieved will look at the next ${word(BEHAVIOUR.evaluateAfter)} scheduled days.`);
          },
        },
        { label: 'Cancel', style: 'cancel' },
      ],
    });
  }

  function giveFeedback(ctx, answer) {
    const iv = ctx.iv;
    if (!iv || iv.status !== 'accepted') return;
    const at = new Date().toISOString();
    if (answer) iv.feedback = { answer, at }; else iv.feedbackSkippedAt = at;
    if (!saveInsight()) return;
    refreshActivity(ctx.goal, ctx.a);
    if (answer) notice('Thanks. It’s in My Insights.');
  }

  function removePlan(goalId, activityId) {
    const goal = findGoal(goalId);
    const a = findActivity(goalId, activityId);
    if (!goal || !a) return;
    const r = record(goal, a);
    if (!r.plan) return;
    r.planRemovals.push({ at: new Date().toISOString(), text: r.plan.text });
    r.plan = null;
    if (saveInsight()) refreshActivity(goal, a);
  }

  /** Optional step after a new activity is added. Skippable; never shown on edit. */
  function askObstacles(goal, activity, then) {
    const done = () => { if (then) then(); };
    openSheet({
      variant: 'alert',
      className: 'bh-sheet',
      title: 'What might make this activity difficult?',
      message: 'Understanding what gets in your way can help you make this activity easier to maintain.',
      body: `
        <div class="bh-chips bh-obstacles" role="group" aria-label="Possible obstacles">
          ${OBSTACLES.map(([k, l]) => chip('', k, l, ' aria-pressed="false"')).join('')}
        </div>
        <input class="field-input bh-input" type="text" maxlength="${MAX_NAME}" placeholder="What else might get in the way? (optional)" aria-label="Something else" hidden>`,
      onMount: (root) => {
        const other = root.querySelector('.bh-input');
        root.querySelectorAll('.bh-obstacles .bh-chip').forEach((b) => b.addEventListener('click', () => {
          const on = b.getAttribute('aria-pressed') !== 'true';
          b.setAttribute('aria-pressed', String(on));
          if (b.dataset.key === 'other') { other.hidden = !on; if (on) other.focus(); }
        }));
      },
      onDismiss: done,
      actions: [
        {
          label: 'Save', style: 'primary',
          run: (_, root) => {
            const items = [...root.querySelectorAll('.bh-obstacles .bh-chip[aria-pressed="true"]')].map((b) => b.dataset.key);
            const other = items.includes('other') ? cleanName(root.querySelector('.bh-input').value) : '';
            record(goal, activity).obstacles = items.length
              ? { at: new Date().toISOString(), items, other: other || undefined }
              : { at: new Date().toISOString(), items: [], skipped: true };
            saveInsight();
            done();
          },
        },
        {
          label: 'Skip', style: 'cancel',
          run: () => {
            record(goal, activity).obstacles = { at: new Date().toISOString(), items: [], skipped: true };
            saveInsight();
            done();
          },
        },
      ],
    });
  }

  // ---------------------------------------------------------------- My Insights

  const minutesIn = (name) => {
    const m = name.match(/(\d+)\s*(min|mins|minute|minutes|hour|hours|hr|hrs)\b/i);
    if (!m) return null;
    return /^h/i.test(m[2]) ? Number(m[1]) * 60 : Number(m[1]);
  };
  const partOfDay = (time) => { const h = Number(time.slice(0, 2)); return h < 12 ? 'morning' : h < 17 ? 'afternoon' : 'evening'; };
  const ofText = (x) => `${x.done} of ${x.total} scheduled days`;

  /** Observations from the user's own data, only where there's enough of it. */
  function observations(now = new Date()) {
    const out = [];
    const all = [];
    for (const g of state.goals) for (const a of g.activities) all.push({ g, a, ops: opportunities(a, now) });
    const min = BEHAVIOUR.insightMinOpportunities, diff = BEHAVIOUR.insightMinDifference;

    // Morning / afternoon / evening.
    const parts = {};
    for (const x of all) for (const o of x.ops) (parts[partOfDay(o.time)] = parts[partOfDay(o.time)] || []).push(o);
    const enough = Object.entries(parts).map(([k, ops]) => [k, rateOf(ops)]).filter(([, r]) => r.total >= min)
      .sort((p, q2) => pct(q2[1]) - pct(p[1]));
    if (enough.length >= 2) {
      const [hi, lo] = [enough[0], enough[enough.length - 1]];
      if (pct(hi[1]) - pct(lo[1]) >= diff) {
        out.push(`You’ve completed your ${hi[0]} activities more consistently than your ${lo[0]} activities (${ofText(hi[1])}, compared with ${ofText(lo[1])}).`);
      }
    }

    // Shorter / longer, where the name says how long.
    const short = [], long = [];
    for (const x of all) {
      const m = minutesIn(x.a.name);
      if (m == null) continue;
      (m <= 15 ? short : long).push(...x.ops);
    }
    const s = rateOf(short), l = rateOf(long);
    if (s.total >= min && l.total >= min && Math.abs(pct(s) - pct(l)) >= diff) {
      out.push(pct(s) > pct(l)
        ? `Your shorter activities (15 minutes or less) have been easier to maintain: ${ofText(s)}, compared with ${ofText(l)} for longer ones.`
        : `Your longer activities have been completed more consistently than your shorter ones: ${ofText(l)}, compared with ${ofText(s)}.`);
    }

    // Before and after a change of commitment time.
    for (const x of all) {
      const changes = historyLog.events.filter((e) => e.activityId === x.a.id && e.category === 'commitment' && e.type === 'time-changed');
      const ch = changes[changes.length - 1];
      if (!ch) continue;
      const t = Date.parse(ch.at);
      const before = rateOf(x.ops.filter((o) => o.at < t)), after = rateOf(x.ops.filter((o) => o.at >= t));
      const n = BEHAVIOUR.changeMinOpportunities;
      if (before.total < n || after.total < n || Math.abs(pct(after) - pct(before)) < diff) continue;
      out.push(`You’ve completed “${x.a.name}” ${pct(after) > pct(before) ? 'more' : 'less'} often since changing its time to ${fmtClock(ch.to)}: ${ofText(after)}, compared with ${ofText(before)} before.`);
    }
    return out;
  }

  /** Every record for one activity, newest first, each labelled by what kind of information it is. */
  function behaviourEvents(id, a, now) {
    const r = insight.activities[id];
    const ev = [];
    const push = (at, label, title, text, tone) => ev.push({ at, label, title, text, tone: tone || 'grey', n: ev.length });
    if (r.obstacles) {
      push(r.obstacles.at, 'You said', 'Possible obstacles',
        r.obstacles.skipped ? 'Skipped when the activity was added.'
          : r.obstacles.items.map((k) => (k === 'other' && r.obstacles.other ? `Something else: “${r.obstacles.other}”` : obstacleLabel(k))).join(' · '));
    }
    for (const c of r.checkins) {
      push(c.shownAt, 'Observed', 'Check-in shown', `After ${word(c.count)} missed scheduled days in a row (${fmtDayKey(c.runStart)} – ${fmtDayKey(c.runEnd)}).`);
      if (c.status === 'answered') {
        push(c.answeredAt, 'You said', 'What got in the way', (c.reason === 'other' && c.other ? `“${c.other}”` : reasonLabel(c.reason)) +
          (c.noSuggestion ? ' No adjustment was suggested.' : ''));
      } else if (c.status === 'dismissed') {
        push(c.answeredAt, 'You said', 'Check-in skipped', 'No answer given.');
      }
    }
    for (const iv of r.interventions) {
      push(iv.at, 'Suggestion', iv.question, iv.text);
      if (iv.status === 'kept') push(iv.decidedAt, 'You said', 'Kept the current activity', '');
      if (iv.status === 'rejected') push(iv.decidedAt, 'You said', 'Marked “Not useful”', 'This adjustment won’t be suggested again.');
      if (iv.status === 'accepted') {
        push(iv.startAt, 'Tested', 'Adjustment started', changeSummary(iv), 'green');
        const evn = a ? evaluation(iv, a, now) : { ready: false, seen: 0, need: BEHAVIOUR.evaluateAfter };
        const out = iv.outcome || (evn.ready ? evn : null);
        if (out) push(iv.outcome ? iv.outcome.at : now.toISOString(), 'Observed', 'What happened next', observedText(iv, out.done, out.total) + ' An observed change, not proof of cause.');
        else push(now.toISOString(), 'Observed', 'Still observing', a
          ? `${evn.seen} of ${evn.need} scheduled days so far. Achieved waits for all ${word(evn.need)} before comparing.`
          : 'The activity was deleted before there was enough to compare.');
        if (iv.feedback) push(iv.feedback.at, 'You said', 'Did it make things easier?', feedbackLabel(iv.feedback.answer), iv.feedback.answer === 'much' || iv.feedback.answer === 'little' ? 'green' : 'grey');
      }
    }
    for (const p of r.planRemovals) push(p.at, 'You said', 'Plan removed', `“${p.text}”`);
    return ev.sort((x, y) => Date.parse(y.at) - Date.parse(x.at) || y.n - x.n);
  }

  function renderInsights() {
    const now = new Date();
    const obs = observations(now);
    const tag = (label) => `<span class="tag bh-tag">${escapeHtml(label)}</span>`;
    const obsHtml = obs.length
      ? `<ol class="list">${obs.map((t) => `<li class="event"><div class="event-body"><p class="event-text">${tag('Observed')} ${escapeHtml(t)}</p></div></li>`).join('')}</ol>`
      : '<p class="history-empty">Not enough to compare yet. Observations appear once there are enough scheduled days to compare fairly.</p>';

    const ids = Object.keys(insight.activities);
    const blocks = ids.map((id) => {
      const r = insight.activities[id];
      const g = findGoal(r.goalId);
      const a = g ? g.activities.find((x) => x.id === id) : null;
      const events = behaviourEvents(id, a, now);
      if (!events.length) return '';
      return `
        <h3 class="date-head">${escapeHtml(a ? a.name : r.name || 'Activity')} · ${escapeHtml(g ? g.name : r.goalName || '')}${a ? '' : ' <span class="tag">Deleted</span>'}</h3>
        <ol class="list events">${events.map((e) => `
          <li class="event">
            <span class="event-dot ${e.tone}" aria-hidden="true"></span>
            <div class="event-body">
              <p class="event-title">${tag(e.label)} ${escapeHtml(e.title)}</p>
              ${e.text ? `<p class="event-text">${escapeHtml(e.text)}</p>` : ''}
              <p class="event-meta">${fmtDate(e.at)} · ${fmtTime(e.at)}</p>
            </div>
          </li>`).join('')}
        </ol>`;
    }).join('');

    return `
      <h2 class="page-title">My Insights</h2>
      <p class="page-sub">Based only on what you’ve recorded in Achieved. It stays on this device.</p>
      <h3 class="date-head">Observations</h3>
      ${obsHtml}
      ${blocks || '<h3 class="date-head">Activity records</h3><p class="history-empty">Nothing recorded yet. Answers you give when adding an activity, or in a check-in, appear here.</p>'}
      <p class="history-note">${tag('Observed')} from your completed and missed days · ${tag('You said')} your own answers · ${tag('Suggestion')} an idea to try, not a finding · ${tag('Tested')} an adjustment you chose to try.</p>
      <div class="bh-clear"><button type="button" class="text-btn" data-action="bh-clear">Clear behavioural information</button></div>`;
  }

  function confirmClearInsights() {
    openSheet({
      title: 'Clear behavioural information?',
      message: 'Possible obstacles, check-in answers, suggestions, plans and their outcomes will be permanently deleted from this device. Your activities, completed days and History are not affected.',
      actions: [
        {
          label: 'Clear', style: 'destructive',
          run: () => {
            const prev = insight;
            insight = { version: 1, clearedAt: new Date().toISOString(), activities: {} };
            if (!saveInsight()) { insight = prev; return; }
            render();
            notice('Behavioural information cleared.');
          },
        },
        { label: 'Cancel', style: 'cancel' },
      ],
    });
  }

  /** Handles the behavioural card's buttons; returns true when it handled the click. */
  function behaviourAction(action, el) {
    if (action === 'bh-clear') { confirmClearInsights(); return true; }
    if (!action.startsWith('bh-')) return false;
    const ctx = cardContext(el);
    if (!ctx) return true;
    switch (action) {
      case 'bh-reason': answerCheckin(ctx, el.dataset.key); break;
      case 'bh-other': {
        const more = ctx.el.querySelector('.bh-more');
        more.hidden = !more.hidden;
        el.setAttribute('aria-pressed', String(!more.hidden));
        if (!more.hidden) ctx.el.querySelector('.bh-input').focus({ preventScroll: true });
        break;
      }
      case 'bh-other-send': answerCheckin(ctx, 'other', cleanName(ctx.el.querySelector('.bh-input').value) || undefined); break;
      case 'bh-skip':
        if (ctx.checkin && ctx.checkin.status === 'open') {
          ctx.checkin.status = 'dismissed'; ctx.checkin.answeredAt = new Date().toISOString();
          if (saveInsight()) refreshActivity(ctx.goal, ctx.a);
        }
        break;
      case 'bh-accept': acceptAdjustment(ctx); break;
      case 'bh-keep': decide(ctx, 'kept'); break;
      case 'bh-reject': decide(ctx, 'rejected'); break;
      case 'bh-feedback': giveFeedback(ctx, el.dataset.key); break;
      case 'bh-feedback-skip': giveFeedback(ctx, null); break;
    }
    return true;
  }

  // ------------------------------------------------------------------------
  // Event delegation
  // ------------------------------------------------------------------------

  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-action]');
    if (!el || activeSheet) return;

    const goalEl = el.closest('[data-goal-id]');
    const activityEl = el.closest('[data-activity-id]');
    const goalId = goalEl && goalEl.dataset.goalId;
    const activityId = activityEl && activityEl.dataset.activityId;

    if (behaviourAction(el.dataset.action, el)) return;

    switch (el.dataset.action) {
      case 'new-goal': return newGoal();
      case 'add-activity': return addActivity(goalId);
      case 'goal-menu': return goalMenu(goalId);
      case 'activity-menu': return activityMenu(goalId, activityId);
      case 'toggle': return toggleDay(goalId, activityId, Number(el.dataset.day), el);
      case 'complete-today': {
        const a = findActivity(goalId, activityId);
        const i = todayIndex(a);
        return i >= 0 ? toggleDay(goalId, activityId, i) : undefined;
      }
      case 'start-now': return startNow(goalId);
      case 'enable-reminders': return enableReminders();
      case 'discover-on': return discoveryTurnOn();
      case 'discover-later': return discoveryNotNow();
      case 'discover-ack': return discoveryAck();
      case 'discover-off': return discoveryTurnOff();
      case 'discover-add': return discoveryAdd();
      case 'discover-dismiss': return discoveryDismiss();
      case 'discover-show': return discoveryShow();
      case 'open-history': return navigate(hrefGoals());
      case 'nav': return navigate(el.dataset.href);
      case 'back': return goBack();
    }
  });

  // ------------------------------------------------------------------------
  // Start
  // ------------------------------------------------------------------------

  detectMissed();
  lastSignature = timeSignature();
  render();
  boundaryTimer = setTimeout(refreshTimeState, msToNextBoundary());

  // Re-evaluate locks, missed days and midnight whenever the app is active.
  document.addEventListener('visibilitychange', refreshTimeState);
  window.addEventListener('focus', refreshTimeState);
  window.addEventListener('pageshow', refreshTimeState);
  setInterval(refreshTimeState, 15000);

  checkPermission();
  scheduleSync(600);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    checkPermission();
    scheduleSync(800);
  });
  // Also on focus / page show, in case visibility events don't fire.
  window.addEventListener('focus', checkPermission);
  window.addEventListener('pageshow', checkPermission);
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (!e.data || e.data.type !== 'open') return;
      const hash = new URL(e.data.url, location.href).hash;
      if (hash && hash !== location.hash) location.hash = hash; else render();
    });
  }

  // ------------------------------------------------------------------------
  // App updates
  // A new published version installs in the background and takes over from
  // the old one. The open page then reloads once to show it, at an idle
  // moment (no dialog open, not typing). Your data lives in localStorage and
  // is untouched by updates; the worker registration (and so the push
  // subscription for reminders) is kept.
  // ------------------------------------------------------------------------

  if ('serviceWorker' in navigator && window.isSecureContext) {
    const RELOAD_KEY = 'achieved:update-reload';
    const UPDATE_CHECK_MS = 60 * 1000;
    let registration = null;
    let lastCheck = 0;
    let reloadPending = false;
    let reloading = false;
    let hadController = !!navigator.serviceWorker.controller;

    const isIdle = () => !activeSheet && !(document.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName));

    function reloadIfReady() {
      if (!reloadPending || reloading || !isIdle()) return;
      // Never reload twice in quick succession (guards against any loop).
      const last = Number(sessionStorage.getItem(RELOAD_KEY) || 0);
      if (Date.now() - last < 10000) { reloadPending = false; return; }
      reloading = true;
      sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
      location.reload();
    }

    function checkForUpdate(force) {
      if (!registration || document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (!force && now - lastCheck < UPDATE_CHECK_MS) return;
      lastCheck = now;
      registration.update().catch(() => { /* offline: try again next time */ });
    }

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      // The very first install taking control is not an update: no reload.
      if (!hadController) { hadController = true; return; }
      reloadPending = true;
      reloadIfReady();
    });

    window.addEventListener('load', () => {
      navigator.serviceWorker.register('service-worker.js', { updateViaCache: 'none' }).then((reg) => {
        registration = reg;
        // An older worker left waiting by a previous version: let it take over.
        if (reg.waiting && navigator.serviceWorker.controller) reg.waiting.postMessage({ type: 'skip-waiting' });
        checkForUpdate(true);
      }).catch(() => {});
    });

    // Opened or brought back to the foreground: look for a new version.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') { checkForUpdate(); reloadIfReady(); }
    });
    window.addEventListener('focus', () => checkForUpdate());
    window.addEventListener('pageshow', () => checkForUpdate());
    // A long-open app still notices new versions.
    setInterval(() => checkForUpdate(), 30 * 60 * 1000);
    // A dialog that postponed the reload has closed, or typing ended: try again.
    document.addEventListener('click', () => setTimeout(reloadIfReady, 400), true);
    document.addEventListener('focusout', () => setTimeout(reloadIfReady, 400), true);
  }
})();
