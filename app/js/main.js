// GoatPocket – a mobile dashboard for GoatCounter.
//
// A static page that talks to the GoatCounter API directly from the browser (the API
// sends permissive CORS headers). There is no backend: API tokens stay in this
// device's localStorage and are only ever sent to the GoatCounter site they belong to.
//
// Rendering is plain template strings + innerHTML. Every value that comes from the API
// or the user goes through esc(); translated strings from i18n.js are trusted.

import { AuthError, createClient, verifyToken } from './api.js';
import {
  clearConfig,
  defaultName,
  homeSite,
  loadConfig,
  mergeSites,
  saveConfig,
  sitesFromResponse,
  tokenFor,
} from './config.js';
import { DEMO_SITES, demoApi } from './demo.js';
import { LANGUAGES, fmt, lang, setLanguage, sizeName, t } from './i18n.js';
import { groupKey, indexPaths, memberLabel, sections, sortMembers } from './paths.js';
import { buildBuckets, formatDay, parseDay, period, periodBetween } from './period.js';
import { $, esc, flag, normalizeBase, short, storage } from './util.js';

const RANGE_KEY = 'goatpocket.range';
const CUSTOM_KEY = 'goatpocket.customRange';
const EVENTS_KEY = 'goatpocket.events';
const HELP_URL = 'https://github.com/TobiasWust/goatpocket/blob/main/docs/help.md';
// Operator of this instance. Self-hosting? Point these to your own pages.
const AUTHOR_URL = 'https://wust.dev/';
// On app.goatpocket.com the website lives on its own domain. Locally and when
// self-hosted, the app sits in the app/ folder next to the website.
const SITE_URL = location.hostname === 'app.goatpocket.com' ? 'https://goatpocket.com/' : '../';
const LEGAL_URL = SITE_URL + 'legal.html';
const KOFI_URL = 'https://ko-fi.com/tobiaswust';
const MAX_LIMIT = 100; // the API returns at most 100 rows per request
// Leaving events out means passing the IDs of all pages in the URL; past this many the
// URL gets too long, and events are then counted like GoatCounter does by default.
const MAX_FILTER_IDS = 1500;
// Paths asked for in one /paths request (each is ~150 bytes, without statistics).
const MAX_PATHS = 5000;
// The events card asks for one total per kind of event; with more kinds it lists paths.
const MAX_EVENT_GROUPS = 12;

const RANGES = [
  { id: 'today', days: 1 },
  { id: '7', days: 7 },
  { id: '30', days: 30 },
  { id: '90', days: 90 },
  { id: '365', days: 365 },
];

// Dashboard cards, in display order. `detail`: rows can be tapped for a breakdown.
const SECTIONS = [
  { id: 'pages', wide: true, limit: 8, detail: true },
  { id: 'events', wide: true, limit: 8, detail: true, optional: true },
  { id: 'toprefs', limit: 6, detail: true, blank: 'name.direct' },
  { id: 'locations', limit: 6, detail: true },
  { id: 'browsers', limit: 6, detail: true },
  { id: 'systems', limit: 6, detail: true },
  { id: 'sizes', limit: 6 },
  { id: 'languages', limit: 6 },
  { id: 'campaigns', limit: 6 },
];

const SKELETON = '<div class="skel"></div><div class="skel"></div><div class="skel"></div>';

/* ----------------------------------------------------------------- State */

const state = {
  cfg: loadConfig(),
  demo: new URLSearchParams(location.search).has('demo'),
  demoSite: DEMO_SITES[0].base,
  range: storage.get(RANGE_KEY) || '7',
  // Freely picked range: { from, to } as "YYYY-MM-DD" (local days).
  custom: storage.getJSON(CUSTOM_KEY),
  // Count events as visitors (GoatCounter's default) or only page views (ours).
  withEvents: storage.get(EVENTS_KEY) === 'all',
  // Bumped whenever the dashboard reloads; responses for an older generation are dropped.
  gen: 0,
  limits: {},
  sites: [],
  sitesErrors: [],
  notice: '',
  sectionItems: {},
};
state.sites = state.demo ? DEMO_SITES : state.cfg?.sites || [];

const client = createClient({
  isDemo: () => state.demo,
  tokenFor: (base) => tokenFor(state.cfg, state.sites, base),
  demo: demoApi,
});

/** "Made with ❤️ by Wust" plus privacy, imprint and Ko-fi links. */
function creditHtml({ kofi = 'kofi.short' } = {}) {
  const ext = 'target="_blank" rel="noopener noreferrer"';
  return `<div class="credit">
    <p>Made with <span class="heart">❤️</span> by <a href="${AUTHOR_URL}" ${ext}>Wust</a></p>
    <p><a href="${LEGAL_URL}#privacy" target="_blank" rel="noopener">${t('legal.privacy')}</a> ·
      <a href="${LEGAL_URL}#imprint" target="_blank" rel="noopener">${t('legal.imprint')}</a> ·
      <a href="${KOFI_URL}" ${ext}>${t(kofi)}</a></p>
  </div>`;
}

const currentBase = () => (state.demo ? state.demoSite : state.cfg.base);
function currentRange() {
  if (state.range === 'custom') {
    const from = parseDay(state.custom?.from);
    const to = parseDay(state.custom?.to);
    if (from && to) return { id: 'custom', from, to };
  }
  return RANGES.find((r) => r.id === state.range) || RANGES[1];
}
const rangePeriod = (range) => (range.id === 'custom' ? periodBetween(range.from, range.to) : period(range.days));

/** "7 days", or for a custom range the dates themselves ("3 Nov – 12 Nov"). */
function rangeLabel(range) {
  if (range.id !== 'custom') return t(`range.${range.id}`);
  const p = rangePeriod(range);
  const year = new Date().getFullYear();
  const f =
    new Date(p.startMs).getFullYear() === year && new Date(p.endMs).getFullYear() === year
      ? fmt().date
      : fmt().dateYear;
  return f.formatRange(p.startMs, p.endMs);
}
function prevRangeLabel(range) {
  if (range.id !== 'custom') return t(`range.${range.id}.prev`);
  const { days } = rangePeriod(range);
  return days === 1 ? t('range.custom.prevDay') : t('range.custom.prev', { count: num(days) });
}
const api = (path, params = {}, base = currentBase()) => client.get(path, params, base);
const num = (n) => fmt().number.format(n);

/**
 * Every path of a site with its event flag, or null if unavailable. One request: the
 * `after` pagination of /paths filters by ID while the list is sorted by name, so
 * following it loses paths. A site with more paths than this is not filtered at all.
 */
async function sitePaths(base = currentBase()) {
  try {
    const r = await api('/paths', { limit: MAX_PATHS }, base);
    return { ...indexPaths(r.paths || []), complete: !r.more };
  } catch {
    return null; // older GoatCounter versions: behave as before
  }
}

/** include_paths for a list of path IDs; "0" matches nothing (IDs start at 1). */
const includeIds = (ids) => ({ include_paths: ids.length ? ids.join(',') : '0' });

/**
 * How the current site's events are handled. `filter` is added to every stats call when
 * events are left out; `canFilter` is false if the site has too many pages for that.
 */
async function eventScope(base = currentBase()) {
  const info = await sitePaths(base);
  const hasEvents = !!info?.events.length;
  const canFilter = hasEvents && info.complete && info.pageIds.length <= MAX_FILTER_IDS;
  const filter = canFilter && !state.withEvents ? includeIds(info.pageIds) : null;
  return { info, hasEvents, canFilter, filter };
}

/** Visitors of a /stats/total response, without events if they are left out. */
const visitorsOf = (r, scope) => (r ? (r.total || 0) - (scope.filter ? r.total_events || 0 : 0) : null);

/**
 * Merge rows whose paths share their first segment into one group row ("/blog" for
 * "/blog/a" and "/blog/b"). Group totals come from /stats/total for exactly the group's
 * paths, so they include members that are not in the loaded rows.
 */
async function withGroups(rows, groups, p) {
  const out = [];
  const seen = new Set();
  for (const x of rows) {
    const key = groupKey(x.path) ?? `#${x.path_id}`;
    const members = groups.get(key);
    if (!members || members.length < 2) out.push(x);
    else if (!seen.has(key)) {
      seen.add(key);
      out.push({ group: true, path: key, members, event: !!x.event, count: x.count });
    }
  }
  await Promise.all(
    out
      .filter((x) => x.group)
      .map(async (g) => {
        g.count = (await api('/stats/total', { ...p.q, ...includeIds(g.members.map((m) => m.id)) })).total || 0;
      }),
  );
  return out.filter((x) => x.count > 0).sort((a, b) => b.count - a.count);
}

/** Events card: one row per kind of event (first path segment), with its total. */
async function eventRows(info, p, limit) {
  const groups = [...info.eventGroups.values()];
  if (groups.length > MAX_EVENT_GROUPS) {
    const r = await api('/stats/hits', { ...p.q, limit, ...includeIds(info.eventIds) });
    return { items: await withGroups(r.hits || [], info.eventGroups, p), more: r.more };
  }
  const rows = await Promise.all(
    groups.map(async (members) => {
      const count = (await api('/stats/total', { ...p.q, ...includeIds(members.map((m) => m.id)) })).total || 0;
      return members.length > 1
        ? { group: true, path: groupKey(members[0].path), members, event: true, count }
        : { ...members[0], path_id: members[0].id, event: true, count };
    }),
  );
  const items = rows.filter((x) => x.count > 0).sort((a, b) => b.count - a.count);
  return { items: items.slice(0, limit), more: items.length > limit };
}

function siteName() {
  const base = currentBase();
  return state.sites.find((s) => s.base === base)?.name || defaultName(base);
}

/* ---------------------------------------------------------------- Views */

const app = $('#app');

function render() {
  document.documentElement.lang = lang;
  $('#sheet-close').setAttribute('aria-label', t('common.close'));
  if (!state.cfg && !state.demo) return renderSetup();
  renderDashboard();
}

/** The connect form; also used to add a further account (`adding`). */
function renderSetup({ error = '', adding = false, prefill = '' } = {}) {
  closeSheet();
  app.innerHTML = `
    <form class="setup" id="setup" autocomplete="off">
      <img class="logo" src="../icons/icon.svg" alt="" width="72" height="72">
      <h1>${t(adding ? 'setup.addTitle' : 'setup.title')}</h1>
      <p>${t(adding ? 'setup.addIntro' : 'setup.intro')}</p>
      ${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
      <label class="field">
        <span>${t('setup.site')}</span>
        <input name="site" inputmode="url" autocapitalize="none" autocorrect="off" spellcheck="false"
               placeholder="${esc(t('setup.sitePlaceholder'))}" value="${esc(prefill)}" required>
        <small>${t('setup.siteHint')}</small>
      </label>
      <label class="field">
        <span>${t('setup.token')}</span>
        <input name="token" type="password" autocapitalize="none" autocorrect="off" spellcheck="false"
               placeholder="${esc(t('setup.tokenPlaceholder'))}" required>
        <small>${t('setup.tokenHint')}</small>
      </label>
      <button class="btn" type="submit">${t('setup.connect')}</button>
      <button class="btn ghost" type="button" id="secondary">${t(adding ? 'setup.cancel' : 'setup.demo')}</button>
      <ol class="steps">
        <li>${t('setup.step1')}</li>
        <li>${t('setup.step2')}</li>
        <li>${t('setup.step3')}</li>
      </ol>
      <p class="foot"><a href="${HELP_URL}" target="_blank" rel="noopener">${t('setup.help')}</a></p>
      ${creditHtml()}
    </form>`;

  $('#secondary').onclick = adding ? render : enterDemo;
  $('#setup').onsubmit = async (ev) => {
    ev.preventDefault();
    const form = ev.target;
    const site = form.site.value.trim();
    const token = form.token.value.trim();
    const base = normalizeBase(site);
    if (!base) return renderSetup({ error: t('setup.badAddress'), adding, prefill: site });

    const submit = $('button[type=submit]', form);
    submit.disabled = true;
    submit.textContent = t('setup.checking');
    try {
      await verifyToken(base, token, period(1).q);
    } catch (e) {
      return renderSetup({ error: e.message, adding, prefill: site });
    }

    const account = { home: base, token };
    if (adding) {
      state.cfg.accounts = state.cfg.accounts.filter((a) => a.home !== base).concat(account);
      state.cfg.base = base;
    } else {
      state.cfg = { site, base, accounts: [account], sites: [] };
      state.demo = false;
      state.sites = [];
      client.clear();
    }
    saveConfig(state.cfg);
    render();
  };
}

const ICON_REFRESH =
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>';
const ICON_SETTINGS =
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/></svg>';

function renderDashboard() {
  app.innerHTML = `
    <header class="top">
      <button class="brand" id="brand" aria-haspopup="dialog" title="${esc(t('dash.switchSite'))}">
        <small>GoatCounter</small>
        <h1><span id="site-name">${esc(siteName())}</span><i class="caret" aria-hidden="true">▾</i></h1>
      </button>
      <button class="icon-btn" id="refresh" aria-label="${esc(t('dash.refresh'))}">${ICON_REFRESH}</button>
      <button class="icon-btn" id="settings" aria-haspopup="dialog" aria-label="${esc(t('dash.settings'))}">${ICON_SETTINGS}</button>
    </header>
    ${state.demo ? `<div class="banner"><span>${t('dash.demoBanner')}</span><button id="exit-demo">${t('dash.connectOwn')}</button></div>` : ''}
    ${state.notice ? `<div class="banner" role="status"><span>${esc(state.notice)}</span></div>` : ''}
    <nav class="ranges" aria-label="${esc(t('range.nav'))}">
${chipsHtml()}</nav>
    <section class="card hero" id="hero" aria-live="polite"></section>
    <div class="grid">
      ${SECTIONS.map(
        (s) => `<section class="card${s.wide ? ' wide' : ''}" id="sec-${s.id}"${s.optional ? ' hidden' : ''}>
          <h3>${t(`section.${s.id}`)}</h3><div class="body">${SKELETON}</div></section>`,
      ).join('')}
    </div>
    <p class="foot" id="foot"></p>
    ${creditHtml()}`;
  state.notice = '';

  $('.ranges').onclick = (ev) => {
    const chip = ev.target.closest('[data-range]');
    if (!chip) return;
    if (chip.dataset.range === 'custom') return openCustomRange();
    if (chip.dataset.range !== currentRange().id) setRange(chip.dataset.range);
  };
  $('#refresh').onclick = () => {
    client.clear();
    load();
    loadSites();
  };
  $('#settings').onclick = openSettings;
  $('#brand').onclick = openSites;
  $('#exit-demo')?.addEventListener('click', leaveDemo);
  $('.grid').onclick = onGridClick;

  load();
  loadSites();
}

function chipsHtml() {
  const id = currentRange().id;
  const custom = id === 'custom' ? esc(rangeLabel(currentRange())) : t('range.custom');
  return (
    RANGES.map(
      (r) => `<button class="chip" data-range="${r.id}" aria-pressed="${r.id === id}">${t(`range.${r.id}`)}</button>`,
    ).join('') +
    `<button class="chip" data-range="custom" aria-haspopup="dialog" aria-pressed="${id === 'custom'}">${custom}</button>`
  );
}

function setRange(id) {
  state.range = id;
  storage.set(RANGE_KEY, id);
  $('.ranges').innerHTML = chipsHtml();
  $('.ranges [aria-pressed="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  state.limits = {};
  load();
}

/** Sheet with two date fields for a freely picked range. */
function openCustomRange() {
  const today = formatDay(new Date());
  const p = rangePeriod(currentRange());
  const from = formatDay(new Date(p.startMs));
  const to = formatDay(new Date(p.endMs));
  openSheet(
    t('range.nav'),
    t('range.custom.title'),
    `<form id="custom-range" novalidate>
      <div class="date-fields">
        <label class="field"><span>${t('range.custom.from')}</span>
          <input type="date" name="from" value="${from}" max="${today}" required></label>
        <label class="field"><span>${t('range.custom.to')}</span>
          <input type="date" name="to" value="${to}" max="${today}" required></label>
      </div>
      <p class="err" hidden></p>
      <button class="btn" type="submit">${t('range.custom.apply')}</button>
    </form>`,
  );
  const form = $('#custom-range');
  form.onsubmit = (ev) => {
    ev.preventDefault();
    let a = parseDay(form.from.value);
    let b = parseDay(form.to.value);
    if (!a || !b) {
      const err = $('.err', form);
      err.textContent = t('range.custom.invalid');
      err.hidden = false;
      return;
    }
    if (a > b) [a, b] = [b, a];
    state.custom = { from: formatDay(a), to: formatDay(b) };
    storage.set(CUSTOM_KEY, state.custom);
    closeSheet();
    setRange('custom');
  };
}

/** (Re)load the hero chart and all cards for the selected range. */
async function load() {
  const gen = ++state.gen;
  const range = currentRange();
  const p = rangePeriod(range);
  $('#hero').innerHTML =
    `<div class="hero-label">${t('dash.visitors')}</div><div class="skel big"></div><div class="skel chart-skel"></div>`;
  for (const s of SECTIONS) $(`#sec-${s.id} .body`).innerHTML = SKELETON;
  $('#refresh').classList.add('spin');

  await Promise.allSettled([loadHero(gen, range, p), ...SECTIONS.map((s) => loadSection(gen, s, p))]);
  if (gen !== state.gen) return;
  $('#refresh').classList.remove('spin');
  $('#foot').textContent = t('dash.updated', { time: fmt().time.format(new Date()) });
}

/**
 * React to a rejected token. If the current site belongs to a secondary account, go
 * back to the main site; if the main token itself is bad, ask for a new one.
 * Returns true if the error was handled (and the view replaced).
 */
function handleAuthError(e) {
  if (!(e instanceof AuthError)) return false;
  state.gen++; // stop the other pending requests from rendering
  const home = state.cfg?.accounts?.[0]?.home;
  if (home && state.cfg.base !== home) {
    state.notice = t('error.noAccess', { site: siteName(), message: e.message });
    state.cfg.base = home;
    saveConfig(state.cfg);
    render();
    return true;
  }
  const prefill = state.cfg?.site || '';
  disconnect();
  renderSetup({ error: t('error.reenter', { message: e.message }), prefill });
  return true;
}

function bucketLabel(b) {
  if (b.mode === 'hour') return t('chart.hour', { from: b.key, to: b.key + 1 });
  if (b.mode === 'day') return fmt().day.format(b.key);
  return t('chart.week', { date: fmt().date.format(b.key) });
}
const bucketAxis = (b) => (b.mode === 'hour' ? t('chart.hourAxis', { hour: b.key }) : fmt().date.format(b.key));

async function loadHero(gen, range, p) {
  const hero = $('#hero');
  let cur, prev, scope, stats;
  try {
    [cur, prev, scope] = await Promise.all([
      api('/stats/total', p.q),
      api('/stats/total', p.prevQ).catch(() => null),
      eventScope(),
    ]);
    // Without events the chart needs its own numbers; the totals can simply subtract them.
    stats =
      scope.filter && cur.total_events ? (await api('/stats/total', { ...p.q, ...scope.filter })).stats : cur.stats;
  } catch (e) {
    if (gen !== state.gen || handleAuthError(e)) return;
    hero.innerHTML = `<div class="hero-label">${t('dash.visitors')}</div><p class="err">${esc(e.message)}</p>`;
    return;
  }
  if (gen !== state.gen) return;

  const total = visitorsOf(cur, scope);
  const prevTotal = visitorsOf(prev, scope);
  const buckets = buildBuckets(stats, p);
  const max = Math.max(1, ...buckets.map((b) => b.value));

  let delta = '';
  if (prevTotal > 0) {
    const pct = Math.round(((total - prevTotal) / prevTotal) * 100);
    const [cls, sign] = pct > 0 ? ['up', '▲'] : pct < 0 ? ['down', '▼'] : ['flat', '='];
    delta = `<span class="delta ${cls}">${sign} ${num(Math.abs(pct))} %</span>`;
  }
  const baseLabel = t('dash.visitorsIn', { range: rangeLabel(range) });
  const baseSub =
    prevTotal > 0 ? esc(t('dash.previous', { count: num(prevTotal), prev: prevRangeLabel(range) })) : '&nbsp;';

  // Sites with events get a switch; without one (too many pages to filter) a note.
  const events = cur.total_events || 0;
  let eventsHtml = '';
  if (scope.canFilter) {
    eventsHtml = `<label class="ev-switch"><input type="checkbox" role="switch" id="with-events"${state.withEvents ? ' checked' : ''}>
      <span>${esc(t('dash.countEvents', { count: num(events) }))}</span></label>`;
  } else if (events) {
    eventsHtml = `<div class="hero-sub">${esc(t('dash.events', { count: num(events) }))}</div>`;
  }

  hero.innerHTML = `
    <div class="hero-label">${esc(baseLabel)}</div>
    <div class="hero-row"><div class="hero-num">${num(total)}</div>${delta}</div>
    <div class="hero-sub">${baseSub}</div>
    ${eventsHtml}
    <div class="chart" role="img" tabindex="0" aria-label="${esc(t('dash.chart'))}">
      ${buckets.map((b) => `<div class="bar${b.value ? '' : ' zero'}" style="--h:${(b.value / max) * 100}%"><i></i></div>`).join('')}
    </div>
    <div class="axis"><span>${esc(buckets[0] ? bucketAxis(buckets[0]) : '')}</span><span>${esc(buckets.at(-1) ? bucketAxis(buckets.at(-1)) : '')}</span></div>`;

  $('#with-events', hero)?.addEventListener('change', (ev) => {
    state.withEvents = ev.target.checked;
    storage.set(EVENTS_KEY, state.withEvents ? 'all' : 'pages');
    load();
  });

  // Sliding a finger (or the mouse, or arrow keys) over the chart shows single bars.
  const chart = $('.chart', hero);
  const label = $('.hero-label', hero);
  const number = $('.hero-num', hero);
  const sub = $('.hero-sub', hero);
  const deltaEl = $('.delta', hero);
  let picked = -1;

  const pick = (i) => {
    picked = Math.min(buckets.length - 1, Math.max(0, i));
    chart.classList.add('picking');
    chart.querySelector('.bar.on')?.classList.remove('on');
    chart.children[picked].classList.add('on');
    label.textContent = bucketLabel(buckets[picked]);
    number.textContent = num(buckets[picked].value);
    sub.innerHTML = '&nbsp;';
    if (deltaEl) deltaEl.hidden = true;
  };
  const reset = () => {
    picked = -1;
    chart.classList.remove('picking');
    chart.querySelector('.bar.on')?.classList.remove('on');
    label.textContent = baseLabel;
    number.textContent = num(total);
    sub.innerHTML = baseSub;
    if (deltaEl) deltaEl.hidden = false;
  };
  const pickAt = (ev) => {
    const r = chart.getBoundingClientRect();
    pick(Math.floor(((ev.clientX - r.left) / r.width) * buckets.length));
  };

  let pressed = false;
  chart.onpointerdown = (ev) => {
    pressed = true;
    pickAt(ev);
  };
  chart.onpointermove = (ev) => {
    if (pressed || ev.pointerType === 'mouse') pickAt(ev);
  };
  chart.onpointerup = chart.onpointercancel = () => {
    pressed = false;
  };
  chart.onpointerleave = (ev) => {
    if (ev.pointerType === 'mouse') reset();
  };
  chart.onkeydown = (ev) => {
    if (ev.key === 'ArrowLeft') pick(picked < 0 ? buckets.length - 1 : picked - 1);
    else if (ev.key === 'ArrowRight') pick(picked < 0 ? 0 : picked + 1);
    else return;
    ev.preventDefault();
  };
  chart.onblur = reset;
  hero.onclick = (ev) => {
    if (!ev.target.closest('.chart')) reset();
  };
}

function displayName(sec, item) {
  let raw = String(item.name ?? item.path ?? '').trim();
  if (sec.id === 'sizes') raw = sizeName(item.id, raw);
  if (!raw || raw === '(unknown)') return t(sec.blank || 'name.unknown');
  if (sec.id === 'locations') {
    const f = flag(item.id);
    return f ? `${f} ${raw}` : raw;
  }
  return raw;
}

// Cards whose rows are paths (pages and events), not breakdowns like browsers.
const isPathList = (sec) => sec.id === 'pages' || sec.id === 'events' || sec.id === 'members';

function rowsHtml(sec, items, { clickable, total, start = 0 }) {
  const max = Math.max(1, ...items.map((x) => x.count));
  const rows = items.map((x, i) => {
    const title = x.group ? t('dash.paths', { count: num(x.members.length) }) : x.title;
    const sub = isPathList(sec) && title && title !== x.path ? `<small>${esc(title)}</small>` : '';
    const tag = x.event && sec.id === 'pages' ? `<span class="tag">${t('dash.event')}</span>` : '';
    const pct = total > 0 ? `<span class="pct">${Math.round((x.count / total) * 100)} %</span>` : '';
    const inner = `<span class="name"><b>${esc(displayName(sec, x))}${tag}</b>${sub}</span><span class="val">${num(x.count)}</span>${pct}`;
    const width = `--w:${(x.count / max) * 100}%`;
    const canOpen = clickable && (x.group || (isPathList(sec) ? x.path_id != null : !!x.id));
    return canOpen
      ? `<li><button class="row" style="${width}" data-sec="${sec.id}" data-i="${start + i}">${inner}<span class="chev" aria-hidden="true">›</span></button></li>`
      : `<li><div class="row" style="${width}">${inner}</div></li>`;
  });
  return `<ul class="list">${rows.join('')}</ul>`;
}

async function loadSection(gen, sec, p) {
  const card = $(`#sec-${sec.id}`);
  const body = $('.body', card);
  const limit = state.limits[sec.id] || sec.limit;
  let items, more, total, scope;
  try {
    // The total for the percentages comes from the hero's (cached) request.
    const [totals, sc] = await Promise.all([api('/stats/total', p.q).catch(() => null), eventScope()]);
    scope = sc;
    if (sec.id === 'events') {
      card.hidden = !scope.hasEvents;
      if (!scope.hasEvents) return;
      total = totals?.total_events || 0;
      ({ items, more } = await eventRows(scope.info, p, limit));
    } else if (sec.id === 'pages') {
      total = visitorsOf(totals, scope) || 0;
      // Events have their own card, so this one lists pages only.
      const only = scope.canFilter ? includeIds(scope.info.pageIds) : {};
      const r = await api('/stats/hits', { ...p.q, limit, ...only });
      [items, more] = [r.hits || [], r.more];
      if (scope.info) items = await withGroups(items, scope.info.pageGroups, p);
    } else {
      total = visitorsOf(totals, scope) || 0;
      const r = await api(`/stats/${sec.id}`, { ...p.q, limit, ...scope.filter });
      // Sizes come as a fixed list that includes empty buckets.
      [items, more] = [(r.stats || []).filter((x) => x.count > 0), r.more];
    }
  } catch (e) {
    if (gen !== state.gen || handleAuthError(e)) return;
    body.innerHTML = `<p class="err">${esc(e.message)}</p>`;
    return;
  }
  if (gen !== state.gen) return;

  state.sectionItems[sec.id] = { items, p, filter: scope.filter };
  if (!items.length) {
    body.innerHTML = `<p class="empty">${t('dash.noData')}</p>`;
    return;
  }
  body.innerHTML =
    rowsHtml(sec, items, { clickable: sec.detail, total }) +
    (more && limit < MAX_LIMIT ? `<button class="more" data-more="${sec.id}">${t('dash.more')}</button>` : '');
}

function onGridClick(ev) {
  const more = ev.target.closest('[data-more]');
  if (more) {
    const sec = SECTIONS.find((s) => s.id === more.dataset.more);
    state.limits[sec.id] = Math.min(MAX_LIMIT, (state.limits[sec.id] || sec.limit) * 3);
    more.textContent = t('dash.loading');
    more.disabled = true;
    loadSection(state.gen, sec, rangePeriod(currentRange()));
    return;
  }
  const row = ev.target.closest('button.row');
  if (!row) return;
  const sec = SECTIONS.find((s) => s.id === row.dataset.sec);
  const { items, p, filter } = state.sectionItems[sec.id];
  const item = items[+row.dataset.i];
  if (item.group) openGroup(item, p);
  else openDetail(sec, item, p, filter);
}

/* ---------------------------------------------------------------- Sites */

/** Fetch the sites of every connected account (needs the "Read sites" permission). */
async function loadSites() {
  if (state.demo) {
    state.sites = DEMO_SITES;
    return;
  }
  const cfg = state.cfg;
  const errors = [];
  const lists = await Promise.all(
    cfg.accounts.map(async ({ home }) => {
      try {
        return sitesFromResponse(home, await api('/sites', {}, home));
      } catch (e) {
        errors.push(`${short(home)}: ${e.message}`);
        const cached = cfg.sites.filter((s) => s.home === home);
        return cached.length ? cached : [homeSite(home)];
      }
    }),
  );
  if (state.cfg !== cfg || state.demo) return; // disconnected in the meantime
  state.sites = cfg.sites = mergeSites(lists);
  state.sitesErrors = errors;
  saveConfig(cfg);
  const nameEl = $('#site-name');
  if (nameEl) nameEl.textContent = siteName();
}

function switchSite(base) {
  if (state.demo) state.demoSite = base;
  else {
    state.cfg.base = base;
    saveConfig(state.cfg);
  }
  state.limits = {};
  closeSheet();
  render();
}

/** Sheet listing every site with its visitor count for the selected range. */
function openSites() {
  const range = currentRange();
  const p = rangePeriod(range);
  const cur = currentBase();
  const token = openSheet(
    t('sites.kicker', { range: rangeLabel(range) }),
    t('sites.title'),
    `<ul class="list">${state.sites
      .map(
        (s, i) => `
      <li><button class="row${s.base === cur ? ' current' : ''}" data-site="${i}"${s.base === cur ? ' aria-current="true"' : ''}>
        <span class="name"><b>${esc(s.name)}</b><small>${esc(s.sub)}</small></span>
        <span class="val" data-count="${i}">…</span>
        <span class="chev" aria-hidden="true">${s.base === cur ? '✓' : '›'}</span>
      </button></li>`,
      )
      .join('')}</ul>
    ${state.sitesErrors.map((e) => `<p class="err">${esc(t('sites.error', { message: e }))}</p>`).join('')}
    ${
      state.demo
        ? ''
        : `<button class="more" id="add-account">${t('sites.add')}</button>
           <p class="foot">${t('sites.note')}</p>`
    }`,
  );

  const body = $('#sheet-body');
  body.onclick = (ev) => {
    const row = ev.target.closest('[data-site]');
    if (row) return switchSite(state.sites[+row.dataset.site].base);
    if (ev.target.closest('#add-account')) {
      state.gen++;
      renderSetup({ adding: true });
    }
  };

  const totals = state.sites.map((s) =>
    // Subtracting is exact (GoatCounter's total is pages + events) and needs no path list.
    api('/stats/total', p.q, s.base).then(
      (r) => (r.total || 0) - (state.withEvents ? 0 : r.total_events || 0),
      () => null,
    ),
  );
  totals.forEach((promise, i) =>
    promise.then((v) => {
      const el = $(`[data-count="${i}"]`, body);
      if (isSheetCurrent(token) && el) el.textContent = v === null ? '–' : num(v);
    }),
  );
  Promise.all(totals).then((values) => {
    if (!isSheetCurrent(token)) return;
    const max = Math.max(1, ...values.map((v) => v || 0));
    values.forEach((v, i) => $(`[data-site="${i}"]`, body)?.style.setProperty('--w', ((v || 0) / max) * 100 + '%'));
  });
}

/* ---------------------------------------------------------------- Sheet */

const sheet = $('#sheet');
let sheetToken = null;

// Light dismiss for browsers without <dialog closedby> (Safari): close when both the
// press and the release happen outside the panel.
if (!('closedBy' in HTMLDialogElement.prototype)) {
  const outside = (e) => {
    const r = sheet.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  sheet.addEventListener('pointerdown', (e) => {
    pressedOutside = outside(e);
  });
  sheet.addEventListener('pointerup', (e) => {
    if (pressedOutside && outside(e)) sheet.close();
  });
}
sheet.addEventListener('close', () => {
  sheetToken = null;
});

/**
 * Open the bottom sheet with new content. Returns a token; async work started for this
 * sheet should check isSheetCurrent(token) before touching the DOM.
 */
function openSheet(kicker, title, html) {
  $('#sheet-kicker').textContent = kicker;
  $('#sheet-title').textContent = title;
  const body = $('#sheet-body');
  body.innerHTML = html;
  body.onclick = null;
  body.scrollTop = 0;
  if (!sheet.open) sheet.showModal();
  return (sheetToken = {});
}
const isSheetCurrent = (token) => token === sheetToken;

function closeSheet() {
  if (sheet.open) sheet.close();
}

async function openDetail(sec, item, p, filter) {
  const isPage = isPathList(sec);
  const token = openSheet(t(isPage ? 'detail.pageKicker' : `section.${sec.id}`), displayName(sec, item), SKELETON);
  const body = $('#sheet-body');
  try {
    const r = isPage
      ? await api(`/stats/hits/${item.path_id}`, { ...p.q, limit: 30 })
      : await api(`/stats/${sec.id}/${encodeURIComponent(item.id)}`, { ...p.q, limit: 30, ...filter });
    if (!isSheetCurrent(token)) return;
    const items = r.refs || r.stats || [];
    const sub = { id: 'detail', blank: isPage ? 'name.direct' : 'name.unknown' };
    body.innerHTML = items.length
      ? rowsHtml(sub, items, { clickable: false, total: item.count })
      : `<p class="empty">${t('detail.empty')}</p>`;
  } catch (e) {
    if (isSheetCurrent(token)) body.innerHTML = `<p class="err">${esc(e.message)}</p>`;
  }
}

/** Sheet with the paths of a group; numbered paths in order, with headings by sub-path. */
async function openGroup(group, p) {
  const kicker = t(group.event ? 'detail.eventsKicker' : 'detail.groupKicker');
  const token = openSheet(kicker, group.path, SKELETON);
  const body = $('#sheet-body');
  try {
    const ids = group.members.map((m) => m.id);
    const r = await api('/stats/hits', { ...p.q, limit: MAX_LIMIT, ...includeIds(ids) });
    if (!isSheetCurrent(token)) return;
    const parts = sections(sortMembers(r.hits || []));
    const sectioned = parts.length > 1;
    const sec = { id: 'members' };
    const items = [];
    const html = parts.map(({ heading, items: list }) => {
      const rows = list.map((x) => ({ ...x, name: memberLabel(x.path, sectioned) }));
      const out =
        (heading ? `<h4 class="list-head">${esc(heading)}</h4>` : '') +
        rowsHtml(sec, rows, { clickable: !group.event, total: group.count, start: items.length });
      items.push(...rows);
      return out;
    });
    body.innerHTML = items.length ? html.join('') : `<p class="empty">${t('detail.empty')}</p>`;
    body.onclick = (ev) => {
      const row = ev.target.closest('button.row');
      if (row) openDetail(sec, items[+row.dataset.i], p);
    };
  } catch (e) {
    if (isSheetCurrent(token)) body.innerHTML = `<p class="err">${esc(e.message)}</p>`;
  }
}

function openSettings() {
  const dashboard = state.demo ? 'https://www.goatcounter.com' : state.cfg.base;
  const codes = Object.keys(LANGUAGES);
  const nextLang = codes[(codes.indexOf(lang) + 1) % codes.length];
  openSheet(
    t('settings.title'),
    siteName(),
    `
    <ul class="list">
      <li><a class="row link" href="${esc(dashboard)}" target="_blank" rel="noopener">
        <span class="name"><b>${t('settings.open')}</b><small>${esc(short(dashboard))}</small></span><span class="chev" aria-hidden="true">↗</span></a></li>
      <li><button class="row" id="language">
        <span class="name"><b>${t('settings.language')}</b><small>${esc(LANGUAGES[lang])} → ${esc(LANGUAGES[nextLang])}</small></span></button></li>
      <li><a class="row link" href="${HELP_URL}" target="_blank" rel="noopener">
        <span class="name"><b>${t('settings.help')}</b><small>github.com/TobiasWust/goatpocket</small></span><span class="chev" aria-hidden="true">↗</span></a></li>
      <li><a class="row link" href="${SITE_URL}?about">
        <span class="name"><b>${t('settings.about')}</b></span><span class="chev" aria-hidden="true">›</span></a></li>
      <li><button class="row" id="logout"><span class="name"><b class="danger">${t(state.demo ? 'settings.leaveDemo' : 'settings.disconnect')}</b>
        <small>${t(state.demo ? 'settings.leaveDemoSub' : 'settings.disconnectSub')}</small></span></button></li>
    </ul>
    <p class="foot">${t('settings.tip')}</p>
    ${creditHtml({ kofi: 'kofi.long' })}`,
  );
  $('#language').onclick = () => {
    setLanguage(nextLang);
    closeSheet();
    render();
  };
  $('#logout').onclick = () => {
    closeSheet();
    // Leaving the demo must not wipe a real account that is also configured.
    if (state.demo) return leaveDemo();
    disconnect();
    render();
  };
}

/* ------------------------------------------------------------- Sessions */

function enterDemo() {
  state.demo = true;
  state.sites = DEMO_SITES;
  client.clear({ persisted: false });
  history.replaceState(null, '', '?demo');
  render();
}

function leaveDemo() {
  state.demo = false;
  state.sites = state.cfg?.sites || [];
  client.clear({ persisted: false });
  history.replaceState(null, '', location.pathname);
  render();
}

/** Forget every account and cached response on this device. */
function disconnect() {
  clearConfig();
  state.cfg = null;
  state.sites = [];
  state.sitesErrors = [];
  client.clear();
}

/* ---------------------------------------------------------------- Start */

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

render();
