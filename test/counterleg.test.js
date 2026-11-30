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
    function freshNode() { node = { mined: 100, pool: {}, contracts: {}, landed: {}, sent: {}, plan: [], maxPending: 99, lag: 0, tries: {}, staleEp: null, primaryLags: false }; }
    var rpc = {
        endpoints: ['https://a.example', 'https://b.example', 'https://c.example'],
        latestBlockTimestamp: function (cb) { cb(null, Math.floor(t / 1000)); },
        getTransactionCount: function (a, cb) {
            var top = node.mined; for (var n in node.pool) if (Number(n) + 1 > top) top = Number(n) + 1;
            cb(null, BigInt(Math.max(node.mined, top - node.lag)));
        },
        gasPrice: function (cb) { cb(null, 1000000000n); },
        baseFeePerGasOrZero: function (cb) { cb(null, 0n); },
        sendRawTransaction: function (raw, cb) {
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
            if (method === 'eth_getTransactionCount') return cb(null, '0x' + (ep === node.staleEp ? node.mined - 1 : node.mined).toString(16));
            if (method === 'eth_call') {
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
    stub(DB, 'getSwap', function (h, cb) { cb(null, swaps[DB.norm(h)] || null); });
    stub(DB, 'upsertSwap', function (s, cb) { swaps[DB.norm(s.hash)] = JSON.parse(JSON.stringify(s)); cb && cb(null); });
    stub(DB, 'deleteSwap', function (h, cb) { delete swaps[DB.norm(h)]; cb && cb(null); });
    stub(DB, 'setSwapStatus', function (h, st, cb) { if (swaps[DB.norm(h)]) swaps[DB.norm(h)].status = st; cb && cb(null); });
    stub(EO, 'ensureAllowance', function (o, tok, need, cb) { cb(null, true); });
    var realMake = EO.make;
    stub(EO, 'make', function (r, p, a) {   // the real ethops (newContract → ethtx), with getContract read from the fake node
        var o = realMake(r, p, a);
        o.getContract = function (cid, cb) { cb(null, !node.primaryLags && node.contracts[String(cid).toLowerCase()] ? { owner: ME } : null); };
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

        // ===== a refusal that never clears: bounded retries, the reason said once =====
        reset(); node.maxPending = 0;
        for (var p = 0; p < 10; p++) poll(501 + p, [A]);
        T.eq('always refused: tried MAX_UNSENT_TRIES times, then left (the reason said once, one notify)',
            [node.tries[h(A)], evsOf(h(A), DB.EV_DECLINED).length, notes.filter(function (n) { return /^Lock not answered/.test(n); }).length, !!swaps[h(A)]], [6, 1, 1, false]);

        T.eq('invariant: no LOCKED row anywhere without CPTXN_SENT or a reason', silentLocked(), []);
    } finally {
        for (var i = undo.length - 1; i >= 0; i--) undo[i][0][undo[i][1]] = undo[i][2];
        R._reset(); R._setNow(Date.now); ETX._setNow(Date.now); ETX.resetAll(); R.configure(null); TR.loadKey(keyWas);
    }
})();
