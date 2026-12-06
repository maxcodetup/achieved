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
   ========================================================================== */

(() => {
  'use strict';

  const STORAGE_KEY = 'achieved:data';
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

  /** Returns true when the state was written successfully. */
  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      return true;
    } catch (err) {
      notice('Could not save. Your device storage may be full.');
      return false;
    }
  }

  /**
   * Apply a change, persist it, and roll back if persisting fails so the
   * screen never shows something that isn't actually saved.
   */
  function commit(mutate) {
    const snapshot = JSON.stringify(state);
    mutate();
    if (!save()) {
      state = JSON.parse(snapshot);
      render();
      return false;
    }
    return true;
  }

  let state = load();

  // Ask the browser to treat our storage as persistent (best effort).
  if (navigator.storage && typeof navigator.storage.persist === 'function') {
    navigator.storage.persist().catch(() => {});
  }

  // Keep multiple open tabs in sync.
  window.addEventListener('storage', (e) => {
    if (e.key === STORAGE_KEY) {
      state = load();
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

  function render() {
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
            if (commit(() => state.goals.push(goal))) {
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
            if (commit(() => goal.activities.push(activity))) {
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
          run: (name) => { if (commit(() => { goal.name = name; })) render(); },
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
          run: (name) => { if (commit(() => { activity.name = name; })) render(); },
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
            if (commit(() => { state.goals = state.goals.filter((g) => g.id !== goalId); })) render();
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
            if (commit(() => { goal.activities = goal.activities.filter((a) => a.id !== activityId); })) render();
          },
        },
        { label: 'Cancel', style: 'cancel' },
      ],
    });
  }

  function toggleDay(goalId, activityId, index, button) {
    const activity = findActivity(goalId, activityId);
    if (!activity || index < 0 || index >= DAYS) return;
    if (!commit(() => { activity.days[index] = !activity.days[index]; })) return;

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
