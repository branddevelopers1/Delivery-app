/* Daily history: shared by the front page (today's card) and history.html (all days).
   Times come from the server as UTC instants; days are grouped in the viewer's own time zone. */
(function (root) {
  'use strict';

  const pad = n => String(n).padStart(2, '0');
  const dayKey = iso => {
    const d = new Date(iso);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const keyToDate = key => { const [y, m, d] = key.split('-').map(Number); return new Date(y, m - 1, d); };

  // Distance actually driven on one run: the legs to each delivered stop, plus the trip back once the run is finished.
  // Older runs saved before leg distances existed fall back to the planned total, scaled by deliveries made.
  function runMeters(run) {
    const delivered = run.stops.filter(s => s.deliveredAt);
    if (!delivered.length) return 0;
    if (run.stops.every(s => s.legMeters !== null && s.legMeters !== undefined)) {
      let m = delivered.reduce((a, s) => a + s.legMeters, 0);
      if (run.completedAt && run.returnMeters) m += run.returnMeters;
      return m;
    }
    return (run.totalMeters || 0) * delivered.length / run.stops.length;
  }

  // Runs that were started but nothing was delivered (for example a route replanned right away) are ignored.
  function groupByDay(runs) {
    const days = new Map();
    for (const run of runs) {
      if (!run.stops.some(s => s.deliveredAt)) continue;
      const key = dayKey(run.startedAt);
      if (!days.has(key)) days.set(key, { key, runs: [] });
      days.get(key).runs.push(run);
    }
    const out = [...days.values()];
    out.forEach(d => d.runs.sort((a, b) => new Date(a.startedAt) - new Date(b.startedAt)));
    out.sort((a, b) => (a.key < b.key ? 1 : -1));
    return out;
  }

  function dayStats(day) {
    const deliveries = [];
    let meters = 0, start = null, end = null;
    for (const run of day.runs) {
      meters += runMeters(run);
      const st = new Date(run.startedAt).getTime();
      if (start === null || st < start) start = st;
      if (run.completedAt) { const c = new Date(run.completedAt).getTime(); if (end === null || c > end) end = c; }
      for (const s of run.stops) {
        if (!s.deliveredAt) continue;
        deliveries.push({ ...s, runId: run.id });
        const t = new Date(s.deliveredAt).getTime();
        if (end === null || t > end) end = t;
      }
    }
    deliveries.sort((a, b) => new Date(a.deliveredAt) - new Date(b.deliveredAt));
    return {
      deliveredCount: deliveries.length, meters, km: meters / 1000,
      start, end, durationMs: start !== null && end !== null ? Math.max(0, end - start) : 0,
      runCount: day.runs.length, deliveries,
    };
  }

  function monthTotals(days) { // days in one month
    let deliveries = 0, meters = 0;
    for (const d of days) { const s = dayStats(d); deliveries += s.deliveredCount; meters += s.meters; }
    return { deliveries, meters };
  }

  // ----- formatting -----
  const fmtKm = m => `${(m / 1000).toFixed(1)} km`;
  const fmtClock = ms => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const fmtSpan = ms => {
    const mins = Math.round(ms / 60000);
    return mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} h ${mins % 60} min`;
  };
  function dayTitle(key, now = new Date()) {
    const date = keyToDate(key);
    const today = keyToDate(dayKey(now.toISOString()));
    const diff = Math.round((today - date) / 86400000);
    const base = date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: date.getFullYear() !== now.getFullYear() ? 'numeric' : undefined });
    return diff === 0 ? `Today · ${base}` : diff === 1 ? `Yesterday · ${base}` : base;
  }

  // ----- DOM (browser only) -----
  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') e.className = v; else e.setAttribute(k, v);
    }
    for (const k of kids) e.append(k);
    return e;
  }

  function injectStyles() {
    if (document.getElementById('hc-style')) return;
    const st = document.createElement('style');
    st.id = 'hc-style';
    st.textContent = `
      .daycard{border:1px solid #e3e6ec;border-radius:10px;background:#fff;margin:8px 0;cursor:pointer;overflow:hidden}
      .daycard:hover{border-color:#c9cfdb}
      .daycard .dc-head{display:flex;align-items:center;gap:8px;padding:11px 12px}
      .daycard .dc-title{font-weight:700;flex:1}
      .daycard .dc-chev{color:#6a7385;transition:transform .15s}
      .daycard.open .dc-chev{transform:rotate(90deg)}
      .daycard .dc-stats{display:flex;flex-wrap:wrap;gap:6px 16px;padding:0 12px 11px;color:#1c2230;font-size:14px}
      .daycard .dc-stats span b{font-weight:700}
      .daycard .dc-stats .k{color:#6a7385;font-size:12px;display:block}
      .daycard .dc-list{margin:0;padding:6px 12px 10px 12px;border-top:1px solid #e3e6ec;background:#fafbfc;list-style:none}
      .daycard .dc-list li{display:flex;gap:10px;padding:7px 0;border-bottom:1px dashed #e3e6ec;font-size:14px}
      .daycard .dc-list li:last-child{border-bottom:none}
      .daycard .dc-time{color:#6a7385;min-width:62px;font-size:13px;flex:none}
      .daycard .dc-who b{display:block}
      .daycard .dc-who span{color:#6a7385;font-size:12px}
    `;
    document.head.append(st);
  }

  function renderDayCard(day, opts) {
    injectStyles();
    const st = dayStats(day);
    const card = el('div', { class: 'daycard' });
    const list = el('ul', { class: 'dc-list' });
    list.hidden = true;
    st.deliveries.forEach((d, i) => {
      list.append(el('li', {},
        el('div', { class: 'dc-time' }, fmtClock(new Date(d.deliveredAt).getTime())),
        el('div', { class: 'dc-who' }, el('b', {}, `${i + 1}. ${d.customer || d.address || 'Delivery'}`), el('span', {}, d.customer ? (d.address || '') : ''))));
    });
    const stat = (k, v) => el('span', {}, el('span', { class: 'k' }, k), el('b', {}, v));
    card.append(
      el('div', { class: 'dc-head' }, el('div', { class: 'dc-title' }, dayTitle(day.key)), el('div', { class: 'dc-chev' }, '▸')),
      el('div', { class: 'dc-stats' },
        stat('Deliveries', String(st.deliveredCount)),
        stat('Distance', fmtKm(st.meters)),
        stat('Started', fmtClock(st.start)),
        stat('Finished', st.end !== null ? fmtClock(st.end) : '–'),
        stat('Time out', fmtSpan(st.durationMs))),
      list);
    card.addEventListener('click', () => {
      list.hidden = !list.hidden;
      card.classList.toggle('open', !list.hidden);
    });
    if (opts && opts.open) { list.hidden = false; card.classList.add('open'); }
    return card;
  }

  const api = { dayKey, keyToDate, runMeters, groupByDay, dayStats, monthTotals, fmtKm, fmtClock, fmtSpan, dayTitle, renderDayCard };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.HistoryUI = api;
})(typeof window !== 'undefined' ? window : globalThis);
