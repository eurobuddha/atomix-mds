/* 0.1.83 — incident 30 Nov 2026 (the owner's own pegged maker). A taker sold 4 x 5000 MINIMA into the bids of the order
   at block 2447553, locking at 2447554/56/58/60, while the peg re-priced at 2447556 and 2447566. Judged against its
   CURRENT order only, the maker never answered locks 1 and 2 (lock 2 missed 0.0029106 by float noise: the new order
   published 0.0029105999999999997). Now: (1) a lock priced on one of the maker's own orders REPLACED by another live
   order is honoured when its coin was created at most HONOUR_GRACE_BLOCKS after the replacing publish started, each
   replaced level at most once; any withdraw / halt / switch / pause clears that history; (2) every published price is a
   clean decimal; (3) a ladder sell lock not answered is recorded and notified once per hash. Real maker + responder. */
(function () {
    var R = AX.responder, MK = AX.maker, O = AX.order, D = AX.dec, EO = AX.ethops, DB = AX.swapdb, TR = AX.trading,
        H = AX.htlc, B = AX.book, PEG = AX.peg, IW = AX.identitywatch, SP = AX.swapplan;
    var undo = [];
    function stub(o, n, f) { undo.push([o, n, o[n]]); o[n] = f; }
    function H32(s) { return '0x' + s.repeat(32); }
    var keyWas = TR.active().key, ethFirstWas = H.ETH_FIRST_PAUSED;
    var MYPK = '0x' + 'cd'.repeat(32), NOW = Math.floor(Date.now() / 1000), noop = function () {};

    // ---------- one maker + responder, everything that leaves the process stubbed (synchronous) ----------
    var kv = {}, evs = [], swaps = {}, locked = {}, notes = [], pubs = [], buys = [], paused = false, tick = 0;
    function reset() {
        kv = {}; evs = []; swaps = {}; locked = {}; notes = []; pubs = []; buys = []; paused = false;
        TR.loadKey('minima'); PEG._reset(); IW._reset(); R._reset(); R._resetKeeper();
        MK.resetForReload(); MK._resetBalanceWatch();
        MK.configure({ identity: { publicId: function () { return '0x' + 'ab'.repeat(64); } }, myMinimaPk: MYPK, ethAddr: '0xMAKERETH',
            notify: noop, onOrder: noop });
        R.configure({ rpc: { latestBlockTimestamp: function (cb) { cb(null, NOW); }, gasPrice: function (cb) { cb(null, 1000000000n); }, baseFeePerGasOrZero: function (cb) { cb(null, 0n); }, getBalance: function (a, cb) { cb(null, 1000000000000000000000000n); } }, ethPriv: H32('11'), ethAddr: '0xMAKERETH',
            myMinimaPk: MYPK, myMinimaAddr: 'MxADDR', getOrder: function () { return paused ? null : MK.currentOrder(); },
            notify: function (t, b) { notes.push(t + ': ' + b); }, onSwapsChanged: noop });
    }
    function evsOf(h, ev) { return evs.filter(function (e) { return e.hash === DB.norm(h) && (!ev || e.event === ev); }); }
    stub(AX.mds, 'kvGet', function (k, d, cb) { cb(k in kv ? kv[k] : d); });
    stub(AX.mds, 'kvSet', function (k, v, cb) { kv[k] = v; cb && cb(null); });
    stub(AX.mds, 'kvDel', function (k, cb) { delete kv[k]; cb && cb(null); });
    stub(DB, 'hasEvent', function (h, ev, cb) { cb(null, evsOf(h, ev).length > 0); });
    stub(DB, 'getEvents', function (h, cb) { cb(null, evsOf(h).slice().reverse()); });
    stub(DB, 'logEvent', function (h, ev, t, a, note, cb) { evs.push({ hash: DB.norm(h), event: ev, token: t, note: note, date: ++tick }); cb && cb(null); });
    stub(DB, 'allSwaps', function (cb) { cb(null, Object.keys(swaps).map(function (k) { return swaps[k]; })); });
    stub(DB, 'getSwap', function (h, cb) { cb(null, swaps[DB.norm(h)] || null); });
    stub(DB, 'upsertSwap', function (s, cb) { swaps[DB.norm(s.hash)] = s; cb && cb(null); });
    stub(DB, 'deleteSwap', function (h, cb) { delete swaps[DB.norm(h)]; cb && cb(null); });
    stub(EO, 'ensureAllowance', function (o, t, n, cb) { cb(null, true); });
    var contracts = {};
    stub(EO, 'make', function () { return { blockNumber: function (cb) { cb(null, 100n); }, balanceOfAt: function (t, b, cb) { cb(null, 10n ** 30n); }, getContractAt: function (c, b, cb) { cb(null, null); }, 
        newContract: function (mpk, recv, h, tl, tok, sell, req, otc, cb) { locked[DB.norm(h)] = (locked[DB.norm(h)] || 0) + 1; cb(null, '0x' + 'f0'.repeat(32)); },
        getContract: function (cid, cb) { cb(null, contracts[cid] || null); } }; });
    stub(H, 'tokenBalance', function (t, cb) { cb(new Error('not read in this test')); });   // wallet keeper: no plan
    stub(H, 'myFreeCoins', function (t, cb) { cb(null, [{ coinid: '0xC0', tokenamount: '100000' }]); });
    stub(H, 'lockFromCoins', function (p, cb) { buys.push(p.hashlock); cb(null, '0x' + 'e0'.repeat(32)); });
    stub(B, 'publishFresh', function (me, order, cb) { pubs.push(order); cb(null); });   // the order exactly as built (no cleaning)
    if (AX.otc) stub(AX.otc, 'allDeals', function (cb) { cb(null, []); });
    if (AX.settle) stub(AX.settle, 'secondEndpointAgrees', function (cid, c, cb) { cb(true); });

    function lv(list) { return list.map(function (p) { return { p: p, a: 5000 }; }); }
    /** publish a manual ladder through the real maker.publish (bids/asks: price lists, 5000 each) */
    function pub(bids, asks) {
        var err = 'pending';
        MK.saveConfig({ pegEnable: false, min: 0 }, { bids: lv(bids || []), asks: lv(asks || []) }, noop);
        MK.publish({ minima: 100000, usdt: 100000 }, function (e) { err = e; });
        return err;
    }
    /** a taker's Minima HTLC sell lock addressed to my key */
    function lock(id, created, give, recv) {
        return { coinid: '0xL' + id, tokenid: TR.active().tokenId, amount: String(recv || 5000), created: String(created),
            state: { '1': String(give), '2': '[ETH:' + EO.NET.usdt + ']', '3': String(created + 144), '4': MYPK, '5': H32(id), '6': '0xTAKERETH', '7': 'FALSE' } };
    }
    /** one service poll at `tip`: settle's Minima scan routes each visible lock to onSellTake, then the TAKE scan */
    function poll(tip, visible) {
        (visible || []).forEach(function (c) { R.onSellTake(c, tip, noop); });
        R.scanIncomingBuys(tip, noop);
    }
    function declNotes() { return notes.filter(function (n) { return n.indexOf('Lock not answered: ') === 0; }); }
    function answered(c) { return locked[DB.norm(H.stateAt(c, 5))] || 0; }

    var O1 = [0.0029403, 0.0029106, 0.0028809, 0.0028512];                                     // chain, order at 2447553
    var O2 = [0.0029105999999999997, 0.0028812, 0.0028518, 0.0028223999999999996];             // chain (first two), at 2447556
    var O3 = [0.0028809, 0.0028518000000000003, 0.0028226999999999996, 0.0027936];             // chain (first two), at 2447566
    try {
        // ======================= the incident, as it happened (a lock is seen 2 blocks after its coin) =======================
        reset();
        var L1 = lock('a1', 2447554, '14.7015'), L2 = lock('a2', 2447556, '14.553'), L3 = lock('a3', 2447558, '14.4045'), L4 = lock('a4', 2447560, '14.256');
        poll(2447552); T.eq('incident: O1 published', pub(O1), null);
        poll(2447555); T.eq('incident: O2 published (the peg re-priced)', pub(O2), null);
        T.eq('incident: O1 is history, replaced at the tip its replacing publish started at', MK.replacedOrders().map(function (h) { return h.replacedAtBlock; }), [2447555]);
        T.eq('incident: lock 1 does not fit the current order (0.0029403 above its top bid)', R.acceptTakerSellMinima(MK.currentOrder(), L1), false);
        T.eq('incident: lock 2 does not fit the current order (14.553 > 5000 x 0.0029105999999999997)', R.acceptTakerSellMinima(MK.currentOrder(), L2), false);
        poll(2447556, [L1]);
        poll(2447558, [L1, L2]);
        poll(2447560, [L1, L2, L3]);
        poll(2447562, [L1, L2, L3, L4]);
        poll(2447565, [L1, L2, L3, L4]); T.eq('incident: O3 published', pub(O3), null);
        for (var t = 2447566; t <= 2447590; t += 2) poll(t, [L1, L2, L3, L4]);
        T.eq('incident: ALL FOUR locks answered, each exactly once', [answered(L1), answered(L2), answered(L3), answered(L4)], [1, 1, 1, 1]);
        T.eq('incident: no decline recorded, no "not answered" notice', [evs.filter(function (e) { return e.event === DB.EV_DECLINED; }).length, declNotes().length], [0, 0]);
        // 0.1.84 (item 9): kept HONOUR_GRACE_BLOCKS + HONOUR_KEEP_BLOCKS (12 + 60) after the replace, then gone
        T.eq('incident: the history is still held 12 blocks after the replace (item 9: kept 12 + 60)', MK.replacedOrders().length, 2);
        poll(2447565 + 72); T.eq('incident: O2 is still held at replacedAtBlock + 72', MK.replacedOrders().length, 1);
        poll(2447565 + 73); T.eq('incident: the history is gone once 12 + 60 blocks are behind the tip', MK.replacedOrders().length, 0);

        // ---- the same chain, but the maker sees all four only after O3, in an unlucky order (lock 2 before lock 1) ----
        reset();
        poll(2447552); pub(O1); poll(2447555); pub(O2); poll(2447565); pub(O3);
        poll(2447566, [L4, L2, L3, L1]);
        T.eq('incident, seen late in any order: all four answered once (each takes the tightest bid it fits)', [answered(L1), answered(L2), answered(L3), answered(L4)], [1, 1, 1, 1]);
        T.eq('incident, seen late: lock 2 took O1 level 2, lock 1 level 1', Object.keys(MK.replacedOrders()[1].order._fills).sort(), ['b0', 'b1']);
        // with 0.1.83's clean prices the second lock fits the re-priced order itself
        var O2clean = O.make(); O2clean.pairs.USDT = O.pair(true, 0, 0, 0); O2clean.pairs.USDT.bids = O2.map(function (p) { return O.level(p, 5000); });
        O.cleanPrices(O2clean);
        T.eq('clean price: 0.0029105999999999997 publishes as 0.0029106', O2clean.pairs.USDT.bids[0].p, 0.0029106);
        T.eq('clean price: lock 2 then fits the CURRENT order, no history needed', R.acceptTakerSellMinima(O2clean, L2), true);

        // ======================= a lock created after replacedAtBlock + 12 on an old price: not answered, said why =======================
        reset();
        poll(1000); pub(O1); poll(1100); pub(O2);                                 // O1 replaced at 1100
        var late = lock('b1', 1113, '14.7015');                                  // created 1113 > 1100 + 12
        poll(1113, [late]); poll(1114, [late]);
        var WHY = "Not answered: this lock pays 14.7015 USDT for 5000 MINIMA (0.0029403 each), above this maker's bids, current (top 0.0029105999999999997) or replaced at most 12 blocks before this lock was created.";
        T.eq('late lock: not answered', answered(late), 0);
        T.eq('late lock: ONE decline event with the reason, however often it is seen', evsOf(late.state['5'], DB.EV_DECLINED).map(function (e) { return e.note; }), [WHY]);
        T.eq('late lock: the host is notified once, with the full hashlock', declNotes(), ['Lock not answered: ' + WHY + ' Hashlock: ' + late.state['5']]);
        // the created-block rule itself (a lock created after the grace, judged while the entry is still held)
        reset(); poll(1000); pub(O1); poll(1100); pub(O2); poll(1105);
        poll(1112, [lock('b2', 1113, '14.7015')]);
        T.eq('created-block rule: a lock created at replacedAtBlock + 13 is not honoured, even while the entry is held', answered(lock('b2', 1113, '14.7015')), 0);
        poll(1112, [lock('b3', 1112, '14.7015')]);
        T.eq('created-block rule: created at replacedAtBlock + 12 is honoured', answered(lock('b3', 1112, '14.7015')), 1);
        // 0.1.84 (N2, reviewer R3): no tip known yet when the replacing publish ran (a fresh start) → never remembered. 0.1.83
        // completed the entry with the next tip seen, which can be arbitrarily later than the real replace
        reset(); pub(O1); pub(O2);
        T.eq('no tip at replace time: nothing is remembered', MK.replacedOrders().length, 0);
        poll(900000);
        T.eq('no tip at replace time: a later tip does not create an entry', MK.replacedOrders().length, 0);
        var pend = lock('b4', 900010, '14.7015'); poll(900011, [pend]);
        T.eq('no tip at replace time (R3): an O1-priced lock created long after is NOT answered', answered(pend), 0);

        // ======================= withdrawing / stopping clears the history: an old-price lock INSIDE the grace is not answered =======================
        var stopN = 0;
        function stopCase(name, stop) {
            reset(); poll(3000); pub(O1); poll(3002); pub(O2);
            stop();
            // live again at once (a new order, nothing replaced; no poll in between, so each stop's OWN clear is what is proven)
            if (!MK.liveOrder(MK.currentOrder())) pub(O2);
            var c = lock('c' + (++stopN), 3004, '14.7015');
            poll(3005, [c]);
            T.eq('stop clears history: ' + name + ' → an O1-priced lock created inside the grace is not answered', [answered(c), MK.replacedOrders().length], [0, 0]);
        }
        stopCase('Withdraw (tombstone)', function () { MK.tombstone({ minima: 0, usdt: 0 }, noop); });
        stopCase('a Withdraw whose send FAILED', function () {
            B.publishFresh = function (me, o, cb) { cb(new Error('No Coins found to send')); }; MK.tombstone(null, noop);
            B.publishFresh = function (me, order, cb) { pubs.push(order); cb(null); }; });
        stopCase('peg auto-withdraw (no usable price)', function () {
            MK.saveConfig({ pegEnable: true, step: 1, size: 5000, levels: 4 }, null, noop); PEG._setPrice(0);
            MK.publish({ minima: 100000, usdt: 100000 }, noop);                  // PEG_STALE → tombstone
            T.eq('peg auto-withdraw: it was a tombstone', !!pubs[pubs.length - 1].pairs.USDT.en, false); });
        stopCase('withdraw made by the OTHER context (peg_state.withdrawn re-read)', function () {
            kv['peg_state_minima'] = JSON.stringify({ withdrawn: true }); MK.loadConfig(noop); });
        stopCase('identity halt (the service poll keepAlive while halted), even once the halt lifts', function () {
            IW._setMismatch(true, false); MK.keepAlive({ minima: 1, usdt: 1 }, noop);
            T.eq('halt: the responder answers nothing while halted', R.ready(), false); IW._reset(); });
        stopCase('market switch, service side (resetForReload)', function () { MK.resetForReload(); });
        stopCase('market switch, page side (onCurrencySwitch)', function () { MK.onCurrencySwitch({ minima: 0, usdt: 0 }, noop); });
        stopCase('host PAUSE / NUKE (currentOrder() → null for one poll)', function () { paused = true; poll(3003); paused = false; });
        stopCase('balance-blind (no balance read for the keep-alive interval)', function () {
            var t0 = Date.now(); MK._setNow(function () { return t0; }); MK.keepAlive(null, noop);
            MK._setNow(function () { return t0 + MK.KEEPALIVE_MS + 1; }); MK.keepAlive(null, noop); poll(3003);
            MK._setNow(Date.now); MK._resetBalanceWatch(); });
        // control: with no stop, the same lock IS answered (so each case above proves the clear)
        reset(); poll(3000); pub(O1); poll(3002); pub(O2); poll(3003); var ctl = lock('c0', 3004, '14.7015'); poll(3005, [ctl]);
        T.eq('stop control: with no stop the O1-priced lock is answered', answered(ctl), 1);

        // ======================= pegOutdated / jumpPending: nothing answered, old or new; decline then later accept =======================
        reset(); poll(4000); pub(O1); poll(4002); pub(O2);
        var oldP = lock('d1', 4003, '14.7015'), newP = lock('d2', 4003, '14.4045');
        stub(PEG, 'jumpPending', function () { return true; });
        poll(4004, [oldP, newP]);
        T.eq('jump pending: neither a replaced-price nor a current-price lock is answered', [answered(oldP), answered(newP)], [0, 0]);
        T.ok('jump pending: the reason is recorded', /MEXC price is outdated or a price jump is pending/.test(evsOf(newP.state['5'], DB.EV_DECLINED)[0].note));
        PEG.jumpPending = undo.pop()[2];
        stub(PEG, 'pegOutdated', function () { return true; });
        poll(4005, [oldP, newP]);
        T.eq('peg outdated: still nothing answered', [answered(oldP), answered(newP)], [0, 0]);
        PEG.pegOutdated = undo.pop()[2];
        poll(4006, [oldP, newP]);
        T.eq('decline then later accept: once the price is current both are answered (the decline row blocks nothing)', [answered(oldP), answered(newP)], [1, 1]);
        // 0.1.84 (N4): the second "not answered" notification in the same minute is held back (counted into the next)
        T.eq('decline then later accept: still one decline event per hash; one notify (the second held by the 60 s throttle)', [evsOf(oldP.state['5'], DB.EV_DECLINED).length, evsOf(newP.state['5'], DB.EV_DECLINED).length, declNotes().length], [1, 1, 1]);

        // ======================= exposure bound: a replaced level is filled at most once in total =======================
        reset(); poll(5000); pub([0.003]); var cur1 = lock('e1', 5001, '9', 3000); poll(5002, [cur1]);   // filled while CURRENT
        pub([0.0029]); poll(5003);                                                  // replaced at 5002
        var e2 = lock('e2', 5004, '4.8', 1600), e3 = lock('e3', 5004, '1.2', 400), e4 = lock('e4', 5004, '1.2', 400);
        poll(5005, [e2, e3]); poll(5006, [e2, e3, e4]);
        T.eq('exposure: 3000 filled while current + 1600 + 400 replaced = the level size 5000; one more 400 is not answered', [answered(cur1), answered(e2), answered(e3), answered(e4)], [1, 1, 1, 0]);
        poll(5007, [e2, e3, e4]);
        T.eq('exposure: a lock re-judged every poll counts once (no double count, no double lock)', [answered(e2), answered(e3), answered(e4)], [1, 1, 0]);
        // a keep-alive that changed nothing hands the fill record on: the same ladder is never counted twice
        reset(); poll(5100); pub([0.003]); poll(5101, [lock('f1', 5100, '15', 5000)]); pub([0.003]);
        T.eq('keep-alive with the same ladder: nothing added to the history', MK.replacedOrders().length, 0);
        pub([0.0029]); poll(5103); var f2 = lock('f2', 5104, '15', 5000); poll(5105, [f2]);
        T.eq('exposure: a level filled before an unchanged keep-alive is still full once replaced', answered(f2), 0);
        // at most 12 replaced orders are kept (0.1.84: was 4)
        reset(); poll(5200); for (var q = 30; q <= 43; q++) pub([q / 10000]);
        T.eq('history keeps the last 12 replaced orders, newest first', MK.replacedOrders().map(function (h) { return h.order.pairs.USDT.bids[0].p; }),
            [0.0042, 0.0041, 0.004, 0.0039, 0.0038, 0.0037, 0.0036, 0.0035, 0.0034, 0.0033, 0.0032, 0.0031]);

        // ======================= 0.1.84 (review of 0.1.83) =======================
        var BAL = { minima: 1000000, usdt: 1000000 }, PEGCFG = { pegEnable: true, step: 1, size: 5000, levels: 4, reprice: 1 };
        function hist() { return MK.replacedOrders().map(function (h) { return [h.replacedAtBlock, h.order.pairs.USDT.bids[0].p]; }); }
        // ---- B2 (reviewer R1): the jump / outdated-MEXC gate is not undone by the history once the maker re-prices ----
        function crash(move) {
            reset(); MK.saveConfig(PEGCFG, null, noop); PEG._setPrice(0.00300);
            poll(5000); MK.publish(BAL, noop);
            var A = MK.currentOrder(), r = { A: A };
            PEG._setPrice(0.00300 * (1 - move));
            r.outdated = PEG.pegOutdated();
            r.J1 = lock('71', 5003, (5000 * A.pairs.USDT.bids[0].p).toFixed(6));   // sold into the pre-move top bid
            poll(5004, [r.J1]); r.whileGated = answered(r.J1);
            MK._setLastPublish(0); MK.keepAlive(BAL, noop);                         // the maker re-prices at the new mid (tip 5004)
            r.hist = hist();
            r.J2 = lock('72', 5010, (5000 * A.pairs.USDT.bids[1].p).toFixed(6));   // created AFTER the re-price, on pre-move level 2
            poll(5005, [r.J1]); poll(5011, [r.J1, r.J2]); poll(5054, [r.J1, r.J2]);   // ... and judged 50 blocks after the replace
            r.after = [answered(r.J1), answered(r.J2)];
            return r;
        }
        var cr = crash(0.06);
        T.eq('B2 (R1): a 6 % move outdates the applied mid; nothing is answered while gated', [cr.outdated, cr.whileGated], [true, 0]);
        T.eq('B2 (R1): the outdated order does NOT enter the history when the maker re-prices (0.1.83: it did)', cr.hist, []);
        T.eq('B2 (R1): locks on the pre-move price are not answered after the re-price, nor 50 blocks later', cr.after, [0, 0]);
        var calm = crash(0.013);
        T.eq('B2 control: a 1.3 % move (no gate) keeps the replaced order, and a lock inside the grace is answered 50 blocks later (item 9)',
            [calm.outdated, calm.hist.length, calm.after[0]], [false, 1, 1]);
        // jumpPending at publish time clears too (a manual ladder: the gate is market-wide)
        reset(); poll(5100); pub(O1); poll(5102);
        stub(PEG, 'jumpPending', function () { return true; }); pub(O2); PEG.jumpPending = undo.pop()[2];
        var jp = lock('73', 5103, '14.7015'); poll(5104, [jp]); poll(5152, [jp]);
        T.eq('B2: an order replaced while a price jump is pending is never history', [MK.replacedOrders().length, answered(jp)], [0, 0]);

        // ---- N1 (reviewer R2): the page's Withdraw (seen here as peg_state.withdrawn), then the service re-publishes ----
        function pageWithdraw(id, withPoll) {
            reset(); MK.saveConfig(PEGCFG, null, noop); PEG._setPrice(0.00300);
            poll(6000); MK.publish(BAL, noop);
            var top = MK.currentOrder().pairs.USDT.bids[0].p;
            var st = JSON.parse(kv['peg_state_minima']); st.withdrawn = true; kv['peg_state_minima'] = JSON.stringify(st);
            MK.loadConfig(noop);                                                     // the service's reloadShared
            if (withPoll) poll(6001);
            PEG._setPrice(0.00296); MK.keepAlive(BAL, noop);                         // pre-existing (reported): it re-publishes
            var W = lock(id, 6005, (5000 * top).toFixed(6));
            poll(6006, [W]); poll(6052, [W]);
            return [hist(), answered(W)];
        }
        T.eq('N1 (R2): the withdrawn order never enters the history; a lock on it is not answered, now or 50 blocks later', pageWithdraw('74', true), [[], 0]);
        T.eq('N1 (R2): the same with no responder pass between the Withdraw and the re-publish', pageWithdraw('75', false), [[], 0]);
        // ---- N1 (reviewer R4): host PAUSE, resume, re-price ----
        reset(); poll(7000); pub(O1);
        paused = true; poll(7001); poll(7002);
        var Pz = lock('76', 7002, '14.7015'); poll(7003, [Pz]);
        paused = false; poll(7004); pub(O2);
        poll(7005, [Pz]); poll(7054, [Pz]);
        T.eq('N1 (R4): the pre-pause order is not history after resume + re-price; a lock made during the pause is not answered, now or 50 blocks later',
            [hist(), answered(Pz)], [[], 0]);

        // ---- item 9: a SELL lock created inside the grace is answered however late the maker gets to it (timelock gate only) ----
        reset(); poll(8000); pub(O1); poll(8002); pub(O2);                      // O1 replaced at 8002
        var K1 = lock('81', 8014, '14.7015'), K2 = lock('82', 8015, '14.7015');   // created at replaced + 12 / + 13
        poll(8052, [K2, K1]);
        T.eq('item 9: judged 50 blocks after the replace, a lock created at replaced + 12 is answered; at + 13 it is not', [answered(K1), answered(K2)], [1, 0]);
        reset(); poll(8000); pub(O1); poll(8002); pub(O2); var K3 = lock('83', 8010, '14.7015'); poll(8074, [K3]);
        T.eq('item 9: still answered at replaced + 12 + 60', answered(K3), 1);
        reset(); poll(8000); pub(O1); poll(8002); pub(O2); var K4 = lock('84', 8010, '14.7015'); poll(8075, [K4]);
        T.eq('item 9: the entry is gone at replaced + 12 + 60 + 1', [answered(K4), MK.replacedOrders().length], [0, 0]);
        reset(); poll(8000); pub(O1); poll(8002); pub(O2); var K5 = lock('85', 8010, '14.7015'); K5.state['3'] = String(8010 + 80); poll(8020, [K5]);
        T.eq('item 9: the timelock gate still decides "too late" (70 blocks left < 72)', [answered(K5), evsOf(K5.state['5'], DB.EV_DECLINED).map(function (e) { return e.token; })], [0, ['close']]);
        // a BUY lock keeps the judge-time rule: the tip must be within the grace (its notice coin can be posted in advance)
        H.ETH_FIRST_PAUSED = true;
        reset(); poll(7000); pub([], [0.0031, 0.0032]); poll(7002); pub([], [0.0032, 0.0033]);
        var bTip = buyCase('86', 7005, '15.5'); R.processIncomingBuy(bTip, 7014, NOW, noop);
        T.eq('item 9 buy: judged at the tip replaced + 12 → answered', buys.indexOf(bTip) >= 0, true);
        reset(); poll(7000); pub([], [0.0031, 0.0032]); poll(7002); pub([], [0.0032, 0.0033]);
        var bLateTip = buyCase('87', 7005, '15.5'); R.processIncomingBuy(bLateTip, 7015, NOW, noop);
        T.eq('item 9 buy: notice inside the grace but judged at replaced + 13 → not answered (the entry is still held)', [buys.indexOf(bLateTip) >= 0, MK.replacedOrders().length], [false, 1]);

        // ---- B3, buy side: an overlapping pass never starts a second Minima counter-leg for one hash ----
        reset(); poll(7100); pub([], [0.0031]);
        var heldCoins = [], realCoins = H.myFreeCoins;
        H.myFreeCoins = function (t, cb) { heldCoins.push(cb); };
        var bh = buyCase('88', 7100, '15.5');
        R.processIncomingBuy(bh, 7101, NOW, noop); R.processIncomingBuy(bh, 7101, NOW, noop);
        T.eq('B3 buy: the second pass does not start while the first holds the hash (0.1.83: both did)', heldCoins.length, 1);
        heldCoins.forEach(function (cb) { cb(null, [{ coinid: '0xC0', tokenamount: '100000' }]); });
        H.myFreeCoins = realCoins;
        T.eq('B3 buy: one Minima counter-leg', buys.filter(function (x) { return x === bh; }).length, 1);
        H.ETH_FIRST_PAUSED = ethFirstWas;

        // ---- N4: dust locks naming my key cannot flood: 10 records per poll, one notification a minute with a count ----
        reset(); poll(9000); pub(O1);
        var clock = 1e12; R._setNow(function () { return clock; });
        var dust = []; for (var d = 0; d < 15; d++) dust.push(lock('d' + d.toString(16), 9000, '14.9'));
        poll(9001, dust);
        T.eq('N4: one poll records at most 10 declines and notifies once', [evs.filter(function (e) { return e.event === DB.EV_DECLINED; }).length, declNotes().length], [10, 1]);
        poll(9002, dust);
        T.eq('N4: the rest are recorded on the next poll, still no second notification inside the minute', [evs.filter(function (e) { return e.event === DB.EV_DECLINED; }).length, declNotes().length], [15, 1]);
        clock += 61000; var lone = lock('e0', 9003, '14.9'); poll(9003, [lone]);
        T.ok('N4: the next notification a minute later counts those held back, and names its hashlock in full',
            declNotes().length === 2 && declNotes()[1].indexOf('Hashlock: ' + lone.state['5'] + ' (14 more locks were not answered since the last notice; each is in the node log.)') > 0);
        R._setNow(Date.now);
        // first run: a lock already past answering when this process first looks is recorded, not notified
        reset(); pub(O1);
        var stale = lock('e1', 9500, '14.256'); stale.state['3'] = String(9500 + 60);
        R.onSellTake(stale, 9510, noop);
        T.eq('N4: first pass, a lock already too close → recorded, no notification', [evsOf(stale.state['5'], DB.EV_DECLINED).length, declNotes().length], [1, 0]);
        var later = lock('e2', 9511, '14.256'); later.state['3'] = String(9512 + 70); poll(9512, [later]);
        T.eq('N4: a later too-close lock is notified', declNotes().length, 1);

        // ======================= OTC locks never use the history =======================
        reset(); poll(5300); pub(O1); poll(5302); pub(O2);
        var otc = lock('01', 5303, '14.7015'); otc.state['7'] = 'TRUE';
        poll(5304, [otc]);
        T.eq('OTC lock at a replaced price: not answered, and quiet (OTC is unchanged)', [answered(otc), evsOf(otc.state['5']).length], [0, 0]);

        // ======================= only locks addressed to MY key reach onSellTake (settle routing) =======================
        // settle routes only state-4 = my key (settle.js runMinimaChecks); onSellTake now refuses anything else itself
        reset(); poll(5400); pub(O1);
        var foreign = lock('41', 5400, '14.256'); foreign.state['4'] = '0x' + 'ee'.repeat(32);
        poll(5401, [foreign]);
        T.eq("someone else's lock (state 4 not my key): never answered, never recorded, never notified", [answered(foreign), evsOf(foreign.state['5']).length, declNotes().length], [0, 0, 0]);
        var mine = lock('42', 5400, '14.256'); poll(5401, [mine]);
        T.eq('the same lock to my key is answered', answered(mine), 1);

        // ======================= the too-close decline: said once, never for an answered lock =======================
        reset(); poll(6000); pub(O1);
        var close = lock('11', 6000, '14.256'); close.state['3'] = String(6000 + 60);
        poll(6001, [close]); poll(6002, [close]);
        T.eq('too close: not answered, one decline naming the refund block and the tip',
            [answered(close), evsOf(close.state['5'], DB.EV_DECLINED).map(function (e) { return e.note; })],
            [0, ['Not answered: this lock refunds at block 6060, 59 blocks after the tip 6001 — under the 72 blocks this maker needs to answer it safely.']]);
        var done = lock('12', 6000, '14.256'); poll(6001, [done]); done.state['3'] = String(6000 + 60); poll(6030, [done]);
        T.eq('too close AFTER it was answered: no decline (the CPSENT dedup comes first)', [answered(done), evsOf(done.state['5'], DB.EV_DECLINED).length], [1, 0]);
        // no live order
        reset(); var none = lock('13', 6100, '14.256'); poll(6101, [none]);
        T.eq('no live order: the reason says so', evsOf(none.state['5'], DB.EV_DECLINED).map(function (e) { return e.note; }), ['Not answered: this maker has no live order.']);
        // CP_LOCK_BURST: waiting its turn is not a decline
        reset(); poll(6200); pub(O1);
        stub(EO, 'make', function () { return { blockNumber: function (cb) { cb(null, 100n); }, balanceOfAt: function (t, b, cb) { cb(null, 10n ** 30n); }, getContractAt: function (c, b, cb) { cb(null, null); }, newContract: function () { /* in flight: never answers */ } }; });
        var w1 = lock('21', 6200, '14.256'), w2 = lock('22', 6200, '14.256'), w3 = lock('23', 6200, '14.256');
        poll(6201, [w1, w2, w3]);
        T.eq('burst full: the third lock waits — no decline recorded', evsOf(w3.state['5'], DB.EV_DECLINED).length, 0);
        EO.make = undo.pop()[2];

        // ======================= BUY direction: the TAKE notice coin's block decides =======================
        H.ETH_FIRST_PAUSED = true;
        function buyCase(id, noticeAt, pay) {
            var h = H32(id), c = { hashlock: h, contractId: EO.contractId(h), receiver: '0xMAKERETH', timelock: NOW + 7000, tokenContract: EO.NET.usdt,
                requestAmount: D.parseUnits('5000', 18), amount: D.parseUnits(pay, 6), minimaPublicKey: '0xTAKERPK', withdrawn: false, refunded: false };
            contracts[c.contractId] = c; R._htlc13()[DB.norm(h)] = true;
            if (noticeAt) R.addIncoming(h, false, noticeAt);
            return h;
        }
        reset(); poll(7000); pub([], [0.0031, 0.0032]); poll(7002); pub([], [0.0032, 0.0033]);   // asks re-priced up, replaced at 7002
        var bIn = buyCase('31', 7005, '15.5'), bLate = buyCase('32', 7015, '15.5'), bNone = buyCase('33', 0, '15.5');
        [bIn, bLate, bNone].forEach(function (h) { R.processIncomingBuy(h, 7006, NOW, noop); });
        T.eq('buy: a USDT lock at the replaced ask, announced inside the grace, is answered; announced after it, or with no notice block, is not',
            [buys.indexOf(bIn) >= 0, buys.indexOf(bLate) >= 0, buys.indexOf(bNone) >= 0], [true, false, false]);
        T.ok('buy: the late one is declined through the existing buy decline path', /none of this maker's asks fits/.test(evsOf(bLate, DB.EV_DECLINED)[0].note));
        var bAgain = buyCase('34', 7005, '15.5'); R.processIncomingBuy(bAgain, 7006, NOW, noop);
        T.eq('buy: the replaced ask (5000) is filled once — a second 5000 at that price is not answered', buys.indexOf(bAgain) >= 0, false);
        var bEarliest = buyCase('35', 7015, '15.5'); R.addIncoming(bEarliest, false, 7004); R.processIncomingBuy(bEarliest, 7006, NOW, noop);
        T.eq('buy: the EARLIEST notice block seen for a hash is kept', R._incoming()[DB.norm(bEarliest)].b, 7004);
        H.ETH_FIRST_PAUSED = ethFirstWas;

        // ======================= 2. published prices are clean decimals; amounts untouched =======================
        reset();
        var me = AX.identity.fromSeed('honour-maker', 'usdtswap'), sentCmd = null;
        stub(AX.mds, 'cmdR', function (cmd, cb) { sentCmd = cmd; cb(null, {}, {}); });
        var po = O.make(); po.pairs.USDT = O.pair(true, 0, 0, 0);
        po.pairs.USDT.bids = [O.level(0.0029105999999999997, 4999.123456789), O.level(0.0028518000000000003, 5000)];
        po.pairs.USDT.asks = [O.level(1.0000000000000002, 7.5)]; O.sanitizePair(po.pairs.USDT);
        B.publish(me, po, noop);
        var st = JSON.parse(sentCmd.slice(sentCmd.indexOf('state:') + 6)), signed = AX.hex.utf8Decode(AX.hex.from(st['99'].slice(2)));
        T.ok('publish: the signed JSON carries 0.0029106 and 0.0028518, never the float tails',
            signed.indexOf('"p":0.0029106,') >= 0 && signed.indexOf('"p":0.0028518,') >= 0 && signed.indexOf('0.00291059999') < 0
            && signed.indexOf('0.0028518000000000003') < 0 && signed.indexOf('1.0000000000000002') < 0);
        T.ok('publish: the scalars follow (sell 0.0029106, buy 1)', signed.indexOf('"buy":1,"sell":0.0029106') >= 0);
        T.ok('publish: amounts are never rounded (4999.123456789 stays)', signed.indexOf('"a":4999.123456789') >= 0);
        T.eq('publish: the order kept in memory IS the one signed (the accept gate reads the same number)', po.pairs.USDT.bids[0].p, 0.0029106);
        AX.mds.cmdR = undo.pop()[2];
        T.eq('cleanPrice: a price that would round to 0 is left as it is', O.cleanPrice(3e-11), 3e-11);
        T.eq('cleanPrice: a 10-dp price is unchanged', O.cleanPrice(0.0029106123), 0.0029106123);

        // the sweep: every pegged ladder price for mids 0.0020000 .. 0.0040000 (1e-7 steps) x 6 levels, step 1 %
        PEG._reset();
        var cfg = { enable: true, step: 1, size: 5000, levels: 6, bias: 0, spread: 0 };
        var n = 0, moved = 0, maxMove = 0, decBefore = 0, decAfter = 0, sameBefore = 0, sameAfter = 0;
        function bid(p) { var o = O.make(); o.pairs.USDT = O.pair(true, 0, 0, 0); o.pairs.USDT.bids = [O.level(p, 5000)]; return o; }
        function ask(p) { var o = O.make(); o.pairs.USDT = O.pair(true, 0, 0, 0); o.pairs.USDT.asks = [O.level(p, 5000)]; return o; }
        function sells(o, usdt) { return R.acceptTakerSellMinima(o, { tokenamount: '5000', state: { '1': usdt } }); }
        function buysOk(o, usdt) { return R.acceptTakerBuyMinima(o, { requestAmount: D.parseUnits('5000', 18), amount: D.parseUnits(usdt, 6), tokenContract: EO.NET.usdt }); }
        for (var k = 20000; k <= 40000; k++) {
            PEG._setPrice(k / 1e7);
            var lad = O.make(); lad.pairs.USDT = O.pair(true, 0, 0, 0); PEG.applyPeg(lad, cfg);
            var all = lad.pairs.USDT.bids.map(function (l) { return [l.p, true]; }).concat(lad.pairs.USDT.asks.map(function (l) { return [l.p, false]; }));
            for (var j = 0; j < all.length; j++) {
                var raw = all[j][0], isBid = all[j][1], clean = O.cleanPrice(raw), dstr = String(clean);
                n++; if (clean !== raw) moved++;
                var mv = Math.abs(clean - raw); if (mv > maxMove) maxMove = mv;
                // a lock priced exactly on the level's DECIMAL price (as the previous order / another client carries it)
                var dTake = isBid ? SP.computeUsdt('5000', dstr) : SP.ceilUsdt('5000', dstr);
                // a lock priced on the number exactly as it was published
                var rTake = isBid ? SP.computeUsdt('5000', raw) : SP.ceilUsdt('5000', raw);
                var okRawD = isBid ? sells(bid(raw), dTake) : buysOk(ask(raw), dTake);
                var okCleanD = clean === raw ? okRawD : (isBid ? sells(bid(clean), dTake) : buysOk(ask(clean), dTake));
                if (!okRawD) decBefore++; if (!okCleanD) decAfter++;
                if (!(isBid ? sells(bid(raw), rTake) : buysOk(ask(raw), rTake))) sameBefore++;
                var cTake = isBid ? SP.computeUsdt('5000', clean) : SP.ceilUsdt('5000', clean);
                if (!(isBid ? sells(bid(clean), cTake) : buysOk(ask(clean), cTake))) sameAfter++;
            }
        }
        T.log('    price sweep: ' + n + ' ladder prices, ' + moved + ' carried float noise (max move ' + maxMove + '); a lock priced on the decimal price: '
            + decBefore + ' declined before cleaning, ' + decAfter + ' after; priced on the published number itself: ' + sameBefore + ' / ' + sameAfter);
        T.eq('sweep: 20001 mids x 12 prices', n, 240012);
        T.ok('sweep: no price moves by more than 1e-10', maxMove <= 1e-10);
        T.ok('sweep: before cleaning a measurable share of decimal-priced locks was declined', decBefore > 1000);
        T.eq('sweep: after cleaning every decimal-priced lock is accepted, both sides', decAfter, 0);
        T.eq('sweep: a lock priced on the published number is accepted before and after', [sameBefore, sameAfter], [0, 0]);
        PEG._reset();
    } finally {
        for (var i = undo.length - 1; i >= 0; i--) undo[i][0][undo[i][1]] = undo[i][2];
        H.ETH_FIRST_PAUSED = ethFirstWas; MK._setNow(Date.now);
        IW._reset(); PEG._reset(); R._reset(); R._resetKeeper(); R.configure(null);
        MK.resetForReload(); MK._resetBalanceWatch(); TR.loadKey(keyWas);
    }
})();
