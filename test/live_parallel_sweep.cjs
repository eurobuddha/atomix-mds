/*
 * LIVE (not part of run.js): the 0.1.89 parallel sweep against two STOCK Minima nodes on a PRIVATE chain (docker,
 * --network none, -test -genesis), through the engine exactly as vendored in a desktop worktree (byte-identical,
 * parity-gated). Reuses pandapools-htlc/test/private-minima.cjs (withPrivateMinima) and operator-node.cjs.
 *
 *   SELL: the trader holds ONE coin of a token standing in for MxUSD (created on the private chain); a 6-part sweep must
 *         split it once (one txpow, one exact coin per part) and, after ONE wait for 3 confirmations, lock all six parts
 *         at the same moment on the real HTLC covenant.
 *   BUY:  the trader holds ONE MINIMA coin; a 6-part buy sweep must split it once into six 0.00001 notice coins and post
 *         all six sealed take notices (each from its own coin) at once, BEFORE any USDT lock; the maker node must read and
 *         open all six notices. The Ethereum side has no chain here: the USDT lock (newContract) is recorded in-process,
 *         and the order (notice accepted -> then lock) is what is checked.
 *   Not covered here: settlement (needs a local Ethereum chain carrying the vault; see SWEEP-FIX-JS.md).
 *
 * Every id is printed in full. Run (from anywhere; docker required, the image already pulled):
 *   ATOMIX_DESKTOP=/path/to/desktop-worktree node test/live_parallel_sweep.cjs
 */
"use strict";
const path = require("node:path"), fs = require("node:fs"), os = require("node:os");
const DESKTOP = process.env.ATOMIX_DESKTOP;
if (!DESKTOP || !fs.existsSync(path.join(DESKTOP, "main/atomix/loader.js"))) { console.error("set ATOMIX_DESKTOP to a desktop worktree that vendors this engine"); process.exit(2); }
process.env.PANDAMONIUM_DESKTOP_DIR = DESKTOP;   // private-minima.cjs takes its loader from here
const PP = path.join(__dirname, "../../../pandapools-htlc");
const { withPrivateMinima, until } = require(path.join(PP, "test/private-minima.cjs"));
const { makeSqlShim } = require(path.join(DESKTOP, "main/pandapools/sqlshim.js"));

const t0 = Date.now();
const log = (s) => console.log("[" + ((Date.now() - t0) / 1000).toFixed(1).padStart(7) + " s] " + s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function engineOn(node, label) {
  const shim = await makeSqlShim(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ax-live-" + label + "-")), "atomix.sqlite"));
  const w = node.withSql((q, cb) => shim.sql(q, cb));
  const A = w.AX;
  await w.invoke(A.swapdb.init);
  await w.invoke(A.prng.init);   // the node's entropy seeds the sealing PRNG, as the service's boot does
  return { w, A };
}

withPrivateMinima(async ({ maker, trader }) => {
  const T = await engineOn(trader, "trader"), M = await engineOn(maker, "maker");
  // the maker watches its TAKE channel from the start, as its responder does (coinnotify before the coins arrive)
  await maker.cmd("coinnotify action:add address:" + T.A.trading.MXUSDT.takeAddr);
  const A = T.A, inv = T.w.invoke;
  const tAddr = (await trader.cmd("getaddress")).miniaddress, mKeys = await maker.cmd("getaddress");
  log("trader address " + tAddr + " · maker key " + mKeys.publickey);

  // fund the trader with ONE MINIMA coin, then make ONE coin of a token standing in for MxUSD
  const fund = await maker.cmd("send amount:200 address:" + tAddr);
  log("funded the trader: txpow " + fund.txpowid);
  await until("trader MINIMA", async () => { const b = await trader.cmd("balance tokenid:0x00"); return Number(b[0].sendable) >= 200; }, 300000);
  await trader.cmd("tokencreate name:MxUSDtest amount:1000 decimals:8");
  let TOK = null;
  await until("the token coin", async () => {
    const bal = await trader.cmd("balance");
    const t = bal.find((b) => b.tokenid !== "0x00" && Number(b.sendable) >= 1000);
    if (t) TOK = t.tokenid;
    return !!t;
  }, 300000);
  const tokCoins = await trader.cmd("coins relevant:true sendable:true tokenid:" + TOK);
  log("token " + TOK + ": " + tokCoins.length + " coin(s) " + tokCoins.map((c) => c.coinid).join(", "));

  // the engine, as the service configures it, with the token as the active MxUSD; Ethereum: no chain (reads fail = never block)
  for (const X of [T.A, M.A]) { X.trading.MXUSDT.tokenId = TOK; X.trading.setActive(X.trading.MXUSDT); }
  const pk = (await trader.cmd("getaddress")).publickey;
  const ethLocks = [];
  const fakeRpc = { getBalance: (a, cb) => cb(new Error("no Ethereum chain in this run")), gasPrice: (cb) => cb(new Error("no Ethereum chain in this run")),
    baseFeePerGasOrZero: (cb) => cb(null, 0n), latestBlockTimestamp: (cb) => cb(null, Math.floor(Date.now() / 1000)) };
  A.engine.configure({ rpc: fakeRpc, ethPriv: "0x" + "11".repeat(32), ethAddr: "0x" + "ab".repeat(20), myMinimaPk: pk, onSwapsChanged: () => {} });
  await inv(A.htlc.ensureScript);
  const makerId = A.identity.fromSeed("live-sweep-maker", "usdtswap"), me = A.identity.fromSeed("live-sweep-taker", "usdtswap");
  const MAKER = { signerPk: "0x" + "c0".repeat(32), mpk: mKeys.publickey, eth: "0x" + "ef".repeat(20), cid: makerId.publicId() };
  const hooksFor = () => ({ makerLive: (cb) => cb(true, null), me, myPublicId: me.publicId(), onNote: () => {} });

  // ---------------- SELL: 6 parts from ONE coin ----------------
  const SELL = ["100.11111111", "90.2", "80.33333333", "70.4", "60.5", "50.00000001"];
  const sellLegs = SELL.map((m) => ({ maker: MAKER, minima: m, usdt: (Number(m) * 0.99).toFixed(6) }));
  const posted = [];
  const origPost = A.htlc.lockFromCoins;
  A.htlc.lockFromCoins = (p, cb) => origPost(p, (e, id) => { posted.push({ at: Date.now(), coin: p.coinids.join(","), hash: p.hashlock, e: e ? e.message : null, id }); cb(e, id); });
  const origSplit = A.htlc.sendPinned;
  const splits = [];
  A.htlc.sendPinned = (p, cb) => origSplit(p, (e, id) => { splits.push({ at: Date.now(), inputs: p.coinids.slice(), outputs: p.outputs.map((o) => o.amount), e: e ? e.message : null, id }); log((p.state ? "pinned take notice posted: " : "split posted: ") + (e ? "ERROR " + e.message : "txpow " + id) + " inputs " + p.coinids.join(", ") + " outputs " + p.outputs.map((o) => o.amount).join(", ")); cb(e, id); });
  let sellDone = null, lastLine = "";
  log("SELL sweep: 6 parts " + SELL.join(", ") + " from one coin " + tokCoins[0].coinid);
  A.engine.sweepSell(sellLegs, hooksFor, (text) => { if (text !== lastLine) log("sell status: " + text); lastLine = text; if (/^Sweep finished/.test(text)) sellDone = text; });
  await until("the sell sweep to finish", () => sellDone, 25 * 60000);
  const okLocks = posted.filter((p) => !p.e);
  const spread = okLocks.length ? Math.max(...okLocks.map((p) => p.at)) - Math.min(...okLocks.map((p) => p.at)) : null;
  log("SELL result: " + splits.length + " split(s); " + okLocks.length + "/6 locks posted, all within " + spread + " ms of each other");
  for (const p of posted) log("  lock " + (p.e ? "ERROR " + p.e : "txpow " + p.id) + " · coin " + p.coin + " · hashlock " + p.hash);
  // the six HTLC coins, on chain
  await until("six HTLC coins on chain", async () => {
    let n = 0;
    for (const a of A.htlc.ADDRESSES) { const cs = await trader.cmd("coins address:" + a + " tokenid:" + TOK); n += cs.length; }
    return n >= 6 && n;
  }, 300000).then((n) => log("on chain: " + n + " HTLC coins of the token at the covenant"));

  // ---------------- BUY: 6 parts, one MINIMA coin, notice BEFORE the lock ----------------
  // leave the trader ONE MINIMA coin: consolidate everything into one first
  const mCoins = await trader.cmd("coins relevant:true sendable:true tokenid:0x00");
  log("trader MINIMA coins before the buy sweep: " + mCoins.length + " (" + mCoins.map((c) => c.coinid + "=" + c.amount).join(", ") + ")");
  if (mCoins.length !== 1) throw Error("the buy run needs exactly one MINIMA coin");
  const order = [];
  A.ethops.ensureAllowance = (o, t, need, cb) => cb(null, true);
  const realMake = A.ethops.make;
  A.ethops.make = function () {
    const o = realMake.apply(this, arguments);
    o.newContract = function () { const cb = arguments[arguments.length - 1], h = arguments[2]; order.push({ at: Date.now(), what: "USDT lock", hash: h }); ethLocks.push(h); cb(null, "0x" + String(ethLocks.length).padStart(64, "f")); };
    return o;
  };
  const origSend = A.take.send;
  A.take.send = (meId, cid, myPub, hash, cb, pin) => origSend(meId, cid, myPub, hash, (e, id) => {
    const sp = splits.filter((x) => x.inputs.join(",") === (pin && pin.ids.join(",")));   // its post, from its own coin
    order.push({ at: Date.now(), what: "notice " + (e ? "ERROR " + e.message : "accepted, txpow " + (sp.length ? sp[sp.length - 1].id : "?")), hash, coin: pin && pin.ids.join(",") }); cb(e, id); }, pin);
  const BUY = ["10.1", "20.2", "30.3", "40.4", "50.5", "60.6"];
  let buyDone = null; lastLine = "";
  log("BUY sweep: 6 parts " + BUY.join(", ") + " USDT, notice coins from one MINIMA coin " + mCoins[0].coinid);
  A.engine.sweepBuy(BUY.map((u) => ({ maker: MAKER, minima: (Number(u) / 1.01).toFixed(8), usdt: u })), hooksFor, (text) => {
    if (text !== lastLine) log("buy status: " + text); lastLine = text; if (/^Buy sweep finished/.test(text)) buyDone = text; });
  await until("the buy sweep to finish", () => buyDone, 25 * 60000);
  for (const o of order) log("  " + o.what + " · hashlock " + o.hash + (o.coin ? " · notice coin " + o.coin : ""));
  const firstLock = order.findIndex((o) => o.what === "USDT lock");
  const noticesBeforeLocks = order.filter((o) => /^notice accepted/.test(o.what)).every((n) => {
    const lockAt = order.findIndex((o) => o.what === "USDT lock" && o.hash === n.hash);
    return lockAt < 0 || order.indexOf(n) < lockAt;
  });
  const noticeCoins = new Set(order.filter((o) => /^notice/.test(o.what)).map((o) => o.coin));
  log("BUY result: " + order.filter((o) => /^notice accepted/.test(o.what)).length + "/6 notices accepted, " + ethLocks.length + "/6 USDT locks, "
    + noticeCoins.size + " distinct notice coins; every lock after its own notice: " + noticesBeforeLocks + "; first lock at event " + firstLock);

  // the MAKER node reads and opens all six notices
  const take = A.trading.active().takeAddr;
  const seen = await until("six notices at the maker", async () => {
    const cs = await maker.cmd("coins order:desc depth:72 address:" + take);   // the responder's own TAKE scan
    const opened = [];
    for (const c of cs) {
      const st = (c.state || []).find((s) => Number(s.port) === 99);
      if (!st) continue;
      try { const r = M.A.identity.openValid(makerId, String(st.data).replace(/^0x/i, "")); if (r) { const msg = JSON.parse(M.A.hex.utf8Decode(r.plaintext)); if (msg.to === makerId.publicId()) opened.push(msg.hash); } } catch (e) { /* not ours */ }
    }
    return opened.length >= 6 && opened;
  }, 300000).catch((e) => { log("maker read: " + e.message); return null; });
  log("MAKER read " + (seen ? seen.length : 0) + " sealed notices addressed to it");
  console.log(JSON.stringify({ sell: { splits, locks: posted, done: sellDone }, buy: { events: order, done: buyDone }, makerOpened: seen }, null, 1));
}).then(() => log("LIVE RUN DONE"), (e) => { log("LIVE RUN FAILED: " + (e && e.stack || e)); process.exitCode = 1; });
