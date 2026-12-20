/*
 * usage_status_page.js - page half of "Usage and session status" (Windows
 * build), injected by js/usage_status_main.js into claude.ai pages.
 *
 * Ported from UI+ for Claude (MIT, (c) Lukas van Uden,
 * https://github.com/LukasvanUden/ui-plus-for-claude, Extension/widget.js):
 * plan usage with pace in the sidebar and Claude's usage popover, a state
 * badge on each session, the session's context in the popover and per-session
 * colors. Runs in the page's own world, so React fibers are readable here.
 *
 * Reads var __CDB_USAGE_STATUS_OPTS = { enabled } (set by the main module).
 * Idempotent: every run first calls window.__cdbUsageStatusTeardown() of the
 * previous run; with enabled false it stops there, leaving nothing behind.
 */
(function () {
  const WIDGET_ID = 'usage-pace';
  const HOUR_MS = 3_600_000;
  const WINDOW_MS = { session: 5 * HOUR_MS, weekly_all: 7 * 24 * HOUR_MS, weekly_scoped: 7 * 24 * HOUR_MS };
  const ON_PACE_POINTS = 3;
  const POLL_MS = 60_000;
  // Until there is usage to show (signing in, switching accounts), ask sooner.
  const RETRY_MS = 5_000;
  // A request that hangs, as one can while Claude switches accounts, must not
  // stop the polling.
  const FETCH_TIMEOUT_MS = 15_000;
  const ACCOUNT_CHECK_MS = 2_000;
  const GAUGE_PATHS = ['M3.8 14.2a6.8 6.8 0 1 1 12.4 0', 'M10 11.2l3.2-3.4'];

  const STRINGS = {
    en: {
      title: 'Usage',
      fiveHour: 'Session limit',
      weekly: (name) => 'Weekly \u00b7 ' + name,
      allModels: 'all models',
      hoursMinutes: (h, m) => (h > 0 ? h + ' hr ' : '') + m + ' min',
      over: (d) => d + '% over pace',
      under: (d) => d + '% under pace',
      onPace: 'On pace',
      badges: { awaiting: 'Waiting', ready: 'Ready', error: 'Error' },
      context: 'Context',
      cache: 'Cache warm',
      cacheOffInSettings: 'off in Settings',
      cacheNone: 'no cache seen',
      pokeLabel: 'cache keep-alive',
      pokeSent: 'Sent',
      pokeReplied: 'Claude replied',
      cacheCold: (ago) => 'cold ' + ago,
      justNow: 'just now',
      cacheRewrite: (k) => 'rewrite ~' + k,
      cacheNotWarming: 'not warming',
      cacheStopped: { 'time-cap': 'stopped: time limit', 'cost-cap': 'stopped: cost limit', gone: 'session gone' },
      cachePokes: (n) => n + (n === 1 ? ' poke' : ' pokes'),
      used: (percent) => percent + ' used',
      compact: 'Compact session',
      showRail: 'Show session rail',
      color: 'Color',
      noColor: 'No color',
    },
    de: {
      title: 'Nutzung',
      fiveHour: 'Sitzungslimit',
      weekly: (name) => 'W\u00f6chentlich \u00b7 ' + name,
      allModels: 'alle Modelle',
      hoursMinutes: (h, m) => (h > 0 ? h + ' Std. ' : '') + m + ' Min.',
      over: (d) => d + ' % \u00fcber Plan',
      under: (d) => d + ' % unter Plan',
      onPace: 'Im Plan',
      badges: { awaiting: 'Wartet', ready: 'Fertig', error: 'Fehler' },
      context: 'Kontext',
      cache: 'Cache halten',
      cacheOffInSettings: 'aus in Einstellungen',
      cacheNone: 'kein Cache bekannt',
      pokeLabel: 'Cache gehalten',
      pokeSent: 'Gesendet',
      pokeReplied: 'Claude antwortete',
      cacheCold: (ago) => 'kalt seit ' + ago,
      justNow: 'eben',
      cacheRewrite: (k) => 'Neuaufbau ~' + k,
      cacheNotWarming: 'wird nicht gehalten',
      cacheStopped: { 'time-cap': 'gestoppt: Zeitlimit', 'cost-cap': 'gestoppt: Kostenlimit', gone: 'Sitzung weg' },
      cachePokes: (n) => n + ' Anst' + '\u00f6\u00dfe',
      used: (percent) => percent + ' genutzt',
      compact: 'Sitzung komprimieren',
      showRail: 'Sitzungsleiste anzeigen',
      color: 'Farbe',
      noColor: 'Keine Farbe',
    },
  };

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function formatReset(resetAt, kind, now, strings, locale) {
    if (resetAt === null) return null;
    if (kind === 'session') {
      const minutes = Math.max(1, Math.ceil((resetAt - now) / 60_000));
      return strings.hoursMinutes(Math.floor(minutes / 60), minutes % 60);
    }
    return new Intl.DateTimeFormat(locale, { weekday: 'short', hour: 'numeric', minute: '2-digit' })
      .format(new Date(resetAt));
  }

  // Same rows as Claude's own usage popover, which reads the `limits` list;
  // older responses only have the five_hour and seven_day windows.
  function limitsOf(usage) {
    if (Array.isArray(usage?.limits)) return usage.limits;
    return [
      { kind: 'session', percent: usage?.five_hour?.utilization, resets_at: usage?.five_hour?.resets_at },
      { kind: 'weekly_all', percent: usage?.seven_day?.utilization, resets_at: usage?.seven_day?.resets_at },
    ];
  }

  function buildView(usage, now, lang, locale) {
    if (!usage) return null;
    const strings = STRINGS[lang] ?? STRINGS.en;
    let pace = null;
    const rows = limitsOf(usage).flatMap((limit) => {
      const windowMs = WINDOW_MS[limit?.kind];
      const model = String(limit?.scope?.model?.display_name ?? '').trim();
      if (!windowMs || !Number.isFinite(limit.percent) || (limit.kind === 'weekly_scoped' && !model)) return [];

      const label = limit.kind === 'session'
        ? strings.fiveHour
        : strings.weekly(limit.kind === 'weekly_all' ? strings.allModels : model);
      const used = clamp(Math.floor(limit.percent), 0, 100);
      const parsedReset = Date.parse(limit.resets_at ?? '');
      const resetAt = Number.isFinite(parsedReset) ? parsedReset : null;
      const elapsed = resetAt === null ? null : clamp(100 - ((resetAt - now) / windowMs) * 100, 0, 100);

      if (limit.kind === 'weekly_all' && elapsed !== null) {
        const delta = Math.round(used - elapsed);
        pace = Math.abs(delta) <= ON_PACE_POINTS ? strings.onPace : delta > 0 ? strings.over(delta) : strings.under(-delta);
      }
      const time = elapsed === null
        ? null
        : { shared: Math.min(used, elapsed), end: Math.max(used, elapsed), over: used > elapsed };
      const reset = formatReset(resetAt, limit.kind, now, strings, locale);
      return [{ kind: limit.kind, model, label, used, time, meta: (reset ? reset + ' \u00b7 ' : '') + used + '%' }];
    });
    return { rows, pace };
  }

  if (typeof module === 'object' && module.exports) {
    module.exports = { buildView };
  }
  if (typeof document === 'undefined') return;

  // Teardown of an earlier run, then stop when the switch is off.
  if (typeof window.__cdbUsageStatusTeardown === 'function') {
    try { window.__cdbUsageStatusTeardown(); } catch {}
  }
  window.__cdbUsageStatusTeardown = null;
  const opts = typeof __CDB_USAGE_STATUS_OPTS === 'object' && __CDB_USAGE_STATUS_OPTS ? __CDB_USAGE_STATUS_OPTS : {};
  if (opts.enabled !== true) return;

  const SECTION_HEADERS = /^(Projects|Projekte|Pinned|Angeheftet|Recents|Zuletzt verwendet|Ungrouped|Nicht gruppiert)$/i;
  const MORE = /^(More|Mehr)$/i;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  // Preferences live in claude.ai's localStorage, under the add-on's first
  // name, Usage Pace; everything defaults to on.
  function stored(key) {
    try {
      return localStorage.getItem('usage-pace:' + key);
    } catch {
      return null;
    }
  }

  function store(key, value) {
    try {
      localStorage.setItem('usage-pace:' + key, typeof value === 'string' ? value : value ? '1' : '0');
    } catch {}
  }

  let collapsed = stored('collapsed') === '1';
  // Everything a run starts is stopped through these on teardown.
  const stop = new AbortController();
  const observers = [];
  let stopped = false;
  let accountTimer = null;
  let usage = null;
  let view = null;
  let version = 0;
  let widget = null;
  let header = null;
  let headerLabel = null;
  let headerPace = null;
  let rows = null;
  let before = null;
  let scheduled = null;
  let timer = null;

  function strings() {
    return STRINGS[language()] ?? STRINGS.en;
  }

  function language() {
    return (document.documentElement.lang || navigator.language || 'en').toLowerCase().startsWith('de') ? 'de' : 'en';
  }

  function visible(element) {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function findLabel(pattern) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || parent.closest('#' + WIDGET_ID)) continue;
      if (pattern.test(node.nodeValue.trim()) && visible(parent)) return parent;
    }
    return null;
  }

  // Grey up to where usage and time agree; the colored segment below it
  // spans to whichever of the two is further along.
  function timeLine(time, className) {
    const line = element('div', 'up-time ' + className);
    line.dataset.version = String(version);
    if (time) {
      const difference = element('div', 'up-segment ' + (time.over ? 'up-segment-over' : 'up-segment-buffer'));
      difference.style.width = time.end + '%';
      const shared = element('div', 'up-segment up-segment-elapsed');
      shared.style.width = time.shared + '%';
      line.append(difference, shared);
    }
    return line;
  }

  // Sidebar -----------------------------------------------------------------

  // The widget goes right before the sidebar's recents/projects block. Claude's
  // layout classes work in every language; the block keeps the lists of the
  // other modes (chat, cowork, code) mounted but hidden, so the first label
  // that shows belongs to the current one. The English and German labels are
  // the fallback: the lowest container holding "More" and the first section
  // header, right before the block with that header. The More row can show
  // the page last opened from its menu instead, and a "More" elsewhere would
  // make that container the whole window: it has to be a narrow column.
  function findSlot() {
    const label = [...document.querySelectorAll('.dframe-nav-scroll .dframe-recents-by-mode .df-label-inset span')].find(visible);
    const recents = label?.closest('.dframe-recents-by-mode');
    if (recents) return { parent: recents.parentElement, before: recents, header: label };

    const more = findLabel(MORE);
    const sectionHeader = more && findLabel(SECTION_HEADERS);
    if (!sectionHeader) return null;
    let parent = more.parentElement;
    while (parent && !parent.contains(sectionHeader)) parent = parent.parentElement;
    if (!parent || parent.getBoundingClientRect().width > window.innerWidth / 2) return null;
    let block = sectionHeader;
    while (block.parentElement !== parent) block = block.parentElement;
    return { parent, before: block, header: sectionHeader };
  }

  function setCollapsed(value) {
    collapsed = value;
    store('collapsed', value);
    widget.classList.toggle('up-collapsed', value);
    header?.setAttribute('aria-expanded', String(!value));
  }

  function gaugeIcon() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 20 20');
    svg.setAttribute('width', '1em');
    svg.setAttribute('height', '1em');
    svg.setAttribute('fill', 'none');
    svg.append(...GAUGE_PATHS.map((d) => {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', '1.5');
      path.setAttribute('stroke-linecap', 'round');
      return path;
    }));
    return svg;
  }

  // "Usage" is a copy of the sidebar's last row ("More"), so it looks and
  // hovers like its neighbours. React ignores the copy, so clicks stay ours.
  function buildHeader(group) {
    const template = [...(group?.querySelectorAll('button') ?? [])].pop();
    const button = template ? template.cloneNode(true) : element('button');
    // Claude draws icons with an icon font: the gauge replaces the glyph and
    // takes its size from the icon's font size.
    const icon = button.querySelector('[data-cds="Icon"], svg');
    const gauge = gaugeIcon();
    if (icon instanceof SVGElement) icon.replaceWith(gauge);
    else if (icon) icon.replaceChildren(gauge);
    else button.prepend(gauge);
    for (const node of [button, ...button.querySelectorAll('*')]) {
      for (const { name } of [...node.attributes]) {
        if (name === 'id' || name.startsWith('aria-') || name.startsWith('data-')) node.removeAttribute(name);
      }
    }
    const walker = document.createTreeWalker(button, NodeFilter.SHOW_TEXT);
    const texts = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) if (node.nodeValue.trim()) texts.push(node);
    texts.slice(1).forEach((node) => node.remove());
    headerLabel = texts[0]?.parentElement ?? button.appendChild(element('span'));
    headerPace = element('span', 'up-pace');
    button.append(headerPace);
    button.type = 'button';
    button.classList.add('up-header');
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      setCollapsed(!collapsed);
    });
    return button;
  }

  function renderSidebar() {
    if (!widget) {
      widget = element('div');
      widget.id = WIDGET_ID;
      rows = element('div', 'up-rows');
      widget.append(rows);
    }
    rows.replaceChildren(...view.rows.map((row) => {
      const top = element('div', 'up-top');
      top.append(element('span', 'up-label', row.label), element('span', 'up-meta', row.meta));
      const track = element('div', 'up-track');
      const fill = element('div', 'up-fill');
      fill.style.width = row.used + '%';
      track.append(fill);
      const container = element('div', 'up-row');
      container.append(top, timeLine(row.time, 'up-in-sidebar'), track);
      return container;
    }));
    if (header) {
      headerLabel.textContent = strings().title;
      headerPace.textContent = view.pace ?? '';
    }
    syncSidebarContext();
  }

  // The open conversation's context as a last bar under the limits. It reads
  // the rail's Context card (see railContext) while that is mounted, and
  // otherwise asks Claude's own bridge for the same summary, so the bar also
  // works with the rail hidden. Updated in place, never rebuilt, so it cannot
  // loop.
  // Cache warm row ------------------------------------------------------------

  // State from the main process (window.__cdbCwPush): { master, off: [ids],
  // sessions: { id: { expiresAt, ttl, pokes, note, armed } } }.
  let cw = opts.cw ?? { master: false, off: [], sessions: {} };
  let cwTimer = null;
  window.__cdbCwPush = (next) => {
    cw = next;
    if (view) syncCacheRow();
  };

  // The cold color: of the theme's Pro accent and brand accent, the one nearer to blue. Themes set
  // them as an "H S% L%" triplet (or #rrggbb); a theme with neither cool keeps the Pro accent.
  function parseTone(value) {
    const v = String(value || '').trim();
    let m = /^([\d.]+)\s+([\d.]+)%\s+([\d.]+)%/.exec(v);
    if (m) return { h: Number(m[1]), s: Number(m[2]) / 100, css: 'hsl(' + v + ')' };
    m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(v);
    if (!m) return null;
    const [r, g, b] = [m[1], m[2], m[3]].map((x) => parseInt(x, 16) / 255);
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min, l = (max + min) / 2;
    let h = 0;
    if (d) h = 60 * (max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4);
    return { h, s: d ? d / (1 - Math.abs(2 * l - 1)) : 0, css: v };
  }
  // 1 at blue (220 degrees), 0 opposite it; 0 for a grey.
  function coolness(tone) {
    if (!tone || tone.s < 0.2) return 0;
    return 1 - Math.abs(((tone.h - 220 + 540) % 360) - 180) / 180;
  }
  function colorCold(row) {
    const style = getComputedStyle(row);
    const pro = parseTone(style.getPropertyValue('--accent-pro-100'));
    const brand = parseTone(style.getPropertyValue('--accent-brand'));
    const best = coolness(brand) > coolness(pro) + 0.05 ? brand : pro;
    const css = best ? best.css : '';
    if (row.style.getPropertyValue('--up-cold') === css) return;
    if (css) row.style.setProperty('--up-cold', css); else row.style.removeProperty('--up-cold');
  }

  function clock(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const sec = String(total % 60).padStart(2, '0');
    return h > 0 ? h + ':' + String(m).padStart(2, '0') + ':' + sec : m + ':' + sec;
  }

  // Updated in place like the context row; a one-second tick runs only while
  // the row shows a live countdown.
  function syncCacheRow() {
    if (!rows) return;
    clearTimeout(cwTimer);
    const id = openSessionId();
    let row = rows.querySelector(':scope > .up-cw-row');
    if (!id) {
      row?.remove();
      return;
    }
    const text = strings();
    if (!row) {
      row = element('div', 'up-row up-cw-row');
      const top = element('div', 'up-top');
      const toggle = element('button', 'up-cw-toggle');
      toggle.type = 'button';
      toggle.append(element('span', 'up-cw-dot'), element('span', 'up-label'));
      toggle.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const current = openSessionId();
        if (!current || !cw.master) return;
        const off = !cw.off.includes(current);
        cw = { ...cw, off: off ? [...cw.off, current] : cw.off.filter((x) => x !== current) };
        console.log('__cdb-cw:' + current + ':' + (off ? '0' : '1'));
        syncCacheRow();
      });
      top.append(toggle, element('span', 'up-meta'));
      const track = element('div', 'up-track');
      track.append(element('div', 'up-fill'));
      row.append(top, track);
    }
    if (rows.lastElementChild !== row) rows.append(row);
    const off = cw.off.includes(id);
    const info = cw.sessions[id];
    const left = info?.expiresAt ? info.expiresAt - Date.now() : null;
    const ttlMs = info?.ttl === '1h' ? 3_600_000 : 300_000;
    let meta;
    let live = false;
    let cold = false;
    if (!cw.master) meta = text.cacheOffInSettings;
    else if (left === null) meta = text.cacheNone;
    else if (left <= 0) {
      // Known cold: how long ago, and what the next message costs to rebuild the cache (the context
      // at the write rate of its tier, in input tokens), so the cost is visible before sending.
      cold = true;
      const minutes = Math.floor(-left / 60000);
      const ago = minutes < 1 ? text.justNow : text.hoursMinutes(Math.floor(minutes / 60), minutes % 60);
      meta = (info.note && text.cacheStopped[info.note]) || text.cacheCold(ago);
      if (info.context > 0) {
        const tokens = info.context * (info.ttl === '1h' ? 2 : 1.25);
        meta += ' \u00b7 ' + text.cacheRewrite(tokens >= 1000 ? Math.round(tokens / 1000) + 'k' : String(Math.round(tokens)));
      }
    }
    else {
      live = true;
      meta = clock(left);
      if (off) meta += ' \u00b7 ' + text.cacheNotWarming;
      else if (info.pokes > 0) meta += ' \u00b7 ' + text.cachePokes(info.pokes);
    }
    const toggle = row.querySelector('.up-cw-toggle');
    const active = cw.master && !off;
    toggle.classList.toggle('up-cw-on', active);
    // Guarded: an unchanged write still queues a mutation, and 'disabled' is watched.
    if (toggle.disabled !== !cw.master) toggle.disabled = !cw.master;
    if (toggle.getAttribute('aria-pressed') !== String(active)) toggle.setAttribute('aria-pressed', String(active));
    setText(toggle.querySelector('.up-label'), text.cache);
    setText(row.querySelector('.up-meta'), meta);
    const width = live ? Math.min(100, (left / ttlMs) * 100).toFixed(1) + '%' : '0%';
    const fill = row.querySelector('.up-fill');
    if (fill.style.width !== width) fill.style.width = width;
    fill.classList.toggle('up-cw-off', off || !cw.master);
    // Accent while plenty is left, warning below 40% of the lifetime, danger once a poke is due (the margin before the lapse).
    const stage = !live ? '' : left <= (info.ttl === '1h' ? 300_000 : 60_000) ? 'low' : left / ttlMs <= 0.4 ? 'warn' : 'ok';
    for (const name of ['ok', 'warn', 'low']) fill.classList.toggle('up-cw-' + name, stage === name);
    row.classList.toggle('up-cw-cold', cold);
    if (cold) colorCold(row);
    if (!stopped && (live || cold)) cwTimer = setTimeout(syncCacheRow, live ? 1000 : 30000);
  }

  function syncSidebarContext() {
    syncContextRow();
    syncCacheRow();
  }

  function syncContextRow() {
    if (!rows) return;
    let row = rows.querySelector(':scope > .up-ctx-row');
    const apiPct = ctxApi.id !== null && ctxApi.id === openSessionId() ? ctxApi.pct : null;
    const pct = railContext()?.pct ?? apiPct;
    if (pct === null) {
      row?.remove();
      return;
    }
    if (!row) {
      row = element('div', 'up-row up-ctx-row');
      const top = element('div', 'up-top');
      top.append(element('span', 'up-label'), element('span', 'up-meta'));
      const track = element('div', 'up-track');
      track.append(element('div', 'up-fill'));
      row.append(top, track);
      rows.append(row);
    }
    const used = Math.round(pct) + '%';
    // "Context 40%" on the left, "394K / 1M" on the right when the bridge gave
    // token counts for this session.
    setText(row.querySelector('.up-label'), strings().context + ' ' + used);
    const tokens = ctxApi.id !== null && ctxApi.id === openSessionId() && ctxApi.used !== null && ctxApi.max !== null
      ? formatTokens(ctxApi.used) + ' / ' + formatTokens(ctxApi.max)
      : '';
    setText(row.querySelector('.up-meta'), tokens);
    const fill = row.querySelector('.up-fill');
    if (fill.style.width !== used) fill.style.width = used;
    fill.classList.toggle('up-ctx-full', pct >= 80);
  }

  // Context from Claude's preload bridge (window['claude.web'].LocalSessions):
  // the summary the rail itself asks for, by the open session's id, which is
  // the sidebar row's key without its "code:" prefix. Local sessions only.
  let ctxApi = { id: null, pct: null, used: null, max: null };
  let ctxFetching = false;

  // 394636 -> "395K", 1000000 -> "1M", 1250000 -> "1.3M".
  function formatTokens(count) {
    const trim = (value) => String(Math.round(value * 10) / 10);
    if (count >= 1_000_000) return trim(count / 1_000_000) + 'M';
    if (count >= 1_000) return Math.round(count / 1_000) + 'K';
    return String(Math.round(count));
  }

  function openSessionId() {
    const main = document.querySelector('.dframe-nav-scroll [data-row-main-button][aria-current="page"], .dframe-nav-scroll [data-row-main-button][data-selected="focused"]');
    const key = main?.closest('[data-row-key]')?.dataset.rowKey ?? '';
    return key.startsWith('code:') ? key.slice(5) : null;
  }

  // A session that is still loading answers nothing; ask again a few times.
  const CONTEXT_RETRY_MS = [1500, 4000, 10_000, 30_000];
  let retryCount = 0;
  let retryId = null;
  let retryTimer = null;

  // { pct, used, max } from a summary; used and max are null without counts.
  function readContext(result) {
    const max = result?.rawMaxTokens > 0 ? result.rawMaxTokens : null;
    const used = Number.isFinite(result?.totalTokens) ? result.totalTokens : null;
    let pct = Number.isFinite(result?.percentage) ? result.percentage : null;
    if (pct === null && max !== null && used !== null) pct = (used / max) * 100;
    return pct === null ? null : { pct, used: max === null ? null : used, max };
  }

  async function refreshContext() {
    if (stopped || ctxFetching) return;
    const id = openSessionId();
    const api = window['claude.web']?.LocalSessions;
    if (!id || typeof api?.getContextUsageSummary !== 'function') {
      if (ctxApi.id !== id || ctxApi.pct !== null) {
        ctxApi = { id, pct: null, used: null, max: null };
        if (view) syncSidebarContext();
      }
      return;
    }
    if (retryId !== id) {
      retryId = id;
      retryCount = 0;
      clearTimeout(retryTimer);
    }
    ctxFetching = true;
    try {
      let got = readContext(await api.getContextUsageSummary(id));
      if (got === null && typeof api.getContextUsage === 'function') got = readContext(await api.getContextUsage(id));
      if (!stopped && id === openSessionId()) {
        // A turn in progress answers nothing: keep what this session showed.
        ctxApi = got === null
          ? (ctxApi.id === id ? ctxApi : { id, pct: null, used: null, max: null })
          : { id, pct: clamp(got.pct, 0, 100), used: got.used, max: got.max };
        if (view) syncSidebarContext();
        clearTimeout(retryTimer);
        if (got !== null) retryCount = 0;
        else if (retryCount < CONTEXT_RETRY_MS.length) retryTimer = setTimeout(refreshContext, CONTEXT_RETRY_MS[retryCount++]);
      }
    } catch {} finally {
      ctxFetching = false;
    }
  }

  // The summary is asked for when a session opens, when the open session's
  // turn ends, and every 15 seconds while its turn runs. Nothing runs while
  // it is idle.
  let lastOpenId = null;
  let lastOpenState = null;
  let midTurnTimer = null;
  const MID_TURN_MS = 15_000;

  function scheduleMidTurn() {
    midTurnTimer = setTimeout(() => {
      refreshContext();
      scheduleMidTurn();
    }, MID_TURN_MS);
  }

  function noteOpenState(id, state) {
    const was = lastOpenId === id ? lastOpenState : null;
    lastOpenId = id;
    lastOpenState = state;
    if (was === state) return;
    clearTimeout(midTurnTimer);
    if (state === 'running') {
      scheduleMidTurn();
    } else if (was === 'running') {
      refreshContext();
    }
  }

  function place() {
    if (!widget) return;
    if (!view) {
      widget.remove();
      return;
    }
    if (widget.isConnected && before?.isConnected && widget.nextElementSibling === before) return;
    const slot = findSlot();
    if (!slot) {
      widget.remove();
      return;
    }
    before = slot.before;
    if (!header) {
      const group = before.previousElementSibling === widget ? widget.previousElementSibling : before.previousElementSibling;
      header = buildHeader(group);
      widget.prepend(header);
      setCollapsed(collapsed);
      renderSidebar();
    }
    const inset = slot.header.getBoundingClientRect().left - slot.parent.getBoundingClientRect().left;
    rows.style.padding = '0 ' + Math.max(8, Math.round(inset)) + 'px';
    slot.parent.insertBefore(widget, before);
  }

  // Popover -----------------------------------------------------------------

  // Claude's usage popover: its header links to /settings/usage, the limits
  // follow right after it, and each limit is a meter (a progressbar in older
  // versions) labelled by its row title. The link sits directly in the header
  // or in a group of icon buttons at its end.
  function usageSection() {
    const root = document.getElementById('portal-root') ?? document.body;
    const link = root.querySelector('[data-cds="Popover"] a[href="/settings/usage"]');
    let headerRow = link?.parentElement;
    while (headerRow && !headerRow.nextElementSibling && headerRow.parentElement?.closest('[data-cds="Popover"]')) {
      headerRow = headerRow.parentElement;
    }
    const list = headerRow?.nextElementSibling;
    if (!list) return null;
    const end = [...headerRow.children].find((child) => child.contains(link));
    return { end, headerRow, list };
  }

  const BAR = '[role="meter"], [role="progressbar"]';

  // The time line goes right above the bar: above Claude's meter element, or
  // above the progressbar itself.
  function barBlock(bar) {
    return bar.closest('[data-cds="Meter"]') ?? bar;
  }

  // Claude's popover titles the weekly limit for all models just "Weekly".
  const POPOVER_TITLES = {
    session: /^(Session limit|Sitzungslimit|5-Stunden-Limit)$/i,
    weekly_all: /^(Weekly|W\u00f6chentlich)( \u00b7 (all models|alle Modelle))?$/i,
  };

  function rowTitled(title) {
    if (!title) return null;
    return view.rows.find((row) => row.label === title)
      ?? view.rows.find((row) => POPOVER_TITLES[row.kind]?.test(title))
      ?? view.rows.find((row) => row.kind === 'weekly_scoped' && title.includes(row.model))
      ?? null;
  }

  function titleOf(bar) {
    const ids = (bar.getAttribute('aria-labelledby') || barBlock(bar).getAttribute('aria-labelledby') || '').split(/\s+/);
    for (const id of ids) {
      const text = id && document.getElementById(id)?.textContent.trim();
      if (text) return text;
    }
    return null;
  }

  // Runs on every DOM change, so it only touches what is missing or outdated
  // and never triggers itself again.
  function enhancePopover() {
    const section = usageSection();
    if (!section) return;
    const { end, headerRow, list } = section;
    const bars = [...list.querySelectorAll(BAR)];
    // Claude groups the limit rows in one inset block; blocks below it, such
    // as cloud session credits, have meters of their own. Older popovers list
    // the rows directly, each with its bar as a direct child.
    const rowsBlock = bars.length > 0 ? [...list.children].find((child) => child.contains(bars[0])) : null;
    const limits = rowsBlock && !rowsBlock.querySelector(':scope > :is(' + BAR + ', [data-cds="Meter"])') ? rowsBlock : list;

    // Only one context block, first in the limits block: an earlier render
    // may have placed one elsewhere before the popover finished loading.
    for (const block of list.querySelectorAll('.up-context')) {
      if (block.parentElement !== limits) block.remove();
    }
    syncContext(limits);

    let pace = headerRow.querySelector(':scope > .up-popover-pace');
    if (!view) {
      pace?.remove();
      bars.forEach((bar) => {
        const previous = barBlock(bar).previousElementSibling;
        if (previous?.classList.contains('up-time')) previous.remove();
      });
      return;
    }

    if (!pace) {
      pace = element('span', 'up-popover-pace');
      headerRow.insertBefore(pace, end ?? null);
    }
    if (pace.textContent !== (view.pace ?? '')) pace.textContent = view.pace ?? '';

    // Time lines only for the limits, not for meters such as credits.
    const limitBars = bars.filter((bar) => limits.contains(bar));
    limitBars.forEach((bar, index) => {
      const block = barBlock(bar);
      const row = rowTitled(titleOf(bar)) ?? (limitBars.length === view.rows.length ? view.rows[index] : null);
      const current = block.previousElementSibling?.classList.contains('up-time') ? block.previousElementSibling : null;
      if (!row?.time) {
        current?.remove();
        return;
      }
      let line = current;
      if (current?.dataset.version !== String(version)) {
        line = timeLine(row.time, 'up-in-popover');
        if (current) current.replaceWith(line);
        else block.before(line);
      }
      // Near the limit Claude paints its bar in a warning color instead of
      // the accent; the "over" segment then turns red to stay distinct.
      // Claude's meter names its color; for a plain progressbar, .up-time
      // carries the accent as its invisible outline color to compare with.
      const fill = bar.querySelector('[data-usage-bar-fill]') ?? bar.firstElementChild;
      const variant = block.dataset.variant;
      const warning = variant
        ? variant !== 'accent'
        : Boolean(fill) && getComputedStyle(fill).backgroundColor !== getComputedStyle(line).outlineColor;
      line.classList.toggle('up-on-warning', warning);
    });
  }

  // Context -----------------------------------------------------------------

  // Claude moved the session's context usage and "Compact session" out of
  // this popover into the Context card of the session rail, right of the
  // conversation. The card stays mounted while collapsed and marks its
  // headline with data-rail-context-summary and data-rail-context-pct, so the
  // popover mirrors it above the limits, with a button that presses the
  // card's own, and a copy of the card's bar colored by what fills the
  // context (messages, tools, skills...). With the rail hidden, the button
  // shows the rail instead.
  const COMPACT = /^(Compact session|Sitzung komprimieren)$/i;
  const SHOW_RAIL = 'button[aria-label="Show session rail"], button[aria-label="Sitzungsleiste anzeigen"]';

  function railContext() {
    const summary = document.querySelector('section [data-rail-context-summary]');
    if (!summary) return null;
    const pct = Number(summary.getAttribute('data-rail-context-pct') ?? NaN);
    const section = summary.closest('section');
    const compact = [...section.querySelectorAll('button')].find((button) => COMPACT.test(button.textContent.trim())) ?? null;
    const bar = section.querySelector('[data-cds="StackedMeter"]');
    return { text: summary.textContent.trim(), pct: Number.isFinite(pct) ? clamp(pct, 0, 100) : null, compact, bar };
  }

  function linkButton(className, text, onClick) {
    const button = element('button', 'up-link ' + className, text);
    button.type = 'button';
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      onClick();
    });
    return button;
  }

  // Same markup and classes as the rows of Claude's popover; only the bar is
  // drawn by widget.css.
  function buildContext() {
    const block = element('div', 'up-context flex flex-col gap-xs');
    const head = element('div', 'flex items-baseline justify-between gap-sm text-body');
    head.append(
      element('span', 'up-context-title min-w-0 font-medium text-primary'),
      element('span', 'up-context-value shrink-0 whitespace-nowrap text-footnote tabular-nums text-muted-as-secondary'),
    );
    const track = element('div', 'up-context-track');
    track.append(element('div', 'up-context-fill'));
    const stacked = element('div', 'up-context-stacked');
    const foot = element('div', 'up-context-foot text-footnote text-muted-as-secondary');
    foot.append(
      element('span', 'up-context-caption'),
      linkButton('up-context-action', '', () => {
        const context = railContext();
        (context ? context.compact : document.querySelector(SHOW_RAIL))?.click();
      }),
    );
    block.append(head, track, stacked, foot);
    return block;
  }

  // What each popover's bar copy was made from, to copy again on changes.
  const barSources = new WeakMap();

  // A copy that keeps the look but nothing to focus, hover or point to.
  function quietCopy(node) {
    const copy = node.cloneNode(true);
    for (const element of [copy, ...copy.querySelectorAll('*')]) {
      for (const { name } of [...element.attributes]) {
        if (name === 'id' || name === 'tabindex' || name === 'role' || name.startsWith('aria-')) element.removeAttribute(name);
      }
    }
    copy.setAttribute('aria-hidden', 'true');
    return copy;
  }

  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  function setHidden(node, hidden) {
    if (node.hidden !== hidden) node.hidden = hidden;
  }

  function syncContext(host) {
    let block = host.querySelector(':scope > .up-context');
    const context = railContext();
    const showRail = context ? null : document.querySelector(SHOW_RAIL);
    if (!context && !showRail) {
      block?.remove();
      return;
    }
    if (!block) block = buildContext();
    if (host.firstElementChild !== block) host.prepend(block);

    const text = strings();
    const pct = context?.pct ?? null;
    const percent = pct === null
      ? ''
      : new Intl.NumberFormat(document.documentElement.lang || undefined, { style: 'percent', maximumFractionDigits: 0 }).format(pct / 100);
    setText(block.querySelector('.up-context-title'), text.context);
    setText(block.querySelector('.up-context-value'), pct === null ? (context?.text ?? '') : text.used(percent));
    setText(block.querySelector('.up-context-caption'), pct === null ? '' : context.text);
    // Claude's colored bar where the card has one, else a plain bar.
    const stacked = block.querySelector('.up-context-stacked');
    const source = context?.bar?.outerHTML ?? '';
    if ((barSources.get(stacked) ?? '') !== source) {
      barSources.set(stacked, source);
      stacked.replaceChildren(...(context?.bar ? [quietCopy(context.bar)] : []));
    }
    setHidden(stacked, !source);
    const track = block.querySelector('.up-context-track');
    setHidden(track, pct === null || Boolean(source));
    const fill = track.firstElementChild;
    const width = (pct ?? 0) + '%';
    if (fill.style.width !== width) fill.style.width = width;
    if (fill.classList.contains('up-context-full') !== pct >= 80) fill.classList.toggle('up-context-full');

    const action = block.querySelector('.up-context-action');
    setText(action, context ? (context.compact?.textContent.trim() || text.compact) : text.showRail);
    setHidden(action, Boolean(context) && !context.compact);
    const disabled = Boolean(context?.compact?.disabled);
    if (action.disabled !== disabled) action.disabled = disabled;
  }

  // Sessions ----------------------------------------------------------------

  // Claude shows a session's state in its sidebar row in one of several
  // ways, depending on the version: a .status-dot named by data-kind (in the
  // icon's corner or at the end of the row), data-attention on the title, or
  // a status icon for errors and browsing. Each session row gets
  // data-up-session with that state; widget.css puts a gear in place of the
  // icon of active rows, turning while Claude works, and hides the icon of
  // the others. Rows without an icon, such as side sessions nested under the
  // session that started them, get the gear before their title.
  // data-up-badge names what an active row needs.
  const DOT_KINDS = { running: 'running', clay: 'running', awaiting: 'awaiting', ready: 'ready', unread: 'ready', error: 'error' };
  const ATTENTION = { working: 'running', waiting: 'awaiting', unread: 'ready' };
  const AWAITING_LABEL = /await|input|answer|wartet|eingabe|antwort/i;
  // In the tab-style sidebar rows (Claude 4.23118 and later) the state is a
  // [data-cds="Pulse"] dot colored by the state: muted while working (with
  // .df-tab-dot-running), warning for awaiting, accent for unread.
  const PULSE_COLORS = [['--cds-text-muted', 'running'], ['--cds-fill-warning', 'awaiting'], ['--cds-fill-accent', 'ready']];

  function sessionState(row) {
    // Newer Claude: a screen-reader label in the title, e.g. " Running".
    const label = row.querySelector('[data-session-status]')?.textContent.trim();
    if (label) {
      if (/run|work/i.test(label)) return 'running';
      if (AWAITING_LABEL.test(label)) return 'awaiting';
      if (/error|fail/i.test(label)) return 'error';
      return 'ready';
    }
    const dot = DOT_KINDS[row.querySelector('.status-dot[data-kind]')?.dataset.kind];
    if (dot) return dot;
    const attention = ATTENTION[row.querySelector('[data-attention]')?.dataset.attention];
    if (attention) return attention;
    for (const pulse of row.querySelectorAll('[data-cds="Pulse"]')) {
      if (pulse.classList.contains('df-tab-dot-running')) return 'running';
      const style = pulse.getAttribute('style') ?? '';
      const state = PULSE_COLORS.find(([color]) => style.includes(color))?.[1];
      if (state) return state;
    }
    if (row.querySelector('.df-leading-slot .absolute > [data-cds="Icon"]')) return 'error';
    for (const status of row.querySelectorAll('[role="status"][aria-label]')) {
      const icon = status.querySelector('[data-cds="Icon"]');
      if (!icon) continue;
      if (/animate-pulse/.test(icon.getAttribute('class'))) return 'running';
      return AWAITING_LABEL.test(status.getAttribute('aria-label')) ? 'awaiting' : 'error';
    }
    return null;
  }

  // Some Claude versions (Claude for Windows 4.4212, for one) show when a
  // session works but never mark a finished one as unread. When a session
  // goes from working to idle while it isn't the open one, UI+ marks it
  // Ready itself, until it is opened. Kept in sessionStorage, so it survives
  // reloads but not a Claude restart.
  const READY_KEY = 'usage-pace:inferred-ready';
  const lastState = new Map();
  let inferred;
  try { inferred = new Set(JSON.parse(sessionStorage.getItem(READY_KEY) || '[]')); } catch { inferred = new Set(); }
  function saveInferred() {
    try { sessionStorage.setItem(READY_KEY, JSON.stringify([...inferred])); } catch {}
  }

  function inferReady(main, state) {
    const key = main.closest('[data-row-key]')?.dataset.rowKey;
    if (!key) return state;
    const open = main.getAttribute('aria-current') === 'page' || main.dataset.selected === 'focused';
    const before = lastState.get(key);
    lastState.set(key, state);
    let changed = false;
    if (state || open) {
      // Claude marks it itself, or it's in front of you: nothing to infer.
      changed = inferred.delete(key);
    } else if (before === 'running') {
      inferred.add(key);
      changed = true;
    }
    if (changed) saveInferred();
    return state ?? (inferred.has(key) ? 'ready' : null);
  }

  function setAttribute(node, name, value) {
    if (value === null) node.removeAttribute(name);
    else if (node.getAttribute(name) !== value) node.setAttribute(name, value);
  }

  function markSessions() {
    const scope = document.querySelector('.dframe-nav-scroll');
    for (const row of document.querySelectorAll('[data-up-session]')) {
      if (!scope?.contains(row)) {
        row.removeAttribute('data-up-session');
        row.removeAttribute('data-up-badge');
      }
    }
    if (!scope) return;
    const badges = strings().badges;
    // Session rows: rows of the sidebar other than its navigation, with an
    // icon or a title in its place.
    for (const main of scope.querySelectorAll('[data-row-main-button]:not([data-row-nav])')) {
      if (!main.querySelector(':is(.df-leading-slot, [data-row-label="iconless"])')) continue;
      const state = inferReady(main, sessionState(main.closest('[data-row]') ?? main));
      setAttribute(main, 'data-up-session', state ?? 'idle');
      setAttribute(main, 'data-up-badge', badges[state] ?? null);
      if (main.getAttribute('aria-current') === 'page' || main.dataset.selected === 'focused') {
        const key = main.closest('[data-row-key]')?.dataset.rowKey ?? '';
        if (key.startsWith('code:')) noteOpenState(key.slice(5), state ?? 'idle');
      }
    }
  }

  // Session colors ----------------------------------------------------------

  // Right-click a session (or its "..." button) and pick a color in Claude's
  // own menu; it shows as a stripe and tint on the row. Saved per session title.
  const COLORS = ['pink', 'purple', 'red', 'orange', 'teal']; // theme-card order; the hues come from the theme (usage_status.css)
  let sessionColors = {};
  try {
    sessionColors = JSON.parse(stored('colors') || '{}');
  } catch {}
  // The old yellow slot is gone: show it as orange, and drop any other unknown name.
  for (const [id, color] of Object.entries(sessionColors)) {
    if (color === 'yellow') sessionColors[id] = 'orange';
    else if (!COLORS.includes(color)) delete sessionColors[id];
  }
  let menuFor = null;

  // The session id, read from the row's React fiber (this script runs in the
  // page's own world). Without it the title stands in: renaming then drops the
  // color, and two sessions with one title share one.
  const rowTitle = (row) => row.querySelector('[data-row-label]')?.textContent.trim() || null;
  function fiberId(row) {
    const key = Object.keys(row).find((name) => name.startsWith('__reactFiber$'));
    for (let fiber = key ? row[key] : null, depth = 0; fiber && depth < 8; fiber = fiber.return, depth++) {
      const id = fiber.memoizedProps?.conversationUuid;
      if (id) return String(id);
    }
    return null;
  }
  const sessionId = (row) => fiberId(row) || rowTitle(row);

  function applyColors() {
    const scope = document.querySelector('.dframe-nav-scroll');
    if (!scope) return;
    for (const row of scope.querySelectorAll('[data-row]')) {
      const color = sessionColors[sessionId(row)] ?? sessionColors[rowTitle(row)];
      setAttribute(row, 'data-up-color', COLORS.includes(color) ? color : null);
    }
  }

  function setSessionColor(id, color) {
    if (color) sessionColors[id] = color;
    else delete sessionColors[id];
    store('colors', JSON.stringify(sessionColors));
    applyColors();
  }

  // Remember which row a menu is about to open for.
  function noteRow(event) {
    const row = event.target.closest?.('.dframe-nav-scroll [data-row]');
    const id = row && sessionId(row);
    menuFor = id ? { id, at: Date.now() } : null;
  }
  const listen = { capture: true, signal: stop.signal };
  document.addEventListener('contextmenu', noteRow, listen);
  document.addEventListener('pointerdown', (event) => event.target.closest?.('[data-row-action]') && noteRow(event), listen);

  function enhanceMenu() {
    if (!menuFor || Date.now() - menuFor.at > 1500) return;
    // The session menu is the one with a Rename item; its items sit in a scroll container.
    const scroll = document.querySelector('[data-testid="rename-session-trigger"]')?.closest('[data-cds-sheet-scroll]');
    if (!scroll || scroll.hasAttribute('data-up-menu')) return;
    const menu = scroll.closest('[role="menu"]') ?? scroll;
    scroll.setAttribute('data-up-menu', '');
    const { id } = menuFor;
    const current = sessionColors[id];
    const box = element('div', 'up-swatches');
    box.append(element('span', 'up-swatches-label', strings().color));
    const pick = (color) => {
      setSessionColor(id, color);
      for (const target of [document.activeElement, menu]) target?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    };
    for (const name of ['', ...COLORS]) {
      const swatch = element('button', 'up-swatch' + (name === (current ?? '') ? ' up-swatch-on' : ''));
      swatch.type = 'button';
      // No tooltip: the dot shows the color. The name is its position, in the same order as the theme cards.
      swatch.setAttribute('aria-label', name ? `${strings().color} ${COLORS.indexOf(name) + 1}` : strings().noColor);
      if (name) swatch.setAttribute('data-up-color', name);
      else swatch.classList.add('up-swatch-none');
      swatch.addEventListener('click', (event) => {
        event.stopPropagation();
        pick(name || null);
      });
      box.append(swatch);
    }
    // Before the last separator, which sets Archive and Delete apart.
    const separators = scroll.querySelectorAll(':scope > [role="separator"]');
    const last = separators[separators.length - 1];
    if (last) last.before(last.cloneNode(true), box);
    else scroll.append(box);
  }

  // Cache-warm pokes in the transcript: the warmer's keep-alive turn and its "ok" reply collapse to one
  // summary line, "cache keep-alive >", while the warmer is on. A click opens a small bordered card with
  // the two lines (sent, replied), like the app's own tool-call groups. Matched by the poke's own text, the
  // rows by their data-perf-row kind (anchors read from the live page with a DevTools probe). The card is
  // our own element inside the row's entry; the original message and the reply row stay hidden.
  const POKE_TEXT = '(cache keep-alive: reply with the single word ok)';
  const squash = (text) => text.replace(/\s+/g, ' ').trim();

  function removePokes() {
    document.querySelectorAll('.up-poke-card').forEach((card) => card.remove());
    document.querySelectorAll('[data-up-poke]').forEach((row) => row.removeAttribute('data-up-poke'));
  }

  // What the reply row says without the screen-reader label, lower case ("Claude responded: okok" as text:
  // the page repeats the answer for screen readers, so "ok" may come twice).
  function answerOf(reply) {
    const copy = reply.cloneNode(true);
    copy.querySelectorAll('.sr-only, [data-find-omitted]').forEach((node) => node.remove());
    return squash(copy.textContent).replace(/^[^:]{1,40}:\s*/, '').toLowerCase();
  }

  function collapsePokes() {
    if (!cw.master) {
      removePokes();
      return;
    }
    const text = strings();
    // A run of back-to-back pokes (each directly after the previous one's hidden "ok") folds into the
    // first one's card, which counts them; the later rows hide whole. A visible message ends the run.
    let lead = null, prev = null, sent = 0, replied = 0;
    const show = () => {
      if (!lead) return;
      const card = lead.querySelector('.up-poke-card');
      const x = sent > 1 ? ' \u00d7' + sent : '';
      setText(card.querySelector('.up-poke-label'), text.pokeLabel + x);
      setText(card.querySelector('.up-poke-sent'), text.pokeSent + x + ': ' + POKE_TEXT);
      const el = card.querySelector('.up-poke-replied');
      el.hidden = replied === 0;
      if (replied) setText(el, text.pokeReplied + (replied > 1 ? ' \u00d7' + replied : '') + ': ok');
    };
    for (const row of document.querySelectorAll('[data-testid="transcript-row"][data-perf-row="human"]')) {
      const bubble = row.querySelector('[data-testid="user-message"]');
      if (bubble === null || squash(bubble.textContent) !== POKE_TEXT) {
        if (row.hasAttribute('data-up-poke')) {
          row.removeAttribute('data-up-poke');
          row.querySelectorAll('.up-poke-card').forEach((card) => card.remove());
        }
        continue;
      }
      // Only an answer that is exactly "ok" goes with it (or one still arriving: nothing yet, "o");
      // anything else stays visible as an ordinary message, and its poke keeps a card of its own.
      const reply = row.nextElementSibling;
      const answer = reply && reply.getAttribute('data-perf-row') === 'assistant' ? answerOf(reply) : null;
      const goes = answer !== null && /^(ok)*o?$/.test(answer);
      const follow = goes && lead !== null && prev !== null && row.previousElementSibling === prev;
      if (!follow) { show(); lead = row; sent = 0; replied = 0; }
      sent++;
      if (follow) {
        row.setAttribute('data-up-poke', 'follow');
        row.querySelectorAll('.up-poke-card').forEach((card) => card.remove());
      } else {
        if (row.getAttribute('data-up-poke') !== 'ask') row.setAttribute('data-up-poke', 'ask');
        const host = row.querySelector('[data-epitaxy-entry]') ?? row;
        if (!host.querySelector(':scope > .up-poke-card')) {
          const card = element('div', 'up-poke-card');
          const head = element('button', 'up-poke-head');
          head.type = 'button';
          head.append(element('span', 'up-poke-label'), element('span', 'up-poke-chev'));
          const body = element('div', 'up-poke-body');
          body.append(element('div', 'up-poke-line up-poke-sent'), element('div', 'up-poke-line up-poke-replied'));
          card.append(head, body);
          host.append(card);
        }
      }
      if (reply && goes !== reply.hasAttribute('data-up-poke')) {
        if (goes) reply.setAttribute('data-up-poke', 'reply');
        else reply.removeAttribute('data-up-poke');
      }
      if (goes && answer !== '' && answer !== 'o') replied++;
      prev = goes ? reply : row;
    }
    show();
  }

  document.addEventListener('click', (event) => {
    const head = event.target instanceof Element ? event.target.closest('.up-poke-head') : null;
    if (!head) return;
    event.stopPropagation();
    const card = head.closest('.up-poke-card');
    if (card.hasAttribute('data-open')) card.removeAttribute('data-open');
    else card.setAttribute('data-open', '');
  }, { signal: stop.signal });

  let poking = null;

  function schedulePokes() {
    poking ??= setTimeout(() => {
      poking = null;
      if (!stopped) collapsePokes();
    }, 30);
  }

  let marking = null;

  function scheduleMarkSessions() {
    marking ??= requestAnimationFrame(() => {
      marking = null;
      if (stopped) return;
      markSessions();
      applyColors();
      enhanceMenu();
      if (ctxApi.id !== openSessionId()) refreshContext();
    });
  }

  // Data --------------------------------------------------------------------

  // Without usage (signed out, or an account without plan limits) both
  // places drop what they showed.
  function render() {
    if (stopped) return;
    view = buildView(usage, Date.now(), language(), document.documentElement.lang || undefined);
    version += 1;
    if (view) renderSidebar();
    place();
    enhancePopover();
    markSessions();
    if (ctxApi.id !== openSessionId()) refreshContext();
  }

  async function fetchJson(path) {
    const response = await fetch(path, { credentials: 'include', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    return response.ok ? response.json() : null;
  }

  let organization = null;

  async function usageOf(id) {
    const response = await fetchJson('/api/organizations/' + encodeURIComponent(id) + '/usage');
    return Array.isArray(response?.limits) || response?.five_hour || response?.seven_day ? response : null;
  }

  // The lastActiveOrg cookie names the organization Claude shows, but right
  // after switching accounts it can still name the previous account's, whose
  // usage this account may not read. Then the organization that answered
  // last, and otherwise the first of this account's organizations with plan
  // limits (an API-only organization has none), stands in. Resolves to null
  // when none of them has usage; a network error rejects instead, so the
  // last numbers stay up.
  async function fetchUsage() {
    const tried = new Set();
    for (const id of [cookieOrganization(), organization]) {
      if (!id || tried.has(id)) continue;
      tried.add(id);
      const result = await usageOf(id);
      if (result) {
        organization = id;
        return result;
      }
    }
    const organizations = await fetchJson('/api/organizations');
    for (const { uuid } of Array.isArray(organizations) ? organizations : []) {
      if (!uuid || tried.has(uuid)) continue;
      const result = await usageOf(uuid);
      if (result) {
        organization = uuid;
        return result;
      }
    }
    organization = null;
    return null;
  }

  function cookieOrganization() {
    const value = document.cookie.match(/(?:^|;\s*)lastActiveOrg=([^;]+)/)?.[1];
    return value ? decodeURIComponent(value) : null;
  }

  // One request at a time; a refresh asked for meanwhile runs right after.
  let refreshing = false;
  let refreshAgain = false;

  async function refresh() {
    if (stopped) return;
    if (refreshing) {
      refreshAgain = true;
      return;
    }
    refreshing = true;
    clearTimeout(timer);
    try {
      if (!document.hidden) {
        try {
          usage = await fetchUsage();
        } catch {}
        render();
      }
    } finally {
      refreshing = false;
      if (!stopped) timer = setTimeout(refresh, usage ? POLL_MS : RETRY_MS);
      if (refreshAgain) {
        refreshAgain = false;
        refresh();
      }
    }
  }

  function observe(callback, target, options) {
    const observer = new MutationObserver(callback);
    observer.observe(target, options);
    observers.push(observer);
  }

  // React re-renders the sidebar and mounts the popover on demand. The
  // popover is enhanced before it paints; the sidebar is re-placed shortly after.
  observe(() => {
    enhancePopover();
    if (view) syncSidebarContext();
    scheduleMarkSessions();
    schedulePokes();
    if (scheduled) return;
    scheduled = setTimeout(() => {
      scheduled = null;
      if (!stopped) place();
    }, 250);
  }, document.body, { childList: true, subtree: true });
  // The rail's context headline and its Compact button change in place.
  observe(() => {
    enhancePopover();
    if (view) syncSidebarContext();
  }, document.body, { subtree: true, characterData: true, attributeFilter: ['data-rail-context-pct', 'disabled'] });
  // A row's state changes in place too.
  observe(scheduleMarkSessions, document.body, { subtree: true, attributeFilter: ['data-kind', 'data-attention', 'aria-label', 'aria-current', 'data-selected'] });

  // The reply streams into an existing row, which only changes its text.
  observe(schedulePokes, document.body, { subtree: true, characterData: true });
  // Follow Claude's language setting right away.
  observe(render, document.documentElement, { attributes: true, attributeFilter: ['lang'] });
  document.addEventListener('visibilitychange', () => document.hidden || refresh(), { signal: stop.signal });
  // Switching accounts changes the lastActiveOrg cookie, often without
  // reloading the page.
  let accountCookie = cookieOrganization();
  accountTimer = setInterval(() => {
    const current = cookieOrganization();
    if (current === accountCookie) return;
    accountCookie = current;
    refresh();
  }, ACCOUNT_CHECK_MS);

  // Removes everything this run added to the page and stops its work.
  window.__cdbUsageStatusTeardown = function () {
    stopped = true;
    clearTimeout(midTurnTimer);
    clearTimeout(retryTimer);
    clearTimeout(cwTimer);
    window.__cdbCwPush = null;
    stop.abort();
    observers.forEach((observer) => observer.disconnect());
    clearTimeout(timer);
    clearTimeout(scheduled);
    clearInterval(accountTimer);
    if (marking !== null) cancelAnimationFrame(marking);
    clearTimeout(poking);
    removePokes();
    widget?.remove();
    document.querySelectorAll('.up-context, .up-popover-pace, .up-time, .up-swatches').forEach((node) => node.remove());
    document.querySelectorAll('[data-up-menu]').forEach((node) => node.removeAttribute('data-up-menu'));
    for (const name of ['data-up-session', 'data-up-badge', 'data-up-color']) {
      document.querySelectorAll('[' + name + ']').forEach((node) => node.removeAttribute(name));
    }
    window.__cdbUsageStatusTeardown = null;
  };
  refresh();
})();
