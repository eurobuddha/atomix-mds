/*
 * LIVE (not part of run.js): a 6-part SELL sweep and a 6-part BUY sweep, every part SETTLED on both chains.
 *
 *   Minima:   two STOCK nodes on a private chain (pandapools-htlc/test/private-minima.cjs: docker, --network none,
 *             -test -genesis). A token created on that chain stands in for MxUSD.
 *   Ethereum: a REAL local chain, in this process: Hardhat (pandapools-htlc's own), the real AtomiX vault bytecode set
 *             at its mainnet address (test/fixtures/ethereum-atomix-vault.hex, as settlement-fixture.cjs does) and the
 *             legacy TetherToken (the bridge suite's build) as USDT. Every JSON-RPC the engine makes goes through
 *             MDS.net.POST to this chain; nothing leaves the machine. Its chain id is 31337, so NET.chainId is set to it.
 *   Engine:   this repository's files, run VERBATIM through the desktop loader (createContext, service.js load list)
 *             in one context per node, booted by AX.boot.init on the node itself (its own seed, ETH key, swap key).
 *             The maker context runs settle + responder (as service.js configures them) with a fixed two-sided order;
 *             the trader context runs settle and starts the sweeps (engine.sweepSell / sweepBuy).
 *
 * Done = all 12 swaps COMPLETE in both databases, every Ethereum contract withdrawn (read from the vault), every
 * Minima HTLC coin claimed. Every id is printed in full.
 *
 *   ATOMIX_DESKTOP=<a desktop worktree with node_modules (sql.js)> node test/live_settle_sweep.cjs
 */
"use strict";
const path = require("node:path"), fs = require("node:fs"), os = require("node:os");
const { execFile } = require("node:child_process");
const exec = require("node:util").promisify(execFile);
const REPO = path.resolve(__dirname, "..");
const DESKTOP = process.env.ATOMIX_DESKTOP;
if (!DESKTOP || !fs.existsSync(path.join(DESKTOP, "main/pandapools/sqlshim.js"))) { console.error("set ATOMIX_DESKTOP to a desktop worktree (for its sqlshim + sql.js)"); process.exit(2); }
const PP = path.resolve(REPO, "../../pandapools-htlc");

// The engine as the desktop runs it: its loader, beside a copy of THIS repository's engine files.
const DESK = fs.mkdtempSync(path.join(os.tmpdir(), "ax-settle-desk-"));
fs.mkdirSync(path.join(DESK, "main/atomix"), { recursive: true });
fs.copyFileSync(path.join(DESKTOP, "main/atomix/loader.js"), path.join(DESK, "main/atomix/loader.js"));
for (const d of ["service.js", "lib", "crypto", "vendor"]) fs.cpSync(path.join(REPO, d), path.join(DESK, "main/atomix", d), { recursive: true });
process.env.PANDAMONIUM_DESKTOP_DIR = DESK;

process.chdir(PP);   // Hardhat reads pandapools-htlc's config; the vault fixture path is relative to it
const { withPrivateMinima, until } = require(path.join(PP, "test/private-minima.cjs"));
const { createContext } = require(path.join(DESK, "main/atomix/loader.js"));
const { makeSqlShim } = require(path.join(DESKTOP, "main/pandapools/sqlshim.js"));
const Eth = require(path.join(PP, "node_modules/ethers"));
const chain = require(path.join(PP, "node_modules/hardhat")).network.provider;
const VAULT = "0x67376c3bf3b5a336b14398920cfbc292013718ea";
const TETHER = require(path.resolve(PP, "../../mxusdt/minima-to-ethereum-bridge/packages/bridge-contracts/artifacts/contracts/TetherToken.sol/TetherToken.json"));

const t0 = Date.now();
const LOGF = process.env.LIVE_LOG || null;
const log = (s) => { const l = "[" + ((Date.now() - t0) / 1000).toFixed(1).padStart(7) + " s] " + s; console.log(l); if (LOGF) fs.appendFileSync(LOGF, l + "\n"); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One engine context on one stock node: MDS.cmd = the node's RPC (as operator-node.cjs reaches it), MDS.net.POST = the
 *  local Ethereum chain, MDS.sql = a fresh database, MDS.log / notify = this log. Booted by AX.boot.init. */
async function engineOn(node, label) {
  const { container, port } = node.endpoint;
  const shim = await makeSqlShim(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ax-settle-" + label + "-")), "atomix.sqlite"));
  async function raw(command) {
    const { stdout } = await exec("docker", ["exec", container, "wget", "-q", "-T", "125", "-O", "-", "http://127.0.0.1:" + port + "/" + encodeURIComponent(command)], { timeout: 140000, maxBuffer: 16 * 1024 * 1024 });
    return JSON.parse(stdout);
  }
  const mds = {
    init() {}, log: (s) => log(label + " log: " + s), notify: (s) => log(label + " NOTIFY: " + s),
    sql: (q, cb) => shim.sql(q, cb),
    // CROSS-REALM, as the desktop host does it (main/atomix.js buildMds): the engine tests `r.response instanceof Array`,
    // and a main-realm array is not an Array of the vm's realm, so every reply is re-parsed by the vm's own JSON.parse.
    // (Without this the TAKE scan read every notice as "0 coins": the maker-side gap of the earlier live runs.)
    cmd(command, cb) { raw(command).then((r) => cb(vmParse(JSON.stringify(r))), (e) => cb(vmParse(JSON.stringify({ status: false, error: e.message })))); },
    net: {
      GET(url, cb) { cb({ status: false, error: "no network in this run" }); },
      POST(url, data, cb) {
        let req;
        try { req = JSON.parse(data); } catch (e) { return cb({ status: false, error: "bad JSON" }); }
        chain.send(req.method, req.params || []).then(
          (r) => cb({ status: true, response: JSON.stringify({ jsonrpc: "2.0", id: req.id, result: r }) }),
          (e) => cb({ status: true, response: JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: String(e && e.message || e) } }) }));
      }
    }
  };
  let vmParse = null;
  const ctx = createContext(mds), A = ctx.AX;
  vmParse = require("node:vm").runInContext("JSON.parse", ctx);
  const invoke = (fn, ...a) => new Promise((res, rej) => fn(...a, (e, v) => (e ? rej(e) : res(v))));
  const boot = await invoke(A.boot.init);
  return { A, boot, invoke, node, label };
}

/** The engines as service.js configureEngines wires them (the maker's order is fixed here, not published). */
function configure(X, order) {
  const A = X.A, b = X.boot;
  X.rpc = new A.ethrpc.Rpc("http://ethereum.local/");
  const notify = (t, s) => log(X.label + " NOTIFY " + t + ": " + s);
  A.settle.configure({ rpc: X.rpc, ethPriv: b.eth.privKey, ethAddr: b.eth.address, myMinimaPk: b.htlc.publickey, myMinimaAddr: b.htlc.miniaddress, notify, onSwapsChanged() {}, kick() {} });
  A.engine.configure({ rpc: X.rpc, ethPriv: b.eth.privKey, ethAddr: b.eth.address, myMinimaPk: b.htlc.publickey, onSwapsChanged() {} });
  if (order) A.responder.configure({ rpc: X.rpc, ethPriv: b.eth.privKey, ethAddr: b.eth.address, myMinimaPk: b.htlc.publickey, myMinimaAddr: b.htlc.miniaddress,
    myIdentity: A.boot.activeIdentity(b), getOrder: () => order, notify, onSwapsChanged() {} });
}

/** settle.poll on a loop, overlap-guarded with the service's 5-minute watchdog (which speaks only for a poll still running). */
function pollLoop(X, stop) {
  (async () => {
    while (!stop.now) {
      let done = false;
      await Promise.race([new Promise((r) => X.A.settle.poll(() => { done = true; r(); })),
        sleep(5 * 60000).then(() => { if (!done) log(X.label + " WATCHDOG: a poll took over 5 minutes"); })]);
      await sleep(1500);
    }
  })();
}

/** The maker's buy discovery, made visible: the TAKE-channel scan, the notices it opens, the contract reads and the
 *  second-endpoint check. Each line is logged when it changes, so the log stays short. Observation only. */
function watchMakerBuys(X) {
  const A = X.A, seen = new Map();
  const say = (k, s) => { if (seen.get(k) !== s) { seen.set(k, s); log(X.label + " buy-watch " + s); } };
  const take = A.trading.MXUSDT.takeAddr, cmd = A.mds.cmd;
  A.mds.cmd = function (c, cb) {
    if (String(c).indexOf("coins order:desc") === 0 && String(c).indexOf(take) > 0)
      return cmd.call(this, c, (r) => {
        const n = r && Array.isArray(r.response) ? r.response.length : "error " + JSON.stringify(r).slice(0, 200);
        say("scan", "TAKE scan (" + c + "): " + n + " coin(s)" + (Array.isArray(r && r.response) ? " " + r.response.map((x) => x.coinid + "@" + x.created).join(",") : ""));
        for (const coin of (Array.isArray(r && r.response) ? r.response : [])) {
          const blob = A.htlc.stateAt(coin, 99);
          let what;
          try { const o = blob && A.identity.open(A.boot.activeIdentity(X.boot), String(blob).replace(/^0x/i, "")); what = !blob ? "NO state[99]; state = " + JSON.stringify(coin.state).slice(0, 300) : !o ? "state[99] of " + String(blob).length + " chars does not open for this maker" : "opens: valid " + o.valid + ", from " + o.fromPublicId + ", body " + A.hex.utf8Decode(o.plaintext).slice(0, 300); }
          catch (e) { what = "open threw " + e.message; }
          say("coin:" + coin.coinid, "TAKE coin " + coin.coinid + " @" + coin.created + ": " + what);
        }
        cb(r);
      });
    return cmd.apply(this, arguments);
  };
  const ov = A.identity.openValid;
  A.identity.openValid = function () { const o = ov.apply(this, arguments); say("open:" + String(arguments[1]).slice(0, 64), "notice opened: " + (o ? "yes, from " + o.fromPublicId : "no (not for me / invalid)")); return o; };
  const sc = A.responder.scanIncomingBuys;
  A.responder.scanIncomingBuys = function (block, next) { say("scanblk", "responder pass running (block " + block + ")"); return sc.apply(this, arguments); };
  const se = A.settle.secondEndpointAgrees;
  A.settle.secondEndpointAgrees = function (cid, c, cb) { return se.call(this, cid, c, (ok) => { say("2nd:" + cid, "second endpoint agrees on " + cid + ": " + ok); cb(ok); }); };
  const mk = A.ethops.make;
  A.ethops.make = function () {
    const o = mk.apply(this, arguments), gc = o.getContract;
    o.getContract = function (cid, cb) { return gc.call(this, cid, (e, c) => { say("gc:" + cid, "contract " + cid + ": " + (e ? "error " + e.message : c ? "receiver " + c.receiver + " amount " + c.amount + " timelock " + c.timelock : "none")); cb(e, c); }); };
    return o;
  };
}

async function rows(X) { return X.invoke(X.A.swapdb.allSwaps); }
async function events(X, h) { return X.invoke(X.A.swapdb.getEvents, h); }

withPrivateMinima(async ({ maker, trader }) => {
  // ---------------- Ethereum: the vault, USDT, gas ----------------
  await chain.send("hardhat_setCode", [VAULT, fs.readFileSync(path.join(PP, "test/fixtures/ethereum-atomix-vault.hex"), "utf8").trim()]);
  const provider = new Eth.BrowserProvider(chain, undefined, { cacheTimeout: -1 });
  provider.pollingInterval = 50;
  const deployer = await provider.getSigner(0);
  const usdt = await (await new Eth.ContractFactory(TETHER.abi, TETHER.bytecode, deployer).deploy(1000000000000n, "Test Tether", "USDT", 6)).waitForDeployment();
  const USDT = (await usdt.getAddress()).toLowerCase();
  log("Ethereum (Hardhat, chain id " + Number(await chain.send("eth_chainId", [])) + "): vault " + VAULT + " (real bytecode), USDT " + USDT + " (TetherToken)");

  // ---------------- Minima: boot both engines on their nodes ----------------
  const T = await engineOn(trader, "trader"), M = await engineOn(maker, "maker");
  for (const X of [T, M]) {
    X.A.ethhtlc.NET.chainId = 31337; X.A.ethhtlc.NET.usdt = USDT;
    log(X.label + " booted: ETH " + X.boot.eth.address + " · swap key " + X.boot.htlc.publickey + " · address " + X.boot.htlc.miniaddress
      + " · comms id " + X.A.boot.activeIdentity(X.boot).publicId());
    await chain.send("hardhat_setBalance", [X.boot.eth.address, "0x56BC75E2D63100000"]);   // 100 ETH
    await (await usdt.transfer(X.boot.eth.address, 1000000000n)).wait();                    // 1000 USDT
  }

  // the trader gets MINIMA, creates the token, gives the maker some of it
  const tAddr = (await trader.cmd("getaddress")).miniaddress, mAddr = (await maker.cmd("getaddress")).miniaddress;
  log("funded the trader: txpow " + (await maker.cmd("send amount:200 address:" + tAddr)).txpowid);
  await until("trader MINIMA", async () => Number((await trader.cmd("balance tokenid:0x00"))[0].sendable) >= 200, 300000);
  await trader.cmd("tokencreate name:MxUSDtest amount:1000 decimals:8");
  let TOK = null;
  await until("the token", async () => { const t = (await trader.cmd("balance")).find((b) => b.tokenid !== "0x00" && Number(b.sendable) >= 1000); if (t) TOK = t.tokenid; return !!t; }, 300000);
  log("token " + TOK + " (stands in for MxUSD); to the maker: txpow " + (await trader.cmd("send amount:300 tokenid:" + TOK + " address:" + mAddr)).txpowid);
  await until("the maker's token", async () => { const t = (await maker.cmd("balance tokenid:" + TOK))[0]; return t && Number(t.sendable) >= 300; }, 300000);
  await until("the trader's token change", async () => Number((await trader.cmd("balance tokenid:" + TOK))[0].sendable) >= 700, 300000);
  for (const X of [T, M]) { X.A.trading.MXUSDT.tokenId = TOK; X.A.trading.setActive(X.A.trading.MXUSDT); }

  // the maker's order: buys at 0.99, sells at 1.01, 1000 each way
  const O = M.A.order, order = O.make();
  order.mpk = M.boot.htlc.publickey; order.eth = M.boot.eth.address; order.cid = M.A.boot.activeIdentity(M.boot).publicId();
  order.usdtAvail = 1000; order.minimaAvail = 300;
  order.pairs[O.SYM] = O.pair(true, 1.01, 0.99, 0); order.pairs[O.SYM].bids = [O.level(0.99, 1000)]; order.pairs[O.SYM].asks = [O.level(1.01, 290)];
  configure(T, null); configure(M, order); watchMakerBuys(M);
  const stop = { now: false };
  pollLoop(M, stop); pollLoop(T, stop);

  const me = T.A.boot.activeIdentity(T.boot);
  const MAKER = { signerPk: "0x" + "c0".repeat(32), mpk: M.boot.htlc.publickey, eth: M.boot.eth.address, cid: order.cid };
  const hooksFor = () => ({ makerLive: (cb) => cb(true, null), me, myPublicId: me.publicId() });
  const D = T.A.dec;

  async function settled(hashes, label, budgetMs) {
    const norm = (h) => String(h).replace(/^0x/i, "").toUpperCase();
    const want = new Set(hashes.map(norm));
    let lastSay = "";
    await until(label + ": all " + hashes.length + " swaps COMPLETE on both sides", async () => {
      const [tr, mr] = [await rows(T), await rows(M)];
      const st = (rs) => rs.filter((r) => want.has(norm(r.hash))).map((r) => r.status);
      const say = "trader " + JSON.stringify(st(tr)) + " · maker " + JSON.stringify(st(mr));
      if (say !== lastSay) { log(label + " status: " + say); lastSay = say; }
      return st(tr).length === hashes.length && st(mr).length === hashes.length && st(tr).concat(st(mr)).every((s) => s === "COMPLETE");
    }, budgetMs);
  }
  async function proof(hashes, label) {
    const out = [];
    for (const h of hashes) {
      const cid = T.A.ethops.contractId(h);
      const c = await new Promise((r) => T.A.ethops.make(T.rpc, T.boot.eth.privKey, T.boot.eth.address).getContract(cid, (e, v) => r(e ? { error: e.message } : v)));
      const evT = await events(T, h), evM = await events(M, h);
      const fmt = (ev) => ev.map((e) => e.event + (e.note ? "=" + e.note : "") + (e.token ? " [" + e.token + "]" : "") + (e.amount ? " " + e.amount : "")).join(" | ");
      log(label + " hashlock " + h);
      log("    Ethereum contract " + cid + ": amount " + (c && c.amount) + " withdrawn " + (c && c.withdrawn) + " refunded " + (c && c.refunded)
        + " preimage " + (c && c.preimage) + " owner " + (c && c.owner) + " receiver " + (c && c.receiver) + " token " + (c && c.tokenContract));
      log("    trader events: " + fmt(evT));
      log("    maker  events: " + fmt(evM));
      out.push({ hash: h, contractId: cid, withdrawn: !!(c && c.withdrawn), refunded: !!(c && c.refunded) });
    }
    const ok = out.every((x) => x.withdrawn && !x.refunded);
    log(label + ": every Ethereum contract withdrawn (none refunded): " + ok);
    return ok;
  }

  // ---------------- SELL: 6 parts from ONE token coin ----------------  (SKIP_SELL=1: the buy alone)
  let sellOk = "skipped";
  if (!process.env.SKIP_SELL) {
  const SELL = ["100.111111", "90.2", "80.333333", "70.4", "60.5", "50.000001"];
  const sellLegs = SELL.map((m) => ({ maker: MAKER, minima: m, usdt: D.mulFloor(m, "0.99", 6) }));
  const tokCoins = await trader.cmd("coins relevant:true sendable:true tokenid:" + TOK);
  log("SELL sweep: 6 parts " + SELL.join(", ") + " from " + tokCoins.length + " coin(s) " + tokCoins.map((c) => c.coinid + "=" + c.tokenamount).join(", "));
  const sellHashes = [];
  const origLock = T.A.htlc.lockFromCoins;
  T.A.htlc.lockFromCoins = (p, cb) => origLock(p, (e, id) => { log("sell lock " + (e ? "ERROR " + e.message : "posted txpow " + id) + " · hashlock " + p.hashlock + " · coin " + p.coinids.join(",")); if (!e) sellHashes.push(p.hashlock); cb(e, id); });
  let sellDone = null, last = "";
  T.A.engine.sweepSell(sellLegs, hooksFor, (t) => { if (t !== last) log("sell status: " + t); last = t; if (/^Sweep finished/.test(t)) sellDone = t; });
  await until("the sell sweep to finish locking", () => sellDone, 25 * 60000);
  if (sellHashes.length !== 6) throw Error("the sell sweep locked " + sellHashes.length + "/6");
  await settled(sellHashes, "SELL", 45 * 60000);
  sellOk = await proof(sellHashes, "SELL");
  }

  // ---------------- BUY: 6 parts, notice BEFORE each USDT lock ----------------
  const BUY = ["10.1", "20.2", "30.3", "40.4", "50.5", "60.6"];
  const buyLegs = BUY.map((u) => ({ maker: MAKER, minima: D.floorDp(String(Number(u) / 1.01), 6), usdt: u }));
  const buyHashes = [], order2 = [];
  const origSend = T.A.take.send;
  T.A.take.send = (a, cid, pub, hash, cb, pin) => origSend(a, cid, pub, hash, (e, id) => { order2.push({ at: Date.now(), what: "notice", hash, ok: !e }); log("buy notice " + (e ? "ERROR " + e.message : "accepted, txpow " + id) + " · hashlock " + hash + " · coin " + (pin ? pin.ids.join(",") : "?")); cb(e, id); }, pin);
  const realMake = T.A.ethops.make;
  T.A.ethops.make = function () {
    const o = realMake.apply(this, arguments), nc = o.newContract;
    o.newContract = function () {
      const a = Array.prototype.slice.call(arguments), h = a[2], cb = a[8];
      a[8] = (e, tx) => { order2.push({ at: Date.now(), what: "lock", hash: h, ok: !e }); log("buy USDT lock " + (e ? "ERROR " + e.message : "tx " + tx) + " · hashlock " + h); if (!e) buyHashes.push(h); cb(e, tx); };
      return nc.apply(this, a);
    };
    return o;
  };
  let buyDone = null, last = "";
  log("BUY sweep: 6 parts " + BUY.join(", ") + " USDT");
  T.A.engine.sweepBuy(buyLegs, hooksFor, (t) => { if (t !== last) log("buy status: " + t); last = t; if (/^Buy sweep finished/.test(t)) buyDone = t; });
  await until("the buy sweep to finish locking", () => buyDone, 25 * 60000);
  const noticeFirst = buyHashes.every((h) => { const n = order2.findIndex((x) => x.what === "notice" && x.ok && x.hash === h), l = order2.findIndex((x) => x.what === "lock" && x.hash === h); return n >= 0 && n < l; });
  log("BUY: " + buyHashes.length + "/6 USDT locks, every one after its own accepted notice: " + noticeFirst);
  if (buyHashes.length !== 6) throw Error("the buy sweep locked " + buyHashes.length + "/6");
  await settled(buyHashes, "BUY", 45 * 60000);
  const buyOk = await proof(buyHashes, "BUY");

  stop.now = true;
  const [uT, uM] = await Promise.all([T, M].map((X) => usdt.balanceOf(X.boot.eth.address)));
  log("USDT after: trader " + Eth.formatUnits(uT, 6) + " · maker " + Eth.formatUnits(uM, 6) + " (each started with 1000)");
  for (const [X, n] of [[T, trader], [M, maker]]) log(X.label + " token balance after: " + JSON.stringify((await n.cmd("balance tokenid:" + TOK))[0]));
  log("RESULT: sell settled " + sellOk + " · buy settled " + buyOk + " · notice before every lock " + noticeFirst);
  if (!(sellOk === true && buyOk && noticeFirst)) process.exitCode = 1;
}).then(() => { log("LIVE RUN DONE"); process.exit(process.exitCode || 0); }, (e) => { log("LIVE RUN FAILED: " + (e && e.stack || e)); process.exit(1); });
