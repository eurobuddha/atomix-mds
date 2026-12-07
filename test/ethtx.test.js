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
            sendRawTransaction: function (raw, cb) {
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
            sendRawTransaction: function (raw, cb) { order.push('send'); cb(null, '0x' + 'ee'.repeat(32)); }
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
        var prices = [];
        AX.eth.signLegacyTx = function (tx) { signed.push(tx.nonce); prices.push(tx.gasPriceWei); k++; return '0x' + ('0000' + tx.nonce.toString(16)).slice(-4) + ('0000' + k.toString(16)).slice(-4); };   // distinct bytes per signing
        ETX._setNow(function () { return t; });
        var pending = 7, mode = [], sent = [];
        var rpc = { url: 'u', getTransactionCount: function (a, cb) { cb(null, BigInt(pending)); }, gasPrice: function (cb) { cb(null, 1000000000n); },
            baseFeePerGasOrZero: function (cb) { cb(null, 0n); },
            sendRawTransaction: function (raw, cb) {
                sent.push(raw);
                var m = mode.shift() || 'ok';
                if (m === 'ok') return cb(null, '0x' + 'ee'.repeat(32));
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
            pending = 9; t += 20000; send(outB);
            T.eq('B1 (b): once the chain is past it the lost tx is not sent again', [sent.length, signed[2]], [4, 9]);

            // (c) the re-broadcast does not go in either: refuse to sign above the gap; heal STALE_MS after the FIRST failure
            ETX.resetAll(); signed = []; sent = []; pending = 7;
            var outC = [], t0 = t; mode = ['lost']; send(outC);
            t = t0 + 50000; mode = ['lost']; send(outC);
            t = t0 + 100000; mode = ['Too Many Requests']; send(outC);
            T.eq('B1 (c): nothing new is signed above a gap that did not fill (0.1.83 signed 8, 9 "OK" behind it)', signed, [7]);
            T.ok('B1 (c): the refusal is ETH_GAP, notSent, names the gapped tx in full', outC[1] && outC[1].gap && outC[1].notSent && /ETH_GAP: .*nonce 7, tx 0x[0-9a-f]{64}\)/.test(outC[1].message));
            T.ok('0.1.88: the re-broadcast gap is worded neutrally (no "next pass", which means nothing in the wallet)', outC[1] && !/next pass/.test(outC[1].message)
                && /Nothing new was signed, so nothing can queue behind it; a later attempt signs once the earlier one is resolved or 120 s old\.$/.test(outC[1].message));
            var nSent = sent.length;
            t = t0 + ETX.STALE_MS; mode = []; send(outC);
            T.eq('B1 (c): the repeated failures did not restart the heal clock: at first failure + STALE_MS the slot is re-used', [signed, typeof outC[3]], [[7, 7], 'string']);
            T.eq('B1 (c) / 0.1.85: an attempt STALE_MS old is not re-broadcast: only the new tx goes out', [sent.length - nSent, sent[sent.length - 1] !== sent[0]], [1, true]);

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

            // (g) 0.1.92 (third review T1): a lock with a deadline whose answer was lost, then the deadline passes. A later
            //     unrelated send must NOT re-broadcast the expired lock's bytes: it takes that nonce itself (filling the gap,
            //     or replacing the expired lock in the pools). 0.1.91 re-broadcast the expired lock first.
            ETX.resetAll(); signed = []; sent = []; pending = 7;
            var outG = [], dl = t + 30000;   // the deadline passes 30 s after the lost answer (inside STALE_MS)
            var lockAuth = function () { return t > dl ? 'the notice-to-lock deadline passed' : null; };
            mode = ['lost'];
            ETX.send(rpc, PRIV, '0xGAP', 1, '0xVault', '0xlock', 0n, 100000n, function (e, h) { outG.push(e || h); }, lockAuth);
            var lockRaw = sent[0];
            t = dl + 1000; mode = []; send(outG);
            T.eq('T1: after its deadline the lost lock is never re-broadcast; the next send signs ITS nonce (7) and fills the gap',
                [sent.indexOf(lockRaw, 1), signed, typeof outG[1]], [-1, [7, 7], 'string']);
            mode = []; send(outG);
            T.eq('T1: the gap is settled: the following send signs 8, and the expired lock is still never sent again',
                [signed[2], sent.filter(function (r) { return r === lockRaw; }).length], [8, 1]);
            // 0.1.93 (fourth review F1): the replacement must OUTBID the expired lock in the pools (+12.5%, rounded up);
            // 0.1.92 signed it at the same quote, which every node refuses as underpriced
            ETX.resetAll(); signed = []; sent = []; prices = []; pending = 7;
            var outH = []; dl = t + 30000; mode = ['lost'];
            ETX.send(rpc, PRIV, '0xGAP', 1, '0xVault', '0xlock2', 0n, 100000n, function (e, h) { outH.push(e || h); }, lockAuth);
            lockRaw = sent[0];
            t = dl + 1000; mode = []; send(outH);
            T.eq('F1: the expired lock (1.125 gwei) is replaced at its nonce at >= its price + 12.5% rounded up (1265625000 wei), not at the same quote',
                [signed, prices[1] >= 1265625000n, prices[1] > prices[0]], [[7, 7], true, true]);
            // underpriced anyway (a node asking more): the expired lock still waits in a pool → its nonce is KEPT, and the
            // next replacement bids above the refused one; 0.1.92 forgot it and signed 8, queued behind the expired lock
            ETX.resetAll(); signed = []; sent = []; prices = []; pending = 7;
            var outI = []; dl = t + 30000; mode = ['lost'];
            ETX.send(rpc, PRIV, '0xGAP', 1, '0xVault', '0xlock3', 0n, 100000n, function (e, h) { outI.push(e || h); }, lockAuth);
            lockRaw = sent[0];
            t = dl + 1000; mode = ['replacement transaction underpriced']; send(outI);
            mode = []; send(outI);
            T.eq('F1: a replacement refused as underpriced keeps the expired lock\'s nonce: the next send replaces it at 7, bidding higher again; the lock is never re-sent',
                [signed, prices[2] > prices[1], !!(outI[1] && outI[1].notSent), typeof outI[2], sent.filter(function (r) { return r === lockRaw; }).length], [[7, 7, 7], true, true, 'string', 1]);
            // "pending" already past its nonce: that may be the expired lock itself in a pool → still replaced, not dropped
            ETX.resetAll(); signed = []; sent = []; prices = []; pending = 7;
            var outJ = []; dl = t + 30000; mode = ['lost'];
            ETX.send(rpc, PRIV, '0xGAP', 1, '0xVault', '0xlock4', 0n, 100000n, function (e, h) { outJ.push(e || h); }, lockAuth);
            pending = 8; t = dl + 1000; mode = []; send(outJ);
            T.eq('F1: a pending count past the expired lock\'s nonce (it may be waiting in a pool) does not drop it: the next send replaces it at 7',
                signed, [7, 7]);
            // "nonce too low" on the replacement: that nonce is MINED → forgotten, and this same send goes out at once above it
            ETX.resetAll(); signed = []; sent = []; prices = []; pending = 7;
            var outK = []; dl = t + 30000; mode = ['lost'];
            ETX.send(rpc, PRIV, '0xGAP', 1, '0xVault', '0xlock5', 0n, 100000n, function (e, h) { outK.push(e || h); }, lockAuth);
            pending = 8; t = dl + 1000; mode = ['nonce too low']; send(outK);
            T.eq('F1: the replacement meets "nonce too low" (mined): the send is signed again at 8 in the same call and goes out',
                [signed, typeof outK[1]], [[7, 7, 8], 'string']);
            // no real send comes: with timers, a zero-value transfer to myself replaces the expired lock at the bump
            ETX.resetAll(); signed = []; sent = []; prices = []; pending = 7;
            var timers = [], hadTimer = Object.prototype.hasOwnProperty.call(globalThis, 'setTimeout'), oldTimer = globalThis.setTimeout, tos = [];
            globalThis.setTimeout = function (fn) { timers.push(fn); };
            var realSign = AX.eth.signLegacyTx;
            AX.eth.signLegacyTx = function (tx) { tos.push(tx.to + ':' + String(tx.value) + ':' + tx.data); return realSign(tx); };
            try {
                dl = t + 30000; mode = ['lost'];
                ETX.send(rpc, PRIV, '0xGAP', 1, '0xVault', '0xlock6', 0n, 100000n, function () {}, lockAuth);
                (timers.shift() || function () {})();  // 30 s: the deadline has not passed → nothing sent, watching again
                var early = sent.length;
                t = dl + 1000; mode = []; (timers.shift() || function () {})();
            } finally { AX.eth.signLegacyTx = realSign; if (hadTimer) globalThis.setTimeout = oldTimer; else delete globalThis.setTimeout; }
            T.eq('F1: no send of mine is coming: once the deadline has passed a zero-value self-transfer replaces the expired lock at its nonce, at the bump',
                [early, signed, tos[1], prices[1] > prices[0]], [1, [7, 7], '0xGAP:0:0x', true]);
        } finally { AX.eth.signLegacyTx = savedSign3; ETX._setNow(function () { return Date.now(); }); ETX.resetAll(); }
    }

    run();
    runAsync();
    runLock();
    runGap();
})();

