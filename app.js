/* Crypto Paper Trading Tracker v3 - Delta Exchange public API, 1-Click Auto R:R (1:2, 1:4, 1:5), Searchable Coins */
const LS_T = 'pt_trades_v1', LS_S = 'pt_settings_v1';
const BASES = { india: 'https://api.india.delta.exchange', global: 'https://api.delta.exchange' };
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));
const getTrades = () => load(LS_T, []);
const setTrades = t => save(LS_T, t);
const getSettings = () => ({ region: 'india', ...load(LS_S, {}) });
const base = () => BASES[getSettings().region] || BASES.india;
const nowSec = () => Math.floor(Date.now() / 1000);
const fmt = (n, d = 2) => (n === null || n === undefined || isNaN(n)) ? '-' : Number(n).toLocaleString('en-US', { maximumFractionDigits: d });
const money = n => (n < 0 ? '-$' : '$') + fmt(Math.abs(n));
const fmtTime = s => s ? new Date(s * 1000).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '-';
const cls = n => n > 0 ? 'pos' : n < 0 ? 'neg' : '';
const page = document.body.dataset.page;

/* ---------- Delta Exchange public API ---------- */
async function api(path) {
  const r = await fetch(base() + path);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  if (j.success === false) throw new Error(j.error?.code || 'API error');
  return j.result;
}
async function getPrice(sym) {
  const r = await api('/v2/tickers/' + encodeURIComponent(sym));
  return +(r.mark_price ?? r.close);
}
const productCache = {};
let allProductsCache = {};

async function getAllProducts() {
  const reg = getSettings().region;
  if (allProductsCache[reg]) return allProductsCache[reg];
  const r = await api('/v2/products?contract_types=perpetual_futures&states=live');
  const list = (Array.isArray(r) ? r : []).map(p => ({
    symbol: p.symbol,
    desc: p.description || p.symbol,
    cv: +p.contract_value,
    unit: p.contract_unit_currency || p.underlying_asset?.symbol || '',
    tick: +(p.tick_size || 0.01),
    maxLev: +(p.default_leverage || 20)
  })).filter(p => p.cv > 0);
  list.forEach(p => { productCache[reg + ':' + p.symbol] = p; });
  return (allProductsCache[reg] = list);
}

async function getProduct(sym) {
  const key = getSettings().region + ':' + sym;
  if (productCache[key]) return productCache[key];
  const r = await api('/v2/products/' + encodeURIComponent(sym));
  const p = { symbol: r.symbol, desc: r.description || r.symbol, cv: +r.contract_value, unit: r.contract_unit_currency || r.underlying_asset?.symbol || '', tick: +(r.tick_size || 0.01), maxLev: +(r.default_leverage || 0) };
  if (!(p.cv > 0)) throw new Error('No contract value');
  return (productCache[key] = p);
}

function roundTick(price, tick) {
  if (!tick || tick <= 0) return +price.toFixed(4);
  const dec = Math.max(0, (tick.toString().split('.')[1] || '').length);
  return +(Math.round(price / tick) * tick).toFixed(dec);
}

function tickDecimals(tick) {
  if (!tick || tick <= 0) return 4;
  return Math.max(2, (tick.toString().split('.')[1] || '').length);
}

async function getCandlesRes(sym, res, from, to) {
  const r = await api(`/v2/history/candles?resolution=${res}&symbol=${encodeURIComponent(sym)}&start=${from}&end=${to}`);
  return r.map(c => ({ time: +c.time, high: +c.high, low: +c.low, close: +c.close })).sort((a, b) => a.time - b.time);
}
async function getCandles(sym, from, to) {
  const mins = (to - from) / 60;
  const res = mins <= 1900 ? '1m' : mins <= 9500 ? '5m' : mins <= 28000 ? '15m' : '1h';
  return getCandlesRes(sym, res, from, to);
}

/* ---------- Trade logic ---------- */
const dir = t => t.side === 'long' ? 1 : -1;
const cvOf = t => t.cv || 1;
function allocs(lots, n) {
  const b = Math.floor(lots / n), a = Array(n).fill(b);
  a[n - 1] = lots - b * (n - 1);
  return a;
}
function closeTrade(t, reason, time) { t.status = 'CLOSED'; t.closeReason = reason; t.closedAt = time; t.remaining = 0; }
function applyCandles(t, candles) {
  const d = dir(t);
  for (const c of candles) {
    if (t.status === 'PENDING') {
      if (c.low <= t.entry && t.entry <= c.high) { t.status = 'OPEN'; t.openedAt = c.time; t.openedCandle = c.time; }
      continue;
    }
    if (t.status !== 'OPEN' || c.time <= t.openedCandle) continue;
    const slHit = d === 1 ? c.low <= t.curSL : c.high >= t.curSL;
    if (slHit) {
      t.exits.push({ label: t.curSL === t.entry && t.nextTarget > 0 ? 'SL (BE)' : 'SL', price: t.curSL, qty: t.remaining, time: c.time });
      closeTrade(t, t.nextTarget > 0 ? 'SL after partial' : 'SL hit', c.time);
      break;
    }
    while (t.nextTarget < t.targets.length) {
      const tp = t.targets[t.nextTarget];
      if (!(d === 1 ? c.high >= tp : c.low <= tp)) break;
      const last = t.nextTarget === t.targets.length - 1;
      const q = last ? t.remaining : Math.min(t.remaining, allocs(t.qty, t.targets.length)[t.nextTarget]);
      t.exits.push({ label: 'T' + (t.nextTarget + 1), price: tp, qty: q, time: c.time });
      t.remaining -= q;
      t.nextTarget++;
      if (t.nextTarget === 1 && t.moveSL) t.curSL = t.entry;
      if (last) { closeTrade(t, 'All targets hit', c.time); break; }
    }
    if (t.status === 'CLOSED') break;
  }
}
function pnl(t, last) {
  const d = dir(t), cv = cvOf(t);
  const realized = t.exits.reduce((s, e) => s + d * (e.price - t.entry) * e.qty * cv, 0);
  const unreal = t.status === 'OPEN' && last ? d * (last - t.entry) * t.remaining * cv : 0;
  const total = realized + unreal;
  const margin = (t.entry * t.qty * cv) / (t.lev || 1);
  return { realized, unreal, total, pct: margin ? total / margin * 100 : 0 };
}
function newTrade(f, prod, instantOpen = false) {
  const now = nowSec();
  return {
    id: crypto.randomUUID(), symbol: prod.symbol, side: f.side, entry: f.entry, sl: f.sl, curSL: f.sl,
    targets: f.targets.filter(x => x > 0), qty: f.qty, remaining: f.qty, cv: prod.cv, unit: prod.unit, tick: prod.tick || 0.01,
    lev: f.lev || 1, moveSL: f.moveSL, isAuto: !!f.isAuto,
    status: instantOpen ? 'OPEN' : 'PENDING', nextTarget: 0, createdAt: now, lastChecked: now, exits: [],
    openedAt: instantOpen ? now : null, openedCandle: instantOpen ? Math.floor(now / 60) * 60 : null,
    closedAt: null, closeReason: null,
  };
}
function validate(f) {
  const t = f.targets.filter(x => x > 0);
  if (!f.symbol) return 'Enter a symbol (e.g. BTCUSD)';
  if (!(f.entry > 0) || !(f.sl > 0) || !t.length) return 'Entry, SL and at least Target 1 are required';
  if (!(f.qty >= 1) || !Number.isInteger(f.qty)) return 'Lots must be a whole number (1 or more)';
  const long = f.side === 'long';
  const seq = long ? [f.sl, f.entry, ...t] : [...t.slice().reverse(), f.entry, f.sl];
  if (!seq.every((v, i) => i === 0 || v > seq[i - 1])) return long ? 'LONG needs: SL < Entry < T1 < T2 < T3' : 'SHORT needs: T3 < T2 < T1 < Entry < SL';
  return null;
}

/* ---------- Toasts / animation helpers ---------- */
function toast(msg, type = 'info') {
  let box = $('#toasts'); if (!box) { box = document.createElement('div'); box.id = 'toasts'; document.body.appendChild(box); }
  const el = document.createElement('div'); el.className = 'toast ' + type; el.textContent = msg; box.appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 400); }, 5000);
}
function countUp(el, to, { money: m = false, suffix = '', dec = 2 } = {}) {
  if (!el) return;
  const from = parseFloat(el.dataset.v ?? 0); el.dataset.v = to;
  const t0 = performance.now(), dur = 700;
  const step = now => {
    const k = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - k, 3), v = from + (to - from) * e;
    el.textContent = (m ? money(v) : fmt(v, dec)) + suffix;
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  el.classList.remove('pos', 'neg'); if (cls(to)) el.classList.add(cls(to));
}
if (window.Chart) {
  Chart.defaults.color = '#8a93ab'; Chart.defaults.borderColor = 'rgba(255,255,255,.06)';
  Chart.defaults.font.family = 'Inter, system-ui, sans-serif'; Chart.defaults.animation.duration = 900;
}

/* ---------- Monitor ---------- */
const prices = {}, prevPrices = {};
async function monitor() {
  const trades = getTrades();
  let changed = false;
  const syms = [...new Set(trades.filter(t => t.status !== 'CLOSED').map(t => t.symbol))];
  for (const s of syms) { try { prevPrices[s] = prices[s]; prices[s] = await getPrice(s); } catch { } }
  for (const t of trades) {
    if (t.status === 'CLOSED') continue;
    const was = { st: t.status, ex: t.exits.length, sl: t.curSL };
    try {
      const from = Math.floor((t.lastChecked ?? t.createdAt) / 60) * 60;
      const candles = await getCandles(t.symbol, from, nowSec());
      if (candles.length) {
        applyCandles(t, candles);
        t.lastChecked = candles[candles.length - 1].time; t.error = null; changed = true;
      }
    } catch (e) { t.error = e.message; }
    if (was.st === 'PENDING' && t.status !== 'PENDING') toast(`${t.symbol} entry filled @ ${fmt(t.entry, 4)}`, 'info');
    t.exits.slice(was.ex).forEach(e => {
      toast(`${t.symbol} ${e.label} hit @ ${fmt(e.price, 4)}`, e.label.startsWith('SL') ? 'bad' : 'good');
      if (e.label === 'T1' && t.moveSL && t.status === 'OPEN') {
        toast(`${t.symbol}: SL automatically moved to Entry (${fmt(t.entry, 4)})`, 'info');
      }
    });
  }
  if (changed) setTrades(trades);
  return trades;
}
function initRegion() {
  const sel = $('#region'); if (!sel) return;
  sel.value = getSettings().region;
  sel.onchange = () => {
    save(LS_S, { ...getSettings(), region: sel.value });
    if (page === 'live') loadCoinsIntoSearch();
    tick();
  };
}
const badge = t => `<span class="badge ${t.status}">${t.status === 'CLOSED' ? esc(t.closeReason) : t.status}</span>`;

/* ---------- Live page ---------- */
const seen = new Set();
let tradeChart = null, chartKey = '', chartAt = 0;

function rangeBar(t, last) {
  const lv = [t.sl, t.entry, ...t.targets];
  const lo = Math.min(...lv), hi = Math.max(...lv), span = (hi - lo) || 1;
  const pos = p => Math.max(0, Math.min(100, (p - lo) / span * 100));
  const tick = (p, c, l) => `<i class="tk ${c}" style="left:${pos(p)}%"><b>${l}</b></i>`;
  const marker = last ? `<em class="mk" style="left:${pos(last)}%"></em>` : '';
  const slLabel = (t.curSL === t.entry && t.nextTarget > 0) ? 'BE' : 'SL';
  return `<div class="range"><div class="rail"></div>
    ${tick(t.curSL, 'sl', slLabel)}${tick(t.entry, 'en', 'E')}
    ${t.targets.map((x, i) => tick(x, 'tp' + (i < t.nextTarget ? ' hit' : ''), 'T' + (i + 1))).join('')}${marker}</div>`;
}
function renderLive(trades) {
  const act = trades.filter(t => t.status !== 'CLOSED');
  const closed = trades.filter(t => t.status === 'CLOSED' && t.exits.length);
  const openP = act.reduce((s, t) => s + pnl(t, prices[t.symbol]).total, 0);
  const realP = closed.reduce((s, t) => s + pnl(t).total, 0);
  countUp($('#sOpen'), openP, { money: true }); countUp($('#sReal'), realP, { money: true });
  countUp($('#sAct'), act.length, { dec: 0 });
  countUp($('#sWin'), closed.length ? closed.filter(t => pnl(t).total > 0).length / closed.length * 100 : 0, { suffix: '%', dec: 0 });
  $('#active').innerHTML = act.length ? act.map(t => {
    const last = prices[t.symbol], p = pnl(t, last), prev = prevPrices[t.symbol];
    const flash = prev && last !== prev ? (last > prev ? 'flash-up' : 'flash-dn') : '';
    const isNew = !seen.has(t.id); seen.add(t.id);
    const dec = tickDecimals(t.tick);
    const isBE = t.curSL === t.entry && t.nextTarget > 0;
    return `<article class="tcard ${isNew ? 'enter' : ''} ${t.side}">
      <div class="thead"><div>
        <b class="sym">${esc(t.symbol)}</b>
        <span class="side ${t.side}">${t.side.toUpperCase()}</span>
        ${badge(t)}
        ${t.isAuto ? '<span class="auto-badge">&#9889; AUTO 1:2/4/5</span>' : ''}
        ${isBE ? '<span class="be-badge">&#128737; SL @ ENTRY</span>' : ''}
        <small>${t.qty} lot${t.qty > 1 ? 's' : ''} &times; ${t.cv} ${esc(t.unit)}${t.lev > 1 ? ' &middot; ' + t.lev + 'x' : ''}</small></div>
        <div class="tright"><span class="px ${flash}">${fmt(last, dec)}</span>
        <span class="pl ${cls(p.total)}">${money(p.total)} <small>${p.pct >= 0 ? '+' : ''}${fmt(p.pct)}%</small></span></div></div>
      ${rangeBar(t, last)}
      <div class="tfoot"><small>Entry ${fmt(t.entry, dec)} &middot; SL ${fmt(t.curSL, dec)}${isBE ? ' (BE)' : ''} &middot; ${t.targets.map((x, i) => `<span class="${i < t.nextTarget ? 'hitt' : ''}">T${i + 1} ${fmt(x, dec)}</span>`).join(' &middot; ')}
        ${t.error ? `<span class="neg"> &middot; ${esc(t.error)}</span>` : ''}</small>
        <button class="ghost" data-act="${t.id}">${t.status === 'PENDING' ? 'Cancel' : 'Close @ market'}</button></div></article>`;
  }).join('') : '<div class="empty">No active trades yet. Search a coin and click Auto Execute to start.</div>';
  document.querySelectorAll('button[data-act]').forEach(b => b.onclick = () => manualClose(b.dataset.act));
  $('#status').textContent = new Date().toLocaleTimeString();
  syncChartSelect(act); drawTradeChart(act);
}
async function manualClose(id) {
  const trades = getTrades(); const t = trades.find(x => x.id === id); if (!t) return;
  if (t.status === 'PENDING') closeTrade(t, 'Cancelled', nowSec());
  else {
    let p; try { p = await getPrice(t.symbol); } catch { return toast('Could not fetch price', 'bad'); }
    t.exits.push({ label: 'Manual', price: p, qty: t.remaining, time: nowSec() });
    closeTrade(t, 'Closed manually', nowSec());
  }
  setTrades(trades); tick();
}
function syncChartSelect(act) {
  const sel = $('#chartSel'), cur = sel.value;
  const html = act.map(t => `<option value="${t.id}">${esc(t.symbol)} ${t.side.toUpperCase()} @ ${fmt(t.entry, tickDecimals(t.tick))}</option>`).join('') || '<option value="">No active trade</option>';
  if (sel.dataset.h !== html) { sel.innerHTML = html; sel.dataset.h = html; if (act.some(t => t.id === cur)) sel.value = cur; }
}
async function drawTradeChart(act) {
  const t = act.find(x => x.id === $('#chartSel').value) || act[0];
  const box = $('#chartBox');
  if (!t) { if (tradeChart) { tradeChart.destroy(); tradeChart = null; } box.classList.add('hidden'); $('#chartEmpty').classList.remove('hidden'); return; }
  box.classList.remove('hidden'); $('#chartEmpty').classList.add('hidden');
  const key = t.id + $('#chartRes').value;
  if (key === chartKey && Date.now() - chartAt < 30000) return;
  chartKey = key; chartAt = Date.now();
  const res = $('#chartRes').value, step = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600 }[res];
  let c; try { c = await getCandlesRes(t.symbol, res, nowSec() - step * 120, nowSec()); } catch { return; }
  const labels = c.map(x => new Date(x.time * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
  const line = (label, v, color, dash) => ({ label, data: c.map(() => v), borderColor: color, borderDash: dash, borderWidth: 1.4, pointRadius: 0, fill: false });
  const ds = [
    { label: 'Price', data: c.map(x => x.close), borderColor: '#60a5fa', borderWidth: 2, pointRadius: 0, tension: .25, fill: true, backgroundColor: 'rgba(96,165,250,.12)' },
    line('Entry', t.entry, '#a78bfa', [6, 4]), line('SL', t.curSL, '#ef4444', [4, 4]),
    ...t.targets.map((x, i) => line('T' + (i + 1), x, '#22c55e', [2, 4])),
  ];
  if (tradeChart) { tradeChart.data.labels = labels; tradeChart.data.datasets = ds; tradeChart.update(); }
  else tradeChart = new Chart($('#tradeChart'), {
    type: 'line', data: { labels, datasets: ds },
    options: { responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      plugins: { legend: { labels: { boxWidth: 12, usePointStyle: true } } }, scales: { x: { ticks: { maxTicksLimit: 8 } } } },
  });
}

/* ---------- Auto Trade & Coin Search Logic ---------- */
let coinsList = [];
let selectedCoin = null;
let selectedCoinPrice = null;
let activeMode = 'auto';
let autoPriceTimer = null;

function calcAutoLevels(entry, side, slPct, tick) {
  const isLong = side === 'long';
  const riskDist = entry * (slPct / 100);
  const rawSL = isLong ? entry - riskDist : entry + riskDist;
  const sl = roundTick(rawSL, tick);
  const actualRisk = Math.abs(entry - sl) || riskDist;

  // R:R -> T1 = 1:2, T2 = 1:4, T3 = 1:5
  const t1 = roundTick(isLong ? entry + actualRisk * 2 : entry - actualRisk * 2, tick);
  const t2 = roundTick(isLong ? entry + actualRisk * 4 : entry - actualRisk * 4, tick);
  const t3 = roundTick(isLong ? entry + actualRisk * 5 : entry - actualRisk * 5, tick);
  return { entry, sl, t1, t2, t3, riskDist: actualRisk };
}

function updateAutoPreview() {
  const box = $('#preview'), lvBox = $('#autoLevels');
  const side = document.querySelector('input[name="autoSide"]:checked')?.value || 'long';
  const btn = $('#btnAutoExecute');
  if (btn) btn.classList.toggle('short-mode', side === 'short');

  if (!selectedCoin || !selectedCoinPrice) {
    lvBox.innerHTML = '';
    box.innerHTML = '<small>Search and select a coin above to preview live 1:2, 1:4, and 1:5 R:R levels.</small>';
    return;
  }

  const slPct = parseFloat($('#autoSlPct').value) || 1.0;
  const qty = Math.max(1, parseInt($('#autoQty').value) || 1);
  const lev = Math.max(1, parseInt($('#autoLev').value) || 1);
  const dec = tickDecimals(selectedCoin.tick);
  const lv = calcAutoLevels(selectedCoinPrice, side, slPct, selectedCoin.tick);

  lvBox.innerHTML = `
    <div class="lv-cell sl"><span>SL (-${slPct}%)</span><b>${fmt(lv.sl, dec)}</b></div>
    <div class="lv-cell en"><span>ENTRY</span><b>${fmt(lv.entry, dec)}</b></div>
    <div class="lv-cell tp"><span>T1 (1:2)</span><b>${fmt(lv.t1, dec)}</b></div>
    <div class="lv-cell tp"><span>T2 (1:4)</span><b>${fmt(lv.t2, dec)}</b></div>
    <div class="lv-cell tp"><span>T3 (1:5)</span><b>${fmt(lv.t3, dec)}</b></div>
  `;

  const cv = selectedCoin.cv;
  const notional = lv.entry * qty * cv;
  const margin = notional / lev;
  const riskUsd = lv.riskDist * qty * cv;
  const al = allocs(qty, 3);
  const dr = side === 'long' ? 1 : -1;
  const rewardUsd = [lv.t1, lv.t2, lv.t3].reduce((s, tp, i) => s + dr * (tp - lv.entry) * al[i] * cv, 0);

  box.innerHTML = `
    <div class="chip">1 lot = ${cv} ${esc(selectedCoin.unit)}</div>
    <div class="chip">Margin ${money(margin)}</div>
    <div class="chip neg">Risk ${money(-riskUsd)}</div>
    <div class="chip pos">Max Reward ${money(rewardUsd)}</div>
    <div class="chip auto-tag">SL &rarr; Entry @ T1</div>
  `;
}

async function selectCoin(prod) {
  selectedCoin = prod;
  $('#coinSearch').value = prod.symbol;
  $('#coinDropdown').classList.add('hidden');
  $('#formMsg').textContent = '';
  const pill = $('#liveTickerBadge');
  pill.classList.remove('hidden');
  pill.textContent = 'Fetching...';

  try {
    selectedCoinPrice = await getPrice(prod.symbol);
    pill.textContent = '$' + fmt(selectedCoinPrice, tickDecimals(prod.tick));
    updateAutoPreview();
  } catch {
    selectedCoinPrice = null;
    pill.textContent = 'Offline';
    $('#formMsg').textContent = 'Unable to fetch live ticker for ' + prod.symbol;
  }
}

function renderCoinDropdown(query = '') {
  const dd = $('#coinDropdown');
  const q = query.toUpperCase().trim();
  const matches = coinsList.filter(c => c.symbol.includes(q) || c.desc.toUpperCase().includes(q)).slice(0, 30);
  if (!matches.length) {
    dd.innerHTML = `<div class="dd-item"><span class="dd-desc">No matching contracts found</span></div>`;
  } else {
    dd.innerHTML = matches.map(c => `
      <div class="dd-item ${selectedCoin?.symbol === c.symbol ? 'sel' : ''}" data-sym="${esc(c.symbol)}">
        <div>
          <div class="dd-sym">${esc(c.symbol)}</div>
          <div class="dd-desc">${esc(c.desc)}</div>
        </div>
        <div class="dd-meta">1 lot = ${c.cv} ${esc(c.unit)}<br>Tick: ${c.tick}</div>
      </div>
    `).join('');
  }
  dd.classList.remove('hidden');
  dd.querySelectorAll('.dd-item[data-sym]').forEach(el => {
    el.onmousedown = e => {
      e.preventDefault();
      const found = coinsList.find(x => x.symbol === el.dataset.sym);
      if (found) selectCoin(found);
    };
  });
}

async function loadCoinsIntoSearch() {
  try {
    coinsList = await getAllProducts();
    if (!selectedCoin && coinsList.length) {
      const btc = coinsList.find(c => c.symbol === 'BTCUSD') || coinsList[0];
      await selectCoin(btc);
    }
  } catch {
    $('#formMsg').textContent = 'Could not load Delta Exchange contracts.';
  }
}

/* live form */
let prodNow = null;
function readForm(f) {
  const v = k => parseFloat(f[k].value);
  return { symbol: f.symbol.value.toUpperCase().trim(), side: f.side.value, entry: v('entry'), sl: v('sl'),
    targets: [v('t1'), v('t2'), v('t3')].map(x => isNaN(x) ? 0 : x), qty: v('qty'), lev: v('lev') || 1, moveSL: f.moveSL.checked };
}
function renderPreview() {
  if (activeMode === 'auto') return updateAutoPreview();
  const f = $('#tradeForm'), d = readForm(f), box = $('#preview');
  if (!prodNow) { box.innerHTML = '<small>Enter a valid symbol to see contract size, margin and risk/reward.</small>'; return; }
  const cv = prodNow.cv, tg = d.targets.filter(x => x > 0), dr = d.side === 'long' ? 1 : -1;
  let html = `<div class="chip">1 lot = ${cv} ${esc(prodNow.unit)}</div>`;
  if (d.entry > 0 && d.qty >= 1) {
    const notional = d.entry * d.qty * cv;
    html += `<div class="chip">Notional ${money(notional)}</div><div class="chip">Margin ${money(notional / d.lev)}</div>`;
    if (d.sl > 0 && tg.length) {
      const risk = Math.abs(d.entry - d.sl) * d.qty * cv, al = allocs(d.qty, tg.length);
      const reward = tg.reduce((s, x, i) => s + dr * (x - d.entry) * al[i] * cv, 0);
      html += `<div class="chip neg">Max loss ${money(-risk)}</div><div class="chip pos">All targets ${money(reward)}</div><div class="chip">R:R 1 : ${risk ? fmt(reward / risk, 2) : '-'}</div>`;
    }
  }
  box.innerHTML = html;
}
function initForm() {
  // Mode Tabs Switching
  document.querySelectorAll('.mtab').forEach(tab => {
    tab.onclick = () => {
      document.querySelectorAll('.mtab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      activeMode = tab.dataset.mode;
      $('#autoForm').classList.toggle('hidden', activeMode !== 'auto');
      $('#tradeForm').classList.toggle('hidden', activeMode !== 'manual');
      $('#formMsg').textContent = '';
      renderPreview();
    };
  });

  // Search Input Handlers
  const searchInp = $('#coinSearch');
  searchInp.onfocus = () => renderCoinDropdown(searchInp.value);
  searchInp.oninput = () => renderCoinDropdown(searchInp.value);
  searchInp.onblur = () => setTimeout(() => $('#coinDropdown').classList.add('hidden'), 150);

  // Auto Form Inputs
  $('#autoForm').addEventListener('input', updateAutoPreview);
  $('#autoForm').addEventListener('change', updateAutoPreview);

  // Auto Form Submit -> Instant Market Execution
  $('#autoForm').onsubmit = async e => {
    e.preventDefault();
    if (!selectedCoin) return ($('#formMsg').textContent = 'Please search and select a valid coin first.');
    const btn = $('#btnAutoExecute');
    btn.disabled = true;
    $('#formMsg').textContent = '';

    try {
      const liveEntry = await getPrice(selectedCoin.symbol);
      selectedCoinPrice = liveEntry;
      $('#liveTickerBadge').textContent = '$' + fmt(liveEntry, tickDecimals(selectedCoin.tick));

      const side = document.querySelector('input[name="autoSide"]:checked').value;
      const slPct = parseFloat($('#autoSlPct').value);
      const qty = parseInt($('#autoQty').value);
      const lev = parseInt($('#autoLev').value) || 1;

      if (!(slPct > 0)) throw new Error('Enter a valid SL %');
      if (!(qty >= 1)) throw new Error('Lots must be at least 1');

      const lv = calcAutoLevels(liveEntry, side, slPct, selectedCoin.tick);
      const data = {
        symbol: selectedCoin.symbol,
        side,
        entry: lv.entry,
        sl: lv.sl,
        targets: [lv.t1, lv.t2, lv.t3],
        qty,
        lev,
        moveSL: true,
        isAuto: true
      };

      const err = validate(data);
      if (err) throw new Error(err);

      const trades = getTrades();
      const tradeObj = newTrade(data, selectedCoin, true);
      trades.unshift(tradeObj);
      setTrades(trades);

      toast(`⚡ Auto ${side.toUpperCase()} ${selectedCoin.symbol} opened @ ${fmt(liveEntry, tickDecimals(selectedCoin.tick))}`, 'good');
      tick();
    } catch (err) {
      $('#formMsg').textContent = err.message || 'Failed to execute auto trade.';
    } finally {
      btn.disabled = false;
    }
  };

  // Refresh selected coin ticker every 5s while in Auto mode
  autoPriceTimer = setInterval(async () => {
    if (activeMode === 'auto' && selectedCoin) {
      try {
        selectedCoinPrice = await getPrice(selectedCoin.symbol);
        $('#liveTickerBadge').textContent = '$' + fmt(selectedCoinPrice, tickDecimals(selectedCoin.tick));
        updateAutoPreview();
      } catch { }
    }
  }, 5000);

  loadCoinsIntoSearch();

  // Manual Form Handlers
  const f = $('#tradeForm');
  const lookup = async () => {
    const s = f.symbol.value.toUpperCase().trim(); if (!s) return;
    try { prodNow = await getProduct(s); $('#formMsg').textContent = ''; } catch { prodNow = null; $('#formMsg').textContent = 'Symbol not found on Delta (' + getSettings().region + ').'; }
    renderPreview();
  };
  f.symbol.onchange = lookup; f.symbol.onblur = lookup;
  f.addEventListener('input', renderPreview);
  f.onsubmit = async e => {
    e.preventDefault();
    const data = readForm(f), err = validate(data);
    if (err) return ($('#formMsg').textContent = err);
    let prod; try { prod = await getProduct(data.symbol); } catch { return ($('#formMsg').textContent = 'Symbol not found on Delta (' + getSettings().region + ').'); }
    const trades = getTrades(); trades.unshift(newTrade(data, prod, false)); setTrades(trades);
    f.reset(); prodNow = null; renderPreview(); $('#formMsg').textContent = '';
    toast('Paper trade added. Waiting for price to touch entry.', 'info'); tick();
  };
  $('#chartSel').onchange = () => { chartKey = ''; tick(); };
  $('#chartRes').onchange = () => { chartKey = ''; tick(); };
  renderPreview();
}

/* ---------- History page ---------- */
const charts = {};
function mk(id, cfg) { if (charts[id]) { charts[id].data = cfg.data; charts[id].update(); } else charts[id] = new Chart($('#' + id), cfg); }
function renderHistory() {
  const closed = getTrades().filter(t => t.status === 'CLOSED').sort((a, b) => a.closedAt - b.closedAt);
  const real = closed.filter(t => t.exits.length).map(t => ({ t, p: pnl(t).total }));
  const wins = real.filter(r => r.p > 0).length, loss = real.filter(r => r.p < 0).length;
  const total = real.reduce((s, r) => s + r.p, 0);
  const grossW = real.filter(r => r.p > 0).reduce((s, r) => s + r.p, 0), grossL = -real.filter(r => r.p < 0).reduce((s, r) => s + r.p, 0);
  countUp($('#hTot'), total, { money: true }); countUp($('#hN'), real.length, { dec: 0 });
  countUp($('#hWin'), real.length ? wins / real.length * 100 : 0, { suffix: '%', dec: 1 });
  countUp($('#hPF'), grossL ? grossW / grossL : grossW ? 99 : 0, { dec: 2 });
  countUp($('#hBest'), Math.max(0, ...real.map(r => r.p)), { money: true });
  countUp($('#hWorst'), Math.min(0, ...real.map(r => r.p)), { money: true });
  $('#history').innerHTML = closed.slice().reverse().map((t, i) => {
    const p = pnl(t), dec = tickDecimals(t.tick);
    return `<tr style="animation-delay:${Math.min(i, 15) * 40}ms"><td><b>${esc(t.symbol)}</b> <span class="side ${t.side}">${t.side.toUpperCase()}</span>${t.isAuto ? ' <span class="auto-badge">&#9889;</span>' : ''}<br><small>${t.qty} lots</small></td>
      <td>${fmt(t.entry, dec)}</td><td>${fmt(t.sl, dec)}</td><td>${t.targets.map((x, j) => `T${j + 1} ${fmt(x, dec)}`).join('<br>')}</td>
      <td>${t.exits.map(e => `${esc(e.label)} ${fmt(e.price, dec)} <small>&times;${e.qty}</small>`).join('<br>') || '-'}</td>
      <td>${badge(t)}</td><td><small>${fmtTime(t.openedAt)}<br>${fmtTime(t.closedAt)}</small></td>
      <td class="${cls(p.total)}"><b>${money(p.total)}</b><br><small>${p.pct >= 0 ? '+' : ''}${fmt(p.pct)}%</small></td></tr>`;
  }).join('') || '<tr><td colspan="8" class="empty">No closed trades yet.</td></tr>';
  if (!window.Chart) return;
  let run = 0;
  mk('eqChart', { type: 'line', data: { labels: real.map((_, i) => '#' + (i + 1)), datasets: [{ label: 'Cumulative P&L', data: real.map(r => +(run += r.p).toFixed(2)),
    borderColor: '#60a5fa', backgroundColor: 'rgba(96,165,250,.15)', fill: true, tension: .3, pointRadius: 3 }] },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } } } });
  mk('barChart', { type: 'bar', data: { labels: real.map(r => r.t.symbol), datasets: [{ label: 'P&L', data: real.map(r => +r.p.toFixed(2)),
    backgroundColor: real.map(r => r.p >= 0 ? 'rgba(34,197,94,.75)' : 'rgba(239,68,68,.75)'), borderRadius: 6 }] },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } } } });
  mk('winChart', { type: 'doughnut', data: { labels: ['Wins', 'Losses', 'Breakeven'], datasets: [{ data: [wins, loss, real.length - wins - loss], backgroundColor: ['#22c55e', '#ef4444', '#64748b'], borderWidth: 0 }] },
    options: { responsive: true, maintainAspectRatio: false, cutout: '68%' } });
}
function download(name, text, type) { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click(); }
function initHistoryTools() {
  $('#expJson').onclick = () => download('paper-trades.json', JSON.stringify(getTrades(), null, 2), 'application/json');
  $('#expCsv').onclick = () => {
    const h = 'symbol,side,lots,contract_value,entry,sl,targets,status,reason,opened,closed,pnl\n';
    const r = getTrades().map(t => [t.symbol, t.side, t.qty, cvOf(t), t.entry, t.sl, '"' + t.targets.join('/') + '"', t.status, '"' + (t.closeReason || '') + '"', fmtTime(t.openedAt).replace(',', ''), fmtTime(t.closedAt).replace(',', ''), pnl(t).total.toFixed(4)].join(','));
    download('paper-trades.csv', h + r.join('\n'), 'text/csv');
  };
  $('#impJson').onchange = async e => { try { const d = JSON.parse(await e.target.files[0].text()); if (!Array.isArray(d)) throw 0; setTrades(d); renderHistory(); toast('Backup restored', 'good'); } catch { toast('Invalid file', 'bad'); } };
  $('#clearAll').onclick = () => { if (confirm('Delete ALL trades (active and history)?')) { setTrades([]); renderHistory(); } };
}

/* ---------- boot ---------- */
async function tick() {
  if (page === 'live') { renderLive(getTrades()); renderLive(await monitor()); }
  else { renderHistory(); await monitor(); renderHistory(); }
}
initRegion();
if (page === 'live') initForm(); else initHistoryTools();
tick();
setInterval(tick, 10000);