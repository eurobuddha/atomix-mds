/* limits — 0.1.75, the owner's rule (30 Nov 2026: "1 dollar minimum execution, $5 minimum market"; a 0.0077 MxUSD
 * bid was sitting in the book). MAKE FLOOR: a level worth under $5 as its maker's balance backs it is not published,
 * not shown, not routed to. TAKE MINIMUM: a swap worth under $1 is not started by a taker and is declined by a maker.
 * Worth is the USDT side, compared exactly (AX.dec), never as a float product. Boundaries in BOTH markets: MxUSD at a
 * price near 1 and MINIMA at 0.0028. Everything stubbed is restored and every module configured is reset. */
(function () {
    var O = AX.order, B = AX.book, SP = AX.swapplan, E = AX.engine, R = AX.responder, MK = AX.maker, PEG = AX.peg,
        DB = AX.swapdb, H = AX.htlc, EO = AX.ethops, D = AX.dec, TK = AX.take;
    var undo = [];
    function stub(o, n, f) { undo.push([o, n, o[n]]); o[n] = f; }
    function restore() { for (var i = undo.length - 1; i >= 0; i--) undo[i][0][undo[i][1]] = undo[i][2]; undo = []; }
    function H32(b) { return '0x' + b.repeat(32); }

    function book1(pk, bids, asks, mAvail, uAvail, min) {
        var o = O.make(); o.signerPk = pk; o.ts = 1; o.minimaAvail = mAvail; o.usdtAvail = uAvail;
        var p = O.pair(true, 0, 0, min || 0); p.bids = bids; p.asks = asks; O.sanitizePair(p); o.pairs.USDT = p;
        return o;
    }
    function nBids(o) { return O.effectiveBids(o, O.SYM).length; }
    function nAsks(o) { return O.effectiveAsks(o, O.SYM).length; }

    try {
        // ======================= the two numbers, one module =======================
        T.eq('limits: make floor is $5 (AX.order.MAKE_FLOOR_USD)', O.MAKE_FLOOR_USD, '5');
        T.eq('limits: take minimum is $1 (AX.order.TAKE_MIN_USD)', O.TAKE_MIN_USD, '1');

        // ======================= book side: boundaries, both markets =======================
        // MxUSD, ask near 1: 4.882812 × 1.024 = 4.999999488 → 4.999999 hidden; 4.8828125 × 1.024 = 5 exactly → shown
        var mxLo = book1('0xA1', [], [O.level(1.024, 4.882812)], 100, 0), mxAt = book1('0xA2', [], [O.level(1.024, 4.8828125)], 100, 0);
        T.eq('MxUSD ask worth 4.999999 (truncated)', O.levelWorth(mxLo, mxLo.pairs.USDT.asks[0], false), '4.999999');
        T.eq('MxUSD ask worth 4.999999 → hidden', nAsks(mxLo), 0);
        T.eq('MxUSD ask worth exactly 5.000000 → shown', [O.levelWorth(mxAt, mxAt.pairs.USDT.asks[0], false), nAsks(mxAt)], ['5', 1]);
        // MxUSD bid 0.99 × 100 capped by the USDT balance: 4.999999 hidden, 5 shown (the float u/p×p trap does not apply)
        var bLo = book1('0xB1', [O.level(0.99, 100)], [], 0, 4.999999), bAt = book1('0xB2', [O.level(0.99, 100)], [], 0, 5);
        T.eq('MxUSD bid backed by 4.999999 USDT → hidden', nBids(bLo), 0);
        T.eq('MxUSD bid backed by exactly 5 USDT → shown', [O.levelWorth(bAt, bAt.pairs.USDT.bids[0], true), nBids(bAt)], ['5', 1]);
        // MINIMA at 0.0028: 1785.714 × 0.0028 = 4.9999992 → hidden; 1785.7143 × 0.0028 = 5.00000004 → shown
        var miLo = book1('0xC1', [], [O.level(0.0028, 1785.714)], 100000, 0), miAt = book1('0xC2', [], [O.level(0.0028, 1785.7143)], 100000, 0);
        T.eq('MINIMA ask worth 4.999999 → hidden', [O.levelWorth(miLo, miLo.pairs.USDT.asks[0], false), nAsks(miLo)], ['4.999999', 0]);
        T.eq('MINIMA ask worth 5.000000 → shown', [O.levelWorth(miAt, miAt.pairs.USDT.asks[0], false), nAsks(miAt)], ['5', 1]);
        // MINIMA ask capped by the coins the maker holds: 1785.714 MINIMA held under a 10000 level → hidden
        var miCap = book1('0xC3', [], [O.level(0.0028, 10000)], 1785.714, 0);
        T.eq('MINIMA ask capped by a 1785.714 MINIMA balance → hidden', nAsks(miCap), 0);
        var miBid = book1('0xC4', [O.level(0.0028, 10000)], [], 0, 4.999999), miBid5 = book1('0xC5', [O.level(0.0028, 10000)], [], 0, 5);
        T.eq('MINIMA bid backed by 4.999999 / 5 USDT → hidden / shown', [nBids(miBid), nBids(miBid5)], [0, 1]);
        // exact, not float: 44.4 × 0.99 is 43.955999999999996 as a double, 43.956 here
        var ex = book1('0xD1', [], [O.level(0.99, 44.4)], 100, 0);
        T.eq('worth is exact decimal (44.4 × 0.99 = 43.956)', O.levelWorth(ex, ex.pairs.USDT.asks[0], false), '43.956');
        // the owner's case: an old maker's legacy-scalar bid backed by 0.0077 USDT, and a ladder bid of 0.0077 MxUSD
        var old = O.make(); old.signerPk = '0xD2'; old.usdtAvail = 0.0077; old.pairs.USDT = O.pair(true, 0, 0.99, 0);
        T.eq('old maker: legacy scalar bid worth 0.0077 USDT → not shown', nBids(old), 0);
        // 0.1.80: a legacy single-price bid is the whole usdtAvail, compared exactly. As a float size (5 / 0.99) × 0.99 it read
        // 4.999999, so a maker with exactly 5 USDT was hidden at about half of all prices, 0.99 among them
        function legacyBid(u, px) { var o = O.make(); o.signerPk = '0xD5'; o.usdtAvail = u; o.pairs.USDT = O.pair(true, 0, px, 0); return o; }
        T.eq('legacy maker with exactly 5 USDT at 0.99 → shown; at 0.98 and 0.97 too', [nBids(legacyBid(5, 0.99)), nBids(legacyBid(5, 0.98)), nBids(legacyBid(5, 0.97))], [1, 1, 1]);
        T.eq('legacy maker with 4.999999 USDT at 0.99 → hidden; no price → nothing', [nBids(legacyBid(4.999999, 0.99)), nBids(legacyBid(5, 0))], [0, 0]);
        var shown = 0;
        for (var pi = 1; pi <= 2000; pi++) shown += nBids(legacyBid(5, Number((0.5 + pi * 0.001).toFixed(3))));
        T.eq('legacy maker with exactly 5 USDT is shown at every price 0.501 … 2.500', shown, 2000);
        T.eq('the legacy level still carries its whole balance as size at that price', O.effectiveBids(legacyBid(5, 0.99), O.SYM)[0], O.level(0.99, 5 / 0.99));
        var dust = book1('0xD3', [O.level(0.99, 0.0077)], [], 0, 1000);
        T.eq('old maker: a 0.0077 MxUSD ladder bid → not shown', nBids(dust), 0);
        // a value in exponent form (dust or absurd) is never shown
        T.eq('exponent-form size → worth 0', O.levelWorth(book1('0xD4', [], [], 1, 0), O.level(1, 1e-7), false), '0');

        // ======================= one book: every taker path reads the filtered levels =======================
        var real = book1('0xE1', [O.level(0.99, 50)], [O.level(1.01, 50)], 1000, 1000);
        var cheapDust = book1('0xE2', [O.level(1.00, 3)], [O.level(1.00, 3)], 1000, 1000);   // better price, $3 a level
        var bk = { '0xE1': real, '0xE2': cheapDust };
        var q = B.bestMakers(bk, null);
        T.eq('bestMakers skips the better-priced dust maker (bid)', [q.bidMaker && q.bidMaker.signerPk, q.bestBid], ['0xE1', 0.99]);
        T.eq('bestMakers skips the better-priced dust maker (ask)', [q.askMaker && q.askMaker.signerPk, q.bestAsk], ['0xE1', 1.01]);
        T.eq('aggSide (the Market tab rows) has no dust row', [B.aggSide(bk, true, null).length, B.aggSide(bk, false, null).length], [1, 1]);
        T.ok('makerLive false for an all-dust maker (startLeg refuses it)', !B.makerLive(cheapDust, true) && !B.makerLive(cheapDust, false));
        var sw = SP.buildSweepPlan(bk, false, '20', 0.05, null);
        T.ok('sweep never routes to the dust maker', sw.legs.length === 1 && sw.legs[0].maker.signerPk === '0xE1');

        // ---- a level taken down below the floor disappears ----
        var tk = book1('0xF1', [], [O.level(1.01, 100)], 100, 0);
        var bk2 = { '0xF1': tk };
        T.eq('before: the 100 MxUSD ask is in the book', [B.aggSide(bk2, false, null).length, B.bestMakers(bk2, null).askMaker !== null], [1, true]);
        tk.minimaAvail = 4.9;   // republished after takes: 4.9 × 1.01 = 4.949 USDT left
        T.eq('after: taken down to $4.949 → gone from rows, quote and sweep',
            [B.aggSide(bk2, false, null).length, B.bestMakers(bk2, null).askMaker, SP.buildSweepPlan(bk2, false, '2', 0.05, null).legs.length], [0, null, 0]);
        T.ok('after: makerLive false', !B.makerLive(tk, false));

        // ======================= sweep planner: legs under $1 are never emitted =======================
        var one = { '0xG1': book1('0xG1', [O.level(0.0028, 100000)], [O.level(1.01, 100)], 1000, 1000) };
        var pb = SP.buildSweepPlan(one, false, '0.990098', 0.05, null);   // ceil6(0.990098 × 1.01 = 0.99999898) = 0.999999
        T.eq('BUY MxUSD worth 0.999999 → no leg, below-take-min', [pb.legs.length, pb.stopReason, pb.underTakeMin], [0, 'below-take-min', '0.999999']);
        var pb1 = SP.buildSweepPlan(one, false, '0.990099', 0.05, null);  // ceil6(0.99999999) = 1
        T.eq('BUY MxUSD worth 1.000000 → one leg', [pb1.legs.length, pb1.legs[0] && pb1.legs[0].usdt], [1, '1']);
        var ps = SP.buildSweepPlan(one, true, '357.142857', 0, null);    // floor6(357.142857 × 0.0028 = 0.9999999996)
        T.eq('SELL MINIMA worth 0.999999 → no leg, below-take-min', [ps.legs.length, ps.stopReason, ps.underTakeMin], [0, 'below-take-min', '0.999999']);
        var ps1 = SP.buildSweepPlan(one, true, '357.142858', 0, null);   // floor6(1.0000000024) = 1
        T.eq('SELL MINIMA worth 1.000000 → one leg', [ps1.legs.length, ps1.legs[0] && ps1.legs[0].usdt], [1, '1']);
        var two = { '0xG2': book1('0xG2', [], [O.level(1.00, 10)], 10, 0), '0xG3': book1('0xG3', [], [O.level(1.01, 100)], 100, 0) };
        var rem = SP.buildSweepPlan(two, false, '10.5', 0.05, null);       // 10 @ 1.00, then the 0.5 rest = $0.505
        T.eq('a remainder under $1 is not a leg (partial)', [rem.legs.length, rem.legs[0].usdt, rem.partial], [1, '10', true]);

        // ======================= taker start: refused before anything is read, recorded or locked =======================
        var touched = [];
        var rpcSpy = {
            latestBlockTimestamp: function (cb) { touched.push('rpc.time'); cb(null, 1700000000); },
            getBalance: function (a, cb) { touched.push('rpc.balance'); cb(new Error('stop here')); },
            gasPrice: function (cb) { touched.push('rpc.gas'); cb(new Error('stop here')); },
            baseFeePerGasOrZero: function (cb) { cb(null, 0n); }
        };
        stub(AX.mds, 'cmdR', function (c, cb) { touched.push('cmd:' + c); cb(new Error('stop here')); });
        stub(AX.mds, 'netGet', function (u, cb) { touched.push('net'); cb({}); });
        ['insertSecret', 'insertMyHtlc', 'upsertSwap', 'logEvent'].forEach(function (n) { stub(DB, n, function () { touched.push('db.' + n); arguments[arguments.length - 1](null); }); });
        stub(H, 'generateSecret', function (cb) { touched.push('secret'); cb(new Error('stop here')); });
        stub(H, 'lock', function (p, cb) { touched.push('lock'); cb(new Error('stop here')); });
        stub(EO, 'make', function () { touched.push('ethops'); return { allowance: function (t, cb) { touched.push('allowance'); cb(new Error('stop here')); },
            newContract: function () { touched.push('newContract'); } }; });
        stub(TK, 'send', function () { touched.push('takesend'); });
        E.configure({ rpc: rpcSpy, ethPriv: H32('11'), ethAddr: '0x8f3cf7ad23cd3cadbd9735aff958023239c6a063', myMinimaPk: '0x0B0B' });
        var mkr = { mpk: '0xMAKERMPK', eth: '0xMAKERETH', cid: '0x' + 'aa'.repeat(64) };
        function attempt(fn) { touched = []; var out = null; fn(function (e, h) { out = { e: e, h: h }; }); return out; }
        var MSG = 'Not started, nothing was locked. The smallest swap is $1; this one is worth $0.999999.';

        var r1 = attempt(function (cb) { E.startBuy(mkr, 'USDT', '0.999999', '0.990098', false, cb); });
        T.eq('startBuy MxUSD $0.999999 → refused with the exact text', r1 && r1.e && r1.e.message, MSG);
        T.eq('startBuy refused → nothing read, recorded or locked', touched, []);
        var r2 = attempt(function (cb) { E.startSell(mkr, '357.142857', 'USDT', '0.999999', false, cb); });
        T.eq('startSell MINIMA $0.999999 → refused with the exact text', r2 && r2.e && r2.e.message, MSG);
        T.eq('startSell refused → nothing read, recorded or locked', touched, []);
        var r3 = attempt(function (cb) { E.startLeg(mkr, 'USDT', false, '0.4', '0.404', { makerLive: function (cb) { cb(true); } }, cb); });
        T.eq('a sweep leg (startLeg) under $1 → refused, worth shown exactly', [r3.e.message, touched], ['Not started, nothing was locked. The smallest swap is $1; this one is worth $0.404.', []]);
        var r4 = attempt(function (cb) { E.executeOtc({ side: 'SELL', amount: '1', price: '0.999999', peerMinimaPk: '0xP', peerEthAddr: '0xE', peerCommsId: '0xC' }, cb); });
        T.eq('executeOtc under $1 → refused before anything', [r4.e.message, touched], [MSG, []]);
        var r5 = attempt(function (cb) { E.executeOtc({ side: 'BUY', amount: '357.142857', price: '0.0028', peerMinimaPk: '0xP', peerEthAddr: '0xE', peerCommsId: '0xC' }, cb); });
        T.eq('executeOtc MINIMA sell under $1 → refused before anything', [r5.e.message, touched], [MSG, []]);
        var r6 = attempt(function (cb) { E.startBuy(mkr, 'USDT', '1.000000', '0.990099', false, cb); });
        T.ok('startBuy exactly $1.000000 passes the gate (goes on to the gas read)', touched.indexOf('rpc.balance') >= 0 && !(r6 && r6.e && /smallest swap/.test(r6.e.message)));
        var r7 = attempt(function (cb) { E.startSell(mkr, '357.142858', 'USDT', '1', false, cb); });
        T.ok('startSell exactly $1 passes the gate (goes on to the gas read)', touched[0] === 'rpc.balance' && !(r7 && r7.e && /smallest swap/.test(r7.e.message)));
        T.eq('worth: trailing zeros removed, truncated never rounded', [E.takeMinRefusal('0.50'), E.takeMinRefusal('0.9999999')],
            ['Not started, nothing was locked. The smallest swap is $1; this one is worth $0.5.', MSG]);
        T.eq('worth of a non-number is $0 (refused, never started)', E.takeMinRefusal('abc'), 'Not started, nothing was locked. The smallest swap is $1; this one is worth $0.');
        restore(); E.configure(null);

        // ======================= maker responder: accept-gates, both markets =======================
        function sellCoin(recv, give) { return { tokenamount: String(recv), tokenid: AX.trading.USDT_TOKENID, state: { '1': String(give) } }; }
        function buyC(give, recv) { return { requestAmount: D.parseUnits(String(give), 18), amount: D.parseUnits(String(recv), 6), tokenContract: EO.NET.usdt }; }
        function ord(bids, asks, min) { var o = O.make(), p = O.pair(true, 0, 0, min || 0); p.bids = bids; p.asks = asks; o.pairs.USDT = p; return o; }
        var mxBid = ord([O.level(0.99, 100)], []), miBidO = ord([O.level(0.0028, 100000)], []);
        T.eq('responder sell MxUSD: fits the bid but worth $0.999999 → decline', R.acceptTakerSellMinima(mxBid, sellCoin(1.010102, 0.999999)), false);
        T.eq('responder sell MxUSD: worth $1.000000 → accept', R.acceptTakerSellMinima(mxBid, sellCoin(1.010102, 1)), true);
        T.eq('responder sell MINIMA: worth $0.999999 → decline', R.acceptTakerSellMinima(miBidO, sellCoin(357.142858, 0.999999)), false);
        T.eq('responder sell MINIMA: worth $1.000000 → accept', R.acceptTakerSellMinima(miBidO, sellCoin(357.142858, 1)), true);
        var mxAsk = ord([], [O.level(1.01, 100)]), miAsk = ord([], [O.level(0.0028, 100000)]);
        T.eq('responder buy MxUSD: fits the ask but worth $0.999999 → decline', R.acceptTakerBuyMinima(mxAsk, buyC(0.990098, 0.999999)), false);
        T.eq('responder buy MxUSD: worth $1.000000 → accept', R.acceptTakerBuyMinima(mxAsk, buyC(0.990099, 1)), true);
        T.eq('responder buy MINIMA: fits the ask (357.1425 × 0.0028 = 0.999999) but worth $0.999999 → decline', R.acceptTakerBuyMinima(miAsk, buyC(357.1425, 0.999999)), false);
        T.eq('responder buy MINIMA: worth $1.000000 → accept', R.acceptTakerBuyMinima(miAsk, buyC(357.142857, 1)), true);
        var bigMin = ord([O.level(0.99, 100)], [O.level(1.01, 100)], 2);
        T.eq("maker's own larger min still applies (1.5 MxUSD, $1.515, min 2)", [R.acceptTakerBuyMinima(bigMin, buyC(1.5, 1.515)), R.acceptTakerSellMinima(bigMin, sellCoin(1.5, 1.485))], [false, false]);

        // ---- the decline goes through the SAME record + notice path, with the reason text ----
        var evs = [], swaps = {}, sent = [], tick = 0;
        function evsOf(h, ev) { return evs.filter(function (e) { return e.hash === DB.norm(h) && (!ev || e.event === ev); }); }
        stub(DB, 'getEvents', function (h, cb) { cb(null, evsOf(h).slice().reverse()); });
        stub(DB, 'hasEvent', function (h, ev, cb) { cb(null, evsOf(h, ev).length > 0); });
        stub(DB, 'logEvent', function (h, ev, t, a, note, cb) { evs.push({ hash: DB.norm(h), event: ev, note: note, date: ++tick }); cb && cb(null); });
        stub(DB, 'getSwap', function (h, cb) { cb(null, swaps[DB.norm(h)] || null); });
        stub(DB, 'upsertSwap', function (s, cb) { swaps[DB.norm(s.hash)] = s; cb && cb(null); });
        stub(TK, 'notice', function (me, to, from, hash, state, reason, cb) { sent.push({ to: to, hash: hash, state: state, reason: reason }); cb(null); });
        var NOW = 2000000000, contracts = {}, locked = [];
        stub(EO, 'make', function () { return { getContract: function (cid, cb) { cb(null, contracts[cid] || null); } }; });
        stub(H, 'myFreeCoins', function (t, cb) { locked.push('coins'); cb(null, []); });
        stub(H, 'lockFromCoins', function (a, cb) { locked.push('lock'); });
        var makerId = AX.identity.fromSeed('limits-maker', 'usdtswap'), takerId = AX.identity.fromSeed('limits-taker', 'usdtswap');
        R._reset();
        R.configure({ rpc: { latestBlockTimestamp: function (cb) { cb(null, NOW); }, gasPrice: function (cb) { cb(null, 1000000000n); }, baseFeePerGasOrZero: function (cb) { cb(null, 0n); }, getBalance: function (a, cb) { cb(null, 1000000000000000000000000n); } }, ethPriv: H32('11'), ethAddr: '0xME',
            myMinimaPk: '0xMYPK', myMinimaAddr: 'MxADDR', myIdentity: makerId, getOrder: function () { return mxAsk; },
            notify: function () {}, onSwapsChanged: function () {} });
        function contract(h, give, pay) {
            var c = { hashlock: h, contractId: EO.contractId(h), receiver: '0xME', timelock: NOW + 7000, tokenContract: EO.NET.usdt,
                requestAmount: D.parseUnits(String(give), 18), amount: D.parseUnits(String(pay), 6), minimaPublicKey: '0xTAKERPK', withdrawn: false, refunded: false };
            contracts[EO.contractId(h)] = c; return c;
        }
        var hD = H32('e1'), cD = contract(hD, 0.990098, 0.999999);
        R._takerOf()[DB.norm(hD)] = takerId.publicId(); R._htlc13()[DB.norm(hD)] = true;
        var REASON = 'Maker declined: the smallest swap is $1; this one is worth $0.999999.';
        T.eq('buyDeclineReason names the $1 minimum and the exact worth', R.buyDeclineReason(cD, false), REASON);
        var doneD = false; R.processIncomingBuy(hD, 100, NOW, function () { doneD = true; });
        T.ok('under-$1 buy take: next() still called', doneD);
        T.eq('under-$1 buy take: decline recorded with the reason', evsOf(hD, DB.EV_DECLINED).map(function (e) { return e.note; }), [REASON]);
        T.eq('under-$1 buy take: the taker is told ("declined")', sent.length && [sent[0].state, sent[0].to, sent[0].hash, sent[0].reason], ['declined', takerId.publicId(), hD, REASON]);
        T.eq('under-$1 buy take: nothing locked, no swap row', [locked, swaps[DB.norm(hD)] || null], [[], null]);
        // a larger maker minimum wins the reason
        var cM = contract(H32('e2'), 1.5, 1.52);
        mxAsk.pairs.USDT.min = 2;
        T.ok("maker's larger min is the reason given", /below this maker's minimum of 2/.test(R.buyDeclineReason(cM, false)));
        mxAsk.pairs.USDT.min = 0;

        // ---- in flight: a take this maker already began answering is never re-gated ----
        var hF = H32('e3'); contract(hF, 0.5, 0.505); R._takerOf()[DB.norm(hF)] = takerId.publicId(); R._htlc13()[DB.norm(hF)] = true;
        swaps[DB.norm(hF)] = { hash: DB.norm(hF), role: 'RESPONDER', status: 'LOCKED', myLegIsMinima: true };
        R.addIncoming(hF);
        var sentBefore = sent.length, doneF = false; R.processIncomingBuy(hF, 100, NOW, function () { doneF = true; });
        T.ok('in flight (buy): next() called', doneF);
        T.eq('in flight (buy): no decline, no notice, row untouched', [evsOf(hF, DB.EV_DECLINED).length, sent.length - sentBefore, swaps[DB.norm(hF)].status], [0, 0, 'LOCKED']);
        T.ok('in flight (buy): dropped from the incoming queue as before', !R._incoming()[DB.norm(hF)]);
        // sell take already answered (counter-leg sent) → onSellTake returns before any gate or lock
        var hS = H32('e4'), ethCalls = 0;
        evs.push({ hash: DB.norm(hS), event: DB.EV_CPSENT, note: '', date: ++tick });
        restore();   // re-stub only what onSellTake reaches
        stub(DB, 'hasEvent', function (h, ev, cb) { cb(null, evsOf(h, ev).length > 0); });
        stub(DB, 'getSwap', function (h, cb) { cb(null, null); });
        stub(EO, 'make', function () { ethCalls++; return {}; });
        var sellLock = { coinid: '0xS1', tokenid: AX.trading.active().tokenId, tokenamount: '0.5', state: { '1': '0.495', '2': '[ETH:' + EO.NET.usdt + ']', '3': '100000', '4': '0xMYPK', '5': hS, '6': '0xTAKERETH', '7': 'FALSE' } };
        var doneS = false; R.onSellTake(sellLock, 100, function () { doneS = true; });
        T.eq('in flight (sell): already answered → next(), no Ethereum call', [doneS, ethCalls], [true, 0]);
        restore(); R._reset(); R.configure(null);

        // ======================= maker publish: under-floor levels are left out and reported =======================
        var kv = {};
        stub(AX.mds, 'kvGet', function (k, d, cb) { cb(k in kv ? kv[k] : d); });
        stub(AX.mds, 'kvSet', function (k, v, cb) { kv[k] = v; cb && cb(null); });
        stub(AX.mds, 'kvDel', function (k, cb) { delete kv[k]; cb && cb(null); });
        var pubs = [], notes = [];
        stub(B, 'publishFresh', function (me, order, cb) { pubs.push(order); cb(null); });
        stub(H, 'tokenBalance', function (t, cb) { cb(null, { sendable: '100000' }); });   // clampAsks backing read
        MK.resetForReload();
        MK.configure({ identity: { publicId: function () { return '0x' + 'ab'.repeat(64); } }, myMinimaPk: '0xMYPK', ethAddr: '0xETH',
            notify: function (t, b) { notes.push(t + ': ' + b); }, onOrder: function () {} });
        PEG._reset();
        T.eq('floorNote: plural', MK.floorNote(2, true), '2 levels under $5 are not published.');
        T.eq('floorNote: singular', MK.floorNote(1, true), '1 level under $5 is not published.');
        T.eq('floorNote: nothing left out → nothing said', MK.floorNote(0, true), '');
        var NONE = 'Nothing was published: every level of your market is under $5 (size × price, as your balance backs it), so your market is not live.';
        T.eq('floorNote: nothing published', MK.floorNote(3, false), NONE);

        MK.saveConfig({ pegEnable: false, min: 0 }, { bids: [{ p: 0.99, a: 10 }], asks: [{ p: 1.00, a: 4.9 }, { p: 1.01, a: 10 }, { p: 1.02, a: 3 }] }, function () {});
        var info = null; pubs = [];
        MK.publish({ minima: 500, usdt: 500 }, function (e, i) { info = { e: e, i: i }; });
        var pa = pubs[0] && pubs[0].pairs.USDT;
        T.eq('manual: the $4.90 and $3.06 asks are left out', pa && pa.asks.map(function (l) { return [l.p, l.a]; }), [[1.01, 10]]);
        T.eq('manual: the best-ask scalar follows the surviving level', pa && pa.buy, 1.01);
        T.eq('manual: the $9.90 bid is kept', pa && pa.bids.length, 1);
        T.eq('manual: publish reports 2 dropped, live', info && [info.e, info.i], [null, { dropped: 2, live: true }]);

        // the same ladder against balances that back under $5 on every level → the ordinary tombstone, once
        MK.saveConfig({ pegEnable: false, min: 0 }, { bids: [{ p: 0.99, a: 100 }], asks: [{ p: 1.01, a: 10 }] }, function () {});
        pubs = []; notes = []; info = null;
        MK.publish({ minima: 4, usdt: 4.99 }, function (e, i) { info = { e: e, i: i }; });
        T.eq('all under the floor → one tombstone, not a dust order', pubs.length === 1 && [pubs[0].pairs.USDT.en, pubs[0].pairs.USDT.bids.length, pubs[0].pairs.USDT.asks.length], [false, 0, 0]);
        T.eq('all under the floor → reported as nothing published', info && [info.e, info.i], [null, { dropped: 2, live: false }]);
        T.eq('all under the floor → the maker is told why', notes, ['Market withdrawn: ' + NONE]);
        T.ok('all under the floor → the responder answers nothing', (function (c) { return !c || !c.pairs.USDT || !c.pairs.USDT.en; })(MK.currentOrder()));
        pubs = []; notes = []; info = null;
        MK.publish({ minima: 4, usdt: 4.99 }, function (e, i) { info = { e: e, i: i }; });
        T.eq('already withdrawn → nothing posted again (keep-alive cannot spam tombstones)', [pubs.length, notes.length, info && info.i], [0, 0, { dropped: 2, live: false }]);
        pubs = []; info = null;
        MK.publish({ minima: 500, usdt: 500 }, function (e, i) { info = { e: e, i: i }; });
        T.eq('balance back above the floor → live again', [pubs.length, pubs[0] && pubs[0].pairs.USDT.en, info && info.i, MK._state().state.withdrawn], [1, true, { dropped: 0, live: true }, false]);

        // pegged ladder: sizes of 3 MxUSD around a mid of 1 are all under $5
        PEG._setPrice(1.0, 0);
        MK.saveConfig({ pegEnable: true, step: 1, size: 3, levels: 2, reprice: 1, min: 0 }, { bids: [], asks: [] }, function () {});
        pubs = []; info = null;
        MK.publish({ minima: 500, usdt: 500 }, function (e, i) { info = { e: e, i: i }; });
        T.eq('pegged, every rung under $5 → tombstone, nothing live', [pubs.length, pubs[0] && pubs[0].pairs.USDT.en, info && info.i], [1, false, { dropped: 4, live: false }]);
        MK.saveConfig({ pegEnable: true, step: 1, size: 10, levels: 2, reprice: 1, min: 0 }, { bids: [], asks: [] }, function () {});
        pubs = []; info = null;
        MK.publish({ minima: 500, usdt: 500 }, function (e, i) { info = { e: e, i: i }; });
        T.eq('pegged, rungs of 10 → all four published', [pubs.length, pubs[0] && pubs[0].pairs.USDT.asks.length + pubs[0].pairs.USDT.bids.length, info && info.i], [1, 4, { dropped: 0, live: true }]);
    } finally {
        restore(); R._reset(); R.configure(null); E.configure(null); PEG._reset(); MK.resetForReload();
    }
})();
