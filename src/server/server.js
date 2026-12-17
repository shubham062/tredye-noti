'use strict';

const http = require('node:http');
const path = require('node:path');
const express = require('express');
const compression = require('compression');
const { getFontsBundleCss } = require('./fonts-bundle');
const {
  loadPaperState,
  placePaperOrder,
  closePaperPosition,
  resetPaperState,
} = require('../store/paper-db');
const {
  getOrderBlockCssBundle,
  getOrderBlockLightCss,
  getOrderBlockJsBundle,
} = require('../client/orderblock');

const PUBLIC_DIR = path.join(__dirname, 'public');
const CLIENT_SETTINGS_DIR = path.resolve(__dirname, '../client/settings');
const NODE_MODULES_DIR = path.join(process.cwd(), 'node_modules');

function createDashboardServer(appController) {
  const sseClients = new Set();

  function broadcast(event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(msg);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  const app = express();
  app.disable('x-powered-by');
  app.set('etag', 'strong');

  // Gzip / Deflate compression for all HTML, CSS, JS, fonts, and API JSON (skip SSE stream)
  app.use(
    compression({
      threshold: 512,
      filter: (req, res) => {
        if (req.path === '/api/events') return false;
        return compression.filter(req, res);
      },
    })
  );

  app.use(express.json({ limit: '1mb' }));

  // Handle malformed JSON payloads cleanly
  app.use((err, _req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ error: 'Invalid JSON body' });
    }
    return next(err);
  });

  // Helper to wrap async handlers cleanly
  const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  // SSE endpoint (real-time push)
  app.get('/api/events', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(`event: state\ndata: ${JSON.stringify(appController.getPublicState())}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
  });

  // Full dashboard state
  app.get('/api/state', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(appController.getPublicState());
  });

  // 5-Stage Visual Funnel Live Snapshot (/api/ob/live/snapshot)
  app.get(
    ['/api/ob/live/snapshot', '/api/ob/sample/snapshot'],
    asyncHandler(async (req, res) => {
      const sector = String(req.query.sector || 'ALL');
      const side = String(req.query.side || 'ALL');
      const sort = String(req.query.sort || 'MAX_GAINS');
      const snap = await appController.getOrderBlockFunnelSnapshot({ sector, side, sort });
      res.set('Cache-Control', 'private, no-cache');
      res.json(snap);
    })
  );

  // Stock detail (candles + OBs + depth + profile)
  app.get(
    '/api/stock/:symbol',
    asyncHandler(async (req, res) => {
      const symbol = decodeURIComponent(req.params.symbol).toUpperCase();
      const detail = await appController.getStockDetail(symbol);
      if (!detail) {
        return res.status(404).json({ error: `Stock ${symbol} not found in current snapshot` });
      }
      res.set('Cache-Control', 'no-store');
      res.json(detail);
    })
  );

  // Trigger immediate poll or demo replay
  app.post(
    '/api/poll',
    asyncHandler(async (req, res) => {
      const body = req.body || {};
      const result = await appController.runPollCycle({
        forceDemo: Boolean(body.demo),
        manual: true,
      });
      res.json({ ok: true, ...result, state: appController.getPublicState() });
    })
  );

  // Update settings
  app.post('/api/settings', (req, res) => {
    const updated = appController.updateConfig(req.body || {});
    res.json({ ok: true, config: updated });
  });

  // Upstox OAuth2 & Real-time Feed Endpoints
  app.get('/api/upstox/status', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, status: appController.getUpstoxStatus() });
  });

  app.post('/api/upstox/config', (req, res) => {
    const body = req.body || {};
    const out = appController.updateUpstoxConfig(body);
    res.json(out);
  });

  app.post(
    '/api/upstox/token',
    asyncHandler(async (req, res) => {
      try {
        const token = req.body?.token ?? req.body?.accessToken ?? '';
        const out = await appController.saveUpstoxAccessToken(token);
        res.json(out);
      } catch (err) {
        const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 400;
        res.status(status).json({ ok: false, error: err?.message || 'Failed to save Upstox token' });
      }
    })
  );

  app.get('/api/upstox/login', (_req, res) => {
    try {
      const url = appController.upstox.getAuthUrl();
      res.redirect(302, url);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get(
    '/api/upstox/callback',
    asyncHandler(async (req, res) => {
      const { code, error, error_description: errorDesc } = req.query;
      if (error) {
        return res
          .status(400)
          .send(
            `<!doctype html><body style="background:#04060A;color:#EEF3FA;font-family:sans-serif;padding:40px">` +
              `<h2 style="color:#FF3B5C">Upstox Authorization Failed</h2>` +
              `<p>${String(errorDesc || error)}</p>` +
              `<a href="/" style="color:#19E58C">Return to Terminal</a></body>`
          );
      }
      if (!code) {
        return res.status(400).send('Missing Upstox authorization code.');
      }
      const { profile } = await appController.completeUpstoxOAuth(String(code));
      res.send(
        `<!doctype html><body style="background:#04060A;color:#EEF3FA;font-family:-apple-system,sans-serif;padding:40px">` +
          `<h2 style="color:#19E58C">Upstox Real-Time Feed Connected</h2>` +
          `<p>Signed in as <strong>${profile.user_name || profile.user_id || 'Upstox User'}</strong>.</p>` +
          `<p>Live quotes &amp; WebSocket V3 feed are now active on your local terminal.</p>` +
          `<div style="margin-top:20px;display:flex;gap:12px">` +
            `<a href="/app/orderblock" style="padding:10px 16px;background:#19E58C;color:#04060A;font-weight:700;border-radius:8px;text-decoration:none">Open Order Block Terminal</a>` +
          `</div>` +
          `<script>setTimeout(function(){ window.location.href = '/app/orderblock'; }, 1600);</script>` +
        `</body>`
      );
    })
  );

  app.post('/api/upstox/disconnect', (_req, res) => {
    const status = appController.disconnectUpstox();
    res.json({ ok: true, status });
  });

  // Local npm-installed vendor assets (immutable aggressive caching)
  const vendorCacheOpts = { maxAge: '365d', immutable: true, dotfiles: 'allow' };
  app.get('/vendor/fonts.css', (_req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(getFontsBundleCss());
  });
  app.use('/vendor/fonts', express.static(path.join(NODE_MODULES_DIR, '@fontsource'), vendorCacheOpts));
  app.get('/vendor/gsap.min.js', (_req, res) => {
    res.sendFile(path.join(NODE_MODULES_DIR, 'gsap/dist/gsap.min.js'), vendorCacheOpts);
  });

  // Modular OrderBlock & Settings client bundles (ETag revalidated)
  app.get('/static/ob/orderblock.css', (_req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.sendFile("orderblock.css", { root: path.join(PUBLIC_DIR, "static/ob") });
  });
  app.get('/static/ob/orderblock-light.css', (_req, res) => {
    res.set('Content-Type', 'text/css; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.sendFile("orderblock-light.css", { root: path.join(PUBLIC_DIR, "static/ob") });
  });
  app.get('/static/ob/orderblock.js', (_req, res) => {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    res.sendFile("orderblock.js", { root: path.join(PUBLIC_DIR, "static/ob") });
  });
  app.get('/static/settings/settings.css', (_req, res) => {
    res.sendFile('settings.css', { root: CLIENT_SETTINGS_DIR });
  });
  app.get(['/settings.js', '/static/settings/settings-controller.js'], (_req, res) => {
    res.sendFile('settings-controller.js', { root: CLIENT_SETTINGS_DIR });
  });
  app.get('/market-hours.js', (_req, res) => {
    res.sendFile('hours.js', { root: path.resolve(__dirname, '../market') });
  });

  // Order Block Terminal & dedicated Settings page
  app.get(['/', '/app', '/app/orderblock'], (_req, res) => {
    res.sendFile('orderblock.html', { root: PUBLIC_DIR });
  });

  // Live NSE indices (NIFTY 50 & BANK NIFTY) + Daily Bias with 15s cache
  let indicesCache = { data: null, ts: 0 };
  let indicesInFlight = null;
  app.get("/api/indices", asyncHandler(async (_req, res) => {
    const now = Date.now();
    if (indicesCache.data && now - indicesCache.ts < 1000) {
      res.set("Cache-Control", "no-store");
      return res.json(indicesCache.data);
    }
    if (indicesInFlight) {
      const cached = await indicesInFlight;
      res.set("Cache-Control", "no-store");
      return res.json(cached);
    }
    indicesInFlight = (async () => {
    const syms = [
      { key: "^NSEI", label: "NIFTY 50" },
      { key: "^NSEBANK", label: "BANKNIFTY" },
    ];
    const results = await Promise.all(syms.map(async s => {
      try {
        const url = "https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(s.key) + "?interval=5m&range=1d";
        const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(5000) });
        if (!r.ok) return null;
        const j = await r.json();
        const res0 = j && j.chart && j.chart.result && j.chart.result[0];
        const m = res0 && res0.meta;
        if (!m || typeof m.regularMarketPrice !== "number") return null;
        const q = (res0.indicators && res0.indicators.quote && res0.indicators.quote[0]) || {};
        const opens = (q.open || []).filter(x => typeof x === "number");
        const closes = (q.close || []).filter(x => typeof x === "number");
        const price = m.regularMarketPrice;
        const prev = m.chartPreviousClose || price;
        const open = opens.length ? opens[0] : (m.regularMarketOpen || price);
        const high = m.regularMarketDayHigh || Math.max(price, open);
        const low = m.regularMarketDayLow || Math.min(price, open);
        const change = price - prev;
        const changePct = prev ? (change / prev) * 100 : 0;
        const vsOpen = price - open;
        const rangePos = high > low ? Math.round(((price - low) / (high - low)) * 100) : 50;
        // 5m EMA-20
        let ema = closes.length ? closes[0] : price;
        const k = 2 / (20 + 1);
        for (let i = 1; i < closes.length; i++) ema = closes[i] * k + ema * (1 - k);
        let bullSignals = 0;
        if (price > prev) bullSignals++;
        if (price > open) bullSignals++;
        if (rangePos >= 55) bullSignals++;
        if (price > ema) bullSignals++;
        const bias = bullSignals >= 3 ? "BULLISH" : (bullSignals <= 1 ? "BEARISH" : "MIXED");
        return {
          symbol: s.label, price, prevClose: prev, open, high, low,
          change, changePct, vsOpen, rangePos, ema: Math.round(ema * 100) / 100,
          bullSignals, bias
        };
      } catch {
        return null;
      }
    }));
    const payload = { indices: results.filter(Boolean), updatedAt: Date.now() };
    if (payload.indices.length) indicesCache = { data: payload, ts: Date.now() };
    return payload;
    })();
    try {
      const payload = await indicesInFlight;
      res.set("Cache-Control", "no-store");
      res.json(payload);
    } finally {
      indicesInFlight = null;
    }
  }));


  // Live intraday candlestick chart data + setup & levels
  const chartSetupLock = new Map();
  let futKeyCache = { ts: 0, NIFTY: null, BANKNIFTY: null };
  async function getIndexFutKey(rawSym) {
    const k = rawSym.includes("BANK") ? "BANKNIFTY" : "NIFTY";
    if (futKeyCache[k] && Date.now() - futKeyCache.ts < 12 * 3600 * 1000) return futKeyCache[k];
    try {
      const zlib = require("zlib");
      const r = await fetch("https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz", { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return futKeyCache[k];
      const buf = Buffer.from(await r.arrayBuffer());
      const text = buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf).toString("utf8") : buf.toString("utf8");
      const records = JSON.parse(text);
      const now = Date.now() - 86400000;
      const pick = name => records
        .filter(x => x.segment === "NSE_FO" && x.instrument_type === "FUT" && x.name === name && x.expiry >= now)
        .sort((a, b) => a.expiry - b.expiry)[0]?.instrument_key || null;
      futKeyCache = { ts: Date.now(), NIFTY: pick("NIFTY"), BANKNIFTY: pick("BANKNIFTY") };
    } catch {}
    return futKeyCache[k];
  }
  app.get("/api/chart", asyncHandler(async (req, res) => {
    const rawSym = String(req.query.symbol || "NIFTY 50").trim().toUpperCase();
    const interval = ["1m", "5m", "15m"].includes(req.query.interval) ? req.query.interval : "5m";
    const range = "5d";
    const ySym = rawSym === "NIFTY 50" || rawSym === "NIFTY" ? "^NSEI"
      : rawSym === "BANKNIFTY" || rawSym === "BANK NIFTY" ? "^NSEBANK"
      : rawSym.endsWith(".NS") || rawSym.startsWith("^") ? rawSym : rawSym + ".NS";
    const url = "https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(ySym) + "?interval=" + interval + "&range=" + range;
    const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(6000) });
    if (!r.ok) return res.status(502).json({ error: "Chart upstream error" });
    const j = await r.json();
    const res0 = j?.chart?.result?.[0];
    const m = res0?.meta;
    if (!m) return res.status(404).json({ error: "Symbol not found" });
    const ts = res0.timestamp || [];
    const q = res0.indicators?.quote?.[0] || {};
    const o = q.open || [], h = q.high || [], l = q.low || [], c = q.close || [], v = q.volume || [];
    const candles = [];
    let pv = 0, tv = 0;
    for (let i = 0; i < ts.length; i++) {
      if (typeof o[i] === "number" && typeof h[i] === "number" && typeof l[i] === "number" && typeof c[i] === "number") {
        const vol = v[i] || 0;
        candles.push({ t: ts[i], o: o[i], h: h[i], l: l[i], c: c[i], v: vol });
        if (vol > 0) {
          pv += ((h[i] + l[i] + c[i]) / 3) * vol;
          tv += vol;
        }
      }
    }
    let volSource = tv > 0 ? "EXCH" : null;
    const isIdx = rawSym === "NIFTY 50" || rawSym === "NIFTY" || rawSym === "BANKNIFTY" || rawSym === "BANK NIFTY";
    if (tv === 0 && isIdx) {
      const tok = appController?.upstox?.accessToken || process.env.UPSTOX_ACCESS_TOKEN;
      const futKey = tok ? await getIndexFutKey(rawSym) : null;
      if (futKey) {
        const ivNum = interval.replace("m", "");
        const hdr = { Authorization: "Bearer " + tok, Accept: "application/json" };
        let fRaw = [];
        const iu = "https://api.upstox.com/v3/historical-candle/intraday/" + encodeURIComponent(futKey) + "/minutes/" + ivNum;
        const ir = await fetch(iu, { headers: hdr, signal: AbortSignal.timeout(5000) }).catch(() => null);
        if (ir && ir.ok) { const ij = await ir.json().catch(() => null); fRaw = Array.isArray(ij?.data?.candles) ? ij.data.candles : []; }
        if (!fRaw.length) {
          const nowIst = new Date(Date.now() + 5.5 * 3600 * 1000);
          const to = nowIst.toISOString().slice(0, 10);
          const from = new Date(nowIst.getTime() - 5 * 86400000).toISOString().slice(0, 10);
          const hu = "https://api.upstox.com/v3/historical-candle/" + encodeURIComponent(futKey) + "/minutes/" + ivNum + "/" + to + "/" + from;
          const hr = await fetch(hu, { headers: hdr, signal: AbortSignal.timeout(5000) }).catch(() => null);
          if (hr && hr.ok) { const hj = await hr.json().catch(() => null); fRaw = Array.isArray(hj?.data?.candles) ? hj.data.candles : []; }
        }
        if (fRaw.length) {
          const vMap = new Map();
          for (const b of fRaw) vMap.set(Math.floor(new Date(b[0]).getTime() / 1000), Number(b[5] || 0));
          for (const c of candles) {
            const fv = vMap.get(c.t) || 0;
            if (fv > 0) { c.v = fv; tv += fv; pv += ((c.h + c.l + c.c) / 3) * fv; }
          }
          if (tv > 0) volSource = "FUT";
        }
      }
    }
    let keyLevels = null;
    if (candles.length) {
      const byDay = new Map();
      for (const b of candles) {
        const dStr = new Date(b.t * 1000 + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
        if (!byDay.has(dStr)) byDay.set(dStr, []);
        byDay.get(dStr).push(b);
      }
      const days = [...byDay.keys()].sort();
      const todayBars = byDay.get(days[days.length - 1]) || [];
      const prevBars = days.length >= 2 ? (byDay.get(days[days.length - 2]) || []) : [];
      let pdh = null, pdl = null, pdc = null, pivot = null, r1 = null, s1 = null;
      if (prevBars.length) {
        pdh = Number(Math.max(...prevBars.map(x => x.h)).toFixed(2));
        pdl = Number(Math.min(...prevBars.map(x => x.l)).toFixed(2));
        pdc = Number(prevBars[prevBars.length - 1].c.toFixed(2));
        pivot = Number(((pdh + pdl + pdc) / 3).toFixed(2));
        r1 = Number((2 * pivot - pdl).toFixed(2));
        s1 = Number((2 * pivot - pdh).toFixed(2));
      }
      let orbH = null, orbL = null;
      if (todayBars.length) {
        const tEnd = todayBars[0].t + 15 * 60;
        const orbBars = todayBars.filter(x => x.t < tEnd);
        if (orbBars.length) {
          orbH = Number(Math.max(...orbBars.map(x => x.h)).toFixed(2));
          orbL = Number(Math.min(...orbBars.map(x => x.l)).toFixed(2));
        }
      }
      keyLevels = { pdh, pdl, pdc, orbH, orbL, pivot, r1, s1 };
    }
    const sliced = candles.slice(-90);
    const price = m.regularMarketPrice;
    const prevClose = m.chartPreviousClose || price;
    const high = m.regularMarketDayHigh || price;
    const low = m.regularMarketDayLow || price;
    const vwap = tv > 0 ? Number((pv / tv).toFixed(2)) : null;

    let ema20 = sliced.length ? sliced[0].c : price;
    const k = 2 / 21;
    for (let i = 1; i < sliced.length; i++) ema20 = sliced[i].c * k + ema20 * (1 - k);
    ema20 = Number(ema20.toFixed(2));

    // Merge live stock flow/OB setup if this is an F&O stock
    const st = appController?.state?.stocksBySymbol?.get(rawSym);
    const ob = appController?.state?.obBySymbol?.get(rawSym);
    const ranked = (appController?.state?.allRanked || []).find(x => x.symbol === rawSym);

    const openPx = sliced.length ? sliced[0].o : price;
    const rangePos = high > low ? Math.round(((price - low) / (high - low)) * 100) : 50;
    let bullPts = 0;
    if (price > prevClose) bullPts++;
    if (price > openPx) bullPts++;
    if (price > ema20) bullPts++;
    if (vwap && price > vwap) bullPts++;
    else if (!vwap && rangePos >= 55) bullPts++;

    let bias = bullPts >= 3 ? "BULLISH" : bullPts <= 1 ? "BEARISH" : "MIXED";
    if (ranked?.side === "BULL" || ranked?.side === "BEAR") {
      bias = ranked.side === "BULL" ? "BULLISH" : "BEARISH";
    }
    const obZone = ob?.actionableOB || ob?.nearestBull || ob?.nearestBear || null;
    // 14-bar ATR on CLOSED bars + locked Entry/SL/Target (no tick-by-tick jitter)
    const closedBars = sliced.length > 2 ? sliced.slice(0, -1) : sliced;
    let atrSum = 0, atrCnt = 0;
    for (let i = Math.max(1, closedBars.length - 14); i < closedBars.length; i++) {
      const b = closedBars[i], pb = closedBars[i - 1];
      const tr = Math.max(b.h - b.l, Math.abs(b.h - pb.c), Math.abs(b.l - pb.c));
      atrSum += tr; atrCnt++;
    }
    const atr = atrCnt > 0 ? atrSum / atrCnt : Math.max(1, (high - low) * 0.15);
    let closedEma = closedBars.length ? closedBars[0].c : ema20;
    for (let i = 1; i < closedBars.length; i++) closedEma = closedBars[i].c * k + closedEma * (1 - k);
    closedEma = Number(closedEma.toFixed(2));

    const support = Number(low.toFixed(2));
    const resistance = Number(high.toFixed(2));
    const todayKey = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    const lockKey = rawSym + "|" + interval + "|" + todayKey;
    const prevLock = chartSetupLock.get(lockKey);
    const wantAction = bias === "BULLISH" ? "BUY" : bias === "BEARISH" ? "SELL" : "WAIT";

    let action = wantAction, entry = Number(price.toFixed(2)), sl = support, target = resistance;
    if (prevLock && prevLock.action === wantAction && wantAction !== "WAIT") {
      action = prevLock.action;
      entry = prevLock.entry;
      sl = prevLock.sl;
      target = prevLock.target;
    } else if (wantAction === "BUY") {
      entry = obZone?.type === "BULLISH" ? Number(obZone.top.toFixed(2)) : Number(Math.min(closedBars[closedBars.length - 1]?.c || price, closedEma).toFixed(2));
      sl = Number(Math.max(support - atr * 0.25, entry - atr * 1.2).toFixed(2));
      target = Number((entry + (entry - sl) * 1.8).toFixed(2));
      chartSetupLock.set(lockKey, { action, entry, sl, target });
    } else if (wantAction === "SELL") {
      entry = obZone?.type === "BEARISH" ? Number(obZone.bottom.toFixed(2)) : Number(Math.max(closedBars[closedBars.length - 1]?.c || price, closedEma).toFixed(2));
      sl = Number(Math.min(resistance + atr * 0.25, entry + atr * 1.2).toFixed(2));
      target = Number((entry - (sl - entry) * 1.8).toFixed(2));
      chartSetupLock.set(lockKey, { action, entry, sl, target });
    }

    const setup = {
      bias,
      action,
      entry,
      sl,
      target,
      support,
      resistance,
      bullPts,
      rangePos,
      ema20,
      vwap: st?.vwap || vwap,
      poc: st?.poc || null,
      buyPct: st?.buy_pct ?? null,
      flowAgree: ranked?.flowAgree ?? null,
      flowTotal: ranked?.flowTotal ?? 5,
      buildup: st?.buildup || null,
      obStatus: ob?.status || null,
      obZone: obZone ? { bottom: obZone.bottom, top: obZone.top, type: obZone.type } : null,
    };

    res.set("Cache-Control", "no-store");
    // Build 22-level Price Footprint (Buy Vol, Sell Vol, Delta, POC)
    const fpBins = [];
    const BINS = 22;
    const fLo = sliced.reduce((a, b) => Math.min(a, b.l), Infinity);
    const fHi = sliced.reduce((a, b) => Math.max(a, b.h), -Infinity);
    if (fHi > fLo && sliced.length) {
      const step = (fHi - fLo) / BINS;
      for (let i = 0; i < BINS; i++) {
        fpBins.push({ price: Number((fLo + (i + 0.5) * step).toFixed(2)), buy: 0, sell: 0, total: 0, delta: 0 });
      }
      for (const b of sliced) {
        const effVol = b.v > 0 ? b.v : Math.max(10, Math.round(Math.abs(b.h - b.l) * 100));
        const span = b.h > b.l ? b.h - b.l : 0;
        const frac = span > 0 ? Math.max(0.05, Math.min(0.95, (b.c - b.l) / span)) : (b.c >= b.o ? 0.65 : 0.35);
        const idx = Math.min(BINS - 1, Math.max(0, Math.floor(((b.c - fLo) / (fHi - fLo)) * BINS)));
        const bv = Math.round(effVol * frac);
        const sv = Math.round(effVol * (1 - frac));
        fpBins[idx].buy += bv;
        fpBins[idx].sell += sv;
        fpBins[idx].total += bv + sv;
        fpBins[idx].delta += (bv - sv);
      }
    }
    let pocPrice = null, maxFp = -1;
    for (const fb of fpBins) { if (fb.total > maxFp) { maxFp = fb.total; pocPrice = fb.price; } }

    res.json({
      symbol: rawSym,
      interval,
      price,
      prevClose,
      high,
      low,
      setup,
      footprint: { poc: pocPrice, maxVol: Math.max(1, maxFp), bins: fpBins },
      volSource,
      keyLevels,
      candles: sliced,
    });
  }));


  // Live Upstox Option Chain & PCR Flow (NIFTY 50 & BANKNIFTY)
  const optExpCache = new Map();
  const optChainCache = new Map();
  const optChainHist = new Map();
  app.get("/api/option-chain", asyncHandler(async (req, res) => {
    const up = appController?.upstox;
    const token = up?.accessToken || process.env.UPSTOX_ACCESS_TOKEN;
    if (!token) return res.status(401).json({ error: "Upstox token not configured" });
    const rawSym = String(req.query.symbol || "NIFTY 50").trim().toUpperCase();
    const instKey = rawSym.includes("BANK") ? "NSE_INDEX|Nifty Bank" : "NSE_INDEX|Nifty 50";
    const hdr = { Authorization: "Bearer " + token, Accept: "application/json" };

    // 1. Expiries (cached 10m)
    let expEntry = optExpCache.get(instKey);
    if (!expEntry || Date.now() - expEntry.ts > 600000) {
      const rExp = await fetch("https://api.upstox.com/v2/option/contract?instrument_key=" + encodeURIComponent(instKey), { headers: hdr, signal: AbortSignal.timeout(6000) });
      if (!rExp.ok) return res.status(rExp.status).json({ error: "Upstox contract error" });
      const jExp = await rExp.json();
      const expiries = [...new Set((jExp.data || []).map(x => x.expiry))].sort();
      expEntry = { expiries, ts: Date.now() };
      optExpCache.set(instKey, expEntry);
    }
    const expiry = req.query.expiry && expEntry.expiries.includes(req.query.expiry)
      ? req.query.expiry
      : expEntry.expiries[0];
    if (!expiry) return res.status(404).json({ error: "No expiry found" });

    const cKey = instKey + "|" + expiry;
    const cached = optChainCache.get(cKey);
    if (cached && Date.now() - cached.ts < 3000) {
      res.set("Cache-Control", "no-store");
      return res.json(cached.data);
    }

    const rCh = await fetch("https://api.upstox.com/v2/option/chain?instrument_key=" + encodeURIComponent(instKey) + "&expiry_date=" + encodeURIComponent(expiry), { headers: hdr, signal: AbortSignal.timeout(6000) });
    if (!rCh.ok) return res.status(rCh.status).json({ error: "Upstox option chain error" });
    const jCh = await rCh.json();
    const rows = Array.isArray(jCh.data) ? jCh.data : [];
    if (!rows.length) return res.status(404).json({ error: "Empty option chain" });

    const spot = Number(rows[0].underlying_spot_price || 0);
    let totalCeOi = 0, totalPeOi = 0, totalCeChg = 0, totalPeChg = 0;
    let cePlus = 0, ceMinus = 0, pePlus = 0, peMinus = 0;
    let ceAdd = { strike: null, chg: 0 }, ceCut = { strike: null, chg: 0 };
    let peAdd = { strike: null, chg: 0 }, peCut = { strike: null, chg: 0 };
    let maxCeOi = -1, maxCeStrike = 0, maxPeOi = -1, maxPeStrike = 0;
    let atmIdx = 0, minDiff = Infinity;

    const parsed = rows.map((row, idx) => {
      const strike = Number(row.strike_price || 0);
      const diff = Math.abs(strike - spot);
      if (diff < minDiff) { minDiff = diff; atmIdx = idx; }
      const ceM = row.call_options?.market_data || {};
      const peM = row.put_options?.market_data || {};
      const ceG = row.call_options?.option_greeks || {};
      const peG = row.put_options?.option_greeks || {};
      const ceOi = Number(ceM.oi || 0), cePrev = Number(ceM.prev_oi || ceOi);
      const peOi = Number(peM.oi || 0), pePrev = Number(peM.prev_oi || peOi);
      const ceChg = ceOi - cePrev, peChg = peOi - pePrev;
      totalCeOi += ceOi; totalPeOi += peOi;
      totalCeChg += ceChg; totalPeChg += peChg;
      if (ceChg > 0) { cePlus += ceChg; if (ceChg > ceAdd.chg) ceAdd = { strike, chg: ceChg }; }
      else if (ceChg < 0) { ceMinus += ceChg; if (ceChg < ceCut.chg) ceCut = { strike, chg: ceChg }; }
      if (peChg > 0) { pePlus += peChg; if (peChg > peAdd.chg) peAdd = { strike, chg: peChg }; }
      else if (peChg < 0) { peMinus += peChg; if (peChg < peCut.chg) peCut = { strike, chg: peChg }; }
      if (ceOi > maxCeOi) { maxCeOi = ceOi; maxCeStrike = strike; }
      if (peOi > maxPeOi) { maxPeOi = peOi; maxPeStrike = strike; }
      return {
        strike,
        ce: { ltp: Number(ceM.ltp || 0), oi: ceOi, chgOi: ceChg, vol: Number(ceM.volume || 0), iv: Number(ceG.iv || 0) },
        pe: { ltp: Number(peM.ltp || 0), oi: peOi, chgOi: peChg, vol: Number(peM.volume || 0), iv: Number(peG.iv || 0) },
      };
    });

    const pcr = totalCeOi > 0 ? Number((totalPeOi / totalCeOi).toFixed(2)) : 1;
    const optionBias = pcr >= 1.15 ? "BULLISH" : pcr <= 0.85 ? "BEARISH" : (totalPeChg > totalCeChg ? "MILD BULLISH" : totalCeChg > totalPeChg ? "MILD BEARISH" : "NEUTRAL");
    const start = Math.max(0, atmIdx - 7);
    const end = Math.min(parsed.length, atmIdx + 8);
    const strikes = parsed.slice(start, end).map((r, i) => ({ ...r, isAtm: start + i === atmIdx }));
    const atmRow = parsed[atmIdx] || strikes[0];
    let strikeWatch = null;
    if (atmRow) {
      const side = optionBias.includes("BEAR") ? "PE" : optionBias.includes("BULL") ? "CE" : "BOTH";
      const pePx = Number(atmRow.pe.ltp || 0);
      const cePx = Number(atmRow.ce.ltp || 0);
      strikeWatch = {
        side,
        strike: atmRow.strike,
        primary: side === "PE"
          ? { label: atmRow.strike + " PE", ltp: pePx, tgt: Number((pePx * 1.2).toFixed(1)), sl: Number((pePx * 0.85).toFixed(1)) }
          : { label: atmRow.strike + " CE", ltp: cePx, tgt: Number((cePx * 1.2).toFixed(1)), sl: Number((cePx * 0.85).toFixed(1)) },
        alt: side === "PE"
          ? { label: atmRow.strike + " CE", ltp: cePx }
          : { label: atmRow.strike + " PE", ltp: pePx },
      };
    }

    const nowTs = Date.now();
    let hist = optChainHist.get(cKey) || [];
    if (!hist.length || nowTs - hist[hist.length - 1].ts >= 5000) {
      hist.push({ ts: nowTs, ce: totalCeOi, pe: totalPeOi });
      const cutoff = nowTs - 10 * 60 * 1000;
      hist = hist.filter(x => x.ts >= cutoff);
      optChainHist.set(cKey, hist);
    }
    const targetTs = nowTs - 5 * 60 * 1000;
    let baseSnap = hist[0];
    for (const h of hist) {
      if (h.ts <= targetTs) baseSnap = h;
      else break;
    }
    const writers5m = {
      ce5m: baseSnap ? totalCeOi - baseSnap.ce : 0,
      pe5m: baseSnap ? totalPeOi - baseSnap.pe : 0,
      windowSec: baseSnap ? Math.max(0, Math.round((nowTs - baseSnap.ts) / 1000)) : 0,
    };

    const payload = {
      symbol: rawSym.includes("BANK") ? "BANKNIFTY" : "NIFTY 50",
      spot,
      expiry,
      expiries: expEntry.expiries.slice(0, 5),
      pcr,
      optionBias,
      totalCeOi,
      totalPeOi,
      totalCeChg,
      totalPeChg,
      cePlus,
      ceMinus,
      pePlus,
      peMinus,
      writersTop: { ceAdd, ceCut, peAdd, peCut },
      writers5m,
      maxCeStrike,
      maxPeStrike,
      strikeWatch,
      strikes,
      updatedAt: Date.now(),
    };
    optChainCache.set(cKey, { data: payload, ts: Date.now() });
    res.set("Cache-Control", "no-store");
    res.json(payload);
  }));


  // PineScript "Option Display" setup with Auto-Selected ATM CE & PE
  const optSetupCache = new Map();
  const prevDayCache = new Map();
  app.get("/api/option-setup", asyncHandler(async (req, res) => {
    const up = appController?.upstox;
    const token = up?.accessToken || process.env.UPSTOX_ACCESS_TOKEN;
    if (!token) return res.status(401).json({ error: "Upstox token not configured" });
    const rawSym = String(req.query.symbol || "NIFTY 50").trim().toUpperCase();
    const interval = ["1", "5", "15"].includes(String(req.query.interval || "5")) ? String(req.query.interval || "5") : "5";
    const instKey = rawSym.includes("BANK") ? "NSE_INDEX|Nifty Bank" : "NSE_INDEX|Nifty 50";
    const hdr = { Authorization: "Bearer " + token, Accept: "application/json" };

    const cKey = instKey + "|" + interval + "|" + (req.query.strike || "AUTO");
    const cached = optSetupCache.get(cKey);
    if (cached && Date.now() - cached.ts < 2000) {
      res.set("Cache-Control", "no-store");
      return res.json(cached.data);
    }

    let expEntry = optExpCache.get(instKey);
    if (!expEntry || Date.now() - expEntry.ts > 600000) {
      const rExp = await fetch("https://api.upstox.com/v2/option/contract?instrument_key=" + encodeURIComponent(instKey), { headers: hdr, signal: AbortSignal.timeout(6000) });
      if (!rExp.ok) return res.status(rExp.status).json({ error: "Upstox contract error" });
      const jExp = await rExp.json();
      const expiries = [...new Set((jExp.data || []).map(x => x.expiry))].sort();
      expEntry = { expiries, ts: Date.now() };
      optExpCache.set(instKey, expEntry);
    }
    const expiry = expEntry.expiries[0];
    if (!expiry) return res.status(404).json({ error: "No expiry found" });

    const rCh = await fetch("https://api.upstox.com/v2/option/chain?instrument_key=" + encodeURIComponent(instKey) + "&expiry_date=" + encodeURIComponent(expiry), { headers: hdr, signal: AbortSignal.timeout(6000) });
    if (!rCh.ok) return res.status(rCh.status).json({ error: "Upstox option chain error" });
    const jCh = await rCh.json();
    const rows = Array.isArray(jCh.data) ? jCh.data : [];
    if (!rows.length) return res.status(404).json({ error: "Empty option chain" });

    const spot = Number(rows[0].underlying_spot_price || 0);
    const reqStrike = req.query.strike ? Number(req.query.strike) : null;
    let atmIdx = 0, minDiff = Infinity;
    for (let i = 0; i < rows.length; i++) {
      const st = Number(rows[i].strike_price || 0);
      const d = Math.abs(st - spot);
      if (d < minDiff) { minDiff = d; atmIdx = i; }
    }
    let atmRow = rows[atmIdx];
    if (reqStrike) {
      const found = rows.find(r => Number(r.strike_price) === reqStrike);
      if (found) atmRow = found;
    }
    const strikesList = rows.slice(Math.max(0, atmIdx - 7), Math.min(rows.length, atmIdx + 8)).map(r => Number(r.strike_price));

    const strike = Number(atmRow.strike_price);
    const ceKey = atmRow.call_options?.instrument_key;
    const peKey = atmRow.put_options?.instrument_key;
    const cePrev = Number(atmRow.call_options?.market_data?.prev_close_price || atmRow.call_options?.market_data?.ltp || 0);
    const pePrev = Number(atmRow.put_options?.market_data?.prev_close_price || atmRow.put_options?.market_data?.ltp || 0);
    const ceSpotLtp = Number(atmRow.call_options?.market_data?.ltp || 0);
    const peSpotLtp = Number(atmRow.put_options?.market_data?.ltp || 0);

    const fetchLeg = async key => {
      if (!key) return [];
      const u = "https://api.upstox.com/v3/historical-candle/intraday/" + encodeURIComponent(key) + "/minutes/" + interval;
      const r = await fetch(u, { headers: hdr, signal: AbortSignal.timeout(6000) });
      let raw = [];
      if (r.ok) {
        const j = await r.json();
        raw = Array.isArray(j?.data?.candles) ? j.data.candles : [];
      }
      if (!raw.length) {
        const nowIst = new Date(Date.now() + 5.5 * 3600 * 1000);
        const to = nowIst.toISOString().slice(0, 10);
        const from = new Date(nowIst.getTime() - 5 * 86400000).toISOString().slice(0, 10);
        const hu = "https://api.upstox.com/v3/historical-candle/" + encodeURIComponent(key) + "/minutes/" + interval + "/" + to + "/" + from;
        const hr = await fetch(hu, { headers: hdr, signal: AbortSignal.timeout(6000) }).catch(() => null);
        if (hr && hr.ok) {
          const hj = await hr.json().catch(() => null);
          const all = Array.isArray(hj?.data?.candles) ? hj.data.candles : [];
          if (all.length) {
            const lastDay = String(all[0][0]).slice(0, 10);
            raw = all.filter(b => String(b[0]).startsWith(lastDay));
          }
        }
      }
      return raw.slice().reverse().map(b => ({
        t: Math.floor(new Date(b[0]).getTime() / 1000),
        o: Number(b[1]), h: Number(b[2]), l: Number(b[3]), c: Number(b[4]), v: Number(b[5] || 0)
      }));
    };

    const fetchPrevDay = async key => {
      if (!key) return null;
      const hit = prevDayCache.get(key);
      if (hit && Date.now() - hit.ts < 600000) return hit.val;
      const nowIst = new Date(Date.now() + 5.5 * 3600 * 1000);
      const todayStr = nowIst.toISOString().slice(0, 10);
      const yest = new Date(nowIst.getTime() - 86400000).toISOString().slice(0, 10);
      const from = new Date(nowIst.getTime() - 12 * 86400000).toISOString().slice(0, 10);
      const u = "https://api.upstox.com/v3/historical-candle/" + encodeURIComponent(key) + "/days/1/" + yest + "/" + from;
      const r = await fetch(u, { headers: hdr, signal: AbortSignal.timeout(5000) }).catch(() => null);
      if (!r || !r.ok) return null;
      const j = await r.json().catch(() => null);
      const bars = (j?.data?.candles || []).filter(b => !String(b[0]).startsWith(todayStr));
      const b = bars[0];
      if (!b) return null;
      const val = { h: Number(b[2]), l: Number(b[3]), mid: Number(((Number(b[2]) + Number(b[3])) / 2).toFixed(2)) };
      prevDayCache.set(key, { val, ts: Date.now() });
      return val;
    };
    const [ceBars, peBars, cePrevDay, pePrevDay] = await Promise.all([fetchLeg(ceKey), fetchLeg(peKey), fetchPrevDay(ceKey), fetchPrevDay(peKey)]);
    const calcVwap = bars => {
      let tpv = 0, vol = 0;
      const out = [];
      for (const b of bars) {
        const tp = (b.h + b.l + b.c) / 3;
        tpv += tp * b.v; vol += b.v;
        out.push(vol > 0 ? Number((tpv / vol).toFixed(2)) : b.c);
      }
      return out;
    };
    const ceVwapArr = calcVwap(ceBars);
    const peVwapArr = calcVwap(peBars);
    const ceOpen = ceBars[0] || { o: ceSpotLtp, h: ceSpotLtp, l: ceSpotLtp, c: ceSpotLtp };
    const peOpen = peBars[0] || { o: peSpotLtp, h: peSpotLtp, l: peSpotLtp, c: peSpotLtp };
    const ceOpenMid = Number(((ceOpen.h + ceOpen.l) / 2).toFixed(2));
    const peOpenMid = Number(((peOpen.h + peOpen.l) / 2).toFixed(2));
    const ceLtp = ceBars.length ? ceBars[ceBars.length - 1].c : ceSpotLtp;
    const peLtp = peBars.length ? peBars[peBars.length - 1].c : peSpotLtp;
    const ceVwap = ceVwapArr.length ? ceVwapArr[ceVwapArr.length - 1] : ceLtp;
    const peVwap = peVwapArr.length ? peVwapArr[peVwapArr.length - 1] : peLtp;

    // Exact PineScript Option Display formulas
    const fibLow = Math.min(ceOpen.l, peOpen.l);
    const fibHigh = Math.max(ceOpen.h, peOpen.h);
    const fibRange = Math.max(0.01, fibHigh - fibLow);
    const poc = Number((fibLow + fibRange * 0.5).toFixed(2));
    const halfRange = Number((fibRange / 2).toFixed(2));
    const ceHR = Number((ceOpen.c > poc ? ceOpen.c - halfRange : ceOpen.c + halfRange).toFixed(2));
    const peHR = Number((peOpen.c > poc ? peOpen.c - halfRange : peOpen.c + halfRange).toFixed(2));
    const tv = halfRange / 2;
    const mkTV = hr => [hr - tv, hr + tv, hr + halfRange, hr + halfRange * 1.5, hr + halfRange * 2].map(x => Number(x.toFixed(2)));
    const bep = Number(((cePrev + pePrev) / 2).toFixed(2));
    const straddle = Number((ceLtp + peLtp).toFixed(2));
    const prevHigh = cePrevDay && pePrevDay ? Number(Math.max(cePrevDay.h, pePrevDay.h).toFixed(2)) : (cePrevDay?.h || pePrevDay?.h || null);
    const prevLow = cePrevDay && pePrevDay ? Number(Math.min(cePrevDay.l, pePrevDay.l).toFixed(2)) : (cePrevDay?.l || pePrevDay?.l || null);
    const prevMid = prevHigh != null && prevLow != null ? Number(((prevHigh + prevLow) / 2).toFixed(2)) : null;

    const round10 = x => Math.round(x / 10) * 10;
    const longCe = ceLtp > 0 && ceLtp > ceVwap && ceLtp > peHR;
    const longPe = peLtp > 0 && peLtp > peVwap && peLtp > ceHR;
    const ceSellArmed = ceOpen.c < ceOpen.o && ceOpen.c < poc;
    const peSellArmed = peOpen.c < peOpen.o && peOpen.c < poc;

    let activeSignal = { action: "WAIT", leg: "NONE", label: "WAIT (NO TRIGGER)", entry: null, t1: null, t2: null, sl: null };
    if (longCe && (!longPe || (ceLtp - ceVwap) >= (peLtp - peVwap))) {
      const e = round10(ceLtp);
      activeSignal = { action: "BUY_CE", leg: strike + " CE", label: "▲ BUY " + strike + " CE @ ₹" + e, entry: e, t1: Number((e + halfRange / 2).toFixed(1)), t2: Number((e + halfRange).toFixed(1)), sl: Number((e - halfRange * 0.75).toFixed(1)) };
    } else if (longPe) {
      const e = round10(peLtp);
      activeSignal = { action: "BUY_PE", leg: strike + " PE", label: "▲ BUY " + strike + " PE @ ₹" + e, entry: e, t1: Number((e + halfRange / 2).toFixed(1)), t2: Number((e + halfRange).toFixed(1)), sl: Number((e - halfRange * 0.75).toFixed(1)) };
    }

    const payload = {
      symbol: rawSym.includes("BANK") ? "BANKNIFTY" : "NIFTY 50",
      spot, strike, strikesList, expiry, interval: interval + "m",
      ce: { label: strike + " CE", ltp: ceLtp, vwap: ceVwap, vwapArr: ceVwapArr, hr: ceHR, openMid: ceOpenMid, prevHigh: cePrevDay?.h ?? null, prevLow: cePrevDay?.l ?? null, candles: ceBars },
      pe: { label: strike + " PE", ltp: peLtp, vwap: peVwap, vwapArr: peVwapArr, hr: peHR, openMid: peOpenMid, prevHigh: pePrevDay?.h ?? null, prevLow: pePrevDay?.l ?? null, candles: peBars },
      levels: { poc, halfRange, bep, straddle, prevHigh, prevLow, prevMid, cePrevDay, pePrevDay },
      signals: { longCe, longPe, active: activeSignal },
      updatedAt: Date.now(),
    };
    optSetupCache.set(cKey, { data: payload, ts: Date.now() });
    res.set("Cache-Control", "no-store");
    res.json(payload);
  }));

  // Alert outcome / edge report (forward returns, MFE/MAE, T1-vs-stop by signal group)
  app.get('/api/edge-report', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(
      appController.getEdgeReport({
        days: req.query.days,
        includeDemo: String(req.query.demo || '') === '1',
      })
    );
  });

  app.get(['/edge', '/app/edge'], (_req, res) => {
    res.sendFile('edge.html', { root: PUBLIC_DIR });
  });

  app.get(['/settings', '/app/settings'], (_req, res) => {
    res.sendFile('settings.html', { root: PUBLIC_DIR });
  });

  app.get(['/paper', '/app/paper'], (_req, res) => {
    res.sendFile('paper.html', { root: PUBLIC_DIR });
  });

  app.get(['/oi', '/app/oi'], (_req, res) => {
    res.sendFile('oi-analysis.html', { root: PUBLIC_DIR });
  });

  app.get('/api/paper/state', (_req, res) => {
    res.json(loadPaperState());
  });

  app.post('/api/paper/order', (req, res) => {
    try {
      const result = placePaperOrder(req.body || {});
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/paper/close', (req, res) => {
    try {
      const { id, exitPrice } = req.body || {};
      const state = closePaperPosition(id, exitPrice);
      res.json({ ok: true, state });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/paper/reset', (req, res) => {
    try {
      const { initialBalance } = req.body || {};
      const state = resetPaperState(initialBalance);
      res.json({ ok: true, state });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // Static assets from src/server/public
  app.use(
    express.static(PUBLIC_DIR, {
      etag: true,
      maxAge: 0,
    })
  );

  // 404 fallback
  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  // Central error handler
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message || 'Internal Server Error' });
  });

  const server = http.createServer(app);
  return { server, broadcast };
}

module.exports = { createDashboardServer };
