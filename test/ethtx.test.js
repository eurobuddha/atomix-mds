/* ethtx — per-address nonce serializer: allocation branches, self-heal, commit-after-broadcast, serialized queue. */
(function () {
    var ETX = AX.ethtx;

    // A controllable fake RPC. pending is a function so a test can advance it; sends can be forced to fail.
    function fakeRpc(getPending, opts) {
        opts = opts || {};
        return {
            sent: [],
            getTransactionCount: function (addr, cb) { cb(null, BigInt(getPending())); },
            gasPrice: function (cb) { cb(null, opts.gp == null ? 1000000000n : opts.gp); },
            baseFeePerGasOrZero: function (cb) { cb(null, opts.baseFee == null ? 0n : opts.baseFee); },
            getBalance: function (a, cb) { cb(null, 1000000000000000000000000n); },   /* 0.1.97: plenty, the ETH reserve is tested in makergas.test.js */ sendRawTransaction: function (raw, cb) {
                if (opts.failNext) { opts.failNext = false; return cb(new Error('broadcast dropped')); }
                this.sent.push(raw); cb(null, '0x' + 'ab'.repeat(31) + (this.sent.length < 16 ? '0' : '') + this.sent.length.toString(16));
            }
        };
    }

    // Capture the nonce the signer sees (stub the real signer so no key material is needed).
    var savedSign = AX.eth.signLegacyTx, nonces = [], gps = [];
    AX.eth.signLegacyTx = function (tx) { nonces.push(tx.nonce); gps.push(tx.gasPriceWei); return '0x' + 'cc'; };

    var PRIV = '0x' + '11'.repeat(32);
    function run() {
        try {
            // 1) cold → alloc = pending; in-sync back-to-back → +1 (pending lags a just-broadcast tx).
            ETX.resetAll(); nonces.length = 0;
            var r1 = fakeRpc(function () { return 5; });
            ETX.send(r1, PRIV, '0xADDR1', 1, '0xTo', '0xdata', 0n, 500000n, function () {});
            ETX.send(r1, PRIV, '0xADDR1', 1, '0xTo', '0xdata', 0n, 500000n, function () {});
            T.eq('cold→pending, then serial +1', nonces.slice(), [5, 6]);

            // 2) an external tx advanced the account → adopt the higher pending.
            ETX.resetAll(); nonces.length = 0;
            var p = 5; var r2 = fakeRpc(function () { return p; });
            ETX.send(r2, PRIV, '0xADDR2', 1, '0xTo', '0xdata', 0n, 500000n, function () {});
            p = 10;
            ETX.send(r2, PRIV, '0xADDR2', 1, '0xTo', '0xdata', 0n, 500000n, function () {});
            T.eq('external advance adopts pending', nonces.slice(), [5, 10]);

            // 3) self-heal: pending stuck behind us past STALE_MS → re-allocate pending (drop the dead nonce).
            ETX.resetAll(); nonces.length = 0;
            var t = 1000; ETX._setNow(function () { return t; });
            var r3 = fakeRpc(function () { return 5; });
            ETX.send(r3, PRIV, '0xADDR3', 1, '0xTo', '0xdata', 0n, 500000n, function () {}); // alloc 5, next 6
            t += ETX.STALE_MS + 1;                                                            // sit stuck too long
            ETX.send(r3, PRIV, '0xADDR3', 1, '0xTo', '0xdata', 0n, 500000n, function () {}); // HEAL → alloc 5 again
            T.eq('stale heal re-allocates pending', nonces.slice(), [5, 5]);
            ETX._setNow(function () { return Date.now(); });

            // 4) commit only after a successful broadcast: a failed send must NOT advance the counter.
            ETX.resetAll(); nonces.length = 0;
            var r4 = fakeRpc(function () { return 7; }, { failNext: true });
            var errs = [];
            ETX.send(r4, PRIV, '0xADDR4', 1, '0xTo', '0xdata', 0n, 500000n, function (e) { errs.push(!!e); });
            ETX.send(r4, PRIV, '0xADDR4', 1, '0xTo', '0xdat2', 0n, 500000n, function (e) { errs.push(!!e); });   // 0.1.85: ANOTHER call (a retry of the same one is answered with the first tx)
            T.eq('failed send errors, next succeeds', errs, [true, false]);
            // 0.1.83: an answer that was LOST may hide a broadcast tx — its nonce is never signed again for another tx
            // (that could replace it); a gap left by a tx that never went out heals by the STALE_MS rule.
            T.eq('an unknown-outcome nonce is NOT reused (7 kept for the lost tx)', nonces.slice(), [7, 8]);
            // ... while a broadcast every endpoint REFUSED went nowhere: notSent, and the nonce is reused
            ETX.resetAll(); nonces.length = 0;
            var r4b = fakeRpc(function () { return 7; }), refused = null, okSend = r4b.sendRawTransaction;
            r4b.sendRawTransaction = function (raw, cb) {
                r4b.sendRawTransaction = okSend; var e = new Error('all refused'); e.rejectedByAll = ['insufficient funds for gas * price + value']; cb(e); };
            ETX.send(r4b, PRIV, '0xADDR4B', 1, '0xTo', '0xdata', 0n, 500000n, function (e) { refused = e; });
            ETX.send(r4b, PRIV, '0xADDR4B', 1, '0xTo', '0xdata', 0n, 500000n, function () {});
            // a failure before the broadcast (no nonce / no gas price) sent nothing either
            var r4c = fakeRpc(function () { return 7; }), pre = null;
            r4c.getTransactionCount = function (a, cb) { cb(new Error('eth_getTransactionCount failed on all RPCs')); };
            ETX.send(r4c, PRIV, '0xADDR4C', 1, '0xTo', '0xdata', 0n, 500000n, function (e) { pre = e; });
            var r4d = fakeRpc(function () { return 7; }), pre2 = null;
            r4d.gasPrice = function (cb) { cb(new Error('eth_gasPrice failed on all RPCs')); };
            ETX.send(r4d, PRIV, '0xADDR4D', 1, '0xTo', '0xdata', 0n, 500000n, function (e) { pre2 = e; });
            T.eq('a failure before the broadcast is notSent (nonce read, gas price read)', [!!(pre && pre.notSent), !!(pre2 && pre2.notSent)], [true, true]);
            T.eq('refused by every endpoint: notSent, the nonce is reused', [!!(refused && refused.notSent), nonces.slice()], [true, [7, 7]]);

            // 5) F5 gas floor (0.1.40): gasPrice floored at base fee +12.5% + a 0.2 gwei tip (was 2× base).
            ETX.resetAll(); gps.length = 0;
            var r5 = fakeRpc(function () { return 0; }, { gp: 1000000000n, baseFee: 5000000000n }); // gp*1.125=1.125gwei < floor 5.825gwei
            ETX.send(r5, PRIV, '0xADDR5', 1, '0xTo', '0xdata', 0n, 500000n, function () {});
            T.eq('gas floored at base+12.5%+tip', String(gps[0]), '5825000000');

            // 5b) 0.1.67 hard ceiling (8000 gwei) after headroom + floor, before signing: a hostile/broken RPC's absurd quote
            //     is refused (nothing signed, nonce untouched); a real spike and the desktop's own highest price still pass.
            function feeCase(gp, baseFee) {
                ETX.resetAll(); gps.length = 0; nonces.length = 0;
                var rr = fakeRpc(function () { return 3; }, { gp: gp, baseFee: baseFee }), out = {};
                ETX.send(rr, PRIV, '0xADDRFEE', 1, '0xTo', '0xdata', 0n, 120000n, function (e, h) { out.e = e; out.h = h; });
                out.signed = gps.length; out.sent = rr.sent.length; return out;
            }
            var GWEI = 1000000000n;
            var hostile = feeCase(100000n * GWEI, 0n);
            T.ok('ceiling: a 100000 gwei quote is refused loudly', hostile.e && hostile.e.feeRefused === true && /ETH_FEE_REFUSED/.test(hostile.e.message));
            T.eq('ceiling: nothing signed or sent', [hostile.signed, hostile.sent], [0, 0]);
            var hostileBase = feeCase(1n * GWEI, 9000n * GWEI);
            T.ok('ceiling: a hostile base fee cannot lift the floor past it', hostileBase.e && hostileBase.e.feeRefused === true && hostileBase.signed === 0);
            var spike = feeCase(1500n * GWEI, 1200n * GWEI);
            T.ok('ceiling: a 1500 gwei spike still signs (claims/refunds near a deadline are not blocked)', !spike.e && spike.signed === 1);
            var desk = feeCase((5000n * GWEI * 170n * 10n) / (100n * 12n), 2500n * GWEI);   // the desktop proxy's High tier at its anchor cap
            T.ok('ceiling: the desktop host highest tier price (7968.749999999 gwei) still signs', !desk.e && desk.signed === 1 && String(gps[0]) === '7968749999999');
            ETX.resetAll(); nonces.length = 0;
            var q = { gp: 100000n * GWEI }, rq = fakeRpc(function () { return 3; }, q);
            ETX.send(rq, PRIV, '0xADDRFEE2', 1, '0xTo', '0xdata', 0n, 120000n, function () {});   // refused
            q.gp = 1n * GWEI;
            ETX.send(rq, PRIV, '0xADDRFEE2', 1, '0xTo', '0xdata', 0n, 120000n, function () {});
            T.eq('ceiling: a refusal consumes no nonce (the next send signs nonce 3)', nonces.slice(), [3]);

            // 5c) 0.1.70: an over-ceiling quote is re-quoted on two OTHER endpoints of the (unchanged) fallback list and the
            //     median of the three is used — one hostile endpoint can neither make us sign an absurd fee nor block a send.
            var FB = AX.ethrpc.FALLBACKS;
            function quoteCase(primary, answers) {   // answers: endpoint → gwei quote | null (down); baseFee 0 everywhere
                ETX.resetAll(); gps.length = 0; nonces.length = 0;
                var rr = fakeRpc(function () { return 4; }, { gp: 100000n * GWEI }), out = { asked: [] };
                rr.url = primary;
                rr.callOn = function (ep, method, params, cb) {
                    if (method === 'eth_gasPrice') out.asked.push(ep);
                    var g = answers[ep];
                    if (g == null) return cb(new Error(ep + ' down'));
                    if (method === 'eth_gasPrice') return cb(null, '0x' + (BigInt(g) * GWEI).toString(16));
                    cb(null, { baseFeePerGas: '0x0' });
                };
                ETX.send(rr, PRIV, '0xADDRQ', 1, '0xTo', '0xdata', 0n, 120000n, function (e, h) { out.e = e; out.h = h; });
                out.signed = gps.slice(); out.sent = rr.sent.length; return out;
            }
            var honest = {}; honest[FB[1]] = 20; honest[FB[2]] = 30;
            var q1 = quoteCase(FB[0], honest);
            T.eq('requote: one hostile endpoint → signs at the median of three (30 gwei +12.5%)', [!!q1.e, q1.signed.map(String), q1.sent], [false, ['33750000000'], 1]);
            T.eq('requote: asks two OTHER fallback endpoints in list order, never the one that quoted', q1.asked, [FB[1], FB[2]]);
            var gap = {}; gap[FB[2]] = 20; gap[FB[4]] = 25;
            var q2 = quoteCase(FB[0], gap);
            T.eq('requote: a down endpoint is skipped for the next one', [!!q2.e, q2.asked.length >= 3, q2.signed.map(String)], [false, true, ['28125000000']]);
            var two = {}; two[FB[1]] = 90000; two[FB[2]] = 20;
            var q3 = quoteCase(FB[0], two);
            T.ok('requote: two of three over the ceiling → still refused, nothing signed', q3.e && q3.e.feeRefused === true && q3.signed.length === 0 && /median/.test(q3.e.message));
            var lone = {}; lone[FB[3]] = 20;
            var q4 = quoteCase(FB[0], lone);
            T.ok('requote: fewer than two other answers → refused (no median of one)', q4.e && q4.e.feeRefused === true && q4.signed.length === 0);
            T.eq('requote: the fallback list itself is untouched (four copies stay in lockstep)', FB.length, 9);
        } finally { AX.eth.signLegacyTx = savedSign; }
    }

    // 6) serialized queue under ASYNC rpc: the 2nd send must not read pending until the 1st has committed.
    function runAsync(done) {
        var savedSign2 = AX.eth.signLegacyTx, nn = [];
        AX.eth.signLegacyTx = function (tx) { nn.push(tx.nonce); return '0x' + 'cc'; };
        ETX.resetAll();
        var released = [];
        var order = [];
        var asyncRpc = {
            sent: 0,
            getTransactionCount: function (addr, cb) { order.push('read'); released.push(function () { cb(null, 5n); }); },
            gasPrice: function (cb) { cb(null, 1000000000n); },
            baseFeePerGasOrZero: function (cb) { cb(null, 0n); },
            getBalance: function (a, cb) { cb(null, 1000000000000000000000000n); },   /* 0.1.97: plenty, the ETH reserve is tested in makergas.test.js */ sendRawTransaction: function (raw, cb) { order.push('send'); cb(null, '0x' + 'ee'.repeat(32)); }
        };
        ETX.send(asyncRpc, '0x' + '11'.repeat(32), '0xASYNC', 1, '0xTo', '0xdata', 0n, 500000n, function () {});
        ETX.send(asyncRpc, '0x' + '11'.repeat(32), '0xASYNC', 1, '0xTo', '0xdata', 0n, 500000n, function () {});
        // Only ONE pending read should be outstanding (2nd send queued behind the busy flag).
        T.eq('queue: only 1 read before release', released.length, 1);
        released[0]();                      // finish send A → pump runs send B → its read is queued
        T.eq('queue: B reads only AFTER A broadcast', order.join(','), 'read,send,read');
        released[1]();                      // finish send B
        T.eq('queue: full order read/send/read/send', order.join(','), 'read,send,read,send');
        T.eq('queue: consecutive nonces, never a collision', nn.slice(), [5, 6]);
        AX.eth.signLegacyTx = savedSign2;
        done && done();
    }

    // 7) cross-instance broadcast lock: lost → BUSY error + no broadcast; won → broadcasts + releases.
    function runLock() {
        var savedSign2 = AX.eth.signLegacyTx;
        AX.eth.signLegacyTx = function () { return '0x' + 'cc'; };
        ETX.resetAll();
        var rLost = fakeRpc(function () { return 3; }), e1 = null;
        ETX.useLock(function (cb) { cb(false); }, function (cb) { cb(); });
        ETX.send(rLost, PRIV, '0xLK1', 1, '0xTo', '0xdata', 0n, 500000n, function (e) { e1 = e; });
        T.ok('lock lost → BUSY error', !!(e1 && e1.busy));
        T.eq('lock lost → no broadcast', rLost.sent.length, 0);
        var rWon = fakeRpc(function () { return 3; }), released = 0, ok = null;
        ETX.useLock(function (cb) { cb(true); }, function (cb) { released++; cb(); });
        ETX.send(rWon, PRIV, '0xLK2', 1, '0xTo', '0xdata', 0n, 500000n, function (e, h) { ok = { e: e, h: h }; });
        T.ok('lock won → broadcast ok', !!(ok && !ok.e && ok.h));
        T.eq('lock won → lock released', released, 1);
        T.eq('lock won → broadcast happened', rWon.sent.length, 1);
        ETX.useLock(null, null);   // restore no-lock for any later tests
        AX.eth.signLegacyTx = savedSign2;
    }

    // 8) 0.1.84 (review of 0.1.83, B1): an unknown-outcome nonce is a possible GAP. Its signed bytes are kept and
    //    re-broadcast first at the next send; the next send signs above it only once those bytes are in a pool; the heal
    //    clock never restarts; and a refusal that proves the endpoint did not take the tx is "not sent", not "unknown".
    function runGap() {
        var savedSign3 = AX.eth.signLegacyTx, signed = [], k = 0, t = 5000000;
        var prices = [], datas = [];
        AX.eth.signLegacyTx = function (tx) { signed.push(tx.nonce); prices.push(tx.gasPriceWei); datas.push(tx.nonce + ':' + tx.data); k++; return '0x' + ('0000' + tx.nonce.toString(16)).slice(-4) + ('0000' + k.toString(16)).slice(-4); };   // distinct bytes per signing
        ETX._setNow(function () { return t; });
        var pending = 7, mode = [], sent = [], minedN = 7, quote = 1000000000n;
        var rpc = { url: 'u', getTransactionCount: function (a, cb) { cb(null, BigInt(pending)); }, gasPrice: function (cb) { cb(null, quote); },
            getMinedCount: function (a, cb) { cb(null, BigInt(minedN)); },
            baseFeePerGasOrZero: function (cb) { cb(null, 0n); },
            getBalance: function (a, cb) { cb(null, 1000000000000000000000000n); },   /* 0.1.97: plenty, the ETH reserve is tested in makergas.test.js */ sendRawTransaction: function (raw, cb) {
                sent.push(raw);
                var m = mode.shift() || 'ok';
                if (m === 'ok') return cb(null, '0x' + 'ee'.repeat(32));
                if (m === 'hang') return;   // the app is killed while these bytes are on the wire: no answer ever
                var e = new Error('eth_sendRawTransaction failed on all RPCs: ' + m);
                e.rejectedByAll = m === 'lost' ? null : [m, m, m];
                cb(e);
            } };
        // 0.1.85: every send is a DIFFERENT call (distinct calldata): a retry of the same call after an unknown outcome is
        // answered with the first tx instead of being signed (test/review84b.test.js), which these fixtures do not exercise
        var dk = 0;
        function send(out) { ETX.send(rpc, PRIV, '0xGAP', 1, '0xTo', '0x' + ('0000' + (++dk).toString(16)).slice(-4), 0n, 100000n, function (e, hsh) { out.push(e ? e : hsh); }); }
        try {
            // (a) the reviewer's endpoint refusals: none of them took the tx → notSent, the nonce is NOT skipped
            ETX.resetAll(); signed = [];
            var refusals = ['rate limit exceeded', 'nonce too high', 'tx fee (1.20 ether) exceeds the configured cap (1.00 ether)', 'Too Many Requests',
                'the method eth_sendRawTransaction does not exist/is not available', 'intrinsic gas too low', 'exceeds block gas limit', 'rlp: malformed'];
            var outA = [];
            refusals.forEach(function (m) { mode = [m]; t += 50000; send(outA); });
            T.eq('B1 (a): every proven refusal is notSent (0.1.83: "unknown", a new nonce each time)', outA.map(function (e) { return !!(e && e.notSent); }), refusals.map(function () { return true; }));
            mode = []; var okA = []; send(okA);
            T.eq('B1 (a): no nonce was skipped: the next good send signs 7', [signed[signed.length - 1], typeof okA[0]], [7, 'string']);
            ETX.resetAll(); signed = []; mode = ['already known']; var kn = []; send(kn);
            T.ok('B1 (a): "already known" stays possibly sent (unknown, nonce kept)', kn[0] && !kn[0].notSent && kn[0].nonce === 7);

            // (b) the reviewer's case: one answer lost, the tx never reached a node; then two more sends
            ETX.resetAll(); signed = []; sent = []; pending = 7;
            var outB = []; mode = ['lost']; send(outB);
            var lostRaw = sent[0];
            t += 20000; mode = []; send(outB);
            T.eq('B1 (b): the next send RE-BROADCASTS the lost bytes first, then signs 8 (the gap is filled)', [sent[1] === lostRaw, signed, typeof outB[1]], [true, [7, 8], 'string']);
            pending = 9; minedN = 9; t += 20000; send(outB);
            T.eq('B1 (b): once the chain has MINED past it the lost tx is not sent again', [sent.length, signed[2]], [4, 9]);
            minedN = 7;

            // (c) the re-broadcast does not go in either: refuse to sign above the gap; heal STALE_MS after the FIRST failure
            ETX.resetAll(); signed = []; sent = []; pending = 7;
            var outC = [], t0 = t; mode = ['lost']; send(outC);
            t = t0 + 50000; mode = ['lost']; send(outC);
            t = t0 + 100000; mode = ['Too Many Requests']; send(outC);
            T.eq('B1 (c): nothing new is signed above a gap that did not fill (0.1.83 signed 8, 9 "OK" behind it)', signed, [7]);
            T.ok('B1 (c): the refusal is ETH_GAP, notSent, names the gapped tx in full', outC[1] && outC[1].gap && outC[1].notSent && /ETH_GAP: .*nonce 7, tx 0x[0-9a-f]{64}\)/.test(outC[1].message));
            T.ok('0.1.88: the re-broadcast gap is worded neutrally (no "next pass", which means nothing in the wallet)', outC[1] && !/next pass/.test(outC[1].message)
                && /Nothing new was signed, so nothing can queue behind it; a later attempt signs once the network has that nonce\.$/.test(outC[1].message));
            var nSent = sent.length;
            t = t0 + 10 * ETX.STALE_MS; mode = ['lost']; send(outC);
            T.eq('0.1.94 (fifth review): an unknown attempt is never given up by age: 20 min later it is still sent again first, and no other call is signed at its nonce (0.1.85-0.1.93: re-used at STALE_MS)',
                [signed, sent.length - nSent, sent[sent.length - 1] === sent[0], !!(outC[3] && outC[3].gap)], [[7], 1, true, true]);
            mode = []; send(outC);
            T.eq('B1 (c): once its bytes are taken, the next send signs above it', signed, [7, 8]);

            // (d) the re-broadcast is answered "nonce too low" everywhere: the slot is spent, sign above it
            ETX.resetAll(); signed = []; sent = []; pending = 7;
            var outD = []; mode = ['lost']; send(outD);
            t += 10000; mode = ['nonce too low']; send(outD);
            T.eq('B1 (d): the gapped slot was spent meanwhile → dropped, the send signs 8', [signed, typeof outD[1]], [[7, 8], 'string']);

            // (e) "already known" on the re-broadcast means it is in a pool: sign above it
            ETX.resetAll(); signed = []; sent = []; pending = 7;
            var outE = []; mode = ['lost']; send(outE);
            t += 10000; mode = ['already known']; send(outE);
            T.eq('B1 (e): re-broadcast "already known" → fine, the send signs 8', [signed, typeof outE[1]], [[7, 8], 'string']);

            // (f) the heal clock (syncAtMs) is not restarted by a taken slot: 0.1.83 set it to now on every failure
            ETX.resetAll(); signed = []; pending = 7;
            var outF = [], t1 = t; mode = []; send(outF);                       // 7 ok, next 8, pending stays 7 (lagging)
            t = t1 + 60000; mode = ['nonce too low']; send(outF);               // 8 refused as taken → skipped (next 9)
            t = t1 + ETX.STALE_MS; mode = []; send(outF);
            T.eq('B1 (f): a skipped slot does not postpone the heal: at STALE_MS after the last sync the send heals to pending', signed, [7, 8, 7]);

            // (g) 0.1.94, fifth review: an unknown attempt is settled only by the chain; no OTHER call is ever signed at its
            //     nonce; its own call may be signed again there at a higher price (a speed-up: whichever mines, it runs once)
            var lockAuth = function () { return t > dl ? 'the notice-to-lock deadline passed' : null; }, dl;
            function onlyLockAt7() { return datas.filter(function (d) { return d.indexOf('7:') === 0; }).every(function (d) { return d === '7:0xlock'; }); }
            // V1: the expired lock sits in a pool (pending 8, mined 7); the next refund must not take 7 nor be lost behind
            // a replacement: the lock's bytes go out again ("already known"), the refund signs 8
            ETX.resetAll(); signed = []; sent = []; prices = []; datas = []; pending = 7; minedN = 7;
            var outG = []; dl = t + 30000; mode = ['lost'];
            ETX.send(rpc, PRIV, '0xGAP', 1, '0xVault', '0xlock', 0n, 100000n, function (e, h) { outG.push(e || h); }, lockAuth);
            pending = 8; t = dl + 1000; mode = ['already known']; send(outG);
            mode = ['lost']; send(outG);   // the refund's own answer is lost too: the lock's tracking is NOT overwritten by it
            T.eq('V1: after its deadline the lost lock is still tracked; the refund signs 8, nothing else is ever signed at 7 (0.1.93: a self-cancel at 7 whose lost reply replaced the lock\'s tracking)',
                [signed, onlyLockAt7(), typeof outG[1]], [[7, 8], true, 'string']);
            pending = 9; minedN = 7; mode = ['already known', 'ok']; send(outG);
            T.eq('V1: a pending count past it does not settle it: the next send still sends the lock\'s bytes first, and signs above both',
                [sent[sent.length - 2] === sent[0], signed[signed.length - 1], onlyLockAt7()], [true, 9, true]);
            minedN = 8; pending = 10; mode = []; var nS = sent.length; send(outG);
            T.eq('(3): once the chain has mined nonce 7 the lock\'s tracking is cleared: nothing is re-sent, the send signs the next nonce',
                [sent.length - nS, signed[signed.length - 1]], [1, 10]);
            // V2: an unknown attempt priced at 7,875,000,000,000 wei (just under the ceiling); quotes fall back to normal.
            // Nothing pins later sends above the ceiling: they sign at today's price, before and after the nonce mines.
            ETX.resetAll(); signed = []; sent = []; prices = []; datas = []; pending = 7; minedN = 7;
            quote = 7000000000000n; var outV = []; mode = ['lost']; dl = t + 30000;
            ETX.send(rpc, PRIV, '0xGAP', 1, '0xVault', '0xhigh', 0n, 100000n, function (e, h) { outV.push(e || h); }, lockAuth);
            t = dl + 1000; quote = 1000000000n; mode = ['already known']; send(outV);
            minedN = 8; pending = 9; mode = []; send(outV);
            T.eq('V2: an unknown attempt near the fee ceiling never blocks later sends: both sign at today\'s 1125000000 wei (0.1.93: a floor of 8859375000000 wei, above the ceiling, refused every send)',
                [String(prices[0]), typeof outV[1], typeof outV[2], prices.slice(1).map(String)], ['7875000000000', 'string', 'string', ['1125000000', '1125000000']]);
            // the speed-up: hours later the price has risen above what the lost lock paid; its OWN call is signed again at
            // nonce 7 at max(today, its price + 12.5%); the withdraw signs 8. A retry of the lock's call is answered with it.
            ETX.resetAll(); signed = []; sent = []; prices = []; datas = []; pending = 7; minedN = 7; quote = 1000000000n;
            var outS = []; mode = ['lost'];
            ETX.send(rpc, PRIV, '0xGAP', 1, '0xVault', '0xlock', 0n, 100000n, function (e, h) { outS.push(e || h); });
            quote = 4000000000n; t += 3600000; mode = []; send(outS);
            T.eq('0.1.94: a lost attempt that today\'s price has outgrown is sped up: its own call again at 7 at 4500000000 wei, then the new send at 8',
                [datas, String(prices[1]), sent.indexOf(sent[0], 1)], [['7:0xlock', '7:0xlock', '8:0x' + ('0000' + dk.toString(16)).slice(-4)], '4500000000', -1]);
            mode = []; ETX.send(rpc, PRIV, '0xGAP', 1, '0xVault', '0xlock', 0n, 100000n, function (e, h) { outS.push(e || h); });
            T.eq('0.1.94: a retry of that same call is answered with the sped-up tx and signs nothing', [outS[2], signed.length], [sent[1] && ('0x' + AX.hex.to(AX.eth.keccakBytes(AX.hex.from(sent[1])))), 3]);

            // X1 (sixth review, part 2): the sped-up copy is refused everywhere ("insufficient funds" at the higher price);
            // the ORIGINAL bytes, which the wallet can pay, go out in the same pass and the withdraw signs 8
            ETX.resetAll(); signed = []; sent = []; prices = []; datas = []; pending = 7; minedN = 7; quote = 1000000000n;
            var outX = []; mode = ['lost'];
            ETX.send(rpc, PRIV, '0xGAP', 1, '0xVault', '0xlock', 0n, 100000n, function (e, h) { outX.push(e || h); });
            quote = 4000000000n; t += 3600000; mode = ['insufficient funds for gas * price + value', 'ok', 'ok']; send(outX);
            T.eq('X1: a sped-up copy refused for funds → the original bytes go out, then the withdraw signs 8 (0.1.94: ETH_GAP, nothing signed, for every later send)',
                [sent.length, sent[1] !== sent[0], sent[2] === sent[0], signed[signed.length - 1], typeof outX[1]], [4, true, true, 8, 'string']);
            // and with the original refused too (the wallet cannot pay even that), it stays a gap: nothing else at 7 or above
            ETX.resetAll(); signed = []; sent = []; datas = []; pending = 7; minedN = 7; quote = 1000000000n;
            var outX2 = []; mode = ['lost'];
            ETX.send(rpc, PRIV, '0xGAP', 1, '0xVault', '0xlock', 0n, 100000n, function (e, h) { outX2.push(e || h); });
            quote = 4000000000n; mode = ['insufficient funds for gas * price + value', 'insufficient funds for gas * price + value']; send(outX2);
            T.eq('X1: original refused as well → ETH_GAP, only the lock\'s own call was ever signed at 7, nothing above it',
                [sent.length, !!(outX2[1] && outX2[1].gap), signed, onlyLockAt7()], [3, true, [7, 7], true]);

            // limit (a), sixth review part 2: an unknown attempt survives a restart. Its nonce and bytes are stored BEFORE the
            // broadcast and reloaded on first use, so after the restart its bytes go out first and the next call signs 8.
            var kvs = {}, rowAtBroadcast = null, failSet = false, store = {
                kvSet: function (k, v, cb) { if (failSet) return cb(new Error('sql failed: Database is closed')); kvs[k] = String(v); cb(null); },
                kvDel: function (k, cb) { delete kvs[k]; cb && cb(null); },
                sql: function (q, cb) { var m = /^SELECT k, v FROM ax_kv WHERE k LIKE '(.*)%'$/.exec(q), rows = [];
                    if (!m) return cb({ status: false, error: 'unexpected sql ' + q });
                    Object.keys(kvs).forEach(function (k) { if (k.indexOf(m[1].split("''").join("'")) === 0) rows.push({ K: k, V: kvs[k] }); }); cb({ status: true, rows: rows }); } };
            if (ETX.useStore) ETX.useStore(store);
            var realSend = rpc.sendRawTransaction;
            rpc.sendRawTransaction = function (raw, cb) { if (rowAtBroadcast === null) rowAtBroadcast = Object.keys(kvs).filter(function (k) { return JSON.parse(kvs[k]).raw === raw; }).length; realSend(raw, cb); };
            ETX.resetAll(); signed = []; sent = []; datas = []; pending = 7; minedN = 7; quote = 1000000000n;
            var outR = []; mode = ['lost'];
            ETX.send(rpc, PRIV, '0xGAP', 1, '0xVault', '0xlock', 0n, 100000n, function (e, h) { outR.push(e || h); });
            T.eq('limit (a): the attempt is in the store before its broadcast', rowAtBroadcast, 1);
            ETX.resetAll();                                                   // restart: memory gone, the store stays
            mode = ['already known', 'ok']; send(outR);
            T.eq('limit (a): after a restart the unknown lock\'s bytes go out first and the withdraw signs 8; nothing else is ever signed at 7 (0.1.94: the withdraw took 7)',
                [sent[1] === sent[0], signed, onlyLockAt7(), typeof outR[1]], [true, [7, 8], true, 'string']);
            T.eq('limit (a): a clear send leaves no row; the unknown one stays', Object.keys(kvs).map(function (k) { return k.split('_').pop(); }), ['7']);
            minedN = 9; pending = 9; ETX.resetAll(); mode = []; send(outR);
            T.eq('limit (a): once the chain mined past it, the row goes and nothing is re-sent', [Object.keys(kvs).length, signed[signed.length - 1], sent.length, sent[3] !== sent[0]], [0, 9, 4, true]);
            failSet = true; var nS2 = sent.length; send(outR);
            T.ok('limit (a): an attempt that cannot be stored is not broadcast (notSent, ETH_STORE)', sent.length === nS2 && outR[3] && outR[3].notSent && /^ETH_STORE/.test(outR[3].message));
            rpc.sendRawTransaction = realSend;
            // X2 support: before(info, go) is told the full hash and nonce after signing, before the broadcast; an error stops it
            failSet = false; ETX.resetAll(); kvs = {}; signed = []; sent = []; pending = 12; minedN = 12; mode = [];
            var seen = [], outB4 = [];
            ETX.send(rpc, PRIV, '0xGAP', 1, '0xTo', '0xpay', 0n, 100000n, function (e, h) { outB4.push(e || h); }, null,
                function (info, go) { seen.push([info.nonce, info.hash, sent.length]); go(null); });
            ETX.send(rpc, PRIV, '0xGAP', 1, '0xTo', '0xpay2', 0n, 100000n, function (e, h) { outB4.push(e || h); }, null,
                function (info, go) { go(new Error('record refused')); });
            T.eq('X2: before() gets nonce 12 and the full tx hash ahead of the broadcast; a refusal there sends nothing (notSent)',
                [seen[0][0], seen[0][1] === '0x' + AX.hex.to(AX.eth.keccakBytes(AX.hex.from(sent[0]))), seen[0][2], sent.length, !!(outB4[1] && outB4[1].notSent), Object.keys(kvs).length],
                [12, true, 0, 1, true, 0]);

            // X1-R (0.1.96, verify of the sixth review): the original bytes are kept for good beside the fee-bumped copy, and
            // go out whenever that copy is not clearly accepted: refused, silent (one endpoint timed out / answered HTML),
            // or never answered because the app was killed, also after a restart
            var FUNDS = 'insufficient funds for gas * price + value', rowOf = function () { var ks = Object.keys(kvs); return ks.length === 1 ? JSON.parse(kvs[ks[0]]) : null; };
            ETX.resetAll(); kvs = {}; signed = []; sent = []; datas = []; pending = 7; minedN = 7; quote = 1000000000n;
            var outY = []; mode = ['lost'];
            ETX.send(rpc, PRIV, '0xGAP', 1, '0xVault', '0xlock', 0n, 100000n, function (e, h) { outY.push(e || h); });
            quote = 4000000000n; mode = ['lost', 'ok', 'ok']; send(outY);
            T.eq('X1-R (a): the sped-up copy gets no clear answer (one endpoint silent) → the original bytes go out too, the withdraw signs 8 (0.1.95: ETH_GAP, the original dropped)',
                [sent.length, sent[1] !== sent[0], sent[2] === sent[0], signed, typeof outY[1], onlyLockAt7()], [4, true, true, [7, 7, 8], 'string', true]);
            T.eq('X1-R: the stored row keeps the ORIGINAL bytes and the sped-up copy beside them', [rowOf().raw === sent[0], rowOf().bump && rowOf().bump.raw === sent[1]], [true, true]);
            // restart: both silent first (a gap), then after the restart with the quote back down the copy is refused for funds,
            // the original is in a pool, and the withdraw signs 8
            ETX.resetAll(); kvs = {}; signed = []; sent = []; datas = []; pending = 7; minedN = 7; quote = 1000000000n;
            var outZ = []; mode = ['lost'];
            ETX.send(rpc, PRIV, '0xGAP', 1, '0xVault', '0xlock', 0n, 100000n, function (e, h) { outZ.push(e || h); });
            quote = 4000000000n; mode = ['lost', 'lost']; send(outZ);
            var gapZ = !!(outZ[1] && outZ[1].gap), origZ = sent[0], bumpZ = sent[1];
            ETX.resetAll(); quote = 1000000000n; mode = [FUNDS, 'already known', 'ok']; send(outZ);
            T.eq('X1-R (restart): after a restart the stored sped-up copy and then the original go out; the withdraw signs 8 (0.1.95: the row held only the copy, ETH_GAP for good)',
                [gapZ, sent.slice(3, 5), signed[signed.length - 1], typeof outZ[2], rowOf().raw === origZ, rowOf().bump], [true, [bumpZ, origZ], 8, 'string', true, null]);
            // killed while the sped-up copy is on the wire; after the restart every endpoint refuses that copy for funds
            ETX.resetAll(); kvs = {}; signed = []; sent = []; datas = []; pending = 7; minedN = 7; quote = 1000000000n;
            var outK = []; mode = ['lost'];
            ETX.send(rpc, PRIV, '0xGAP', 1, '0xVault', '0xlock', 0n, 100000n, function (e, h) { outK.push(e || h); });
            quote = 4000000000n; mode = ['hang']; send(outK);
            var origK = sent[0], bumpK = sent[1];
            ETX.resetAll(); quote = 1000000000n; mode = [FUNDS, 'ok', 'ok']; send(outK);
            T.eq('X1-R (crash): killed mid-broadcast of the sped-up copy; after the restart the original bytes go out and the withdraw signs 8 (0.1.95: ETH_GAP)',
                [outK.length, sent.slice(2, 4), signed[signed.length - 1], typeof outK[0] === 'object', typeof outK[1], onlyLockAt7()], [2, [bumpK, origK], 8, true, 'string', true]);
            // a retry of the same call, once the chain mined past it, looks up the sped-up copy too: it may be the one that mined
            ETX.resetAll(); kvs = {}; signed = []; sent = []; datas = []; pending = 7; minedN = 7; quote = 1000000000n;
            var outL = [], hashOf = function (r) { return '0x' + AX.hex.to(AX.eth.keccakBytes(AX.hex.from(r))); };
            rpc.endpoints = ['a']; rpc.callOn = function (ep, m, p, cb) { cb(null, sent[1] && p[0] === hashOf(sent[1]) ? { hash: p[0] } : null); };
            mode = ['lost'];
            ETX.send(rpc, PRIV, '0xGAP', 1, '0xVault', '0xlock', 0n, 100000n, function (e, h) { outL.push(e || h); });
            quote = 4000000000n; mode = ['lost', 'ok', 'ok']; send(outL);
            minedN = 9; pending = 9; var nL = signed.length;
            ETX.send(rpc, PRIV, '0xGAP', 1, '0xVault', '0xlock', 0n, 100000n, function (e, h) { outL.push(e || h); });
            T.eq('X1-R: a retry of the lock\'s call after nonce 7 mined is answered with the sped-up copy\'s hash, nothing signed (0.1.95: only the original was looked up, so it signed again)',
                [outL[2], signed.length - nL], [hashOf(sent[1]), 0]);
            delete rpc.endpoints; delete rpc.callOn;
        } finally { AX.eth.signLegacyTx = savedSign3; ETX._setNow(function () { return Date.now(); }); ETX.resetAll(); if (ETX.useStore) ETX.useStore(null); }
    }

    run();
    runAsync();
    runLock();
    runGap();
})();

