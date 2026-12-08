/* review81 — 0.1.81, fixes from the second review of 0.1.80. Everything stubbed is restored.
 *   1. a sweep's coin pin expires after 15 minutes (a hung command no longer reserves a coin until the page reloads);
 *   3. the engine refuses to START a swap while identitywatch is halted (sweep parts, OTC), and nothing settling is gated;
 *   4. lockFromCoins sends change only to an address read from the node for THIS lock, never a caller's persisted one;
 *      a failed read is an error raised before txncreate (err.nothingBuilt) that the maker retries on the next poll;
 *   6. a sweep says something before its address read; a pinned part whose lock failed before anything was built reads
 *      "did not lock", never "MAY have locked";
 *   7. the page's identity check is quiet: only the service raises MDS.notify. */
(function () {
    var E = AX.engine, H = AX.htlc, DB = AX.swapdb, TR = AX.trading, IW = AX.identitywatch, R = AX.responder, EO = AX.ethops, D = AX.dec;
    var undo = [];
    function stub(o, n, f) { undo.push([o, n, o[n]]); o[n] = f; }
    function restore() { for (var i = undo.length - 1; i >= 0; i--) undo[i][0][undo[i][1]] = undo[i][2]; undo = []; }
    var savedActive = TR.active(), savedMDS = globalThis.MDS;
    var FRESH = 'MxG0812BTV5M3JTYA7ZNS1ZW0RY9N2PEC8EBQ3A4M6BJ6GRWPTGTVTFD7Q8D3G0';
    var ORPHAN = 'MxG0ORPHANEDIDENTITYADDRESS0000000000000000000000000000000000';
    var maker = { mpk: '0x' + 'cd'.repeat(32), eth: '0x' + 'ef'.repeat(20), cid: '0x' + 'aa'.repeat(64) };
    var ETHCTX = { rpc: { getBalance: function (a, cb) { cb(new Error('unread')); }, gasPrice: function (cb) { cb(new Error('unread')); },
        baseFeePerGasOrZero: function (cb) { cb(null, 0n); }, latestBlockTimestamp: function (cb) { cb(null, 1700000000); },
        ethCall: function (to, data, cb) { cb(new Error('unread')); } },
        ethPriv: '0x' + '11'.repeat(32), ethAddr: '0x8f3cf7ad23cd3cadbd9735aff958023239c6a063', myMinimaPk: '0x' + '0b'.repeat(32), onSwapsChanged: function () {} };
    function coin(id, amt, tok) { return { coinid: id, tokenamount: amt, amount: amt, tokenid: tok }; }
    function H32(b) { return '0x' + b.repeat(32); }

    /** A fake node for lockFromCoins: every command recorded; getaddress / one verb can be made to fail. */
    var cmds, addrReply, failVerb;
    function nodeWire() {
        cmds = []; addrReply = { miniaddress: FRESH }; failVerb = null;
        stub(AX.mds, 'cmd', function (c, cb) { cmds.push(c); cb && cb({ status: true }); });
        stub(AX.mds, 'cmdR', function (c, cb) {
            cmds.push(c);
            var verb = c.split(' ')[0];
            if (verb === 'getaddress') return addrReply instanceof Error ? cb(addrReply) : cb(null, addrReply, { status: true, response: addrReply });
            if (verb === failVerb) return cb(new Error('cmd failed: ' + c + ' — refused'), null, { status: false });
            if (verb === 'runscript') return cb(new Error('no'));
            if (verb === 'scripts') { var v13 = c.indexOf(H.ADDRESS_V13) >= 0; return cb(null, v13 ? { miniaddress: H.ADDRESS_V13 } : { miniaddress: H.ADDRESS }); }
            if (verb === 'txncheck') return cb(null, { valid: { mmrproofs: true, scripts: true, basic: true }, validamounts: true, allsignaturesvalid: true, validtransaction: true, inputs: 1, scripts: 1 });
            if (verb === 'txnpost') return cb(null, { txpowid: H32('56') });
            cb(null, {});
        });
    }
    function lockP(extra) {
        var p = { coinids: [H32('c1')], totalSelected: '100', amount: '5', requestAmount: '5', reqToken: 'minima', receiverPubkey: H32('ab'),
            ownerEthKey: '0xCD', hashlock: H32('ef'), timelockBlock: 1000, otc: 'FALSE', myPubkey: H32('0b'), tokenId: '0x00' };
        for (var k in extra) p[k] = extra[k];
        return p;
    }
    function txnCmds() { return cmds.filter(function (c) { return /^txn/.test(c); }); }
    function changeOut() { return cmds.filter(function (c) { return /^txnoutput .* storestate:false$/.test(c); }); }

    try {
        TR.setActive(TR.MXUSDT);
        var MX = TR.MXUSDT.tokenId;

        // ======================= 4. lockFromCoins: change only to an address of the node, read for THIS lock =======================
        var r4;
        nodeWire();
        H.lockFromCoins(lockP({ myAddress: ORPHAN }), function (e, tx) { r4 = { e: e, tx: tx }; });
        T.ok('4: a caller\'s persisted address is ignored: one getaddress, change 95 to the node\'s fresh address, the orphan nowhere',
            r4 && !r4.e && cmds.filter(function (c) { return c === 'getaddress'; }).length === 1
            && changeOut().length === 1 && changeOut()[0].indexOf(' amount:95 address:' + FRESH + ' ') > 0
            && !cmds.some(function (c) { return c.indexOf(ORPHAN) >= 0; }));
        T.ok('4: the read happens before the transaction is created', cmds.indexOf('getaddress') < cmds.indexOf(txnCmds()[0]));
        restore();
        [[new Error('cmd failed: getaddress — node busy'), 'a failed read'], [{ status: false }, 'a reply with no address'],
         [{ miniaddress: '0x' + 'AB'.repeat(32) }, 'the 0x form'], [{ miniaddress: FRESH + ' tokenid:0x00' }, 'an injected one']].forEach(function (c) {
            nodeWire(); addrReply = c[0]; r4 = null;
            H.lockFromCoins(lockP({ myAddress: ORPHAN }), function (e) { r4 = e; });
            T.ok('4: ' + c[1] + ' → error BEFORE txncreate: nothingBuilt, no step, not POSTED, no txn command, the orphan never used',
                r4 && r4.nothingBuilt === true && !r4.step && r4.message.indexOf('POSTED:') !== 0
                && /^lock: the wallet's own address for the change could not be read \(.+\), so nothing was built$/.test(r4.message)
                && txnCmds().length === 0 && !cmds.some(function (x) { return x.indexOf(ORPHAN) >= 0; }));
            restore();
        });
        nodeWire(); r4 = null;
        H.lockFromCoins(lockP({ nodeChange: FRESH }), function (e) { r4 = e; });
        T.ok('4: the sweep\'s address (nodeChange) is used as given — no second read', !r4 && cmds.indexOf('getaddress') < 0 && changeOut()[0].indexOf(' address:' + FRESH + ' ') > 0);
        restore();
        ['', ORPHAN.toLowerCase(), FRESH + ' tokenid:0x00', '0x' + 'AB'.repeat(32)].forEach(function (bad) {
            nodeWire(); r4 = null;
            H.lockFromCoins(lockP({ nodeChange: bad }), function (e) { r4 = e; });
            T.ok('4: nodeChange is re-validated (' + JSON.stringify(bad) + '): refused before anything, no read, no txn',
                r4 && r4.nothingBuilt && cmds.length === 0);
            restore();
        });
        nodeWire(); r4 = null;
        H.lockFromCoins(lockP({ totalSelected: '5', myAddress: ORPHAN }), function (e) { r4 = e; });
        T.ok('4: no change → no address read and no change output', !r4 && cmds.indexOf('getaddress') < 0 && changeOut().length === 0 && txnCmds().length > 0);
        restore();
        // the other error kinds keep their meaning
        nodeWire(); failVerb = 'txninput'; r4 = null;
        H.lockFromCoins(lockP({}), function (e) { r4 = e; });
        T.ok('4: a failed build step carries .step, not nothingBuilt', r4 && r4.step === 'txninput' && !r4.nothingBuilt);
        restore();
        nodeWire(); failVerb = 'txnpost'; r4 = null;
        H.lockFromCoins(lockP({}), function (e) { r4 = e; });
        T.ok('4: a failed txnpost is POSTED:, not nothingBuilt', r4 && /^POSTED:/.test(r4.message) && !r4.nothingBuilt);
        restore();
        nodeWire(); r4 = null;
        H.lockFromCoins(lockP({ receiverPubkey: 'not hex' }), function (e) { r4 = e; });
        T.ok('4/6: a guard error is nothingBuilt, and no command was sent', r4 && r4.nothingBuilt && r4.message === 'lock: non-hex counterparty key' && cmds.length === 0);
        restore();
        nodeWire(); failVerb = 'newscript'; r4 = null;
        stub(AX.mds, 'cmdR', (function (inner) { return function (c, cb) { if (c.indexOf('scripts ') === 0) { cmds.push(c); return cb(new Error('cmd failed: scripts — unknown')); } inner(c, cb); }; })(AX.mds.cmdR));
        H.lockFromCoins(lockP({}), function (e) { r4 = e; });
        T.ok('4/6: a covenant registration failure (before txncreate) is nothingBuilt', r4 && r4.nothingBuilt && txnCmds().length === 0);
        restore();

        // ---- the maker (responder) path: a failed read never answers the take and never loses it ----
        var evs = [], rowsR = [], NOW = 2000000000, contracts = {};
        stub(DB, 'getEvents', function (h, cb) { cb(null, evs.filter(function (e) { return e.hash === DB.norm(h); })); });
        stub(DB, 'hasEvent', function (h, ev, cb) { cb(null, evs.some(function (e) { return e.hash === DB.norm(h) && e.event === ev; })); });
        stub(DB, 'logEvent', function (h, ev, t, a, note, cb) { evs.push({ hash: DB.norm(h), event: ev, note: note }); cb && cb(null); });
        var swapsR = {};
        stub(DB, 'getSwap', function (h, cb) { cb(null, swapsR[DB.norm(h)] || null); });
        stub(DB, 'upsertSwap', function (s, cb) { swapsR[DB.norm(s.hash)] = s; rowsR.push('upsert'); cb && cb(null); });
        stub(DB, 'deleteSwap', function (h, cb) { delete swapsR[DB.norm(h)]; rowsR.push('delete'); cb && cb(null); });
        function contract(h) {
            var c = { hashlock: h, contractId: EO.contractId(h), receiver: ETHCTX.ethAddr, timelock: NOW + 7000, tokenContract: EO.NET.usdt,
                requestAmount: D.parseUnits('5', 18), amount: D.parseUnits('5.05', 6), minimaPublicKey: H32('ab'), withdrawn: false, refunded: false };
            contracts[c.contractId] = c; return c;
        }
        stub(EO, 'make', function () { return { getContract: function (cid, cb) { cb(null, contracts[cid] || null); } }; });
        stub(H, 'myFreeCoins', function (tok, cb) { cb(null, [coin(H32('c9'), '500', MX)]); });   // largest-first: one big coin
        var wasX = AX.settle.secondEndpointAgrees; AX.settle.secondEndpointAgrees = function (cid, c, cb) { cb(true); };
        var po = AX.order.make(), pp = AX.order.pair(true, 0, 0, 1); pp.asks = [AX.order.level(1.01, 100)]; po.pairs.USDT = pp; po.usdtAvail = 500; po.minimaAvail = 500;
        R._reset(); IW._reset();
        R.configure({ rpc: { latestBlockTimestamp: function (cb) { cb(null, NOW); }, gasPrice: function (cb) { cb(null, 1000000000n); }, baseFeePerGasOrZero: function (cb) { cb(null, 0n); }, getBalance: function (a, cb) { cb(null, 1000000000000000000000000n); } }, ethPriv: H32('11'), ethAddr: ETHCTX.ethAddr,
            myMinimaPk: H32('0b'), myMinimaAddr: ORPHAN, myIdentity: AX.identity.fromSeed('r81-maker', 'usdtswap'),
            getOrder: function () { return po; }, notify: function () {}, onSwapsChanged: function () {} });
        try {
            var hT = H32('e7'); contract(hT); R.addIncoming(hT); R._htlc13()[DB.norm(hT)] = true;
            nodeWire(); addrReply = new Error('cmd failed: getaddress — node busy');
            R.processIncomingBuy(hT, 100, NOW, function () {});
            T.ok('4 maker: a failed change-address read builds nothing, writes no CPSENT, deletes its row, says it retries',
                txnCmds().length === 0 && !evs.some(function (e) { return e.event === DB.EV_CPSENT; }) && !swapsR[DB.norm(hT)]
                && rowsR.join() === 'upsert,delete'
                && evs.some(function (e) { return e.event === DB.EV_DECLINED && /^Maker lock failed: lock: the wallet's own address for the change could not be read .* — it retries on the next block\.$/.test(e.note); }));
            T.ok('4 maker: the take stays queued (not lost, not answered)', !!R._incoming()[DB.norm(hT)]);
            restore();   // everything is re-stubbed for the second poll below
        } catch (x) { T.ok('4 maker: threw ' + x, false); }
        // second poll, node answers: locks, change to the fresh address, never the persisted identity
        try {
            stub(DB, 'getEvents', function (h, cb) { cb(null, evs.filter(function (e) { return e.hash === DB.norm(h); })); });
            stub(DB, 'hasEvent', function (h, ev, cb) { cb(null, evs.some(function (e) { return e.hash === DB.norm(h) && e.event === ev; })); });
            stub(DB, 'logEvent', function (h, ev, t, a, note, cb) { evs.push({ hash: DB.norm(h), event: ev, note: note }); cb && cb(null); });
            stub(DB, 'getSwap', function (h, cb) { cb(null, swapsR[DB.norm(h)] || null); });
            stub(DB, 'upsertSwap', function (s, cb) { swapsR[DB.norm(s.hash)] = s; cb && cb(null); });
            stub(DB, 'deleteSwap', function (h, cb) { delete swapsR[DB.norm(h)]; cb && cb(null); });
            stub(EO, 'make', function () { return { getContract: function (cid, cb) { cb(null, contracts[cid] || null); } }; });
            stub(H, 'myFreeCoins', function (tok, cb) { cb(null, [coin(H32('c9'), '500', MX)]); });
            nodeWire();
            R.processIncomingBuy(H32('e7'), 101, NOW, function () {});
            T.ok('4 maker: the next poll locks it — change 495 to the node\'s fresh address, the persisted identity nowhere',
                evs.some(function (e) { return e.event === DB.EV_CPSENT; }) && changeOut().length === 1
                && changeOut()[0].indexOf(' amount:495 address:' + FRESH + ' ') > 0 && !cmds.some(function (c) { return c.indexOf(ORPHAN) >= 0; }));
        } finally { AX.settle.secondEndpointAgrees = wasX; R._reset(); R.configure(null); restore(); }

        // ======================= 3. no swap is STARTED while halted =======================
        var rows3, out3;
        function startWire() {
            rows3 = []; out3 = [];
            E.configure(ETHCTX);
            stub(DB, 'insertSecret', function (h, x, cb) { rows3.push('secret'); cb(null); });
            stub(DB, 'insertMyHtlc', function (h, a, t, cb) { rows3.push('myhtlc'); cb(null); });
            stub(DB, 'upsertSwap', function (s, cb) { rows3.push('row'); cb(null); });
            stub(H, 'generateSecret', function (cb) { rows3.push('secret-made'); cb(null, { secret: H32('77'), hash: H32('5a') }); });
            stub(AX.mds, 'cmdR', function (c, cb) { rows3.push('cmd:' + c); cb(new Error('no node')); });
        }
        IW._reset(); IW._setMismatch(true, false);
        var HALT = 'Not started, nothing was locked. ' + IW.summary();
        startWire();
        E.startSell(maker, '20', 'USDT', '19.8', false, function (e) { out3.push(e && e.message); });
        E.startBuy(maker, 'USDT', '19.8', '20', false, function (e) { out3.push(e && e.message); });
        E.executeOtc({ side: 'SELL', amount: '20', price: '0.99', peerMinimaPk: maker.mpk, peerEthAddr: maker.eth, peerCommsId: maker.cid }, function (e) { out3.push(e && e.message); });
        E.executeOtc({ side: 'BUY', amount: '20', price: '0.99', peerMinimaPk: maker.mpk, peerEthAddr: maker.eth, peerCommsId: maker.cid }, function (e) { out3.push(e && e.message); });
        T.eq('3: halted → startSell, startBuy and both OTC executions refuse with the halt summary', out3, [HALT, HALT, HALT, HALT]);
        T.eq('3: …before anything is read, recorded or locked', rows3, []);
        restore();
        // a sweep already running when the halt lands: its parts reach the engine and are refused, nothing locked, coins freed
        startWire(); E._resetPinned();
        var said3 = [];
        stub(H, 'mySpendableCoins', function (tok, cb) { cb(null, [coin('0xA', '30', MX), coin('0xB', '30', MX)]); });
        stub(AX.mds, 'cmdR', function (c, cb) { if (c === 'getaddress') return cb(null, { miniaddress: FRESH }); rows3.push('cmd:' + c); cb(new Error('no node')); });
        E.sweepSell([{ maker: maker, minima: '20', usdt: '19.8' }, { maker: maker, minima: '10', usdt: '9.9' }], function () { return {}; }, function (t) { said3.push(t); });
        T.eq('3: a sweep running when the halt lands: every part "did not lock" with the halt summary, nothing recorded',
            [said3[said3.length - 1], rows3], ['Sweep finished — part 1/2 (20 MxUSD): did not lock — ' + HALT + ' · part 2/2 (10 MxUSD): did not lock — ' + HALT, []]);
        restore();
        // no identitywatch module at all (a host without it): the gate is skipped, the next check speaks
        var savedIW = AX.identitywatch; delete AX.identitywatch;
        startWire();
        E.startSell(maker, '0.5', 'USDT', '0.495', false, function (e) { out3.push(e && e.message); });
        T.ok('3: no identitywatch module → not gated (the $1 check answers next)', /The smallest swap is \$1/.test(out3[out3.length - 1]));
        AX.identitywatch = savedIW; restore();
        IW._reset();
        startWire();
        E.startSell(maker, '0.5', 'USDT', '0.495', false, function (e) { out3.push(e && e.message); });
        T.ok('3: not halted → the gate is silent', /The smallest swap is \$1/.test(out3[out3.length - 1]));
        restore();

        // ======================= 6b. a pinned part whose lock failed before anything was built did not lock =======================
        var r6 = null, rows6 = [];
        E.configure(ETHCTX);
        stub(DB, 'insertSecret', function (h, x, cb) { cb(null); }); stub(DB, 'insertMyHtlc', function (h, a, t, cb) { cb(null); });
        stub(DB, 'upsertSwap', function (s, cb) { cb(null); });
        stub(DB, 'logEvent', function (h, ev, tok, amt, note, cb) { rows6.push(ev + ':' + note); cb && cb(null); });
        stub(DB, 'setSwapStatus', function (h, st, cb) { rows6.push('status:' + st); cb && cb(null); });
        stub(H, 'generateSecret', function (cb) { cb(null, { secret: H32('77'), hash: H32('5b') }); });
        stub(H, 'currentBlock', function (cb) { cb(null, 2447500); });
        nodeWire();
        var bad6 = { mpk: 'not hex', eth: maker.eth, cid: maker.cid };
        var pin6 = { ids: [H32('c1')], sum: '30', change: FRESH };
        E.startSell(bad6, '20', 'USDT', '19.8', false, function (e) { r6 = e; }, pin6);
        T.ok('6: a guard error before txncreate → definitely not locked: row closed never-locked "nothing was built", coins free, no txn',
            r6 && r6.message === 'Not started, nothing was locked. Nothing was built: lock: non-hex counterparty key'
            && rows6.join('|') === DB.EV_NEVER_LOCKED + ':nothing was built: lock: non-hex counterparty key|status:ERROR'
            && pin6.sent === false && txnCmds().length === 0);
        restore();

        // ======================= 6a. a status line before the address read =======================
        var said6 = [];
        E._resetPinned();
        stub(AX.mds, 'cmdR', function (c, cb) { /* getaddress never answers (mds.js on a 5xx) */ });
        E.sweepSell([{ maker: maker, minima: '10', usdt: '9.9' }], function () { return {}; }, function (t) { said6.push(t); });
        T.eq('6: a lost getaddress reply still leaves a status line', said6, ['Sweep in progress — part 1/1 (10 MxUSD): queued']);
        restore();

        // ======================= 1. a pin expires after 15 minutes =======================
        var clock = 1e12, started1 = [], sayA = [], sayB = [], sayC = [];
        E._resetPinned(); E._setNow(function () { return clock; }); E._setLater(function () {});
        stub(AX.mds, 'cmdR', function (c, cb) { if (c === 'getaddress') return cb(null, { miniaddress: FRESH }); cb(new Error('no')); });
        stub(H, 'mySpendableCoins', function (tok, cb) { cb(null, [coin('0xA', '30', MX)]); });   // the node still lists it: nothing spent it
        stub(E, 'startLeg', function (mk, sym, sell, minima, usdt, hooks, cb) { started1.push(hooks.coins.ids); /* never calls back */ });
        var L1 = [{ maker: maker, minima: '30', usdt: '29.7' }];
        E.sweepSell(L1, function () { return {}; }, function (t) { sayA.push(t); });
        clock += 15 * 60 * 1000 - 1;
        E.sweepSell(L1, function () { return {}; }, function (t) { sayB.push(t); });
        T.eq('1: a hung lock holds its coin for just under 15 minutes', [started1.length, sayB[sayB.length - 1]],
            [1, 'Sweep finished — part 1/1 (30 MxUSD): NOT sent — your wallet cannot fund it: have 0 MxUSD, need 30 MxUSD']);
        clock += 1;
        E.sweepSell(L1, function () { return {}; }, function (t) { sayC.push(t); });
        T.eq('1: at 15 minutes the pin is ignored and the coin (still unspent per the node) funds a new sweep', started1, [['0xA'], ['0xA']]);
        T.eq('1: the first sweep still says it is locking (its card stays as it was)', sayA[sayA.length - 1], 'Sweep in progress — part 1/1 (30 MxUSD): locking…');
        restore(); E._resetPinned(); E._setNow(function () { return Date.now(); }); E._setLater(null);

        // ======================= 7. only the service notifies a halt =======================
        var notes = [];
        globalThis.MDS = { log: function () {}, notify: function (t) { notes.push(t); } };
        stub(H, 'loadKeys', function (cb) { var k = ['CD'.repeat(32)]; k.total = 1; k.complete = true; cb(null, k); });
        stub(AX.mds, 'cmdR', function (c, cb) { cb(new Error('no node')); });
        var ctx7 = { htlc: { publickey: H32('ab') }, eth: { address: ETHCTX.ethAddr } };
        IW._reset(); IW.check(ctx7, null, true);
        T.eq('7: the page (quiet) halts but raises no notification', [IW.halted(), notes.length], [true, 0]);
        IW._reset(); IW.check(ctx7);
        T.eq('7: the service raises exactly one', [IW.halted(), notes.length], [true, 1]);
        restore(); IW._reset();
    } finally {
        restore(); globalThis.MDS = savedMDS; TR.setActive(savedActive); IW._reset(); E._resetPinned();
        try { E.configure(null); } catch (e) { }
    }
})();
