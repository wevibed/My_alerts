var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/config.ts
var SYMBOL_CODES = {
  "Volatility 10": "R_10",
  "Volatility 25": "R_25",
  "Volatility 50": "R_50",
  "Volatility 75": "R_75",
  "Volatility 100": "R_100",
  "Volatility 10 (1s)": "1HZ10V",
  "Volatility 25 (1s)": "1HZ25V",
  "Volatility 50 (1s)": "1HZ50V",
  "Volatility 75 (1s)": "1HZ75V",
  "Volatility 100 (1s)": "1HZ100V"
};
var DEFAULT_WS_URL = "wss://api.derivws.com/trading/v1/options/ws/public";
var DEFAULT_WS_FALLBACK_URL = "wss://ws.derivws.com/websockets/v3?app_id=1089";
function num(value, fallback, min, max) {
  if (value === void 0 || value.trim() === "") return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}
__name(num, "num");
function bool(value, fallback) {
  if (value === void 0) return fallback;
  const v = value.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(v)) return true;
  if (["false", "0", "no", "off"].includes(v)) return false;
  return fallback;
}
__name(bool, "bool");
function parseConfig(env) {
  const names = (env.ALERT_SYMBOLS ?? "Volatility 50").split(",").map((s) => s.trim()).filter(Boolean);
  const symbols = [];
  const unknownSymbols = [];
  for (const name of [...new Set(names)]) {
    const code = SYMBOL_CODES[name];
    if (code) symbols.push({ name, code });
    else unknownSymbols.push(name);
  }
  return {
    symbols,
    unknownSymbols,
    engine: {
      swingLen: Math.round(num(env.ALERT_SWING, 3, 2, 10)),
      tpR: num(env.ALERT_TP_R, 4, 0, 10),
      bufferRatio: num(env.ALERT_BUFFER, 0.1, 0, 1),
      requireTrend: bool(env.ALERT_TREND, false),
      breakByClose: bool(env.ALERT_BREAK_BY_CLOSE, true)
    },
    checkEveryMin: Math.round(num(env.ALERT_CHECK_EVERY_MIN, 1, 1, 15)),
    wsUrls: [.../* @__PURE__ */ new Set([env.DERIV_WS_URL?.trim() || DEFAULT_WS_URL, env.DERIV_WS_FALLBACK_URL?.trim() || DEFAULT_WS_FALLBACK_URL])],
    wsOrigin: env.DERIV_ORIGIN?.trim() || void 0
  };
}
__name(parseConfig, "parseConfig");

// src/deriv.ts
function parseCandlesMessage(msg) {
  if (msg?.error) throw new DerivApiError(String(msg.error.message || "Deriv API error"));
  const rows = msg?.candles ?? [];
  return rows.map((c) => ({
    time: Number(c.epoch),
    open: parseFloat(c.open),
    high: parseFloat(c.high),
    low: parseFloat(c.low),
    close: parseFloat(c.close)
  }));
}
__name(parseCandlesMessage, "parseCandlesMessage");
var DerivApiError = class extends Error {
  static {
    __name(this, "DerivApiError");
  }
};
function hostOf(url) {
  try {
    return new URL(url.replace(/^wss:/, "https:").replace(/^ws:/, "http:")).host;
  } catch {
    return url;
  }
}
__name(hostOf, "hostOf");
async function openSocket(url, origin, fetchImpl) {
  const headers = { Upgrade: "websocket" };
  if (origin) headers["Origin"] = origin;
  const res = await fetchImpl(url.replace(/^wss:/, "https:").replace(/^ws:/, "http:"), { headers });
  const ws = res.webSocket;
  if (!ws) throw new Error(`Deriv did not accept the WebSocket (HTTP ${res.status})`);
  ws.accept();
  return ws;
}
__name(openSocket, "openSocket");
function makeConn(ws, timeoutMs) {
  const pending = /* @__PURE__ */ new Map();
  let nextId = 1;
  let dead = false;
  const failAll = /* @__PURE__ */ __name((err) => {
    dead = true;
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
  }, "failAll");
  ws.addEventListener("message", (event) => {
    let msg;
    try {
      msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
    } catch {
      return;
    }
    const id = msg?.req_id ?? (pending.size === 1 ? [...pending.keys()][0] : void 0);
    if (id === void 0) return;
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    if (msg?.error) p.reject(new DerivApiError(String(msg.error.message || "Deriv API error")));
    else p.resolve(msg);
  });
  ws.addEventListener("error", () => failAll(new Error("Deriv WebSocket error")));
  ws.addEventListener("close", () => failAll(new Error("Deriv closed the connection early")));
  return {
    send(payload) {
      if (dead) return Promise.reject(new Error("Deriv connection is closed"));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("Deriv did not answer in time"));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        try {
          ws.send(JSON.stringify({ ...payload, req_id: id }));
        } catch (e) {
          pending.delete(id);
          clearTimeout(timer);
          reject(e);
        }
      });
    },
    close() {
      dead = true;
      try {
        ws.close(1e3, "done");
      } catch {
      }
    },
    alive: /* @__PURE__ */ __name(() => !dead, "alive")
  };
}
__name(makeConn, "makeConn");
function createDerivClient(opts) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 1e4;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let connPromise = null;
  let current = null;
  async function connectAny() {
    const problems = [];
    for (let round = 0; round < 2; round++) {
      for (const url of opts.urls) {
        try {
          return makeConn(await openSocket(url, opts.origin, fetchImpl), timeoutMs);
        } catch (e) {
          problems.push(`${hostOf(url)}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (round === 0) await sleep(1500);
    }
    throw new Error(problems.join(" | "));
  }
  __name(connectAny, "connectAny");
  async function getConn() {
    if (!connPromise) connPromise = connectAny().catch((e) => {
      connPromise = null;
      throw e;
    });
    const c = await connPromise;
    current = c;
    if (!c.alive()) {
      connPromise = null;
      current = null;
      return getConn();
    }
    return c;
  }
  __name(getConn, "getConn");
  function dropConn() {
    const p = connPromise;
    const c = current;
    connPromise = null;
    current = null;
    if (c) c.close();
    else p?.then((x) => x.close()).catch(() => {
    });
  }
  __name(dropConn, "dropConn");
  return {
    async candles(code, granularity, count) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const conn = await getConn();
        try {
          const msg = await conn.send({ ticks_history: code, style: "candles", granularity, count, end: "latest", adjust_start_time: 1 });
          return parseCandlesMessage(msg);
        } catch (e) {
          if (e instanceof DerivApiError || attempt === 1) throw e;
          dropConn();
        }
      }
      throw new Error("unreachable");
    },
    close() {
      dropConn();
    }
  };
}
__name(createDerivClient, "createDerivClient");

// src/telegram.ts
function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
__name(escapeHtml, "escapeHtml");
function createTelegram(token, chatId, fetchImpl = fetch) {
  const base = `https://api.telegram.org/bot${token}`;
  async function call(method, body) {
    if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not set");
    let res;
    try {
      res = await fetchImpl(`${base}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body ?? {})
      });
    } catch {
      throw new Error("Could not reach Telegram");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.ok === false) {
      throw new Error(`Telegram error ${res.status}: ${String(data?.description ?? "unknown").slice(0, 120)}`);
    }
    return data;
  }
  __name(call, "call");
  return {
    async send(text) {
      if (!chatId) throw new Error("TELEGRAM_CHAT_ID is not set");
      await call("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true });
    },
    async getUpdates() {
      const data = await call("getUpdates", { limit: 20 });
      const seen = /* @__PURE__ */ new Map();
      for (const u of data.result ?? []) {
        const chat = u?.message?.chat ?? u?.my_chat_member?.chat;
        if (!chat?.id) continue;
        seen.set(chat.id, { id: chat.id, type: String(chat.type ?? ""), name: String(chat.first_name ?? chat.title ?? chat.username ?? "") });
      }
      return [...seen.values()];
    }
  };
}
__name(createTelegram, "createTelegram");

// src/format.ts
function fmtPrice(v) {
  const a = Math.abs(v);
  const d = a >= 1e3 ? 2 : a >= 100 ? 3 : 4;
  return v.toFixed(d);
}
__name(fmtPrice, "fmtPrice");
function shortName(symbol) {
  const m = symbol.match(/^Volatility (\d+)( \(1s\))?$/);
  return m ? `V${m[1]}${m[2] ? " 1s" : ""}` : symbol;
}
__name(shortName, "shortName");
function fmtUtc(epoch) {
  const d = new Date(epoch * 1e3);
  const p = /* @__PURE__ */ __name((n) => String(n).padStart(2, "0"), "p");
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
}
__name(fmtUtc, "fmtUtc");
var dirText = /* @__PURE__ */ __name((d) => d === "buy" ? "UP" : "DOWN", "dirText");
var side = /* @__PURE__ */ __name((d) => d === "buy" ? "BUY" : "SELL", "side");
var dot = /* @__PURE__ */ __name((d) => d === "buy" ? "\u{1F7E2}" : "\u{1F534}", "dot");
function targetLine(z) {
  const risk = Math.abs(z.entry - z.sl);
  const rr = risk > 0 ? Math.abs(z.tp - z.entry) / risk : 0;
  return z.tpMode === "fixed" ? `Target: ${fmtPrice(z.tp)} (1:${z.tpR})` : `Target: ${fmtPrice(z.tp)} (previous ${z.direction === "buy" ? "high" : "low"} so far, about 1:${rr.toFixed(1)})`;
}
__name(targetLine, "targetLine");
function formatBos(symbol, z, alreadyRetested = false) {
  const lines = [
    `${dot(z.direction)} <b>${escapeHtml(shortName(symbol))} \xB7 BOS ${dirText(z.direction)} confirmed (H1)</b>`,
    `Setup ready. Wait for price to come back to the zone.`,
    `Zone: ${fmtPrice(z.zoneLow)} to ${fmtPrice(z.zoneHigh)}`,
    `Entry (${side(z.direction)}): ${fmtPrice(z.entry)}`,
    `Stop loss: ${fmtPrice(z.sl)}`,
    targetLine(z),
    `Broken level: ${fmtPrice(z.swing)}`,
    `H1 candle opened ${fmtUtc(z.bosTime)}`
  ];
  if (alreadyRetested) lines.push(`\u26A0 Price has already come back to the entry since the break.`);
  lines.push(``, `Setup alert, not advice. Check the chart first.`);
  return lines.join("\n");
}
__name(formatBos, "formatBos");
function formatTouch(symbol, z, touchTime, extreme, throughStop) {
  const lines = [
    `\u26A1 <b>${escapeHtml(shortName(symbol))} \xB7 price is at your ${side(z.direction)} entry</b>`,
    `Entry ${fmtPrice(z.entry)} \xB7 ${z.direction === "buy" ? "low" : "high"} ${fmtPrice(extreme)} at ${fmtUtc(touchTime)}`,
    `Stop loss ${fmtPrice(z.sl)} \xB7 ${targetLine(z).replace("Target: ", "Target ")}`,
    `Zone from the break at ${fmtUtc(z.bosTime)}`
  ];
  if (throughStop) lines.push(`\u26A0 Price has already traded through the stop loss. Do not chase this one.`);
  return lines.join("\n");
}
__name(formatTouch, "formatTouch");
function formatCancelled(symbol, z, reason) {
  const why = reason === "replaced" ? "a newer break of structure replaced it before the retest" : "structure changed before the retest";
  return `\u2716 <b>${escapeHtml(shortName(symbol))} \xB7 ${side(z.direction)} zone cancelled</b>
Because ${why}. Do not act on ${fmtPrice(z.entry)} any more.`;
}
__name(formatCancelled, "formatCancelled");
function formatStartup(lines, symbols) {
  return [`\u2705 <b>Alerts are online</b>`, `Watching: ${escapeHtml(symbols.map(shortName).join(", "))}`, ``, ...lines].join("\n");
}
__name(formatStartup, "formatStartup");
function formatFeedDown(symbol, message) {
  return `\u26A0 <b>${escapeHtml(shortName(symbol))} \xB7 price feed problem</b>
${escapeHtml(message.slice(0, 160))}
Alerts for this symbol are paused until it recovers.`;
}
__name(formatFeedDown, "formatFeedDown");

// src/engine.ts
var DEFAULT_CONFIG = {
  swingLen: 3,
  bufferRatio: 0.1,
  breakByClose: true,
  minRR: 0,
  tpR: 0,
  requireTrend: false,
  minRiskAtr: 0,
  maxRiskAtr: 0,
  detectOnly: false
};
function isSwingHigh(cs, i, n) {
  for (let m = 1; m <= n; m++) {
    if (!(cs[i].high > cs[i - m].high && cs[i].high >= cs[i + m].high)) return false;
  }
  return true;
}
__name(isSwingHigh, "isSwingHigh");
function isSwingLow(cs, i, n) {
  for (let m = 1; m <= n; m++) {
    if (!(cs[i].low < cs[i - m].low && cs[i].low <= cs[i + m].low)) return false;
  }
  return true;
}
__name(isSwingLow, "isSwingLow");
function closeTrade(t, k, j, result) {
  t.exitIndex = j;
  t.exitTime = k.time;
  t.result = result;
  t.r = result === "loss" ? -1 : Math.abs(t.tp - t.entry) / Math.abs(t.entry - t.sl);
}
__name(closeTrade, "closeTrade");
function slHit(t, k) {
  return t.direction === "buy" ? k.low <= t.sl : k.high >= t.sl;
}
__name(slHit, "slHit");
function tpHit(t, k) {
  return t.direction === "buy" ? k.high >= t.tp : k.low <= t.tp;
}
__name(tpHit, "tpHit");
function runBacktest(candles, userCfg = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...userCfg };
  const n = Math.max(1, Math.floor(cfg.swingLen));
  const setups = [];
  const trades = [];
  let pending = null;
  let lastHigh = null;
  let lastLow = null;
  let prevHigh = null;
  let prevLow = null;
  for (let j = 0; j < candles.length; j++) {
    const k = candles[j];
    for (const t of trades) {
      if (t.result !== "open" || t.entryIndex >= j) continue;
      if (slHit(t, k)) closeTrade(t, k, j, "loss");
      else if (tpHit(t, k)) closeTrade(t, k, j, "win");
    }
    if (!cfg.detectOnly && pending && j > pending.bosIndex) {
      const touched = pending.direction === "buy" ? k.low <= pending.entry : k.high >= pending.entry;
      if (touched) {
        const buy = pending.direction === "buy";
        let tp = buy ? -Infinity : Infinity;
        for (let x = pending.zoneIndex; x < j; x++) {
          tp = buy ? Math.max(tp, candles[x].high) : Math.min(tp, candles[x].low);
        }
        const risk = Math.abs(pending.entry - pending.sl);
        if (cfg.tpR > 0) tp = buy ? pending.entry + cfg.tpR * risk : pending.entry - cfg.tpR * risk;
        const reward = buy ? tp - pending.entry : pending.entry - tp;
        if (risk <= 0 || reward <= 0 || reward / risk < cfg.minRR) {
          pending.status = "skipped";
        } else {
          const t = {
            id: trades.length + 1,
            setupId: pending.id,
            direction: pending.direction,
            zoneIndex: pending.zoneIndex,
            entryIndex: j,
            entryTime: k.time,
            exitIndex: null,
            exitTime: null,
            entry: pending.entry,
            sl: pending.sl,
            tp,
            result: "open",
            r: null
          };
          trades.push(t);
          pending.status = "filled";
          if (slHit(t, k)) closeTrade(t, k, j, "loss");
        }
        pending = null;
      }
    }
    let bull = false;
    let bear = false;
    if (lastHigh && !lastHigh.used) {
      bull = cfg.breakByClose ? k.close > lastHigh.price : k.high > lastHigh.price;
    }
    if (lastLow && !lastLow.used) {
      bear = cfg.breakByClose ? k.close < lastLow.price : k.low < lastLow.price;
    }
    if (bull && bear) {
      bull = false;
      bear = false;
    }
    if (bull || bear) {
      const swing = bull ? lastHigh : lastLow;
      swing.used = true;
      if (pending) {
        pending.status = "expired";
        pending.endIndex = j;
        pending = null;
      }
      let zi = -1;
      for (let x = swing.idx; x <= j; x++) {
        if (zi === -1) zi = x;
        else if (bull ? candles[x].low <= candles[zi].low : candles[x].high >= candles[zi].high) zi = x;
      }
      const trendOk = !cfg.requireTrend || (bull ? !!(lastLow && prevLow && lastLow.price > prevLow.price) : !!(lastHigh && prevHigh && lastHigh.price < prevHigh.price));
      if (trendOk && zi > swing.idx && zi < j) {
        const z = candles[zi];
        const buf = (z.high - z.low) * cfg.bufferRatio;
        const entry = bull ? z.high + buf : z.low - buf;
        const sl = bull ? z.low - buf : z.high + buf;
        const sensible = bull ? entry < k.close : entry > k.close;
        let sizeOk = true;
        if ((cfg.minRiskAtr > 0 || cfg.maxRiskAtr > 0) && j >= 14) {
          let atr = 0;
          for (let x = j - 13; x <= j; x++) {
            const pc = candles[x - 1].close;
            atr += Math.max(candles[x].high - candles[x].low, Math.abs(candles[x].high - pc), Math.abs(candles[x].low - pc));
          }
          atr /= 14;
          const ra = Math.abs(entry - sl) / atr;
          if (cfg.maxRiskAtr > 0 && ra > cfg.maxRiskAtr) sizeOk = false;
          if (cfg.minRiskAtr > 0 && ra < cfg.minRiskAtr) sizeOk = false;
        }
        if (sizeOk && sensible && Math.abs(entry - sl) > 0) {
          const s = {
            id: setups.length + 1,
            direction: bull ? "buy" : "sell",
            bosIndex: j,
            brokenSwingIndex: swing.idx,
            zoneIndex: zi,
            zoneHigh: z.high,
            zoneLow: z.low,
            entry,
            sl,
            status: "pending"
          };
          setups.push(s);
          pending = s;
        }
      }
    }
    const i = j - n;
    if (i >= n) {
      if (isSwingHigh(candles, i, n)) {
        prevHigh = lastHigh;
        lastHigh = { idx: i, price: candles[i].high, used: false };
      }
      if (isSwingLow(candles, i, n)) {
        prevLow = lastLow;
        lastLow = { idx: i, price: candles[i].low, used: false };
      }
    }
  }
  return { config: cfg, setups, trades, stats: computeStats(setups, trades) };
}
__name(runBacktest, "runBacktest");
function computeStats(setups, trades) {
  const closed = trades.filter((t) => t.result !== "open").sort((a, b) => a.exitIndex - b.exitIndex);
  const wins = closed.filter((t) => t.result === "win");
  const losses = closed.filter((t) => t.result === "loss");
  const sumWin = wins.reduce((s, t) => s + t.r, 0);
  const sumLoss = losses.reduce((s, t) => s + Math.abs(t.r), 0);
  const totalR = sumWin - sumLoss;
  let equity = 0;
  let peak = 0;
  let maxDD = 0;
  for (const t of closed) {
    equity += t.r;
    if (equity > peak) peak = equity;
    if (peak - equity > maxDD) maxDD = peak - equity;
  }
  return {
    setups: setups.length,
    expired: setups.filter((s) => s.status === "expired").length,
    skipped: setups.filter((s) => s.status === "skipped").length,
    trades: trades.length,
    closed: closed.length,
    open: trades.length - closed.length,
    wins: wins.length,
    losses: losses.length,
    winRate: closed.length ? wins.length / closed.length : 0,
    avgR: closed.length ? totalR / closed.length : 0,
    totalR,
    profitFactor: sumLoss > 0 ? sumWin / sumLoss : sumWin > 0 ? Infinity : 0,
    maxDrawdownR: maxDD
  };
}
__name(computeStats, "computeStats");

// src/logic.ts
var MIN_CANDLES = 8;
var FRESH_CANDLES = 2;
function view(z, tpR) {
  return { ...z, tpR };
}
__name(view, "view");
function buildZone(setup, candles, engine) {
  const buy = setup.direction === "buy";
  const last = candles.length - 1;
  const risk = Math.abs(setup.entry - setup.sl);
  const tpR = engine.tpR ?? 0;
  let tp;
  let tpMode;
  if (tpR > 0) {
    tp = buy ? setup.entry + tpR * risk : setup.entry - tpR * risk;
    tpMode = "fixed";
  } else {
    tp = buy ? -Infinity : Infinity;
    for (let x = setup.zoneIndex; x <= last; x++) tp = buy ? Math.max(tp, candles[x].high) : Math.min(tp, candles[x].low);
    tpMode = "structure";
  }
  const bosTime = candles[setup.bosIndex].time;
  const swingCandle = candles[setup.brokenSwingIndex];
  return {
    key: `${bosTime}-${setup.direction}`,
    direction: setup.direction,
    bosTime,
    zoneHigh: setup.zoneHigh,
    zoneLow: setup.zoneLow,
    entry: setup.entry,
    sl: setup.sl,
    tp,
    tpMode,
    swing: buy ? swingCandle.high : swingCandle.low,
    status: "armed"
  };
}
__name(buildZone, "buildZone");
function retestedSince(candles, fromIndex, z) {
  for (let i = Math.max(fromIndex, 0); i < candles.length; i++) {
    const c = candles[i];
    if (z.direction === "buy" ? c.low <= z.entry : c.high >= z.entry) return true;
  }
  return false;
}
__name(retestedSince, "retestedSince");
function startupLine(symbol, z) {
  if (!z) return `${shortName(symbol)}: no live zone right now`;
  const side2 = z.direction === "buy" ? "BUY" : "SELL";
  const state = z.status === "touched" ? "price has already retested it" : "waiting for a retest";
  return `${shortName(symbol)}: ${side2} zone ${fmtPrice(z.zoneLow)} to ${fmtPrice(z.zoneHigh)}, entry ${fmtPrice(z.entry)}, since ${fmtUtc(z.bosTime)} (${state})`;
}
__name(startupLine, "startupLine");
function evaluateH1(args) {
  const { symbol, candles, engine, prev } = args;
  if (candles.length < MIN_CANDLES) {
    return prev === void 0 ? { alerts: [], state: { zone: null }, startupLine: `${shortName(symbol)}: not enough candle data yet` } : { alerts: [], state: prev };
  }
  const det = runBacktest(candles, { ...engine, detectOnly: true });
  const lastSetup = det.setups[det.setups.length - 1];
  const live = lastSetup && lastSetup.status === "pending" ? lastSetup : null;
  const tpR = engine.tpR ?? 0;
  const lastIndex = candles.length - 1;
  const withRetest = /* @__PURE__ */ __name((z, setup) => retestedSince(candles, setup.bosIndex + 1, z) ? { ...z, status: "touched" } : z, "withRetest");
  if (prev === void 0) {
    const zone = live ? withRetest(buildZone(live, candles, engine), live) : null;
    return { alerts: [], state: { zone }, startupLine: startupLine(symbol, zone) };
  }
  const alerts = [];
  if (live) {
    const fresh = buildZone(live, candles, engine);
    if (prev.zone && prev.zone.key === fresh.key) {
      if (prev.zone.status === "armed" && prev.zone.tpMode === "structure" && prev.zone.tp !== fresh.tp) {
        return { alerts, state: { zone: { ...prev.zone, tp: fresh.tp } } };
      }
      return { alerts, state: prev };
    }
    if (prev.zone && prev.zone.status === "armed") {
      alerts.push({ kind: "cancelled", symbol, text: formatCancelled(symbol, view(prev.zone, tpR), "replaced") });
    }
    const zone = withRetest(fresh, live);
    const isFresh = lastIndex - live.bosIndex <= FRESH_CANDLES;
    if (isFresh) {
      alerts.push({ kind: "bos", symbol, text: formatBos(symbol, view(zone, tpR), zone.status === "touched") });
    }
    return { alerts, state: { zone } };
  }
  if (prev.zone && prev.zone.status === "armed") {
    alerts.push({ kind: "cancelled", symbol, text: formatCancelled(symbol, view(prev.zone, tpR), "invalid") });
  }
  return { alerts, state: { zone: null } };
}
__name(evaluateH1, "evaluateH1");
function checkTouch(args) {
  const { symbol, zone, m1, tpR } = args;
  if (zone.status !== "armed") return { alerts: [], zone };
  const activeFrom = zone.bosTime + 3600;
  const buy = zone.direction === "buy";
  const hit = m1.find((c) => c.time >= activeFrom && (buy ? c.low <= zone.entry : c.high >= zone.entry));
  if (!hit) return { alerts: [], zone };
  const extreme = buy ? hit.low : hit.high;
  const throughStop = buy ? hit.low <= zone.sl : hit.high >= zone.sl;
  return {
    alerts: [{ kind: "touch", symbol, text: formatTouch(symbol, view(zone, tpR), hit.time, extreme, throughStop) }],
    zone: { ...zone, status: "touched" }
  };
}
__name(checkTouch, "checkTouch");

// src/state.ts
var key = /* @__PURE__ */ __name((symbol) => `zone:${symbol}`, "key");
async function loadState(kv, symbol) {
  const raw = await kv.get(key(symbol));
  if (!raw) return void 0;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && "zone" in parsed ? parsed : void 0;
  } catch {
    return void 0;
  }
}
__name(loadState, "loadState");
async function saveState(kv, symbol, state) {
  await kv.put(key(symbol), JSON.stringify(state));
}
__name(saveState, "saveState");

// src/index.ts
async function runCycle(env, deps, cfg) {
  const now = deps.now();
  const minute = Math.floor(now / 60) % 60;
  const currentHour = Math.floor(now / 3600) * 3600;
  const result = { sent: 0, errors: [] };
  const startupLines = [];
  const deferredSaves = [];
  for (const s of cfg.symbols) {
    try {
      let state = await loadState(env.STATE, s.name);
      const before = JSON.stringify(state ?? null);
      const alerts = [];
      if (state === void 0 || state.h1Done !== currentHour) {
        const raw = await deps.deriv.candles(s.code, 3600, 300);
        const closed = raw.filter((c) => c.time + 3600 <= now);
        if (closed.some((c) => c.time === currentHour - 3600)) {
          const r = evaluateH1({ symbol: s.name, candles: closed, engine: cfg.engine, prev: state });
          state = { ...r.state, h1Done: currentHour };
          alerts.push(...r.alerts);
          if (r.startupLine) startupLines.push(r.startupLine);
        }
      }
      if (state?.zone?.status === "armed" && minute % cfg.checkEveryMin === 0) {
        const m1 = await deps.deriv.candles(s.code, 60, 5 + cfg.checkEveryMin);
        const t = checkTouch({ symbol: s.name, zone: state.zone, m1, tpR: cfg.engine.tpR ?? 0 });
        alerts.push(...t.alerts);
        state = { ...state, zone: t.zone };
      }
      for (const a of alerts) {
        await deps.telegram.send(a.text);
        result.sent += 1;
      }
      if (state && JSON.stringify(state) !== before) {
        if (before === "null") deferredSaves.push([s.name, state]);
        else await saveState(env.STATE, s.name, state);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      result.errors.push(`${s.name}: ${message}`);
      if (minute === 0) {
        try {
          await deps.telegram.send(formatFeedDown(s.name, message));
          result.sent += 1;
        } catch {
        }
      }
    }
  }
  if (startupLines.length) {
    try {
      await deps.telegram.send(formatStartup(startupLines, cfg.symbols.map((s) => s.name)));
      result.sent += 1;
      for (const [name, st] of deferredSaves) await saveState(env.STATE, name, st);
    } catch (e) {
      result.errors.push(`startup message: ${e instanceof Error ? e.message : String(e)}`);
    }
  } else {
    for (const [name, st] of deferredSaves) await saveState(env.STATE, name, st);
  }
  return result;
}
__name(runCycle, "runCycle");
function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
__name(timingSafeEqual, "timingSafeEqual");
function isAuthorized(request, env) {
  if (!env.ADMIN_KEY) return false;
  const url = new URL(request.url);
  const given = request.headers.get("x-admin-key") ?? url.searchParams.get("key") ?? "";
  return timingSafeEqual(given, env.ADMIN_KEY);
}
__name(isAuthorized, "isAuthorized");
var json = /* @__PURE__ */ __name((body, status = 200) => new Response(JSON.stringify(body, null, 2), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }), "json");
function feedHint(message) {
  if (message.includes("429")) {
    return "Deriv is rate-limiting this connection (HTTP 429). The worker already tries a backup address and retries, so wait a minute and open this page again. If it keeps happening, tell me.";
  }
  if (message.includes("403")) {
    return "Deriv refused the connection (HTTP 403). Add a variable DERIV_ORIGIN with your site address (for example https://synthedgeapp.co.zw) and deploy again.";
  }
  return "Open this page again in a minute. If it keeps failing, send me the error text.";
}
__name(feedHint, "feedHint");
function buildDeps(env, cfg) {
  return {
    deriv: createDerivClient({ urls: cfg.wsUrls, origin: cfg.wsOrigin }),
    telegram: createTelegram(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID),
    now: /* @__PURE__ */ __name(() => Math.floor(Date.now() / 1e3), "now")
  };
}
__name(buildDeps, "buildDeps");
async function handleFetch(request, env, deps) {
  const url = new URL(request.url);
  if (!["/status", "/test", "/setup", "/feed"].includes(url.pathname)) return new Response("Not found", { status: 404 });
  if (!env.ADMIN_KEY) return json({ ok: false, error: "ADMIN_KEY is not set on this worker" }, 503);
  if (!isAuthorized(request, env)) return json({ ok: false, error: "Unauthorized" }, 401);
  const cfg = parseConfig(env);
  const d = deps ?? buildDeps(env, cfg);
  if (url.pathname === "/status") {
    const states = {};
    for (const s of cfg.symbols) states[s.name] = await loadState(env.STATE, s.name) ?? null;
    return json({
      ok: true,
      watching: cfg.symbols.map((s) => s.name),
      unknownSymbols: cfg.unknownSymbols,
      rules: cfg.engine,
      configured: { telegramToken: !!env.TELEGRAM_BOT_TOKEN, telegramChatId: !!env.TELEGRAM_CHAT_ID },
      states
    });
  }
  if (url.pathname === "/test") {
    try {
      await d.telegram.send("\u2705 Test message from your SynthEdge alerts. If you can read this, Telegram is connected.");
      return json({ ok: true });
    } catch (e) {
      return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 502);
    }
  }
  if (url.pathname === "/feed") {
    const s = cfg.symbols[0];
    if (!s) return json({ ok: false, error: "No valid symbol in ALERT_SYMBOLS" }, 400);
    try {
      const rows = await d.deriv.candles(s.code, 3600, 5);
      const last = rows[rows.length - 1];
      return json({ ok: true, symbol: s.name, candlesReceived: rows.length, latestCandleOpenTime: last ? new Date(last.time * 1e3).toISOString() : null, latestClose: last?.close ?? null });
    } catch (e) {
      return json({ ok: false, symbol: s.name, error: e instanceof Error ? e.message : String(e), hint: feedHint(e instanceof Error ? e.message : String(e)) }, 502);
    }
  }
  try {
    const chats = await d.telegram.getUpdates();
    return json({
      ok: true,
      note: chats.length ? "Your chat id is the 'id' of your own chat. Set it with: npx wrangler secret put TELEGRAM_CHAT_ID" : "Nothing yet. Send any message to your bot in Telegram, then reload this page.",
      chats
    });
  } catch (e) {
    return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 502);
  }
}
__name(handleFetch, "handleFetch");
var index_default = {
  async scheduled(_controller, env, ctx) {
    const cfg = parseConfig(env);
    if (!cfg.symbols.length) return;
    const deps = buildDeps(env, cfg);
    ctx.waitUntil(
      runCycle(env, deps, cfg).then((r) => {
        if (r.errors.length) console.error("alerts cycle errors:", r.errors.join(" | "));
      }).finally(() => deps.deriv.close())
    );
  },
  async fetch(request, env) {
    return handleFetch(request, env);
  }
};
export {
  index_default as default
};
