/* stale — 0.1.76, a maker that stopped re-publishing drops out of the book (live 30 Nov 2026: a maker published at
 * block 2447118 and closed its app; a taker locked against it at 2447190, exactly SCAN_DEPTH = 72 blocks later, and its
 * funds sat locked until the refund). A maker signs `ka` (its re-publish cadence, seconds) and re-publishes at that
 * cadence; a taker treats an order as live only while its coin is at most ceil(ka / 50) + 6 blocks old at the scan's
 * chain tip. No `ka`, or one outside 300..1799, is the legacy 1800 (+ 24 grace blocks since 0.1.81 = 60). Everything
 * stubbed is restored. */
(function () {
    var O = AX.order, B = AX.book, ID = AX.identity, H = AX.hex, S = AX.sodium, E = AX.engine, MK = AX.maker,
        PEG = AX.peg, M = AX.mds, HT = AX.htlc, EO = AX.ethops, DB = AX.swapdb, TK = AX.take;
    var undo = [];
    function stub(o, n, f) { undo.push([o, n, o[n]]); o[n] = f; }
    function restore() { for (var i = undo.length - 1; i >= 0; i--) undo[i][0][undo[i][1]] = undo[i][2]; undo = []; }

    var me = ID.fromSeed('stale-maker', 'usdtswap'), other = ID.fromSeed('stale-maker-2', 'usdtswap');
    var SIGNER = '0x' + H.to(me.signPk);
    function order(ts, ka, live) {
        var o = O.make(); o.ts = ts; o.minimaAvail = 500; o.usdtAvail = 500; o.mpk = '0x01'; o.eth = '0x02';
        if (ka !== undefined) o.ka = ka;
        var p = O.pair(!!live || live === undefined, 1.01, 0.99, 0);
        if (live !== false) { p.bids.push(O.level(0.99, 100)); p.asks.push(O.level(1.01, 100)); } else { p.buy = 0; p.sell = 0; }
        o.pairs.USDT = p; return o;
    }
    /** A signed order-book coin exactly as publish() posts it (signature over the canonical bytes), at a created block. */
    function coin(who, o, created) {
        var msg = H.utf8(O.canonicalJson(o)), sig = S.signDetached(msg, who.signSk);
        return { coinid: '0x' + created.toString(16), created: String(created),
            state: { '1': '0x' + H.to(who.signPk), '2': '0x' + H.to(sig), '99': '0x' + H.to(msg) } };
    }
    function liveAt(coins, tip) { var b = B.buildBook(coins, tip); return !!b[SIGNER] && B.makerLive(b[SIGNER], true); }

    try {
        // ======================= the numbers =======================
        T.eq('stale: constants (ka 900 s, grace 6 blocks, legacy grace 24 blocks, 50 s blocks, legacy 1800 s)',
            [O.KEEPALIVE_SECS, O.FRESH_GRACE_BLOCKS, O.LEGACY_FRESH_GRACE_BLOCKS, O.BLOCK_SECS, O.LEGACY_KEEPALIVE_SECS, O.KEEPALIVE_MIN_SECS], [900, 6, 24, 50, 1800, 300]);
        T.eq('stale: windows — new maker 24 blocks, legacy 60 (0.1.81: 36 + 24, so a dozing Android maker re-publishing every ~54 blocks stays live)',
            [O.freshBlocks(order(1, 900)), O.freshBlocks(order(1))], [24, 60]);
        T.eq('stale: ka out of range, unreadable or exactly 1800 → legacy 60; a valid ka keeps grace 6: 300 → 12, 1799 → 42',
            [299, 1801, 0, -900, NaN, 1800, 300, 1799].map(function (k) { return O.freshBlocks(order(1, k)); }), [60, 60, 60, 60, 60, 60, 12, 42]);
        T.eq('stale: maker balance-blind threshold stays on the promised ka (900 000 ms)', MK.KEEPALIVE_MS, O.KEEPALIVE_SECS * 1000);
        T.eq('0.1.77: re-publish 300 s early → cadence 600 000 ms, ka still 900', [O.REPUBLISH_EARLY_SECS, MK.REPUBLISH_MS, O.KEEPALIVE_SECS], [300, 600000, 900]);

        // ======================= boundaries =======================
        var T0 = 2447118;
        T.eq('new-cadence order: live at age 24, gone at 25',
            [liveAt([coin(me, order(1, 900), T0)], T0 + 24), liveAt([coin(me, order(1, 900), T0)], T0 + 25)], [true, false]);
        T.eq('legacy order (no ka): live at age 60, gone at 61',
            [liveAt([coin(me, order(1), T0)], T0 + 60), liveAt([coin(me, order(1), T0)], T0 + 61)], [true, false]);
        T.eq('0.1.81: a legacy maker seen ~54 blocks ago (Android dozing, ~45 min) is live',
            liveAt([coin(me, order(1), T0)], T0 + 54), true);
        T.eq('ka 5000 (out of range) is judged as legacy: live at 60, gone at 61',
            [liveAt([coin(me, order(1, 5000), T0)], T0 + 60), liveAt([coin(me, order(1, 5000), T0)], T0 + 61)], [true, false]);
        T.eq('0.1.81: an explicit ka 1800 is judged exactly as a missing ka: live at 60, gone at 61',
            [liveAt([coin(me, order(1, 1800), T0)], T0 + 60), liveAt([coin(me, order(1, 1800), T0)], T0 + 61)], [true, false]);
        T.eq('age 0 (published in the tip block) is live', liveAt([coin(me, order(1, 900), T0)], T0), true);
        var noCreated = coin(me, order(1, 900), T0); delete noCreated.created;
        T.eq('a coin with no created block cannot be aged → not live', liveAt([noCreated], T0 + 1), false);

        // ======================= the incident =======================
        T.eq('incident: published at 2447118, scanned at tip 2447190 → not live (legacy maker)', liveAt([coin(me, order(1), 2447118)], 2447190), false);
        T.eq('incident: …nor as a new maker', liveAt([coin(me, order(1, 900), 2447118)], 2447190), false);
        var inc = B.buildBook([coin(me, order(1), 2447118)], 2447190);
        T.eq('incident: no book row, no quote, no sweep leg',
            [B.aggSide(inc, true, null).length, B.bestMakers(inc, null).bidMaker, AX.swapplan.buildSweepPlan(inc, true, '10', 0, null).legs.length], [0, null, 0]);

        // ======================= freshest-per-signer still decides =======================
        T.eq('a fresh re-publish brings the maker back (age 5)',
            [liveAt([coin(me, order(2, 900), 2447185), coin(me, order(1), 2447118)], 2447190), B.buildBook([coin(me, order(2, 900), 2447185)], 2447190)[SIGNER].age], [true, 5]);
        T.eq('a newer tombstone wins over an older live order (both young)',
            liveAt([coin(me, order(2, 900, false), 2447188), coin(me, order(1, 900), 2447185)], 2447190), false);
        // the newer order (a tombstone with ka 900, window 24) is 30 old; the older live legacy one (window 60) is 35 old.
        // Judged coin by coin the old one would come back; the newest coin decides, so the maker stays out.
        var resurf = B.buildBook([coin(me, order(2, 900, false), 2447160), coin(me, order(1), 2447155)], 2447190);
        T.eq('an older live order never resurfaces when the newer one aged out first', resurf[SIGNER], undefined);
        var two = B.buildBook([coin(me, order(1, 900), 2447150), coin(other, order(1, 900), 2447180)], 2447190);
        T.eq('makers are judged one by one (one stale, one live)', [two[SIGNER], !!two['0x' + H.to(other.signPk)]], [undefined, true]);

        // ======================= the age a taker is shown =======================
        T.eq('seen text: 8 blocks → ~7 min', B.seenText({ age: 8 }), 'maker last seen ~7 min ago (8 blocks)');
        T.eq('seen text: 1 block / 0 blocks / no age',
            [B.seenText({ age: 1 }), B.seenText({ age: 0 }), B.seenText({})], ['maker last seen ~1 min ago (1 block)', 'maker last seen in the latest block', '']);

        // ======================= scan: the tip is read in the same scan, after the coins =======================
        // (the reply array is made with the harness's global Array: scan tests `instanceof Array`, and a literal from
        // this vm context is a different realm's Array)
        var calls = [], tip = T0 + 24, coins = [coin(me, order(1, 900), T0)];
        stub(M, 'cmd', function (c, cb) { calls.push(c.split(' ')[0]); cb(/^coins /.test(c) ? { status: true, response: Array.prototype.slice.call(coins) } : { status: true }); });
        stub(HT, 'currentBlock', function (cb) { calls.push('block'); cb(null, tip); });
        var got = null; B.scan(function (e, b) { got = { e: e, b: b }; });
        T.eq('scan: coins first, then the tip', calls, ['coinnotify', 'coins', 'block']);
        T.ok('scan: the maker is live at age 24', got && !got.e && !!got.b[SIGNER] && got.b[SIGNER].age === 24);
        stub(HT, 'currentBlock', function (cb) { cb(new Error('no answer'), 0); });
        got = null; B.scan(function (e, b) { got = { e: e, b: b }; });
        T.ok('scan: no tip → an error, never a book judged against no tip', got && got.e && got.b === undefined);

        // ======================= take time: a maker that aged out between display and start =======================
        stub(HT, 'currentBlock', function (cb) { cb(null, tip); });
        var touched = [];
        var rpcSpy = { latestBlockTimestamp: function (cb) { touched.push('rpc.time'); cb(null, 1700000000); },
            getBalance: function (a, cb) { touched.push('rpc.balance'); cb(new Error('stop here')); },
            gasPrice: function (cb) { touched.push('rpc.gas'); cb(new Error('stop here')); }, baseFeePerGasOrZero: function (cb) { cb(null, 0n); } };
        stub(M, 'cmdR', function (c, cb) { touched.push('cmd:' + c); cb(new Error('stop here')); });
        stub(M, 'netGet', function (u, cb) { touched.push('net'); cb({}); });
        ['insertSecret', 'insertMyHtlc', 'upsertSwap', 'logEvent'].forEach(function (n) { stub(DB, n, function () { touched.push('db.' + n); arguments[arguments.length - 1](null); }); });
        stub(HT, 'generateSecret', function (cb) { touched.push('secret'); cb(new Error('stop here')); });
        stub(HT, 'lock', function (p, cb) { touched.push('lock'); cb(new Error('stop here')); });
        stub(EO, 'make', function () { touched.push('ethops'); return { allowance: function (t, cb) { touched.push('allowance'); cb(new Error('stop here')); }, newContract: function () { touched.push('newContract'); } }; });
        stub(TK, 'send', function () { touched.push('takesend'); });
        E.configure({ rpc: rpcSpy, ethPriv: '0x' + '11'.repeat(32), ethAddr: '0x8f3cf7ad23cd3cadbd9735aff958023239c6a063', myMinimaPk: '0x0B0B' });
        var shown = null; B.scan(function (e, b) { shown = b; });
        var maker = shown[SIGNER], withdrawnSeen = 0;
        maker.cid = '0x' + 'ab'.repeat(64);   // 0.1.89: a buy is told to the maker first, so it needs one it can tell
        // the app's hook: a fresh scan right before the lock (lib/app.js makeHooks)
        var hooks = { makerLive: function (cb) { B.scan(function (err, b) { cb(!err && B.makerLive(b[maker.signerPk], false)); }); },
            onWithdrawn: function () { withdrawnSeen++; }, me: { publicId: function () { return '0x' + '01'.repeat(64); } } };   // 0.1.89: a buy needs a maker it can tell
        var res = null; touched = [];
        E.startLeg(maker, 'USDT', false, '10', '10.1', hooks, function (e, h) { res = { e: e, h: h }; });
        T.ok('take at age 24: the guard passes and the start goes on (to the gas read)', touched.indexOf('rpc.balance') >= 0 && !(res && res.e && /withdrawn/.test(res.e.message)));
        tip = T0 + 25; res = null; touched = [];
        E.startLeg(maker, 'USDT', false, '10', '10.1', hooks, function (e, h) { res = { e: e, h: h }; });
        T.eq('take after the maker aged out (25): refused with the withdrawn text',
            res && res.e && res.e.message, 'that market was just withdrawn — refreshing the book, try again in a moment');
        T.eq('…and nothing was read, recorded or locked', [touched, withdrawnSeen], [[], 1]);
        stub(HT, 'currentBlock', function (cb) { cb(new Error('no answer'), 0); });
        tip = T0 + 1; res = null; touched = [];
        E.startLeg(maker, 'USDT', true, '10', '9.9', hooks, function (e, h) { res = { e: e, h: h }; });
        T.ok('take when the fresh scan fails: refused, nothing locked', res && res.e && /withdrawn/.test(res.e.message) && touched.length === 0);
        restore(); E.configure(null);

        // ======================= the published order carries ka; an old-style reader verifies + parses it =======================
        var posted = null;
        stub(M, 'cmdR', function (c, cb) { posted = c; cb(null, {}, {}); });
        B.publish(me, order(0, undefined), function () {});
        var st = JSON.parse(posted.substring(posted.indexOf('state:') + 6));
        var bytes = H.from(st['99']), text = H.utf8Decode(bytes);
        T.ok('published order carries "ka":900 between ts and bal', /^\{"mpk":"0x01","eth":"0x02","cid":"0x[0-9a-f]+","ts":\d+,"ka":900,"bal":\{/.test(text));
        // what every reader before 0.1.76 does (orderbook.verifyCoin 0.1.75; Android SwapOrderBook.verifyCoin): Ed25519
        // over the POSTED bytes, then JSON.parse + fromJson, which reads named keys only
        T.ok('old reader: the signature verifies over the posted bytes', S.signVerify(H.from(st['2']), bytes, H.from(st['1'])));
        var j = JSON.parse(text), noKa = JSON.parse(text); delete noKa.ka;
        var a = O.fromJson(j), b = O.fromJson(noKa);
        T.eq('old reader: parsing with ka and without it gives the same order (bar ka)', [a.ts, a.mpk, a.minimaAvail, a.usdtAvail, a.pairs, a.ka, b.ka],
            [b.ts, b.mpk, b.minimaAvail, b.usdtAvail, b.pairs, 900, 0]);
        T.ok('verifyCoin accepts the posted coin', !!B.verifyCoin({ coinid: '0xC', state: st }));
        T.eq('an order without ka serialises exactly as before 0.1.76 (no ka key)', O.canonicalJson(order(5)).indexOf('"ka"'), -1);
        restore();

        // ======================= the maker keep-alive fires at the new cadence =======================
        var kv = {}, published = [];
        stub(M, 'kvGet', function (k, d, cb) { cb(k in kv ? kv[k] : d); });
        stub(M, 'kvSet', function (k, v, cb) { kv[k] = v; cb && cb(null); });
        stub(M, 'kvDel', function (k, cb) { delete kv[k]; cb && cb(null); });
        var realPublishFresh = B.publishFresh;
        stub(B, 'publishFresh', function (who, o, cb) { published.push(o); cb(null); });
        var wasPaused = HT.ETH_FIRST_PAUSED; HT.ETH_FIRST_PAUSED = false;
        MK.configure({ identity: { publicId: function () { return '0x' + 'ab'.repeat(64); } }, myMinimaPk: '0xMYPK', ethAddr: '0xETH', notify: function () {}, onOrder: function () {} });
        PEG._reset();
        MK.saveConfig({ pegEnable: false, min: 0 }, { bids: [{ p: 0.98, a: 50 }], asks: [{ p: 1.02, a: 50 }] }, function () {});
        MK._setLastPublish(Date.now() - 599000); published.length = 0;
        MK.keepAlive({ minima: 500, usdt: 500 }, function () {});
        T.eq('keep-alive: 9 min 59 s after the last publish → nothing', published.length, 0);
        MK._setLastPublish(Date.now() - 600000);
        MK.keepAlive({ minima: 500, usdt: 500 }, function () {});
        T.eq('keep-alive (0.1.77): 10 min after the last publish → republished, 5 min before ka lapses', published.length, 1);
        // what goes on the wire at that cadence still promises ka 900 (the real publish, signed by a real identity)
        var wire = null;
        B.publishFresh = realPublishFresh;
        stub(M, 'cmdR', function (c, cb) {
            if (c.indexOf('balance ') === 0) return cb(null, [{ sendable: '500' }], { status: true });
            wire = c; cb(null, { txpowid: '0x' + 'ab'.repeat(32) }, { status: true });
        });
        MK.configure({ identity: me, myMinimaPk: '0xMYPK', ethAddr: '0xETH', notify: function () {}, onOrder: function () {} });
        MK._setLastPublish(Date.now() - 600000);
        MK.keepAlive({ minima: 500, usdt: 500 }, function () {});
        var wst = wire && JSON.parse(wire.substring(wire.indexOf('state:') + 6));
        T.eq('keep-alive at 600 s: the posted order still carries ka 900', wst && JSON.parse(H.utf8Decode(H.from(wst['99']))).ka, 900);
        // balance-blind stays on 900 s: reads failing 14 min 59 s → still answering; 15 min 1 s → declines
        var bNow = 7e12; MK._setNow(function () { return bNow; }); MK._resetBalanceWatch();
        MK.keepAlive(null, function () {});
        bNow += 899000; var at899 = MK.balanceBlind();
        bNow += 2000; var at901 = MK.balanceBlind();
        T.eq('balance-blind after 900 s of failed reads (not 600 s): 899 s no, 901 s yes', [at899, at901], [false, true]);
        MK._setNow(Date.now);
        HT.ETH_FIRST_PAUSED = wasPaused;
        MK._setLastPublish(0); MK._resetBalanceWatch();
    } finally {
        restore(); try { E.configure(null); } catch (e) { }
    }
})();
