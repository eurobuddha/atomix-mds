/**
 * 0.1.89 compatibility check (not part of run.js): does an UNCHANGED 0.1.88 maker still complete a buy whose take notice
 * arrives BEFORE the taker's USDT lock (the new order)? Loads the 0.1.88 lib files straight from git (commit 505d7ad)
 * into an isolated VM exactly as run.js does, makes the maker see the sealed notice on block 1 with no contract yet,
 * then lets the contract appear after GAP seconds (blocks every 50 s), and reports whether and when the 0.1.88
 * responder locks its counter-leg. Run: node test/oldmaker_notice_first.js [commit | WORKTREE]
 */
const vm = require('vm'), cp = require('child_process'), path = require('path');
const ROOT = path.join(__dirname, '..'), REV = process.argv[2] || '505d7ad';
const old = (f) => REV === 'WORKTREE' ? require('fs').readFileSync(path.join(ROOT, f), 'utf8')
    : cp.execFileSync('git', ['show', REV + ':' + f], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 });
// the context's OWN intrinsics (no host Array/Object passed in): the responder tests `r.response instanceof Array`
const sandbox = {};
sandbox.globalThis = sandbox;
const ctx = vm.createContext(sandbox);
const FILES = ['lib/rhino_shim.js', 'vendor/nacl.js', 'vendor/blake.js', 'vendor/sha256.js', 'vendor/sha512.js', 'vendor/sha3.js', 'vendor/elliptic.js',
    'lib/hex.js', 'lib/flow.js', 'crypto/ax_sodium.js', 'crypto/ax_eth.js', 'lib/abi.js', 'lib/decimal.js', 'lib/identity.js', 'lib/trading.js',
    'lib/signgate.js', 'lib/mdsw.js', 'lib/htlc.js', 'lib/prng.js', 'lib/boot.js', 'lib/order.js', 'lib/orderbook.js', 'lib/fmt.js', 'lib/ethhtlc.js',
    'lib/ethrpc.js', 'lib/ethtx.js', 'lib/ethops.js', 'lib/wallet.js', 'lib/inspect.js', 'lib/identitywatch.js', 'lib/swapdb.js', 'lib/market.js', 'lib/take.js',
    'lib/swapplan.js', 'lib/engine.js', 'lib/settle.js', 'lib/peg.js', 'lib/responder.js', 'lib/maker.js', 'lib/otc.js'];
for (const f of FILES) vm.runInContext(old(f), ctx, { filename: REV + ':' + f });
const nodeCrypto = require('crypto');
sandbox.__fill = (x, n) => { const b = nodeCrypto.randomBytes(n); for (let i = 0; i < n; i++) x[i] = b[i]; };
vm.runInContext('AX.sodium.setPRNG(__fill)', ctx);


const result = vm.runInContext(`(function (GAPS) {
    var R = AX.responder, DB = AX.swapdb, H = AX.htlc, EO = AX.ethops, TR = AX.trading, O = AX.order, ID = AX.identity;
    var dapp = JSON.parse(${JSON.stringify(old('dapp.conf'))});
    TR.setActive(TR.MXUSDT);
    var makerId = ID.fromSeed('compat-maker', 'usdtswap'), takerId = ID.fromSeed('compat-taker', 'usdtswap');
    var HASH = '0x' + '4e'.repeat(32), MAKER_ETH = '0x' + 'ab'.repeat(20), out = { version: dapp.version, runs: [] };
    var order = O.make(); order.pairs.USDT = O.pair(true, 0, 0, 0); order.pairs.USDT.asks = [O.level(1.01, 1000)];
    // the sealed take notice exactly as a taker posts it (take.send's payload), in a coin at the TAKE sentinel
    var blob = ID.seal(takerId, makerId.publicId(), AX.hex.utf8(JSON.stringify({ to: makerId.publicId(), from: takerId.publicId(), hash: HASH, htlc: '1.3' })));
    GAPS.forEach(function (gap) {
        var now = 1.8e12, block = 1000, contract = null, locks = [], gets = 0;
        R._reset(); R._setNow(function () { return now; });
        DB.getSwap = function (h, cb) { cb(null, null); }; DB.hasEvent = function (h, e, cb) { cb(null, false); };
        DB.getEvents = function (h, cb) { cb(null, []); }; DB.logEvent = function () { var cb = arguments[arguments.length - 1]; cb && cb(null); };
        DB.upsertSwap = function (s, cb) { cb && cb(null); }; DB.allSwaps = function (cb) { cb(null, []); };
        H.tokenBalance = function (t, cb) { cb(new Error('keeper off in this check')); };
        H.myFreeCoins = function (t, cb) { cb(null, [{ coinid: '0xC0', tokenamount: '100000', amount: '100000' }]); };
        H.lockFromCoins = function (p, cb) { locks.push({ hash: p.hashlock, at: now }); cb(null, '0x' + 'e0'.repeat(32)); };
        if (AX.settle) AX.settle.secondEndpointAgrees = function (cid, c, cb) { cb(true); };
        if (AX.otc) AX.otc.allDeals = function (cb) { cb(null, []); };
        EO.make = function () { return { getContract: function (cid, cb) { gets++; cb(null, contract); } }; };
        globalThis.MDS = { log: function () {}, cmd: function (c, cb) {
            if (c.indexOf('coins ') === 0) return cb({ status: true, response: [{ coinid: '0xN0', created: '1000', state: [{ port: 99, data: '0x' + blob }] }] });
            cb({ status: true, response: {} });
        } };
        R.configure({ rpc: { latestBlockTimestamp: function (cb) { cb(null, Math.floor(now / 1000)); } }, ethPriv: '0x' + '11'.repeat(32), ethAddr: MAKER_ETH,
            myMinimaPk: '0x0B0B', myMinimaAddr: 'MxADDR', myIdentity: makerId, getOrder: function () { return order; } });
        var t0 = now, lockedAt = null, polls = 0;
        // poll on every block for up to 5 h; the taker's USDT lock (10 USDT for 9.9 MxUSD at the 1.01 ask) appears at t0 + gap
        while (now - t0 <= 5 * 3600 * 1000 && lockedAt === null) {
            if (contract === null && now - t0 >= gap * 1000)
                contract = { contractId: EO.contractId(HASH), hashlock: HASH, receiver: MAKER_ETH, sender: '0x' + 'cd'.repeat(20), amount: 10000000n,
                    requestAmount: 9900000000000000000n, tokenContract: EO.NET.usdt, timelock: Math.floor(now / 1000) + 7200, minimaPublicKey: '0x' + 'ee'.repeat(32),
                    withdrawn: false, refunded: false, otc: false };
            R.scanIncomingBuys(block, function () {});
            polls++;
            if (locks.length) lockedAt = locks[0].at;
            now += 50000; block++;
        }
        out.runs.push({ gapSeconds: gap, locked: lockedAt !== null, lockedAfterSeconds: lockedAt === null ? null : (lockedAt - t0) / 1000, polls: polls, getContractReads: gets, lockHash: locks.length ? locks[0].hash : null });
    });
    out.incomingTtlSeconds = R.INCOMING_TTL_MS / 1000;
    return JSON.stringify(out, null, 1);
})(${JSON.stringify([5, 60, 600, 1800, 3600, 4 * 3600 - 60, 4 * 3600 + 120])})`, ctx);
console.log(result);
