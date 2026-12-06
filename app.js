/* ==========================================================================
   Achieved
   A goal is achieved through activities.
   An activity is achieved through 30 days of deliberate action.

   Data model (stored in localStorage under STORAGE_KEY):
   {
     version: 1,
     goals: [
       { id, name, activities: [ { id, name, days: [bool × 30] } ] }
     ]
   }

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
        goal.activities.push({
          id: safeId(a.id),
          name: cleanName(a.name) || 'Untitled activity',
          days: Array.from({ length: DAYS }, (_, i) => src[i] === true),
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
  function commit(mutate) {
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
    return true;
  }

  // ------------------------------------------------------------------------
  // History: append-only event log
  // ------------------------------------------------------------------------

  const CATEGORIES = [
    { key: 'completion', title: 'Task completion history', desc: 'Days marked and unmarked' },
    { key: 'goal', title: 'Goal updates history', desc: 'Goal created, renamed or deleted' },
    { key: 'activity', title: 'Activity updates history', desc: 'Activities added, renamed or deleted' },
    { key: 'commitment', title: 'Commitment history', desc: '30-day commitments started and completed' },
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

  function renderActivity(goal, activity) {
    const done = countDone(activity);
    let cells = '';
    for (let i = 0; i < DAYS; i++) {
      const on = activity.days[i];
      cells +=
        `<button type="button" class="day${on ? ' done' : ''}" data-action="toggle" data-day="${i}" ` +
        `aria-pressed="${on}" aria-label="Day ${i + 1}">${i + 1}</button>`;
    }
    return `
      <div class="activity" data-activity-id="${escapeHtml(activity.id)}">
        <div class="activity-head">
          <h3 class="activity-name">${escapeHtml(activity.name)}</h3>
          <span class="activity-count${done === DAYS ? ' complete' : ''}" aria-label="${done} of ${DAYS} days">${countHtml(done)}</span>
          <button type="button" class="menu-btn" data-action="activity-menu" aria-label="Options for ${escapeHtml(activity.name)}">${ICON_MORE}</button>
        </div>
        <div class="days" role="group" aria-label="${escapeHtml(activity.name)}: 30 days">${cells}</div>
      </div>`;
  }

  /** Overall progress of a goal across all of its activities. */
  function goalStats(goal) {
    const total = goal.activities.length * DAYS;
    const completed = goal.activities.reduce((n, a) => n + countDone(a), 0);
    const missed = total - completed;
    const pct = total === 0 ? 0 : Math.round((completed / total) * 100);
    return { total, completed, missed, pct };
  }

  function renderGoalSummary(goal) {
    if (goal.activities.length === 0) return '';
    const s = goalStats(goal);
    return `
      <div class="goal-summary">
        <div class="stat-grid">
          <div class="stat stat-done">
            <span class="stat-num" data-stat="completed">${s.completed}</span>
            <span class="stat-label">Completed</span>
            <span class="stat-sub">Days honoured</span>
          </div>
          <div class="stat stat-missed">
            <span class="stat-num" data-stat="missed">${s.missed}</span>
            <span class="stat-label">Missed</span>
            <span class="stat-sub">Days not honoured</span>
          </div>
        </div>
        <div class="fulfil">
          <div class="fulfil-row">
            <span>Commitment fulfilment</span>
            <span class="fulfil-pct" data-stat="pct">${s.pct}%</span>
          </div>
          <div class="bar" role="progressbar" aria-label="Commitment fulfilment" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${s.pct}">
            <div class="bar-fill" style="width:${s.pct}%"></div>
          </div>
          <div class="fulfil-foot">
            <span><span data-stat="completed">${s.completed}</span> fulfilled</span>
            <span><span data-stat="missed">${s.missed}</span> missed</span>
          </div>
        </div>
      </div>`;
  }

  /** Refresh a goal's summary numbers in place (keeps the bar animation). */
  function updateGoalSummary(goalEl, goal) {
    const s = goalStats(goal);
    goalEl.querySelectorAll('[data-stat="completed"]').forEach((el) => { el.textContent = s.completed; });
    goalEl.querySelectorAll('[data-stat="missed"]').forEach((el) => { el.textContent = s.missed; });
    goalEl.querySelectorAll('[data-stat="pct"]').forEach((el) => { el.textContent = s.pct + '%'; });
    const bar = goalEl.querySelector('.bar');
    if (bar) {
      bar.setAttribute('aria-valuenow', s.pct);
      bar.querySelector('.bar-fill').style.width = s.pct + '%';
    }
  }

  function renderGoal(goal) {
    const n = goal.activities.length;
    const meta = n === 0 ? 'No activities yet' : n === 1 ? '1 activity' : `${n} activities`;
    const pct = n === 0 ? '' : `<span class="goal-pct" data-stat="pct">${goalStats(goal).pct}%</span>`;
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
    app.innerHTML = state.goals.map(renderGoal).join('');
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
    if (route.view === 'goal') return { href: hrefGoals(), label: 'History' };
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
    if (route.view === 'home') {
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

  /** Turn one event into { title, text, extra, tone }. */
  function describe(e) {
    const act = escapeHtml(e.activityName || '');
    const days = (n) => plural(n, 'day', 'days');
    switch (e.category + ':' + e.type) {
      case 'completion:day':
        return e.to === 'completed'
          ? { title: `${act} — Day ${e.day}`, text: 'Marked as completed', tone: 'green' }
          : { title: `${act} — Day ${e.day}`, text: 'Changed from completed to not completed', tone: 'grey' };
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
        return { title: 'Activity renamed', text: `${q(e.from)} → ${q(e.to)}`, tone: 'grey' };
      case 'activity:deleted':
        return { title: act, text: `Activity deleted${e.reason === 'goal-deleted' ? ' with its goal' : ''} · had ${e.completed || 0}/${DAYS} days completed`, tone: 'grey' };
      case 'activity:imported':
        return { title: act, text: 'Activity existed before history began', extra: 'Creation date unknown.', tone: 'grey' };
      case 'commitment:started':
        return { title: act, text: '30-day commitment started', tone: 'grey' };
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
      ? '<p class="history-note">Days are 30 counters, not calendar dates, so each event shows when it was recorded.</p>'
      : '';
    return `
      <h2 class="page-title">${cat.title}</h2>
      <p class="page-sub">${escapeHtml(g.name)}</p>
      ${body}
      ${note}`;
  }

  function render() {
    const route = getRoute();
    renderTopbar(route);
    document.body.classList.toggle('in-history', route.view !== 'home');
    if (route.view === 'home') return renderHome();
    app.innerHTML = `<div class="history">${
      route.view === 'goals' ? renderHistoryGoals()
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
    root.className = 'sheet-root' + (opts.variant === 'alert' ? ' alert' : '');
    root.innerHTML = `
      <div class="sheet-backdrop" data-sheet-cancel></div>
      <div class="sheet" role="dialog" aria-modal="true" aria-label="${escapeHtml(opts.title || '')}">
        ${opts.title ? `<p class="sheet-title">${escapeHtml(opts.title)}</p>` : ''}
        ${opts.message ? `<p class="sheet-message">${escapeHtml(opts.message)}</p>` : ''}
        ${opts.input ? `<input class="sheet-input" type="text" maxlength="${MAX_NAME}" autocomplete="off" autocapitalize="sentences" enterkeyhint="done" spellcheck="true">` : ''}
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
      if (action.run) action.run(value);
    };

    root.addEventListener('click', (e) => {
      if (e.target.closest('[data-sheet-cancel]')) return closeSheet();
      const btn = e.target.closest('[data-sheet-action]');
      if (btn && !btn.disabled) run(Number(btn.dataset.sheetAction));
    });

    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closeSheet(); }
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

  function newGoal() {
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

  function addActivity(goalId) {
    const goal = findGoal(goalId);
    if (!goal) return;
    openSheet({
      variant: 'alert',
      title: 'New Activity',
      message: goal.name,
      input: { placeholder: 'e.g. Walk for 30 minutes' },
      actions: [
        {
          label: 'Add', style: 'primary',
          run: (name) => {
            const activity = { id: uid(), name, days: Array(DAYS).fill(false) };
            if (commit(() => {
              goal.activities.push(activity);
              logEvent(Object.assign({ category: 'activity', type: 'created' }, activityRef(goal, activity)));
              logEvent(Object.assign({ category: 'commitment', type: 'started' }, activityRef(goal, activity)));
            })) {
              render();
              const el = app.querySelector(`[data-activity-id="${CSS.escape(activity.id)}"]`);
              if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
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
        { label: 'Rename Activity', run: () => renameActivity(goalId, activityId) },
        { label: 'Delete Activity', style: 'destructive', run: () => confirmDeleteActivity(goalId, activityId) },
        { label: 'Cancel', style: 'cancel' },
      ],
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

  function renameActivity(goalId, activityId) {
    const activity = findActivity(goalId, activityId);
    if (!activity) return;
    openSheet({
      variant: 'alert',
      title: 'Rename Activity',
      input: { value: activity.name },
      actions: [
        {
          label: 'Save', style: 'primary',
          run: (name) => {
            if (name === activity.name) return;
            const goal = findGoal(goalId);
            if (commit(() => {
              logEvent(Object.assign({ category: 'activity', type: 'renamed', from: activity.name, to: name },
                activityRef(goal, activity)));
              activity.name = name;
            })) render();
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
            })) render();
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
            })) render();
          },
        },
        { label: 'Cancel', style: 'cancel' },
      ],
    });
  }

  function toggleDay(goalId, activityId, index, button) {
    const activity = findActivity(goalId, activityId);
    if (!activity || index < 0 || index >= DAYS) return;
    const goal = findGoal(goalId);
    const before = countDone(activity);
    if (!commit(() => {
      const was = activity.days[index];
      activity.days[index] = !was;
      const ref = activityRef(goal, activity);
      logEvent(Object.assign({ category: 'completion', type: 'day', day: index + 1,
        from: was ? 'completed' : 'not-completed', to: was ? 'not-completed' : 'completed' }, ref));
      const after = countDone(activity);
      if (after === DAYS && before < DAYS) {
        logEvent(Object.assign({ category: 'commitment', type: 'cycle-completed', source: 'automatic', day: index + 1 }, ref));
      } else if (before === DAYS && after < DAYS) {
        logEvent(Object.assign({ category: 'commitment', type: 'cycle-reopened', source: 'automatic', day: index + 1 }, ref));
      }
    })) return;

    // Update just this cell and its counter — no full re-render needed.
    const on = activity.days[index];
    button.classList.toggle('done', on);
    button.setAttribute('aria-pressed', String(on));
    const done = countDone(activity);
    const count = button.closest('.activity').querySelector('.activity-count');
    count.innerHTML = countHtml(done);
    count.classList.toggle('complete', done === DAYS);
    count.setAttribute('aria-label', `${done} of ${DAYS} days`);
    updateGoalSummary(button.closest('.goal'), findGoal(goalId));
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

    switch (el.dataset.action) {
      case 'new-goal': return newGoal();
      case 'add-activity': return addActivity(goalId);
      case 'goal-menu': return goalMenu(goalId);
      case 'activity-menu': return activityMenu(goalId, activityId);
      case 'toggle': return toggleDay(goalId, activityId, Number(el.dataset.day), el);
      case 'open-history': return navigate(hrefGoals());
      case 'nav': return navigate(el.dataset.href);
      case 'back': return goBack();
    }
  });

  // ------------------------------------------------------------------------
  // Start
  // ------------------------------------------------------------------------

  render();

  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('service-worker.js').catch(() => {});
    });
  }
})();
