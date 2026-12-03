/* ============================================================
   agg.js — 多所聚合数据层
   聚合：币安 / OKX / Bybit / Bitget / MEXC / KuCoin / Gate
   任意一家失败自动跳过，不影响其他数据源
   ============================================================ */
(function () {
  const TTL_TICK = 60000;   // 行情缓存 60s
  const TTL_KLINE = 90000;  // K线缓存 90s

  async function jget(url, ms = 10000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      const r = await fetch(url, { signal: ctrl.signal });
      if (!r.ok) { const e = new Error("HTTP " + r.status); e.status = r.status; throw e; }
      return await r.json();
    } catch (e) {
      if (e.name === "AbortError") { const t = new Error("超时"); t.timeout = true; throw t; }
      throw e;
    } finally { clearTimeout(timer); }
  }

  // 依次尝试多个镜像域名，任一成功即返回（应对域名被墙 / 局部 451）
  async function fromHosts(hosts, path, ms = 9000) {
    let last;
    for (const h of hosts) {
      try { return await jget(h + path, ms); } catch (e) { last = e; }
    }
    throw last || new Error("不可达");
  }

  // 把错误翻译成可读原因，用于状态条
  function describe(e) {
    if (!e) return "不可达";
    if (e.status === 451) return "451 地区封锁";
    if (e.status === 403) return "403 拒绝访问";
    if (e.status === 429) return "429 限频";
    if (e.timeout) return "超时";
    if (e.status) return "HTTP " + e.status;
    return "网络不可达";
  }

  // 各所备用域名（部分地区的封锁只针对主域名，镜像常可用）
  const HOSTS = {
    binance: ["https://fapi.binance.com", "https://fapi1.binance.com", "https://fapi2.binance.com"],
    binanceSpot: ["https://api.binance.com", "https://data-api.binance.vision"],
    okx: ["https://www.okx.com", "https://aws.okx.com"],
    bybit: ["https://api.bybit.com", "https://api.bytick.com"],
  };

  function norm(sym) {
    let s = String(sym).toUpperCase().replace(/[-_]/g, "");
    s = s.replace(/SWAP$/, "").replace(/(USDT|USDC|USD)$/, "");
    if (s === "XBT") s = "BTC";
    return s;
  }
  // 代币化股票 / ETF / 商品 / 指数等非加密资产，排除（Gate 等所常上此类标的）
  const NON_CRYPTO = new Set(["SOXL","SOXS","SQQQ","SPY","QQQ","IWM","DIA","TLT","NAS100","SPCX","SPX","SNXX","SNDK","SKHY","SKHYNIX","KORU","INTW","MUUU","MUU","MVLL","NVDU","NVDL","FLNC","IREN","DRAM","TSLA","NVDA","AAPL","MSFT","AMZN","GOOGL","GOOG","META","COIN","MSTR","HOOD","CRCL","PLTR","AMD","INTC","MU","NFLX","BABA","TSM","OPENAI","AVGO","QCOM","TXN","ORCL","CRM","ADBE","AMAT","IBIT","GBTC","SLV","GLD","XAU","XAG","XPT","XPD","XAUT","PAXG","CL","NG","SI","HG","PL","PA","USO","UNG","URA","COPX","MARA","RIOT","BONKX","MSTU","MSTX","MSTZ","EWY","TQQQX","BMNR","CONL","TSLR","METU","FNGU","BULZ","LABU","YINN","TQQQ","SPXL","TECL"]);
  const isCrypto = b => !NON_CRYPTO.has(b);
  const med = a => { const s = [...a].sort((x, y) => x - y); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

  /* ================= 合约 Ticker 源 ================= */
  const EXS = [
    { name: "币安", tier: 1, async fetch() {
        const [tk, pr] = await Promise.all([
          fromHosts(HOSTS.binance, "/fapi/v1/ticker/24hr"),
          fromHosts(HOSTS.binance, "/fapi/v1/premiumIndex").catch(() => []),
        ]);
        const fm = {}; (pr || []).forEach(p => fm[p.symbol] = +p.lastFundingRate * 100);
        return tk.filter(x => x.symbol.endsWith("USDT") && +x.quoteVolume > 0).map(x => ({
          base: norm(x.symbol), price: +x.lastPrice, vol: +x.quoteVolume,
          chg: +x.priceChangePercent, fund: fm[x.symbol] ?? null }));
      } },
    { name: "OKX", tier: 1, async fetch() {
        const d = (await fromHosts(HOSTS.okx, "/api/v5/market/tickers?instType=SWAP")).data || [];
        return d.filter(x => x.instId.endsWith("USDT-SWAP")).map(x => ({
          base: norm(x.instId), price: +x.last, vol: +x.volCcy24h * +x.last, chg: null, fund: null }));
      } },
    { name: "Bybit", tier: 1, async fetch() {
        const d = (await fromHosts(HOSTS.bybit, "/v5/market/tickers?category=linear")).result?.list || [];
        return d.filter(x => x.symbol.endsWith("USDT")).map(x => ({
          base: norm(x.symbol), price: +x.lastPrice, vol: +x.turnover24h,
          chg: +x.price24hPcnt * 100, fund: x.fundingRate != null ? +x.fundingRate * 100 : null }));
      } },
    { name: "Bitget", tier: 2, async fetch() {
        const d = (await jget("https://api.bitget.com/api/v2/mix/market/tickers?productType=usdt-futures")).data || [];
        return d.filter(x => x.symbol.endsWith("USDT")).map(x => ({
          base: norm(x.symbol), price: +x.lastPr, vol: +(x.quoteVolume || x.usdtVolume || 0),
          chg: x.change24h != null ? +x.change24h * 100 : null,
          fund: x.fundingRate != null ? +x.fundingRate * 100 : null }));
      } },
    { name: "MEXC", tier: 2, async fetch() {
        const d = (await jget("https://contract.mexc.com/api/v1/contract/ticker")).data || [];
        return d.filter(x => String(x.symbol).endsWith("_USDT")).map(x => ({
          base: norm(x.symbol), price: +x.lastPrice, vol: +(x.amount24 || 0),
          chg: x.riseFallRate != null ? +x.riseFallRate * 100 : null,
          fund: x.fundingRate != null ? +x.fundingRate * 100 : null }));
      } },
    { name: "KuCoin", tier: 2, async fetch() {
        const d = (await jget("https://api-futures.kucoin.com/api/v1/contracts/active")).data || [];
        return d.filter(x => x.quoteCurrency === "USDT").map(x => ({
          base: norm(x.baseCurrency || x.symbol), price: +(x.lastTradePrice || x.markPrice),
          vol: +(x.turnoverOf24h || 0), chg: null,
          fund: x.fundingFeeRate != null ? +x.fundingFeeRate * 100 : null }));
      } },
    { name: "Gate", tier: 2, async fetch() {
        const d = await jget("https://api.gateio.ws/api/v4/futures/usdt/tickers");
        return d.filter(x => x.contract.endsWith("_USDT")).map(x => ({
          base: norm(x.contract), price: +x.last, vol: +x.volume_24h_settle,
          chg: +x.change_percentage, fund: x.funding_rate != null ? +x.funding_rate * 100 : null }));
      } },
  ];

  /* ================= Ticker 聚合 ================= */
  let tickCache = { t: 0, data: null, status: [] };

  async function loadTickers(force) {
    if (!force && tickCache.data && Date.now() - tickCache.t < TTL_TICK) return tickCache;
    const groups = {}, status = [];
    await Promise.all(EXS.map(async ex => {
      try {
        const arr = await ex.fetch();
        status.push({ name: ex.name, ok: true, n: arr.length, tier: ex.tier });
        arr.forEach(it => {
          if (!it.base || !isFinite(it.price) || it.price <= 0) return;
          (groups[it.base] = groups[it.base] || []).push({ ...it, ex: ex.name, tier: ex.tier });
        });
      } catch (e) {
        status.push({ name: ex.name, ok: false, n: 0, tier: ex.tier, err: describe(e) });
      }
    }));

    const data = {};
    for (const [base, arr] of Object.entries(groups)) {
      if (!isCrypto(base)) continue;
      const totalVol = arr.reduce((a, x) => a + (x.vol || 0), 0);
      if (totalVol <= 0) continue;
      const byVol = [...arr].sort((a, b) => (b.vol || 0) - (a.vol || 0));
      const topShare = byVol[0].vol / totalVol * 100;
      const t2Vol = arr.filter(x => x.tier === 2).reduce((a, x) => a + (x.vol || 0), 0);
      const t2Share = t2Vol / totalVol * 100;
      const prices = arr.map(x => x.price);
      const price = med(prices);
      const maxDev = Math.max(...prices.map(p => Math.abs(p - price) / price * 100));
      const funds = arr.map(x => x.fund).filter(v => v != null && isFinite(v));
      // 成交量加权的资金费率
      let fund = null;
      if (funds.length) {
        let w = 0, s = 0;
        arr.forEach(x => { if (x.fund != null && isFinite(x.fund)) { s += x.fund * (x.vol || 0); w += (x.vol || 0); } });
        fund = w > 0 ? s / w : funds.reduce((a, b) => a + b, 0) / funds.length;
      }
      const fundSpread = funds.length >= 2 ? Math.max(...funds) - Math.min(...funds) : null;
      // 成交量加权涨跌
      let chgW = 0, w2 = 0;
      arr.forEach(x => { if (x.chg != null && isFinite(x.chg)) { chgW += x.chg * (x.vol || 0); w2 += (x.vol || 0); } });
      const chg = w2 > 0 ? chgW / w2 : 0;

      data[base] = {
        base, price, vol: totalVol, chg, fund, nEx: arr.length,
        topShare, topEx: byVol[0].ex, t2Share, maxDev, fundSpread,
        risk: riskScore({ topShare, t2Share, maxDev, fundSpread, totalVol, nEx: arr.length }),
        detail: byVol,
      };
    }
    tickCache = { t: Date.now(), data, status };
    return tickCache;
  }

  function riskScore(o) {
    // 只有一家交易所覆盖时，跨所类指标没有意义，风险只按流动性规模给
    if (o.nEx != null && o.nEx < 2) {
      return o.totalVol < 20e6 ? 30 : o.totalVol < 50e6 ? 20 : 10;
    }
    let r = 0;
    if (o.topShare >= 70) r += 30; else if (o.topShare >= 50) r += 20; else if (o.topShare >= 35) r += 12;
    if (o.t2Share >= 70) r += 25; else if (o.t2Share >= 50) r += 18; else if (o.t2Share >= 30) r += 10;
    if (o.maxDev >= 1) r += 25; else if (o.maxDev >= 0.5) r += 18; else if (o.maxDev >= 0.2) r += 10;
    if (o.fundSpread != null) { if (o.fundSpread >= 0.1) r += 10; else if (o.fundSpread >= 0.05) r += 6; }
    if (o.totalVol < 20e6) r += 10; else if (o.totalVol < 50e6) r += 6;
    return Math.min(100, r);
  }

  /* ================= K线多所合成 ================= */
  const IV = {
    "15m": { binance: "15m", okx: "15m", bybit: "15", gate: "15m", sec: 900 },
    "1h":  { binance: "1h",  okx: "1H",  bybit: "60", gate: "1h",  sec: 3600 },
    "4h":  { binance: "4h",  okx: "4H",  bybit: "240", gate: "4h", sec: 14400 },
    "1d":  { binance: "1d",  okx: "1D",  bybit: "D",  gate: "1d",  sec: 86400 },
  };

  const KSRC = [
    { name: "币安", async get(b, itv, lim) {
        const k = await fromHosts(HOSTS.binance, `/fapi/v1/klines?symbol=${b}USDT&interval=${itv.binance}&limit=${lim}`);
        return k.map(x => ({ t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[7] }));
      } },
    { name: "OKX", async get(b, itv, lim) {
        const d = (await fromHosts(HOSTS.okx, `/api/v5/market/candles?instId=${b}-USDT-SWAP&bar=${itv.okx}&limit=${lim}`)).data || [];
        return d.map(x => ({ t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +(x[7] || x[6] || 0) })).reverse();
      } },
    { name: "Bybit", async get(b, itv, lim) {
        const d = (await fromHosts(HOSTS.bybit, `/v5/market/kline?category=linear&symbol=${b}USDT&interval=${itv.bybit}&limit=${lim}`)).result?.list || [];
        return d.map(x => ({ t: +x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +(x[6] || 0) })).reverse();
      } },
    { name: "Gate", async get(b, itv, lim) {
        const d = await jget(`https://api.gateio.ws/api/v4/futures/usdt/candlesticks?contract=${b}_USDT&interval=${itv.gate}&limit=${lim}`);
        return d.map(x => ({ t: +x.t * 1000, o: +x.o, h: +x.h, l: +x.l, c: +x.c, v: +(x.sum || x.v || 0) }));
      } },
  ];

  const kCache = {};

  async function klines(base, interval = "1d", limit = 300) {
    const key = `${base}_${interval}_${limit}`;
    const hit = kCache[key];
    if (hit && Date.now() - hit.t < TTL_KLINE) return hit.res;

    const itv = IV[interval] || IV["1d"];
    const sets = [], used = [], failed = [];
    await Promise.all(KSRC.map(async src => {
      try {
        const arr = await src.get(base, itv, limit);
        if (arr && arr.length > 20) { sets.push(arr); used.push(src.name); }
        else failed.push(src.name);
      } catch (e) { failed.push(src.name); }
    }));
    if (!sets.length) throw new Error("K线全部数据源不可达");
    if (sets.length === 1) {
      const res = { candles: sets[0], used, failed };
      kCache[key] = { t: Date.now(), res }; return res;
    }

    // 按周期时间桶合并：收盘价/成交量加权平均，高低取极值，量求和
    const buckets = new Map();
    const step = itv.sec * 1000;
    sets.forEach(set => {
      set.forEach(k => {
        const bt = Math.floor(k.t / step) * step;
        if (!buckets.has(bt)) buckets.set(bt, { o: [], h: [], l: [], c: 0, v: 0, cw: 0, vw: 0, w: 0 });
        const b = buckets.get(bt);
        b.h.push(k.h); b.l.push(k.l);
        b.cw += k.c * k.v; b.v += k.v; b.w += k.v;
        if (b.o.length === 0) b.o.push(k.o);
      });
    });
    const candles = [...buckets.entries()].sort((a, b) => a[0] - b[0])
      .filter(([, b]) => b.w > 0)
      .map(([t, b]) => ({ t, o: b.o[0], h: Math.max(...b.h), l: Math.min(...b.l), c: b.cw / b.w, v: b.v }));
    const res = { candles, used, failed };
    kCache[key] = { t: Date.now(), res };
    return res;
  }

  /* ================= 现货逐笔（大单分析） ================= */
  async function spotTrades(base) {
    const out = [], used = [], failed = [];
    const tasks = [
      { name: "币安", async get() {
          const d = await fromHosts(HOSTS.binanceSpot, `/api/v3/aggTrades?symbol=${base}USDT&limit=1000`);
          return d.map(x => ({ side: x.m ? "sell" : "buy", usd: +x.p * +x.q, ts: x.T }));
        } },
      { name: "Gate", async get() {
          const d = await jget(`https://api.gateio.ws/api/v4/spot/trades?currency_pair=${base}_USDT&limit=1000`);
          return d.map(x => ({ side: x.side, usd: +x.amount * +x.price, ts: +x.create_time_ms }));
        } },
      { name: "OKX", async get() {
          const d = (await fromHosts(HOSTS.okx, `/api/v5/market/trades?instId=${base}-USDT&limit=100`)).data || [];
          return d.map(x => ({ side: x.side, usd: +x.px * +x.sz, ts: +x.ts }));
        } },
    ];
    await Promise.all(tasks.map(async t => {
      try {
        const arr = await t.get();
        if (arr && arr.length > 10) { arr.forEach(x => out.push({ ...x, ex: t.name })); used.push(t.name); }
        else failed.push(t.name);
      } catch (e) { failed.push(t.name); }
    }));
    return { trades: out, used, failed };
  }

  async function spotBook(base) {
    let bid = 0, ask = 0, used = 0;
    const tasks = [
      { name: "币安", async get() {
          const d = await fromHosts(HOSTS.binanceSpot, `/api/v3/depth?symbol=${base}USDT&limit=100`);
          return { b: d.bids.reduce((a, r) => a + +r[0] * +r[1], 0), a: d.asks.reduce((a, r) => a + +r[0] * +r[1], 0) };
        } },
      { name: "Gate", async get() {
          const d = await jget(`https://api.gateio.ws/api/v4/spot/order_book?currency_pair=${base}_USDT&limit=50`);
          return { b: d.bids.reduce((a, r) => a + +r[0] * +r[1], 0), a: d.asks.reduce((a, r) => a + +r[0] * +r[1], 0) };
        } },
    ];
    await Promise.all(tasks.map(async t => {
      try { const r = await t.get(); bid += r.b; ask += r.a; used++; } catch (e) {}
    }));
    return { bid, ask, imbalance: (bid + ask) > 0 ? (bid - ask) / (bid + ask) : 0, used };
  }

  /* ---------- 庄家成本估算：成交量分布（Volume Profile） ----------
     把区间价格切档，按当日振幅把成交量摊到覆盖档位，成交量最大的档 = 筹码峰 POC。
     cost = POC×0.65 + 区间VWAP×0.35，更贴近主力真实建仓均价；vaLow~vaHigh 为 70% 成交量成本区。 */
  function volumeProfile(candles, opt = {}) {
    const n = opt.n || 60;
    const seg = (candles || []).slice(-n);
    /* v38：支持短窗口（1/5/7 日短线成本）——分档数随样本数收缩，单根K线也给出成本 */
    if (seg.length < 1) return null;
    const bins = Math.min(opt.bins || 24, Math.max(2, seg.length * 2));
    const minP = Math.min(...seg.map(k => k.l)), maxP = Math.max(...seg.map(k => k.h));
    if (!(minP > 0) || !(maxP > minP)) return null;

    // 对数分档：价格跨度大的小币（如 0.9→3.5）也能精细区分筹码峰
    const llo = Math.log(minP), lhi = Math.log(maxP);
    const step = (lhi - llo) / bins;
    const idx = p => Math.max(0, Math.min(bins - 1, Math.floor((Math.log(p) - llo) / step)));
    const px = i => Math.exp(llo + i * step);

    const vol = new Array(bins).fill(0);
    let vsum = 0, pvsum = 0;
    for (const k of seg) {
      const v = k.v || 0;
      const a = idx(k.l), b = idx(k.h);
      const span = b - a + 1;
      for (let i = a; i <= b; i++) vol[i] += v / span;
      vsum += v;
      pvsum += ((k.h + k.l + k.c) / 3) * v;
    }
    if (!(vsum > 0)) return null;
    const total = vol.reduce((x, y) => x + y, 0);
    let best = 0;
    for (let i = 1; i < bins; i++) if (vol[i] > vol[best]) best = i;
    const poc = px(best + 0.5);

    // 70% 成交量价值区（从 POC 向两侧扩展）
    let acc = vol[best], l = best, r = best;
    while (acc < total * 0.7 && (l > 0 || r < bins - 1)) {
      const vl = l > 0 ? vol[l - 1] : -1, vr = r < bins - 1 ? vol[r + 1] : -1;
      if (vr >= vl) { r++; acc += vol[r]; } else { l--; acc += vol[l]; }
    }
    const vaLow = px(l), vaHigh = px(r + 1);
    const vwap = pvsum / vsum;
    const cost = poc * 0.65 + vwap * 0.35;
    const last = seg[seg.length - 1].c;
    return {
      cost, poc, vwap, vaLow, vaHigh,
      dev: last > 0 ? (last / cost - 1) * 100 : null,
      peakShare: total > 0 ? vol[best] / total : 0,
      inVa: last >= vaLow && last <= vaHigh,
      n: seg.length,
    };
  }

  window.AGG = { loadTickers, klines, spotTrades, spotBook, riskScore, norm, IV, volumeProfile };
})();
