/* 0.1.86 (third review of 0.1.84): a user's Withdraw stays withdrawn. Two separate engines share one kv, exactly as the
   MiniDapp page and its background service do (FRESH_ENGINE, test/run.js); a desktop host is one engine. Ports of the
   reviewer's p2/repro.js and p2/race.js. Every service poll is service.js poll()'s maker part: reloadShared (loadConfig)
   -> the responder -> refreshPeg -> keepAlive. */
(function () {
    var BAL = { minima: 100000, usdt: 100000 }, noop = function () {}, MYPK = '0x' + 'cd'.repeat(32);
    var shared, clock;
    function engine(name) {
        var A = FRESH_ENGINE(function () { return clock.t; });
        A.mds.kvGet = function (k, d, cb) { cb(k in shared.kv ? shared.kv[k] : d); };
        A.mds.kvSet = function (k, v, cb) { shared.kv[k] = v; cb && cb(null); };
        A.mds.kvDel = function (k, cb) { delete shared.kv[k]; cb && cb(null); };
        A.mds.netGet = function (u, cb) { cb(null); };   // MEXC unreachable: the price is what the test sets (peg._setPrice)
        A.book.publishFresh = function (me, order, cb) {
            var p = order.pairs.USDT;
            shared.book.push({ by: name, live: !!(p.en && (p.bids.length || p.asks.length)), bids: p.bids.map(function (l) { return l.p; }) });
            cb(null);
        };
        A.maker.configure({ identity: { publicId: function () { return '0x' + 'ab'.repeat(64); } }, myMinimaPk: MYPK, ethAddr: '0xMAKERETH', notify: noop, onOrder: noop });
        A.htlc.ETH_FIRST_PAUSED = false;
        return A;
    }
    function world(key) { shared = { kv: {}, book: [] }; clock = { t: 1800000000000 }; }
    function liveOf(o) { var p = o && o.pairs && o.pairs.USDT; return !!(p && p.en && (p.bids.length || p.asks.length)); }
    /** one service poll (service.js poll(), maker part); price: the peg's fresh mid, avail: the balances read */
    function poll(svc, price, avail) {
        clock.t += 60000;
        svc.maker.loadConfig(noop);
        if (price) svc.peg._setPrice(price, 0);
        svc.maker.refreshPeg(noop);
        svc.maker.keepAlive(avail || BAL, noop);
    }
    function polls(svc, n, price) { var from = shared.book.length; for (var i = 0; i < n; i++) poll(svc, price); return shared.book.slice(from); }
    function liveBy(entries, name) { return entries.filter(function (e) { return e.by === name && e.live; }).length; }
    /** Does this engine's REAL responder answer a sell lock priced on `bid`? (onSellTake, DB / ETH stubbed; the
     *  responder reads maker.currentOrder() exactly as service.js wires it). The number of newContract calls. */
    var lockN = 0;
    function answers(A, bid, block) {
        var DB = A.swapdb, EO = A.ethops, sent = 0, rows = {};
        DB.hasEvent = function (h, ev, cb) { cb(null, false); }; DB.getEvents = function (h, cb) { cb(null, []); };
        DB.logEvent = function (h, ev, t, a, n, cb) { cb && cb(null); };
        DB.getSwap = function (h, cb) { cb(null, rows[h] || null); }; DB.upsertSwap = function (s, cb) { rows[s.hash] = s; cb && cb(null); };
        DB.deleteSwap = function (h, cb) { delete rows[h]; cb && cb(null); };
        EO.ensureAllowance = function (o, t, n, cb) { cb(null, true); };
        EO.make = function () { return { newContract: function () { sent++; arguments[arguments.length - 1](null, '0x' + 'f0'.repeat(32)); }, getContract: function (c, cb) { cb(null, null); } }; };
        A.responder._reset();
        A.responder.configure({ rpc: { latestBlockTimestamp: function (cb) { cb(null, Math.floor(clock.t / 1000)); } }, ethPriv: '0x' + '11'.repeat(32),
            ethAddr: '0xMAKERETH', myMinimaPk: MYPK, myMinimaAddr: 'MxADDR', getOrder: function () { return A.maker.currentOrder(); }, notify: noop, onSwapsChanged: noop });
        var id = ('0' + (++lockN).toString(16)).slice(-2), amt = '5000', give = (5000 * bid).toFixed(6);
        block = block || 5000;
        var coin = { coinid: '0xC' + id, tokenid: A.trading.active().tokenId, amount: amt, tokenamount: amt, created: String(block - 1),
            state: { '1': give, '2': '[ETH:' + EO.NET.usdt + ']', '3': String(block + 500), '4': MYPK, '5': '0x' + id.repeat(32), '6': '0x' + 'ee'.repeat(20), '7': 'FALSE' } };
        A.responder.onSellTake(coin, block, noop);
        return sent;
    }
    var MANUAL = { pegEnable: false, min: 0 }, LADDER = { bids: [{ p: 0.003, a: 5000 }], asks: [{ p: 0.0032, a: 5000 }] };
    var PEGGED = { pegEnable: true, step: 1, size: 5000, levels: 1, min: 0, reprice: 1 };

    // ===== (i) + (ii) MiniDapp (page + service), MANUAL market =====
    world(); var page = engine('page'), svc = engine('service');
    [page, svc].forEach(function (A) { A.trading.loadKey('minima'); });
    page.maker.saveConfig(MANUAL, LADDER, noop); page.maker.publish(BAL, noop, true);
    poll(svc); poll(svc);
    T.eq('setup: the service answers a lock on its live manual bid', answers(svc, 0.003), 1);
    page.maker.tombstone(BAL, noop, null, true);   // the user's Withdraw (lib/app.js onWithdraw)
    poll(svc);
    T.eq('R5 (i): after the page Withdraw of a MANUAL market the service answers 0 locks on the withdrawn bid (0.1.84: 1)',
        [liveOf(svc.maker.currentOrder()), answers(svc, 0.003)], [false, 0]);
    var after = polls(svc, 20);
    T.eq('(ii) manual: 20 polls (20 min, past the 600 s cadence): nothing re-published, still off, nothing answered',
        [liveBy(after, 'service'), shared.kv.maker_off_minima, liveOf(svc.maker.currentOrder()), answers(svc, 0.003)], [0, '1', false, 0]);

    // ===== (ii) MiniDapp, PEGGED market, the price fresh on every poll =====
    world(); page = engine('page'); svc = engine('service');
    [page, svc].forEach(function (A) { A.trading.loadKey('minima'); A.peg._setPrice(0.003, 0); });
    page.maker.saveConfig(PEGGED, { bids: [], asks: [] }, noop); page.maker.publish(BAL, noop, true);
    poll(svc, 0.003);
    page.maker.tombstone(BAL, noop, null, true);
    after = polls(svc, 20, 0.003);
    T.eq('(ii) pegged: 20 polls with a fresh price: nothing re-published (0.1.84: at the very next poll), nothing answered',
        [liveBy(after, 'service'), liveOf(svc.maker.currentOrder()), answers(svc, 0.00297)], [0, false, 0]);

    // ===== single context (a desktop host: service.js + its Withdraw button in ONE engine), manual and pegged =====
    [false, true].forEach(function (pegged) {
        world(); var one = engine('desktop');
        one.trading.loadKey('minima'); one.peg._setPrice(0.003, 0);
        one.maker.saveConfig(pegged ? PEGGED : MANUAL, pegged ? { bids: [], asks: [] } : LADDER, noop);
        one.maker.publish(BAL, noop, true);                    // the host's Publish
        one.maker.tombstone(BAL, noop, null, true);            // the host's Withdraw
        var a1 = polls(one, 20, 0.003);
        T.eq('(ii) single context, ' + (pegged ? 'pegged' : 'manual') + ': withdrawn by the user, 20 polls: nothing re-published or answered',
            [liveBy(a1, 'desktop'), liveOf(one.maker.currentOrder()), answers(one, pegged ? 0.00297 : 0.003)], [0, false, 0]);
        one.maker.publish(BAL, noop, true);                    // the host's Publish brings it back
        var a2 = polls(one, 20, 0.003);
        T.eq('single context, ' + (pegged ? 'pegged' : 'manual') + ': the host\'s Publish brings it back; the keep-alive keeps it (1..3 republishes in 20 min, not 20)',
            [liveOf(one.maker.currentOrder()), liveBy(a2, 'desktop') >= 1 && liveBy(a2, 'desktop') <= 3, shared.kv.maker_off_minima], [true, true, '']);
    });

    // ===== automatic withdraws still restore themselves (they never set the user key) =====
    world(); svc = engine('service'); svc.trading.loadKey('minima');
    svc.maker.saveConfig(PEGGED, { bids: [], asks: [] }, noop);   // a config the page saved earlier
    svc.peg._reset(); poll(svc);                                  // no usable price: the peg's own withdraw
    T.eq('automatic: pegged, no usable price → tombstoned, the user key NOT set', [shared.book[shared.book.length - 1].live, shared.kv.maker_off_minima || '', svc.maker._state().state.withdrawn], [false, '', true]);
    poll(svc, 0.003);
    T.eq('automatic: the price is back → re-published at the next poll, answering again', [shared.book[shared.book.length - 1].live, answers(svc, 0.00297)], [true, 1]);
    world(); svc = engine('service'); svc.trading.loadKey('minima');
    svc.maker.saveConfig(MANUAL, { bids: [], asks: [{ p: 0.0032, a: 5000 }] }, noop);
    poll(svc, null, { minima: 100, usdt: 100000 });              // 100 MINIMA backs $0.32: under the $5 floor
    T.eq('automatic: manual, every level under the $5 floor → tombstoned, the user key NOT set', [shared.book[shared.book.length - 1].live, shared.kv.maker_off_minima || ''], [false, '']);
    var nb = shared.book.length;
    for (var i = 0; i < 11; i++) poll(svc, null, BAL);            // the balance is back; 11 min > the 600 s cadence
    T.eq('automatic: manual floor withdraw restores itself once the balance backs it (within the cadence)', liveBy(shared.book.slice(nb), 'service'), 1);

    // ===== (iii) the race: peg_state is one JSON row both contexts read-modify-write =====
    world(); page = engine('page'); svc = engine('service');
    [page, svc].forEach(function (A) { A.trading.loadKey('mxusdt'); });
    page.maker.saveConfig({ pegEnable: true, step: 1, size: 100, levels: 1, min: 0, reprice: 1 }, { bids: [], asks: [] }, noop);
    page.maker.refreshPeg(noop); page.maker.publish(BAL, noop, true);
    poll(svc);
    clock.t += 60000; svc.maker.loadConfig(noop);                 // a service pass starts (reloadShared)
    page.maker.tombstone(BAL, noop, null, true);                  // the user presses Withdraw during that pass
    clock.t += 31000; svc.maker.refreshPeg(noop);                 // the same pass saves ITS copy of peg_state
    var ps = Object.keys(shared.kv).filter(function (k) { return /^peg_state/.test(k); })[0];
    T.eq('(iii) the race still erases peg_state.withdrawn (as the review showed)', JSON.parse(shared.kv[ps]).withdrawn, false);
    svc.maker._setLastPublish(0);                                 // and in that same pass the cadence is due:
    svc.maker.keepAlive(BAL, noop);                               // the keep-alive re-reads the user key before publishing
    after = polls(svc, 20);
    T.eq('(iii) …but the Withdraw holds: the same pass and 20 more publish nothing, nothing answered',
        [liveBy(after, 'service'), liveOf(svc.maker.currentOrder()), shared.book[shared.book.length - 1].live], [0, false, false]);

    // ===== (iv) a page re-price of a manual ladder, and an explicit Publish after a user Withdraw =====
    world(); page = engine('page'); svc = engine('service');
    [page, svc].forEach(function (A) { A.trading.loadKey('minima'); });
    page.maker.saveConfig(MANUAL, { bids: [{ p: 0.003, a: 5000 }], asks: [] }, noop); page.maker.publish(BAL, noop, true);
    poll(svc); poll(svc);
    page.maker.saveConfig(MANUAL, { bids: [{ p: 0.002, a: 5000 }], asks: [] }, noop); page.maker.publish(BAL, noop, true);   // lowers the bid 33 %
    poll(svc);
    T.eq('(iv) one poll after the page lowered a manual bid: the service no longer pays the old bid, pays the new, and republished it (0.1.84: old bid for up to 600 s)',
        [answers(svc, 0.003), answers(svc, 0.002), shared.book[shared.book.length - 1].by, shared.book[shared.book.length - 1].bids], [0, 1, 'service', [0.002]]);
    after = polls(svc, 20);
    T.eq('(iv) the stamp does not loop: the service re-publishes on its cadence only (1..3 in 20 min)', liveBy(after, 'service') >= 1 && liveBy(after, 'service') <= 3, true);
    page.maker.tombstone(BAL, noop, null, true); polls(svc, 3);
    T.eq('Withdraw then 3 polls: off', [liveOf(svc.maker.currentOrder()), answers(svc, 0.002)], [false, 0]);
    page.maker.publish(BAL, noop, true);                          // the user's explicit Publish
    poll(svc);
    T.eq('an explicit Publish after a user Withdraw brings the market back at the next poll: key cleared, answering again',
        [shared.kv.maker_off_minima, liveOf(svc.maker.currentOrder()), answers(svc, 0.002)], ['', true, 1]);
    after = polls(svc, 20);
    T.eq('…and the keep-alive keeps it live', [liveBy(after, 'service') >= 1, liveOf(svc.maker.currentOrder())], [true, true]);

    // ===== the service's replaced-order history does not survive the user's Withdraw, even with a Publish before it polls =====
    world(); page = engine('page'); svc = engine('service');
    [page, svc].forEach(function (A) { A.trading.loadKey('minima'); A.peg._setPrice(0.003, 0); });
    page.maker.saveConfig(PEGGED, { bids: [], asks: [] }, noop);
    svc.maker.noteTip(5000); poll(svc, 0.003);                    // the service publishes the peg at 0.003
    for (var j = 0; j < 4; j++) poll(svc, 0.00303);               // +1 % (the reprice threshold) after 3 min: re-priced
    T.eq('setup: the service remembers the order its re-price replaced', svc.maker.replacedOrders().length, 1);
    page.maker.tombstone(BAL, noop, null, true); page.maker.publish(BAL, noop, true);   // Withdraw, then Publish, between two polls
    poll(svc, 0.00303);
    T.eq('a Withdraw + Publish between two service polls: the pre-Withdraw history is gone (0.1.84: honoured on)', svc.maker.replacedOrders().length, 0);

    // ===== currentOrder() answers nothing while withdrawn, for a MANUAL market too =====
    // a single context whose Withdraw send FAILED: the old order is still in memory, the user key is set
    world(); var one = engine('desktop'); one.trading.loadKey('minima');
    one.maker.saveConfig(MANUAL, LADDER, noop); one.maker.publish(BAL, noop, true);
    one.book.publishFresh = function (me, o, cb) { cb(new Error('No Coins found to send')); };
    one.maker.tombstone(BAL, noop, null, true);
    T.eq('single context, the Withdraw send failed: nothing is answered from the order still in memory', [liveOf(one.maker.currentOrder()), answers(one, 0.003)], [false, 0]);
    // a page that withdraws WITHOUT the user flag (a host not updated to 0.1.86): peg_state.withdrawn alone stops the service
    world(); page = engine('page'); svc = engine('service');
    [page, svc].forEach(function (A) { A.trading.loadKey('minima'); });
    page.maker.saveConfig(MANUAL, LADDER, noop); page.maker.publish(BAL, noop); poll(svc); poll(svc);
    page.maker.tombstone(BAL, noop);
    poll(svc);
    T.eq('a manual market withdrawn without the user flag: the service answers nothing until its automatic re-publish', [liveOf(svc.maker.currentOrder()), answers(svc, 0.003)], [false, 0]);

    // ===== a Withdraw whose tombstone send FAILED still stops the service =====
    world(); page = engine('page'); svc = engine('service');
    [page, svc].forEach(function (A) { A.trading.loadKey('minima'); });
    page.maker.saveConfig(MANUAL, LADDER, noop); page.maker.publish(BAL, noop, true); poll(svc);
    page.book.publishFresh = function (me, o, cb) { cb(new Error('No Coins found to send')); };
    var werr = null; page.maker.tombstone(BAL, function (e) { werr = e; }, null, true);
    after = polls(svc, 20);
    T.eq('a failed Withdraw send: the error is reported, the service still answers nothing and re-publishes nothing',
        [!!werr, liveBy(after, 'service'), answers(svc, 0.003)], [true, 0, 0]);
})();
