/* 0.1.83 — a maker's USDT counter-leg that failed (live 30 Nov 2026, 20:10 UTC: three sell locks in 35 s, two answered;
   the third's newContract failed, its row stayed LOCKED with no CPTXN_SENT and no contract on Ethereum, and onSellTake
   dedups on that row, so it was never tried again). Driven through the REAL responder → ethops → ethtx nonce queue
   against a fake Ethereum node that enforces nonces, a pending-cost limit and lost answers. Checks: three locks in one
   poll all get their counter-leg; a provably-unsent failure is retried on the next poll; an unknown outcome is never
   locked twice; a LOCKED row always has CPTXN_SENT or a recorded reason. */
(function () {
    var R = AX.responder, EO = AX.ethops, EH = AX.ethhtlc, ETX = AX.ethtx, DB = AX.swapdb, TR = AX.trading, H = AX.htlc, O = AX.order, D = AX.dec;
    var undo = [];
    function stub(o, n, f) { undo.push([o, n, o[n]]); o[n] = f; }
    var keyWas = TR.active().key, PRIV = '0x' + '11'.repeat(32), ME = AX.eth.addressFromPriv(PRIV), MYPK = '0x' + 'cd'.repeat(32);
    var t = Date.now(), noop = function () {};
    function txHashOf(raw) { return '0x' + AX.hex.to(AX.eth.keccakBytes(AX.hex.from(raw))); }

    // ---------- the fake Ethereum node ----------
    var meta = {}, lastHash = null, node;
    function freshNode() { node = { mined: 100, pool: {}, contracts: {}, landed: {}, sent: {}, plan: [], maxPending: 99, lag: 0, tries: {}, staleEp: null, primaryLags: false, young: 0, tags: [] }; }
    var rpc = {
        endpoints: ['https://a.example', 'https://b.example', 'https://c.example'],
        latestBlockTimestamp: function (cb) { cb(null, Math.floor(t / 1000)); },
        getTransactionCount: function (a, cb) {
            var top = node.mined; for (var n in node.pool) if (Number(n) + 1 > top) top = Number(n) + 1;
            cb(null, BigInt(Math.max(node.mined, top - node.lag)));
        },
        gasPrice: function (cb) { cb(null, 1000000000n); },
        baseFeePerGasOrZero: function (cb) { cb(null, 0n); },
        getBalance: function (a, cb) { cb(null, 1000000000000000000000000n); },   /* 0.1.97: plenty, the ETH reserve is tested in makergas.test.js */ sendRawTransaction: function (raw, cb) {
            var m = meta[raw], how = node.plan.shift() || 'ok';
            if (m.h) node.tries[m.h] = (node.tries[m.h] || 0) + 1;
            function refuse(msg) { var e = new Error('eth_sendRawTransaction failed on all RPCs: ' + msg); e.rejectedByAll = [msg, msg, msg]; cb(e); }
            if (m.nonce < node.mined) return refuse('nonce too low');
            if (node.pool[m.nonce]) return refuse('replacement transaction underpriced');
            if (Object.keys(node.pool).length >= node.maxPending) return refuse('insufficient funds for gas * price + value: overshot 1');
            if (how === 'lost-dropped') return cb(new Error('a.example non-JSON: 504 Gateway Time-out'));
            node.pool[m.nonce] = { h: m.h };
            if (m.h) node.sent[m.h] = (node.sent[m.h] || 0) + 1;
            if (how === 'lost-accepted') return cb(new Error('a.example non-JSON: 504 Gateway Time-out'));
            cb(null, txHashOf(raw));
        },
        callOn: function (ep, method, params, cb) {
            if (method === 'eth_getBlockByNumber') return cb(null, { number: '0x3e8' });
            if (method === 'eth_getTransactionCount') {
                node.tags.push(params[1]);
                // young: the block the last slot was spent in — below it the account nonce still reads one lower (0.1.84 N6)
                var below = node.young && parseInt(params[1], 16) < node.young;
                return cb(null, '0x' + (ep === node.staleEp || below ? node.mined - 1 : node.mined).toString(16));
            }
            if (method === 'eth_call') {
                node.tags.push(params[1]);
                var cid = '0x' + params[0].data.slice(-64);
                return cb(null, '0x' + (node.contracts[cid.toLowerCase()] ? '0'.repeat(24) + ME.slice(2) : '0'.repeat(64)) + '0'.repeat(704));
            }
            cb(new Error('unexpected ' + method));
        }
    };
    /** one block: pool txs mine in nonce order from the account nonce (a gap waits); each newContract makes its contract */
    function mine() {
        while (node.pool[node.mined]) {
            var tx = node.pool[node.mined]; delete node.pool[node.mined];
            if (tx.h) { node.contracts[EO.contractId(tx.h).toLowerCase()] = true; node.landed[tx.h] = (node.landed[tx.h] || 0) + 1; }
            node.mined++;
        }
    }
    function otherInstanceTakes(nonce) { node.pool[nonce] = { h: null }; }   // the page / another host signs from the same wallet

    // ---------- DB + responder wiring ----------
    var evs = [], swaps = {}, notes = [], tick = 0;
    function evsOf(h, ev) { return evs.filter(function (e) { return e.hash === DB.norm(h) && (!ev || e.event === ev); }); }
    stub(DB, 'hasEvent', function (h, ev, cb) { cb(null, evsOf(h, ev).length > 0); });
    stub(DB, 'getEvents', function (h, cb) { cb(null, evsOf(h).slice().reverse()); });
    stub(DB, 'logEvent', function (h, ev, tok, a, note, cb) { evs.push({ hash: DB.norm(h), event: ev, token: tok, amount: a, note: note, date: ++tick }); cb && cb(null); });
    stub(DB, 'allSwaps', function (cb) { cb(null, Object.keys(swaps).map(function (k) { return swaps[k]; })); });
    stub(DB, 'getSwap', function (h, cb) { cb(null, swaps[DB.norm(h)] || null); });
    // as swapdb: `created` stamped when the row is written (same clock as the events' dates, so lastTry can order them)
    stub(DB, 'upsertSwap', function (s, cb) { var c = JSON.parse(JSON.stringify(s)); c.created = c.created || ++tick; swaps[DB.norm(s.hash)] = c; cb && cb(null); });
    stub(DB, 'deleteSwap', function (h, cb) { delete swaps[DB.norm(h)]; cb && cb(null); });
    stub(DB, 'setSwapStatus', function (h, st, cb) { if (swaps[DB.norm(h)]) swaps[DB.norm(h)].status = st; cb && cb(null); });
    stub(EO, 'ensureAllowance', function (o, tok, need, cb) { cb(null, true); });
    var realMake = EO.make;
    stub(EO, 'make', function (r, p, a) {   // the real ethops (newContract → ethtx), with getContract read from the fake node
        var o = realMake(r, p, a);
        o.getContract = function (cid, cb) { cb(null, !node.primaryLags && node.contracts[String(cid).toLowerCase()] ? { owner: ME } : null); };
        o.blockNumber = function (cb) { cb(null, 100n); }; o.balanceOfAt = function (t, b, cb) { cb(null, 10n ** 30n); }; o.getContractAt = function (c, b, cb) { cb(null, null); };   // 0.1.89: the maker's USDT covers every lock here
        return o;
    });
    var realNc = EH.newContract, realSign = AX.eth.signLegacyTx;
    stub(EH, 'newContract', function (s, r, h) { lastHash = DB.norm(h); return realNc.apply(this, arguments); });
    stub(AX.eth, 'signLegacyTx', function (tx) { var raw = realSign.apply(this, arguments); meta[raw] = { nonce: tx.nonce, h: lastHash }; lastHash = null; return raw; });
    if (AX.maker) stub(AX.maker, 'replacedOrders', function () { return []; });

    var order = O.make(); order.pairs.USDT = O.pair(true, 0, 0, 0); order.pairs.USDT.bids = [O.level(0.003, 100000)];
    function reset() {
        freshNode(); evs = []; swaps = {}; notes = []; meta = {};
        TR.loadKey('minima'); AX.peg._reset(); AX.identitywatch._reset(); ETX.resetAll(); ETX.useLock(null, null);
        R._reset(); R._setNow(function () { return t; }); ETX._setNow(function () { return t; });
        EO._setNow(function () { return ++tick; });   // 0.1.91: the reserve step stamps the row's `created` on the events' clock, as swapdb's now() does
        R.configure({ rpc: rpc, ethPriv: PRIV, ethAddr: ME, myMinimaPk: MYPK, myMinimaAddr: 'MxADDR', getOrder: function () { return order; },
            notify: function (a, b) { notes.push(a + ': ' + b); }, onSwapsChanged: noop });
    }
    function lock(id, created, tl) {
        return { coinid: '0xL' + id, tokenid: TR.active().tokenId, amount: '1000', created: String(created),
            state: { '1': '3', '2': '[ETH:' + EO.NET.usdt + ']', '3': String(tl || created + 144), '4': MYPK, '5': '0x' + id.repeat(32), '6': '0x' + 'ab'.repeat(20), '7': 'FALSE' } };
    }
    function h(c) { return DB.norm(c.state['5']); }
    function poll(tip, locks) { t += 61000; locks.forEach(function (c) { R.onSellTake(c, tip, noop); }); }
    /** the invariant: no LOCKED counter-leg row without CPTXN_SENT or a recorded reason */
    function silentLocked() {
        return Object.keys(swaps).filter(function (k) {
            return swaps[k].status === DB.ST_LOCKED && !evsOf(k, DB.EV_CPSENT).length && !evsOf(k, DB.EV_DECLINED).length;
        });
    }

    try {
        // ===== three locks in ONE poll: each gets its counter-leg, three nonces in a row =====
        reset();
        var A = lock('a1', 500), B = lock('a2', 500), Cc = lock('a3', 500);
        poll(501, [A, B, Cc]);
        T.eq('three locks in one poll: three counter-legs sent, nonces 100/101/102', [node.sent[h(A)], node.sent[h(B)], node.sent[h(Cc)], Object.keys(node.pool).sort()], [1, 1, 1, ['100', '101', '102']]);
        T.eq('three locks in one poll: each has CPTXN_SENT', [A, B, Cc].map(function (c) { return evsOf(h(c), DB.EV_CPSENT).length; }), [1, 1, 1]);

        // ===== the live shape: the node takes two pending sends and REFUSES the third (pending cost over the balance) =====
        reset(); node.maxPending = 2;
        poll(501, [A, B, Cc]);
        T.eq('refused third: nothing went out, so NO row is left behind', [node.sent[h(Cc)] || 0, !!swaps[h(Cc)]], [0, false]);
        T.eq('refused third: the reason is recorded once, with the node\'s refusal', evsOf(h(Cc), DB.EV_DECLINED).map(function (e) { return /not sent .*insufficient funds/.test(e.note); }), [true]);
        mine(); poll(502, [A, B, Cc]);
        T.eq('refused third: answered on the NEXT poll, once', [node.sent[h(Cc)], evsOf(h(Cc), DB.EV_CPSENT).length, node.sent[h(A)], node.sent[h(B)]], [1, 1, 1, 1]);
        mine();
        T.eq('refused third: all three contracts exist, one each', [node.landed[h(A)], node.landed[h(B)], node.landed[h(Cc)]], [1, 1, 1]);

        // ===== a nonce taken by the OTHER instance on the same wallet (the pending read lags it) =====
        reset();
        poll(501, [A, B]);                               // nonces 100, 101; the queue's next is 102
        otherInstanceTakes(102); node.lag = 1;           // the page signed 102; this node's "pending" still says 102
        poll(502, [Cc]);
        T.eq('slot taken by the other instance: refused (replacement underpriced), nothing sent, row dropped', [node.sent[h(Cc)] || 0, !!swaps[h(Cc)]], [0, false]);
        poll(503, [Cc]);
        T.eq('slot taken: the next poll signs the NEXT nonce (103) and it goes out', [node.sent[h(Cc)], node.pool[103] && node.pool[103].h], [1, h(Cc)]);

        // ===== unknown outcome, the tx WAS accepted: kept, never sent twice, CPTXN_SENT once it reads back =====
        reset(); node.plan = ['lost-accepted'];
        poll(501, [A]);
        T.eq('unknown outcome: the row stays LOCKED (it is what stops a second lock)', swaps[h(A)] && swaps[h(A)].status, DB.ST_LOCKED);
        var tryEv = evsOf(h(A), DB.EV_CPTRY)[0];
        T.eq('unknown outcome: the attempt is recorded with its nonce and full tx hash', [tryEv && tryEv.amount, /^0x[0-9a-f]{64}$/.test(tryEv && tryEv.note)], ['100', true]);
        T.ok('unknown outcome: a reason is recorded (never silently LOCKED)', silentLocked().length === 0 && evsOf(h(A), DB.EV_DECLINED).length === 1);
        poll(502, [A]); poll(503, [A]);
        T.eq('unknown outcome, still pending: nothing is sent again', node.sent[h(A)], 1);
        mine(); node.primaryLags = true; poll(504, [A]); node.primaryLags = false;
        T.eq('unknown outcome: the nonce is spent but the endpoints still SHOW the contract (the primary lags): nothing sent again', node.sent[h(A)], 1);
        poll(504, [A]);
        T.eq('unknown outcome: once the contract reads back, CPTXN_SENT is recorded (with the attempt tx) and nothing more is sent',
            [evsOf(h(A), DB.EV_CPSENT).length, evsOf(h(A), DB.EV_CPSENT)[0].note === tryEv.note, node.sent[h(A)], node.landed[h(A)]], [1, true, 1, 1]);
        poll(505, [A]); mine();
        T.eq('unknown outcome: never locked twice', node.landed[h(A)], 1);

        // ===== unknown outcome, the tx was LOST: re-locked only once its nonce is provably spent with no contract =====
        reset(); node.plan = ['lost-dropped'];
        poll(501, [B]);
        T.eq('lost tx: the row stays, nothing in any pool', [swaps[h(B)].status, node.sent[h(B)] || 0], [DB.ST_LOCKED, 0]);
        poll(502, [B]); poll(503, [B]);
        T.eq('lost tx, nonce 100 still free: it could still land, so nothing is sent again', node.sent[h(B)] || 0, 0);
        otherInstanceTakes(100); mine();                 // nonce 100 is spent by another tx; no contract for B
        node.staleEp = 'https://b.example'; poll(504, [B]); node.staleEp = null;
        T.eq('lost tx: ONE endpoint showing the nonce spent is not enough (the second still shows it free)', node.sent[h(B)] || 0, 0);
        poll(504, [B]);
        T.eq('lost tx, nonce spent with no contract (two endpoints): locked again at once', [node.sent[h(B)], evsOf(h(B), DB.EV_CPSENT).length], [1, 1]);
        mine();
        T.eq('lost tx: exactly one contract in the end', node.landed[h(B)], 1);

        // ... and when the taker's lock is too close to its timelock by then: never locked, ERROR, with the reason
        reset(); node.plan = ['lost-dropped'];
        var close = lock('a4', 500, 500 + 144);
        poll(501, [close]); otherInstanceTakes(100); mine();
        poll(500 + 144 - 60, [close]);
        T.eq('lost tx, too late to send again: ERROR + ETH_NEVER_LOCKED evidence, nothing sent',
            [swaps[h(close)].status, evsOf(h(close), DB.EV_NEVER_LOCKED).length, node.sent[h(close)] || 0], [DB.ST_ERROR, 1, 0]);
        T.ok('lost tx, too late: the evidence names both endpoints', /a\.example.*b\.example/.test(evsOf(h(close), DB.EV_NEVER_LOCKED)[0].note));

        // ===== a refusal that never clears (0.1.84 N3): never abandoned while the lock leaves time; backs off; gives up once =====
        function declKinds(c) { return evsOf(h(c), DB.EV_DECLINED).map(function (e) { return e.token; }); }
        function lockNotes() { return notes.filter(function (n) { return /^Lock not answered/.test(n); }); }
        reset(); node.maxPending = 0;
        for (var p = 0; p < 10; p++) poll(501 + p, [A]);
        T.eq('always refused (N3): polls a minute apart are all tries (0.1.83 stopped at 6), the reason said once, one notify, no row',
            [node.tries[h(A)], declKinds(A), lockNotes().length, !!swaps[h(A)]], [10, ['retry'], 1, false]);
        reset(); node.maxPending = 0;
        function pollAt(tip, ms) { t += ms; R.onSellTake(A, tip, noop); }
        pollAt(501, 20000); pollAt(502, 20000); pollAt(503, 20000);
        T.eq('backoff (N3): the first ' + R.UNSENT_FAST_TRIES + ' not-sent tries run on every poll', node.tries[h(A)], 3);
        pollAt(504, 20000); pollAt(505, 20000);
        T.eq('backoff (N3): then not again inside a minute of the last try', node.tries[h(A)], 3);
        pollAt(506, 21000);
        T.eq('backoff (N3): …and again once a minute has passed', node.tries[h(A)], 4);
        pollAt(500 + 144 - 71, 61000);
        T.eq('give-up (N4): when the lock leaves under CP_BLOCKS_CHECK, the final reason is recorded once more (retry → gaveup), told once',
            [node.tries[h(A)], declKinds(A), lockNotes().length], [4, ['retry', 'gaveup'], 2]);
        T.ok('give-up: the final reason names the tries and the last refusal', /gave up\. The USDT counter-leg was not sent after 4 tries \(last: .*insufficient funds/.test((evsOf(h(A), DB.EV_DECLINED)[1] || {}).note));
        pollAt(500 + 144 - 70, 61000);
        T.eq('give-up: said once', [declKinds(A).length, lockNotes().length], [2, 2]);

        // ===== B1 (review of 0.1.83, reviewer D2): a lost answer that never reached a node, then another lock in the same poll =====
        // 0.1.83 signed B above the gap and reported it sent: neither ever mined. Now B's send first re-broadcasts A's bytes.
        reset();
        var G1 = lock('c1', 500), G2 = lock('c2', 500);
        node.plan = ['lost-dropped'];
        poll(501, [G1, G2]);
        mine();
        T.eq('gap (B1): the lost tx is re-broadcast before the next send; both contracts land, no gap left',
            [node.landed[h(G1)] || 0, node.landed[h(G2)] || 0, node.mined, Object.keys(node.pool).length], [1, 1, 102, 0]);
        poll(502, [G1, G2]);
        T.eq('gap (B1): the first lock reads back on chain → CPTXN_SENT, nothing sent a third time', [evsOf(h(G1), DB.EV_CPSENT).length, node.sent[h(G1)], node.sent[h(G2)]], [1, 1, 1]);

        // ===== B3 (reviewer D1): a re-lock in flight, and a second pass judges the same lock =====
        function relockInFlight(id, created) {
            reset();
            var c = lock(id, created);
            node.plan = ['lost-dropped'];
            poll(created + 1, [c]);                               // attempt 1: nonce 100, outcome unknown, never arrived
            otherInstanceTakes(100); mine();                      // nonce 100 spent by another tx: attempt 1 can never land
            var held = null, realSend = rpc.sendRawTransaction;
            rpc.sendRawTransaction = function (raw, cb) { held = function () { realSend(raw, cb); }; };
            poll(created + 2, [c]);                               // cantLand proves it → re-lock; attempt 2's broadcast hangs
            rpc.sendRawTransaction = realSend;
            return { c: c, held: function () { held(); } , was: !!held };
        }
        var d1 = relockInFlight('e1', 600);
        T.eq('in flight (B3): the re-lock is broadcasting, no CPTXN_SENT yet', [d1.was, evsOf(h(d1.c), DB.EV_CPSENT).length], [true, 0]);
        poll(603, [d1.c]);                                         // an overlapping pass (the service watchdog) 61 s later
        d1.held(); mine(); mine();
        T.eq('in flight (B3): ONE newContract for the lock after the dead attempt (0.1.83: two), one contract, one CPTXN_SENT',
            [node.sent[h(d1.c)], node.landed[h(d1.c)], evsOf(h(d1.c), DB.EV_CPSENT).length], [1, 1, 1]);
        // a second HOST (no shared reservation; here the reservation has expired): the old attempt's CPTXN_TRY must not be
        // read for the NEW row (events survive deleteSwap)
        var d2 = relockInFlight('e2', 700);
        t += R.INFLIGHT_MAX_MS + 1; R.onSellTake(d2.c, 703, noop);
        d2.held(); mine(); mine();
        T.eq('second host (B3): the dead attempt\'s CPTXN_TRY is not read for the new row → no second newContract',
            [node.sent[h(d2.c)], node.landed[h(d2.c)], evsOf(h(d2.c), DB.EV_CPSENT).length], [1, 1, 1]);

        // B3, the window before the row exists: pass 1 waits on Ethereum chain time, an overlapping pass sees no row yet
        reset();
        var V = lock('f3', 1000), heldTs = [], realTs = rpc.latestBlockTimestamp;
        rpc.latestBlockTimestamp = function (cb) { heldTs.push(cb); };
        poll(1001, [V]); poll(1002, [V]);
        rpc.latestBlockTimestamp = realTs;
        T.eq('in flight before the row (B3): the overlapping pass does not start a second lock', heldTs.length, 1);
        heldTs.forEach(function (cb) { cb(null, Math.floor(t / 1000)); }); mine();
        T.eq('in flight before the row (B3): one newContract, one CPTXN_SENT', [node.sent[h(V)], evsOf(h(V), DB.EV_CPSENT).length], [1, 1]);

        // N5: resolve drops only the row it judged — an overlapping pass that already re-locked (a new row) keeps its row
        reset(); node.plan = ['lost-dropped'];
        var Z = lock('f4', 1100);
        poll(1101, [Z]); otherInstanceTakes(100); mine();
        var heldProof = [], realOn = rpc.callOn;
        rpc.callOn = function (ep, m, prm, cb) { if (m === 'eth_getBlockByNumber' && !heldProof.length) return heldProof.push(function () { realOn(ep, m, prm, cb); }); realOn(ep, m, prm, cb); };
        poll(1102, [Z]);                                           // resolve: the can-never-land proof is still being read
        rpc.callOn = realOn;
        var nz = JSON.parse(JSON.stringify(swaps[h(Z)])); nz.created = ++tick; nz.resId = 'another-pass-' + tick; swaps[h(Z)] = nz;   // meanwhile another pass wrote its own row
        heldProof[0]();
        T.eq('N5: the proof completes but the row is not the one judged → kept, nothing sent', [!!swaps[h(Z)], node.sent[h(Z)] || 0], [true, 0]);

        // ===== N5: a not-sent failure never drops a row another context has recorded CPTXN_SENT for =====
        reset();
        var W = lock('f1', 800), realSend5 = rpc.sendRawTransaction;
        rpc.sendRawTransaction = function (raw, cb) {
            rpc.sendRawTransaction = realSend5;
            DB.logEvent(h(W), DB.EV_CPSENT, 'ETH:' + EO.NET.usdt, '3', '0x' + 'ab'.repeat(32), noop);   // the other context won
            var e = new Error('eth_sendRawTransaction failed on all RPCs'); e.rejectedByAll = ['insufficient funds', 'insufficient funds']; cb(e);
        };
        poll(801, [W]);
        T.eq('N5: the row with a CPTXN_SENT is kept (0.1.83 deleted it)', !!swaps[h(W)], true);

        // ===== N6: the can-never-land proof is read 3 blocks below latest, on both endpoints =====
        reset(); node.plan = ['lost-dropped'];
        var Y = lock('f2', 900);
        poll(901, [Y]); otherInstanceTakes(100); mine();
        node.young = 999; node.tags = [];                          // the slot was spent in block 999; latest is 1000
        poll(902, [Y]);
        T.eq('N6: spent only 1 block below latest → not proven at latest-3, nothing sent again', [node.sent[h(Y)] || 0, evsOf(h(Y), DB.EV_CPSENT).length], [0, 0]);
        T.eq('N6: the nonce read is pinned to latest-3 (0x3e5)', node.tags, ['0x3e5']);
        node.young = 997; node.tags = [];
        poll(903, [Y]);
        T.eq('N6: spent 3 blocks deep → proven, locked again once', [node.sent[h(Y)], evsOf(h(Y), DB.EV_CPSENT).length], [1, 1]);
        T.eq('N6: the proof read nonce + contract at latest-3 on two endpoints', node.tags, ['0x3e5', '0x3e5', '0x3e5', '0x3e5']);

        T.eq('invariant: no LOCKED row anywhere without CPTXN_SENT or a reason', silentLocked(), []);
    } finally {
        for (var i = undo.length - 1; i >= 0; i--) undo[i][0][undo[i][1]] = undo[i][2];
        R._reset(); R._setNow(Date.now); ETX._setNow(Date.now); EO._setNow(Date.now); ETX.resetAll(); R.configure(null); TR.loadKey(keyWas);
    }
})();
