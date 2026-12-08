/* parallelsweep — 0.1.89 (named to run before signgate.test.js, which deliberately leaves its gate held at the end), the parallel sweep fix (owner, 7 Dec 2026: "every part of a sweep is an independent swap, started at
 * once, best price first. No part waits on another part's confirmations, failures or refusals"; decision 2: the buy's
 * maker notice goes BEFORE the USDT lock). Cause list: pandapools-htlc/SWEEP-INVESTIGATION.md. One section per item:
 *   1. sell: one split when the coins cannot fund every part, then every part locks at once; budgets start at MINED;
 *   2. buy: notice before lock, each part its own pinned MINIMA coin, parallel; pending = unknown = no lock; the maker
 *      drops a notice whose lock never appears (bounded) and an OTC hash never;
 *   3. one gas check for the whole sweep (N starts + a withdraw per open swap), parts past it refused before locking;
 *   4. the maker's CURRENT level must still take each part just before it locks;
 *   5. the maker reads its USDT (minus locks in flight) before each counter-leg and waits rather than revert;
 *   6. every due claim receipt confirmed in one pass (cap 8), status first then event;
 *   7. N parallel sweep writes on one key never have two signing or txn* commands in flight (signgate; the node's
 *      TxnDB is not thread-safe — proven live 7 Dec 2026).
 * Everything stubbed is restored. */
(function () {
    var E = AX.engine, DB = AX.swapdb, H = AX.htlc, EO = AX.ethops, TR = AX.trading, B = AX.book, O = AX.order, R = AX.responder, ST = AX.settle, D = AX.dec;
    var undo = [];
    function stub(o, n, f) { undo.push([o, n, o[n]]); o[n] = f; }
    function restore() { for (var i = undo.length - 1; i >= 0; i--) undo[i][0][undo[i][1]] = undo[i][2]; undo = []; }
    var savedActive = TR.active(), savedMDS = globalThis.MDS;
    var ME_ETH = '0x8f3cf7ad23cd3cadbd9735aff958023239c6a063';
    var CHG = 'MxG0812BTV5M3JTYA7ZNS1ZW0RY9N2PEC8EBQ3A4M6BJ6GRWPTGTVTFD7Q8D3G0';
    var maker = { mpk: '0x' + 'cd'.repeat(32), eth: '0x' + 'ef'.repeat(20), cid: '0x' + 'aa'.repeat(64), signerPk: '0x' + 'e1'.repeat(32) };
    var MX = TR.MXUSDT.tokenId;
    var timers, clock, said, started, splits, depthReply;
    function coin(id, amt, tok) { return { coinid: id, tokenamount: amt, amount: amt, tokenid: tok || MX }; }
    function tick() { var t = timers.shift(); if (!t) return false; clock += t.ms; t.fn(); return true; }
    function last() { return said[said.length - 1]; }
    function rpcUnread() {
        return { getBalance: function (a, cb) { cb(new Error('unread')); }, gasPrice: function (cb) { cb(new Error('unread')); },
            baseFeePerGasOrZero: function (cb) { cb(null, 0n); }, latestBlockTimestamp: function (cb) { cb(null, Math.floor(clock / 1000)); } };
    }
    /** The engine against a fake wallet: coinsOf(token, readNo) answers the spendable-coin read; sendPinned and
     *  confirmationDepth are recorded / scripted; startLeg is held open (each part finishes when the test says). */
    function wire(coinsOf, rpc) {
        timers = []; clock = 1e12; said = []; started = []; splits = []; depthReply = function () { return -1; };
        var reads = {};
        E._resetPinned();
        E.configure({ rpc: rpc || rpcUnread(), ethPriv: '0x' + '11'.repeat(32), ethAddr: ME_ETH, myMinimaPk: '0x' + '0b'.repeat(32), onSwapsChanged: function () {} });
        E._setLater(function (fn, ms) { timers.push({ fn: fn, ms: ms }); });
        E._setNow(function () { return clock; });
        stub(AX.mds, 'cmdR', function (c, cb) {
            if (c === 'getaddress') return cb(null, { miniaddress: CHG }, { status: true });
            if (c === 'balance tokenid:0x00') return cb(null, [{ sendable: '5', confirmed: '5', unconfirmed: '0' }], { status: true });
            cb(new Error('unexpected ' + c));
        });
        stub(H, 'mySpendableCoins', function (tok, cb) { reads[tok] = (reads[tok] || 0) + 1; var v = coinsOf(tok, reads[tok]); if (v instanceof Error) return cb(v); cb(null, v); });
        stub(H, 'sendPinned', function (p, cb) { splits.push({ p: p, at: clock, cb: cb }); });
        stub(H, 'confirmationDepth', function (id, cb) { cb(null, depthReply(id)); });
        stub(E, 'startLeg', function (mk, sym, sellMinima, minima, usdt, hooks, cb) {
            var pin = sellMinima ? hooks.coins : hooks.noticeCoin;
            started.push({ minima: minima, usdt: usdt, pin: pin, hooks: hooks, at: clock, done: function (err, sent) { if (sent || !err) pin.sent = true; cb(err || null, err ? undefined : '0xh'); } });
        });
        return reads;
    }
    var SIX = ['100.111111', '90.2', '80.333333', '70.4', '60.5', '50.000001'].map(function (m) { return { maker: maker, minima: m, usdt: D.mulFloor(m, '0.99', 6) }; });
    var SIX_SUM = SIX.reduce(function (t, l) { return D.sub(t, D.sub('0', l.minima)); }, '0');   // 451.544445

    try {
        TR.setActive(TR.MXUSDT);

        // ======================= 1. SELL: one split, then every part at once =======================
        // one coin holds all six parts: the coins cannot fund every part → ONE self-send, one exact coin per part + change
        var minedAt = null, deep = null;
        wire(function (tok, n) {
            if (!splits.length) return [coin('0xBIG', '500')];
            if (deep !== null && clock >= deep) return SIX.map(function (l, k) { return coin('0xS' + k, l.minima); }).concat([coin('0xCHANGE', D.sub('500', SIX_SUM))]);
            return [];
        });
        E.sweepSell(SIX, function () { return {}; }, function (t) { said.push(t); });
        T.eq('split: exactly one self-send, from the one coin, one exact output per part (best price first) to the node\'s own address',
            [splits.length, splits[0].p.coinids, splits[0].p.total, splits[0].p.tokenId, splits[0].p.change, splits[0].p.outputs.map(function (o) { return [o.amount, o.address]; })],
            [1, ['0xBIG'], '500', MX, CHG, SIX.map(function (l) { return [l.minima, CHG]; })]);
        T.eq('split: no part locks before its own coin exists', started.length, 0);
        T.ok('split: the status names every part, getting its own coin ready', /^Sweep in progress — part 1\/6 \(100\.111111 MxUSD\): getting its own coin ready — splitting your MxUSD into one coin per part/.test(last()));
        var TX = '0x' + 'a1'.repeat(32);
        // the split is posted; it is MINED only 9 minutes later (slow blocks), then 3 deep 4 minutes after that. Under 0.1.88 the
        // 5-minute budget ran from the POST: every waiting part would have been NOT sent at 5 minutes
        depthReply = function () { if (minedAt === null && clock - 1e12 >= 9 * 60000) { minedAt = clock; deep = clock + 4 * 60000; } return minedAt === null ? -1 : 0; };
        splits[0].cb(null, TX);
        while (started.length === 0 && tick()) { }
        T.eq('split: all six parts lock at ONE moment, on their own exact coins, after a single wait (budget from MINED)',
            [started.length, started.every(function (s) { return s.at === started[0].at; }), started.map(function (s) { return s.pin.ids[0]; }), (started[0].at - minedAt) >= 4 * 60000],
            [6, true, ['0xS0', '0xS1', '0xS2', '0xS3', '0xS4', '0xS5'], true]);
        T.ok('split: the wait was over 5 minutes from the post (the 0.1.88 budget would have refused every part)', started[0].at - 1e12 > E.SENDABLE_WAIT_MS);
        started.forEach(function (s) { s.done(); });
        T.ok('split: the result: six parts locked', /^Sweep finished — /.test(last()) && last().split('): locked').length === 7);
        restore();

        // coins enough for every part → no split, every part at once (the 0.1.79 path, unchanged)
        wire(function () { return SIX.map(function (l, k) { return coin('0xP' + k, l.minima); }); });
        E.sweepSell(SIX, function () { return {}; }, function (t) { said.push(t); });
        T.eq('enough coins: no split, six parts at once with no timer', [splits.length, started.length, timers.length], [0, 6, 0]);
        restore();

        // the split was never mined → every part NOT sent at SPLIT_MINE_MS, nothing locked
        wire(function () { return splits.length ? [] : [coin('0xBIG', '500')]; });
        E.sweepSell(SIX.slice(0, 2), function () { return {}; }, function (t) { said.push(t); });
        splits[0].cb(null, TX);
        while (tick()) { }
        T.eq('split never mined: after 10 minutes every part NOT sent, nothing locked, the txpow named in full', [started.length, (clock - 1e12) / 60000, last()],
            [0, 10, 'Sweep finished — part 1/2 (100.111111 MxUSD): NOT sent — the split transaction ' + TX + ' was not mined within 10 minutes, so nothing was locked (its coins stay in your wallet)'
                + ' · part 2/2 (90.2 MxUSD): NOT sent — the split transaction ' + TX + ' was not mined within 10 minutes, so nothing was locked (its coins stay in your wallet)']);
        restore();

        // mined, but its coins never reach 3 confirmations → NOT sent SPLIT_SPEND_MS after the block it was MINED in
        wire(function () { return splits.length ? [] : [coin('0xBIG', '500')]; });
        E.sweepSell(SIX.slice(0, 1).concat(SIX.slice(1, 2)), function () { return {}; }, function (t) { said.push(t); });
        var mined2 = null;
        depthReply = function () { if (mined2 === null && clock - 1e12 >= 120000) mined2 = clock; return mined2 === null ? -1 : 1; };
        splits[0].cb(null, TX);
        while (tick()) { }
        T.eq('mined, never 3 deep: NOT sent 10 minutes after MINED (2 min + 10), with have/need', [started.length, (clock - 1e12) / 60000,
            /part 1\/2 \(100\.111111 MxUSD\): NOT sent — the split coins had not become spendable within 10 minutes of being mined: have 0 MxUSD, need 100\.111111 MxUSD/.test(last())], [0, 12, true]);
        restore();

        // a split the node definitely did not post → every part NOT sent at once, its input free again
        wire(function () { return [coin('0xBIG', '500')]; });
        E.sweepSell(SIX.slice(0, 2), function () { return {}; }, function (t) { said.push(t); });
        var refused = new Error('Input spent or invalid proof. Nothing was posted.'); refused.step = 'txncheck';
        splits[0].cb(refused);
        T.eq('split refused: nothing locked, every part says why at once', [started.length, timers.length, last()], [0, 0,
            'Sweep finished — part 1/2 (100.111111 MxUSD): NOT sent — your MxUSD could not be split into one coin per part (Input spent or invalid proof. Nothing was posted.), so nothing was locked'
            + ' · part 2/2 (90.2 MxUSD): NOT sent — your MxUSD could not be split into one coin per part (Input spent or invalid proof. Nothing was posted.), so nothing was locked']);
        E.sweepSell(SIX.slice(0, 2), function () { return {}; }, function (t) { said.push(t); });
        T.eq('split refused: its input is not left pinned (a later sweep may split it)', [splits.length, splits[1].p.coinids], [2, ['0xBIG']]);
        restore();
        // an unknown split outcome (POSTED:) holds its input and waits for coins, bounded at mine + spend
        wire(function () { return splits.length ? [] : [coin('0xBIG', '500')]; });
        E.sweepSell(SIX.slice(0, 1).concat(SIX.slice(1, 2)), function () { return {}; }, function (t) { said.push(t); });
        splits[0].cb(new Error('POSTED:the node queued the post for approval (pending) — its outcome is unknown'));
        while (tick()) { }
        T.eq('split unknown: waited at most 20 minutes for coins, nothing locked', [started.length, (clock - 1e12) / 60000], [0, 20]);
        restore();

        // the wallet cannot cover every part: best price first, the parts it can cover go on, the rest are refused NOW
        wire(function () { return splits.length ? [coin('0xQ0', '100.111111'), coin('0xQ1', '90.2')] : [coin('0xC1', '120'), coin('0xC2', '75')]; });
        E.sweepSell(SIX.slice(0, 3), function () { return {}; }, function (t) { said.push(t); });
        T.eq('short wallet: part 3 (80.333333) refused at once with exact figures; parts 1-2 split from both coins',
            [splits[0].p.outputs.map(function (o) { return o.amount; }), splits[0].p.coinids.slice().sort(), /part 3\/3 \(80\.333333 MxUSD\): NOT sent — your wallet cannot fund it after the parts before it \(they take 190\.311111 MxUSD\): have 4\.688889 MxUSD, need 80\.333333 MxUSD$/.test(last())],
            [['100.111111', '90.2'], ['0xC1', '0xC2'], true]);
        restore();

        // the real split transaction: exact outputs, change to the node's own address, nothing stored, pending = unknown
        var cmds = [], postReply = { status: true, response: { txpowid: TX } };
        globalThis.MDS = { log: function () {}, cmd: function (c, cb) {
            cmds.push(c);
            var verb = c.split(' ')[0];
            if (verb === 'txncheck') return cb({ status: true, response: { valid: { mmrproofs: true, scripts: true, basic: true }, validamounts: true, allsignaturesvalid: true, validtransaction: true, inputs: 1, scripts: 1 } });
            if (verb === 'txnpost') return cb(postReply);
            if (verb === 'scripts') return cb({ status: true, response: { miniaddress: /address:(\S+)/.exec(c)[1] } });
            cb({ status: true, response: {} });
        } };
        var got = null;
        H.sendPinned({ coinids: ['0xB16C01'], total: '500', tokenId: MX, change: CHG, outputs: [{ amount: '100.111111', address: CHG }, { amount: '90.2', address: CHG }] }, function (e, id) { got = { e: e, id: id }; });
        var tid = /txncreate id:(\S+)/.exec(cmds[0])[1];
        T.eq('sendPinned: the exact transaction (inputs pinned, outputs exact, change to the node address, storestate:false)', cmds.map(function (c) { return c.split(tid).join('ID'); }), [
            'txncreate id:ID', 'txninput id:ID coinid:0xB16C01',
            'txnoutput id:ID amount:100.111111 address:' + CHG + ' tokenid:' + MX + ' storestate:false',
            'txnoutput id:ID amount:90.2 address:' + CHG + ' tokenid:' + MX + ' storestate:false',
            'txnoutput id:ID amount:309.688889 address:' + CHG + ' tokenid:' + MX + ' storestate:false',
            'txnsign id:ID publickey:auto', 'txnbasics id:ID', 'txncheck id:ID', 'txnpost id:ID mine:true txndelete:true']);
        T.eq('sendPinned: posted → its txpow id', [got.e, got.id], [null, TX]);
        cmds = []; postReply = { status: false, pending: true, pendinguid: '0x01' }; got = null;
        H.sendPinned({ coinids: ['0xB16C01'], total: '500', tokenId: MX, change: CHG, outputs: [{ amount: '500', address: CHG }] }, function (e, id) { got = { e: e, id: id }; });
        T.ok('sendPinned: a post the node only queued (pending:true) is UNKNOWN (POSTED:), never success', got.e && /^POSTED:/.test(got.e.message) && !got.e.nothingBuilt && cmds.indexOf('txnoutput') < 0);
        got = null;
        H.sendPinned({ coinids: ['0xB16C01'], total: '50', tokenId: MX, change: CHG, outputs: [{ amount: '60', address: CHG }] }, function (e) { got = e; });
        T.ok('sendPinned: outputs over the coins → nothing built', got && got.nothingBuilt && /hold 50, the outputs need 60/.test(got.message));
        got = null;
        H.sendPinned({ coinids: ['0xB16C01'], total: '500', tokenId: MX, change: 'MxSHORT', outputs: [{ amount: '60', address: CHG }] }, function (e) { got = e; });
        T.ok('sendPinned: change and no valid node address → nothing built', got && got.nothingBuilt);
        // a pinned sell lock whose post the node only queued is unknown for a sweep part (its card stays open)
        cmds = []; got = null;
        H.lockFromCoins({ coinids: ['0xB16C01'], totalSelected: '10', amount: '10', requestAmount: '9.9', reqToken: EO.NET.usdt, receiverPubkey: maker.mpk,
            ownerEthKey: ME_ETH, hashlock: '0x' + '5a'.repeat(32), timelockBlock: 100, otc: 'FALSE', myPubkey: '0x0B0B', tokenId: MX, nodeChange: CHG, pendingIsUnknown: true },
            function (e) { got = e; });
        T.ok('lockFromCoins (sweep part): pending:true on txnpost is POSTED (unknown), never "locked"', got && /^POSTED:/.test(got.message));
        globalThis.MDS = savedMDS;

        // ======================= 2. BUY: notice first, own MINIMA coin, every part at once =======================
        var B3 = [{ maker: maker, minima: '10', usdt: '10.1' }, { maker: maker, minima: '20', usdt: '20.2' }, { maker: maker, minima: '30', usdt: '30.3' }];
        stub(EO, 'ensureAllowance', function (o, t, n, cb) { cb(null, true); });
        wire(function (tok) { return tok === '0x00' ? [coin('0xM1', '1', '0x00'), coin('0xM2', '2', '0x00'), coin('0xM3', '3', '0x00')] : []; });
        var ended = [];
        E.sweepBuy(B3, function () { return {}; }, function (t) { said.push(t); }, function (r) { ended.push(r); });
        T.eq('buy: all three parts start at once, best price first, each with its OWN MINIMA notice coin', [started.map(function (s) { return [s.usdt, s.pin.ids]; }), timers.length],
            [[['10.1', ['0xM1']], ['20.2', ['0xM2']], ['30.3', ['0xM3']]], 0]);
        var notStarted = new Error('Not started, nothing was locked. The maker could not be told about this swap (take send: down), so no USDT was locked.'); notStarted.nothingLocked = true;
        started[1].done(notStarted);
        var unknownLock = new Error('ETH send outcome unknown'); unknownLock.lockMaybeSent = true; unknownLock.hash = '0x' + 'c3'.repeat(32);
        started[2].done(unknownLock, true); started[0].done();
        T.eq('0.1.93 (F4/F6): a finished sweep hands its host each part\'s outcome and swap hash (never matched by time), once',
            ended, [[{ i: 0, outcome: 'locked', hash: '0xh', note: '' }, { i: 1, outcome: 'notsent', hash: '', note: notStarted.message },
                { i: 2, outcome: 'unknown', hash: '0x' + 'c3'.repeat(32), note: 'ETH send outcome unknown' }]]);
        T.eq('buy: each part ends in its own words; an unknown lock keeps its card open; none stops another', last(),
            'Buy sweep finished — part 1/3 (10.1 USDT): locked, maker notified · part 2/3 (20.2 USDT): not started: ' + notStarted.message
            + ' · part 3/3 (30.3 USDT): MAY have locked (ETH send outcome unknown) — its swap card stays open until the lock is found or refunded');
        restore();
        // one MINIMA coin for three parts → ONE split into three notice coins, then all three at once
        stub(EO, 'ensureAllowance', function (o, t, n, cb) { cb(null, true); });
        wire(function (tok) { return tok !== '0x00' ? [] : splits.length && clock >= 1e12 + 200000 ? [coin('0xN0', E.NOTICE_COIN, '0x00'), coin('0xN1', E.NOTICE_COIN, '0x00'), coin('0xN2', E.NOTICE_COIN, '0x00'), coin('0xNC', '0.99997', '0x00')] : splits.length ? [] : [coin('0xONE', '1', '0x00')]; });
        depthReply = function () { return 0; };
        E.sweepBuy(B3, function () { return {}; }, function (t) { said.push(t); });
        T.eq('buy, one MINIMA coin: one split into three ' + E.NOTICE_COIN + ' notice coins', [splits.length, splits[0].p.tokenId, splits[0].p.coinids, splits[0].p.outputs.map(function (o) { return o.amount; })],
            [1, '0x00', ['0xONE'], [E.NOTICE_COIN, E.NOTICE_COIN, E.NOTICE_COIN]]);
        splits[0].cb(null, TX);
        while (started.length === 0 && tick()) { }
        T.eq('buy, one MINIMA coin: then all three start together, one notice coin each', [started.map(function (s) { return s.pin.ids[0]; }), started.every(function (s) { return s.at === started[0].at; })],
            [['0xN0', '0xN1', '0xN2'], true]);
        restore();
        // the USDT approval for the whole sweep comes first: parts started meanwhile would each be refused "approving"
        var approveReads = 0;
        stub(EO, 'ensureAllowance', function (o, t, n, cb) { approveReads++; cb(null, approveReads >= 3); });
        wire(function (tok) { return tok === '0x00' ? [coin('0xM1', '1', '0x00'), coin('0xM2', '2', '0x00')] : []; });
        E.sweepBuy(B3.slice(0, 2), function () { return {}; }, function (t) { said.push(t); });
        T.ok('buy: waiting for the approval, nothing started', started.length === 0 && /approving the USDT spend for the whole sweep/.test(last()));
        tick(); tick();
        T.eq('buy: approved → both parts start', started.length, 2);
        restore();

        // ---- the notice goes BEFORE the lock, and the lock only after the node ACCEPTED it ----
        var order, noticeReply, ncCalls;
        function buyWire(rpc) {
            order = []; ncCalls = 0; clock = 1e12;
            E._setNow(function () { return clock; });
            E.configure({ rpc: rpc || rpcUnread(), ethPriv: '0x' + '11'.repeat(32), ethAddr: ME_ETH, myMinimaPk: '0x' + '0b'.repeat(32), onSwapsChanged: function () {} });
            stub(EO, 'ensureAllowance', function (o, t, n, cb) { order.push('allowance'); cb(null, true); });
            stub(H, 'generateSecret', function (cb) { cb(null, { secret: '0x' + '77'.repeat(32), hash: '0x' + '5b'.repeat(32) }); });
            stub(DB, 'insertSecret', function (h, s, cb) { order.push('record'); cb(null); });
            stub(DB, 'insertMyHtlc', function (h, a, t, cb) { cb(null); });
            stub(DB, 'upsertSwap', function (s, cb) { cb(null); });
            stub(DB, 'hasEvent', function (h, ev, cb) { cb(null, false); });
            stub(DB, 'logEvent', function (h, ev, tok, a, note, cb) { order.push('event:' + ev); cb && cb(null); });
            stub(DB, 'allSwaps', function (cb) { cb(null, []); });
            stub(DB, 'setSwapStatus', function (h, st, cb) { order.push('status:' + st); cb && cb(null); });
            stub(EO, 'make', function () { return { blockNumber: function (cb) { cb(null, 100n); }, balanceOfAt: function (t, b, cb) { cb(null, 10n ** 30n); }, getContractAt: function (c, b, cb) { cb(null, null); }, newContract: function () { ncCalls++; order.push('lock'); arguments[8](null, '0x' + 'f0'.repeat(32)); } }; });
            globalThis.MDS = { log: function () {}, cmd: function (c, cb) {
                var verb = c.split(' ')[0];
                if (verb === 'send') { order.push('notice'); return cb(noticeReply); }
                if (verb === 'balance') return cb({ status: true, response: [{ sendable: '5', confirmed: '5', unconfirmed: '0' }] });
                cb({ status: false, error: 'unexpected ' + c });
            } };
        }
        var me = AX.identity.fromSeed('parallel-sweep-taker', 'usdtswap');
        var hooksB = { me: me, myPublicId: me.publicId() };
        function startBuyLeg(hooks) { var r = null; E.startLeg(maker, 'USDT', false, '10', '10.1', hooks, function (e, h) { r = { e: e, h: h }; }); return r; }
        buyWire(); noticeReply = { status: true, response: { txpowid: TX } };
        var rb = startBuyLeg(hooksB);
        T.eq('notice first: the notice is accepted, THEN the secret row, who was told, the lock', [rb.e, order],
            [null, ['allowance', 'notice', 'record', 'event:' + DB.EV_TAKE_SENT, 'lock', 'event:' + DB.EV_STARTED]]);
        restore(); buyWire(); noticeReply = { status: false, pending: true, pendinguid: '0x01', error: 'This command needs to be confirmed and is now pending..' };
        rb = startBuyLeg(hooksB);
        T.ok('notice pending:true (a vault-locked node queued it): UNKNOWN → nothing recorded, no USDT locked', ncCalls === 0 && order.indexOf('record') < 0 && rb.e.nothingLocked
            && /^Not started, nothing was locked\. The maker notice got no clear answer from your node \(take send: the node queued it for approval \(pending\)/.test(rb.e.message));
        restore(); buyWire(); noticeReply = { command: 'send', status: false, message: 'Insufficient funds.. you only have 0 require:0.000000001' };
        rb = startBuyLeg(hooksB);
        T.ok('notice refused by the node: the maker could not be told → no USDT locked', ncCalls === 0 && rb.e.nothingLocked && /The maker could not be told about this swap \(take send: cmd failed/.test(rb.e.message));
        restore(); buyWire(); noticeReply = null;
        rb = startBuyLeg(hooksB);
        T.ok('notice with no reply at all: no USDT locked', ncCalls === 0 && rb.e.nothingLocked);
        restore(); buyWire(); noticeReply = { status: true };
        rb = startBuyLeg({});
        T.ok('a maker that cannot be told (no identity / no contact id): refused before anything, no notice, no lock',
            rb.e.nothingLocked && order.length === 0 && /publishes no contact id, so it could not be told/.test(rb.e.message));
        restore();
        // the lock goes out within 10 minutes of the notice, or not at all (the agreed rule; the maker waits 30)
        var slow = rpcUnread(); slow.latestBlockTimestamp = function (cb) { clock += E.NOTICE_TO_LOCK_MAX_MS + 1; cb(null, Math.floor(clock / 1000)); };
        buyWire(slow); noticeReply = { status: true, response: { txpowid: TX } };
        rb = startBuyLeg(hooksB);
        T.ok('notice older than 10 minutes at lock time: no lock, said with the full hashlock', ncCalls === 0 && rb.e.nothingLocked
            && rb.e.message.indexOf('more than 10 minutes ago, so no USDT was locked. Hashlock: 0x' + '5b'.repeat(32)) > 0 && order.indexOf('record') < 0);
        restore();
        // a pinned notice goes out from exactly its coin, state[99] on the notice output only
        buyWire(); var tcmds = [];
        globalThis.MDS = { log: function () {}, cmd: function (c, cb) {
            tcmds.push(c); var verb = c.split(' ')[0];
            if (verb === 'txncheck') return cb({ status: true, response: { valid: { mmrproofs: true, scripts: true, basic: true }, validamounts: true, allsignaturesvalid: true, validtransaction: true, inputs: 1, scripts: 1 } });
            if (verb === 'txnpost') return cb({ status: true, response: { txpowid: TX } });
            if (verb === 'send') return cb({ status: false, error: 'a pinned notice never uses send' });
            cb({ status: true, response: {} });
        } };
        var npin = { ids: ['0xA0C01'], sum: '0.00001', change: CHG };
        rb = startBuyLeg({ me: me, myPublicId: me.publicId(), noticeCoin: npin });
        var nid = /txncreate id:(\S+)/.exec(tcmds[0])[1], tshape = tcmds.map(function (c) { return c.split(nid).join('ID').replace(/value:0x[0-9a-fA-F]+/, 'value:0xBLOB'); });
        T.eq('pinned notice: from exactly its coin; 1 nano to the TAKE address with the sealed state; the rest back to the node', tshape, [
            'txncreate id:ID', 'txninput id:ID coinid:0xA0C01', 'txnstate id:ID port:99 value:0xBLOB',
            'txnoutput id:ID amount:' + AX.take.AMOUNT + ' address:' + AX.take.address() + ' tokenid:0x00 storestate:true',
            'txnoutput id:ID amount:0.000009999 address:' + CHG + ' tokenid:0x00 storestate:false',
            'txnsign id:ID publickey:auto', 'txnbasics id:ID', 'txncheck id:ID', 'txnpost id:ID mine:true txndelete:true']);
        T.ok('pinned notice: accepted → locked; its coin is marked sent', !rb.e && ncCalls === 1 && npin.sent === true);
        restore();

        // ---- the MAKER: a notice whose lock is not visible yet ----
        var mt = 5e12, gc = 0, contract = null, HB = '0x' + '6c'.repeat(32);
        R._reset(); R._setNow(function () { return mt; });
        R.configure({ rpc: { latestBlockTimestamp: function (cb) { cb(null, Math.floor(mt / 1000)); } }, ethPriv: '0x' + '11'.repeat(32), ethAddr: '0x' + 'ab'.repeat(20),
            myMinimaPk: '0x0B0B', myMinimaAddr: 'MxADDR', getOrder: function () { return null; } });
        stub(DB, 'getSwap', function (h, cb) { cb(null, null); });
        stub(DB, 'hasEvent', function (h, ev, cb) { cb(null, false); });
        stub(EO, 'make', function () { return { getContract: function (cid, cb) { gc++; cb(null, contract); } }; });
        R.addIncoming(HB, false, 100);
        for (var poll = 0; poll < 36; poll++) { R.processIncomingBuy(HB, 100, Math.floor(mt / 1000), function () {}); mt += 50000; }
        T.eq('maker: a notice with no lock yet is kept and its lock looked for on every block, 30 minutes', [gc, !!R._incoming()[HB.slice(2)]], [36, true]);
        mt += 60000; R.processIncomingBuy(HB, 100, 0, function () {});
        T.ok('maker: past 30 minutes with no lock → dropped (nothing was reserved for it)', !R._incoming()[HB.slice(2)]);
        R.addIncoming(HB, false, 100);
        T.ok('maker: the same notice coin, scanned again, does not bring it back', !R._incoming()[HB.slice(2)]);
        R.addIncoming(HB, true);
        T.ok('maker: an OTC hash (force) is never kept out', !!R._incoming()[HB.slice(2)]);
        mt += R.NOTICE_LOCK_WAIT_MS * 2; gc = 0;
        R.processIncomingBuy(HB, 100, 0, function () {});
        T.ok('maker: an OTC hash is never dropped for a late lock', !!R._incoming()[HB.slice(2)] && gc === 1);
        R._reset();
        var H2 = '0x' + '6d'.repeat(32); mt = 5e12;
        R.addIncoming(H2, false, 100);
        stub(EO, 'make', function () { return { getContract: function (cid, cb) { cb(new Error('rpc down')); } }; });
        mt += R.NOTICE_LOCK_WAIT_MS + 60000; R.processIncomingBuy(H2, 100, 0, function () {});
        T.ok('maker: an unreadable Ethereum proves nothing — the notice is not dropped on an RPC error', !!R._incoming()[H2.slice(2)]);
        R._reset(); R._setNow(function () { return Date.now(); });
        restore();

        // ======================= 3. ONE gas check for the whole sweep =======================
        var gp = 2000000000n, price = AX.ethtx.priced(gp, 0n), G = AX.ethhtlc.NET.gas;
        var need4 = price * (BigInt(G.withdraw) * 4n + BigInt(G.withdraw) * 2n);   // 4 sell starts (withdraws) + 2 open swaps
        var rich = { getBalance: function (a, cb) { cb(null, need4); }, gasPrice: function (cb) { cb(null, gp); }, baseFeePerGasOrZero: function (cb) { cb(null, 0n); },
            latestBlockTimestamp: function (cb) { cb(null, 1700000000); } };
        stub(DB, 'activeHashes', function (cb) { cb(null, ['0x01', '0x02']); });
        wire(function () { return SIX.map(function (l, k) { return coin('0xP' + k, l.minima); }); }, rich);
        E.sweepSell(SIX, function () { return {}; }, function (t) { said.push(t); });
        var gasWhy = 'Not started, nothing was locked. Ethereum gas: your ETH covers 4 of the 6 parts with the withdraws of your 2 open swaps; all 6 need about '
            + D.formatUnits(price * BigInt(G.withdraw) * 2n, 18) + ' more ETH. Send ETH on Ethereum to ' + ME_ETH;
        T.eq('gas: ETH for 4 parts + 2 open withdraws → parts 1-4 lock, 5-6 refused BEFORE anything of them is locked (full address)',
            [started.map(function (s) { return s.minima; }), last().indexOf('part 5/6 (60.5 MxUSD): NOT sent — ' + gasWhy) > 0, last().indexOf('part 6/6 (50.000001 MxUSD): NOT sent — ' + gasWhy) > 0],
            [SIX.slice(0, 4).map(function (l) { return l.minima; }), true, true]);
        restore();
        var k3 = null;
        stub(DB, 'activeHashes', function (cb) { cb(null, []); });
        E.configure({ rpc: { getBalance: function (a, cb) { cb(null, price * (BigInt(G.approve) + 3n * BigInt(G.newContract))); }, gasPrice: function (cb) { cb(null, gp); },
            baseFeePerGasOrZero: function (cb) { cb(null, 0n); } }, ethPriv: '0x' + '11'.repeat(32), ethAddr: ME_ETH, myMinimaPk: '0x0B0B' });
        E.sweepGas(true, 3, function (k) { k3 = k; });
        T.eq('gas (buy): one approve + N newContracts exactly covered → all N; one wei less → N-1', k3, 3);
        E.configure({ rpc: { getBalance: function (a, cb) { cb(null, price * (BigInt(G.approve) + 3n * BigInt(G.newContract)) - 1n); }, gasPrice: function (cb) { cb(null, gp); },
            baseFeePerGasOrZero: function (cb) { cb(null, 0n); } }, ethPriv: '0x' + '11'.repeat(32), ethAddr: ME_ETH, myMinimaPk: '0x0B0B' });
        E.sweepGas(true, 3, function (k) { k3 = k; });
        T.eq('gas (buy): one wei short → 2', k3, 2);
        E.configure({ rpc: rpcUnread(), ethPriv: '0x' + '11'.repeat(32), ethAddr: ME_ETH, myMinimaPk: '0x0B0B' });
        E.sweepGas(false, 6, function (k, why) { k3 = [k, why]; });
        T.eq('gas: an unreadable balance never blocks (the per-part check stays)', k3, [6, null]);
        restore();

        // ======================= 4. the maker's CURRENT level must still take the part =======================
        var o = O.make(); o.usdtAvail = 1000; o.minimaAvail = 1000;
        o.pairs.USDT = O.pair(true, 0, 0, 0); o.pairs.USDT.bids = [O.level(0.99, 100)]; o.pairs.USDT.asks = [O.level(1.01, 100)];
        T.eq('level: a sell exactly at the bid passes; a hair above refused; over the size refused', [
            B.levelCovers(o, true, '50', '49.5'), !!B.levelCovers(o, true, '50', '49.500001'), !!B.levelCovers(o, true, '101', '99.99')], [null, true, true]);
        T.eq('level: a buy exactly at the ask passes; a hair under refused', [B.levelCovers(o, false, '50', '50.5'), !!B.levelCovers(o, false, '50', '50.499999')], [null, true]);
        T.eq('level: the price-moved text names the new best and this part in full',
            B.levelCovers(o, true, '50', '49.75'), 'the maker\'s price moved: its best bid that takes 50 is now 0.99 (this part: 49.75 USDT for 50)');
        o.usdtAvail = 40;
        T.ok('level: a bid the maker\'s USDT no longer backs is refused (balance clamp)', !!B.levelCovers(o, true, '50', '49.5'));
        T.eq('level: no maker → refused', B.levelCovers(null, true, '1', '1'), 'the maker is no longer in the book');
        T.ok('level: an order with no pairs at all → refused, never a throw (a hook must always answer)', /^the maker no longer buys /.test(B.levelCovers({ signerPk: '0xA' }, true, '1', '1')));
        var withdrawn = 0, rl = null, leg = 0;
        stub(E, 'startSell', function () { leg++; });
        E.startLeg(maker, 'USDT', true, '50', '49.75', { makerLive: function (cb) { cb(false, 'Not started, nothing was locked: the maker\'s price moved.'); }, onWithdrawn: function () { withdrawn++; } }, function (e) { rl = e; });
        T.ok('startLeg: a level that no longer covers the part → NOT sent with that reason, nothing started', rl && rl.nothingLocked && leg === 0 && rl.message === 'Not started, nothing was locked: the maker\'s price moved.');
        restore();

        // ======================= 5. the maker's USDT is read before each counter-leg =======================
        var bal = 0n, nc5 = 0, visible = {}, declines = [];
        R._reset();
        stub(DB, 'hasEvent', function (h, ev, cb) { cb(null, false); });
        stub(DB, 'getEvents', function (h, cb) { cb(null, []); });
        var rows5 = {};
        stub(DB, 'getSwap', function (h, cb) { cb(null, rows5[h] || null); });
        stub(DB, 'upsertSwap', function (sw, cb) { rows5[sw.hash] = sw; cb && cb(null); });
        stub(DB, 'deleteSwap', function (h, cb) { delete rows5[h]; cb && cb(null); });
        stub(DB, 'logEvent', function (h, ev, tok, amt, note, cb) { if (ev === DB.EV_DECLINED) declines.push(note); cb && cb(null); });
        stub(EO, 'ensureAllowance', function (ops, tok, need, cb) { cb(null, true); });
        stub(DB, 'allSwaps', function (cb) { cb(null, Object.keys(rows5).map(function (k) { return rows5[k]; })); });
        stub(EO, 'make', function () { return {
            blockNumber: function (cb) { cb(null, 100n); },
            balanceOfAt: function (t, tag, cb) { cb(null, bal); },
            getContractAt: function (cid, tag, cb) { cb(null, visible[cid] ? { owner: '0xMAKER' } : null); },
            balanceOf: function (t, cb) { cb(null, bal); },   // the 0.1.89 reads, so the R-section below also runs on 2db8f818
            getContract: function (cid, cb) { cb(null, visible[cid] ? { owner: '0xMAKER' } : null); },
            newContract: function (mpk, recv, h, tl, tok, sell, req, otc, cb) { nc5++; cb(null, '0x' + 'f0'.repeat(32)); } }; });
        var o5 = O.make(); o5.pairs.USDT = O.pair(true, 0, 0, 0); o5.pairs.USDT.bids = [O.level(0.99, 1000)];
        R.configure({ rpc: { latestBlockTimestamp: function (cb) { cb(null, Math.floor(Date.now() / 1000)); } }, ethPriv: '0x' + '11'.repeat(32),
            ethAddr: '0xMAKERETH', myMinimaPk: '0x0B0B', myMinimaAddr: 'MxADDR', getOrder: function () { return o5; }, notify: function () {} });
        function take(h, usdtAmt, mx) { return { tokenid: TR.active().tokenId, tokenamount: mx, amount: mx, created: '90',
            state: { '1': usdtAmt, '2': '[ETH:' + EO.NET.usdt + ']', '3': '1000', '4': '0x0B0B', '5': h, '6': '0xTAKERETH', '7': 'FALSE' } }; }
        var HA = '0x' + '7a'.repeat(32), HB5 = '0x' + '7b'.repeat(32);
        bal = 49500000n;   // 49.5 USDT: covers exactly one 49.5 lock
        R.onSellTake(take(HA, '49.5', '50'), 100, function () {});
        R.onSellTake(take(HB5, '49.5', '50'), 100, function () {});
        T.eq('maker USDT: balance 49.5 covers the first 49.5 lock exactly; the second is NOT sent (the first is in flight, not mined)',
            [nc5, !!rows5[HA], !!rows5[HB5]], [1, true, false]);
        T.ok('maker USDT: the shortfall is recorded with exact figures, and retried', declines.some(function (d) {
            return d === 'Not answered yet: this maker\'s USDT is short at block 100: 49.5 USDT minus 49.5 committed to locks not in that block, and this lock needs 49.5 USDT — tried again on the next block'; }));
        visible[EO.contractId(HA)] = true; bal = 49500000n;   // the first is mined: the balance already shows it, but here it was topped up
        R.onSellTake(take(HB5, '49.5', '50'), 101, function () {});
        T.eq('maker USDT: once the first lock is mined (out of the in-flight sum) and the balance covers it, the second locks', [nc5, !!rows5[HB5]], [2, true]);
        var HC = '0x' + '7c'.repeat(32); bal = 1000000n;
        R.onSellTake(take(HC, '49.5', '50'), 102, function () {});
        T.ok('maker USDT: short → nothing sent on chain (no revert, no gas)', nc5 === 2 && !rows5[HC]);
        R._reset();
        restore();

        // ======================= 6. every due claim confirmed in one pass (cap 8) =======================
        var sw6 = [], ev6 = {}, order6 = [];
        for (var i6 = 0; i6 < 10; i6++) {
            var h6 = '0x' + ('0' + i6).slice(-2).repeat(32);
            sw6.push({ hash: h6, status: DB.ST_LOCKED });
            ev6[h6] = [{ event: DB.EV_MINIMA_CLAIM_SUBMITTED, note: '0x' + ('a' + i6).repeat(32), amount: '10', token: MX }];
        }
        stub(DB, 'allSwaps', function (cb) { cb(null, sw6); });
        stub(DB, 'getEvents', function (h, cb) { cb(null, ev6[h]); });
        stub(DB, 'getSwap', function (h, cb) { cb(null, sw6.filter(function (s) { return s.hash === h; })[0]); });
        stub(DB, 'setSwapStatus', function (h, s, cb) { order6.push('status:' + h.slice(2, 4)); sw6.forEach(function (x) { if (x.hash === h) x.status = s; }); cb(null); });
        stub(DB, 'logEvent', function (h, ev, tok, a, note, cb) { order6.push('event:' + h.slice(2, 4)); cb && cb(null); });
        stub(H, 'confirmationDepth', function (id, cb) { cb(null, 3); });
        ST.configure({ rpc: {}, ethPriv: '0x11', ethAddr: ME_ETH, myMinimaPk: '0x0B0B', myMinimaAddr: 'MxADDR', notify: function () {} });
        ST.confirmPendingMinima(function () {});
        T.eq('settle: one pass confirms ' + ST.CONFIRM_PER_PASS + ' due claims (was 1 per pass)', sw6.filter(function (s) { return s.status === DB.ST_COMPLETE; }).length, 8);
        T.eq('settle: status first, then the event, for each', order6.slice(0, 4), ['status:00', 'event:00', 'status:01', 'event:01']);
        ST.confirmPendingMinima(function () {});
        T.eq('settle: the next pass confirms the rest', sw6.filter(function (s) { return s.status === DB.ST_COMPLETE; }).length, 10);
        restore();

        // ======================= 8. review of 0.1.89 (REVIEW-SWEEP-JS.md R1–R9): each fails on 2db8f818 =======================
        // R1: a part refused at the first look stays refused, even when coins arrive while the split is awaited (SELL)
        var L3 = [{ maker: maker, minima: '10', usdt: '9.9' }, { maker: maker, minima: '20', usdt: '19.8' }, { maker: maker, minima: '30', usdt: '29.7' }];
        wire(function () { return splits.length ? [coin('0xS0', '10'), coin('0xS1', '20'), coin('0xCH', '5'), coin('0xNEW30', '30')] : [coin('0xA35', '35')]; });
        depthReply = function () { return 0; };
        E.sweepSell(L3, function () { return {}; }, function (t) { said.push(t); });
        var r1pre = /part 3\/3 \(30 MxUSD\): NOT sent — your wallet cannot fund it/.test(last());
        splits[0].cb(null, TX);
        while (started.length === 0 && tick()) { }
        T.eq('R1: sell 10/20/30 from 35 — part 3 refused at once; 30 more arrives during the split; only parts 1-2 lock, part 3 stays NOT sent',
            [r1pre, started.map(function (s) { return s.pin.ids[0]; }), /part 3\/3 \(30 MxUSD\): NOT sent — your wallet cannot fund it/.test(last())], [true, ['0xS0', '0xS1'], true]);
        restore();
        // R1, BUY: the same path (notice coins)
        stub(EO, 'ensureAllowance', function (o, t, n, cb) { cb(null, true); });
        wire(function (tok) { return tok !== '0x00' ? [] : splits.length ? [coin('0xN0', E.NOTICE_COIN, '0x00'), coin('0xN1', E.NOTICE_COIN, '0x00'), coin('0xNC', '0.000005', '0x00'), coin('0xNEW', '0.5', '0x00')] : [coin('0xT25', '0.000025', '0x00')]; });
        depthReply = function () { return 0; };
        E.sweepBuy(B3, function () { return {}; }, function (t) { said.push(t); });
        splits[0].cb(null, TX);
        while (started.length === 0 && tick()) { }
        T.eq('R1: buy x3 from one 0.000025 coin — part 3 refused at once; MINIMA arrives during the split; only parts 1-2 start',
            [started.map(function (s) { return s.usdt; }), /part 3\/3 \(30\.3 USDT\): not started: /.test(last())], [['10.1', '20.2'], true]);
        restore();

        // R2: the 10-minute notice-to-lock deadline binds the broadcast, not just the moment before the rows are written
        buyWire(); noticeReply = { status: true, response: { txpowid: TX } };
        stub(DB, 'insertSecret', function (h, s, cb) { order.push('record'); clock += 31 * 60000; cb(null); });   // a slow secret write
        rb = startBuyLeg(hooksB);
        T.ok('R2: the secret write took 31 minutes after the notice → no newContract, nothing locked, said with the full hashlock',
            ncCalls === 0 && rb && rb.e && rb.e.nothingLocked && rb.e.message.indexOf('Hashlock: 0x' + '5b'.repeat(32)) > 0);
        restore();
        // R2: …and inside the Ethereum queue: a lock that waited behind another send past its deadline is never signed or sent
        AX.ethtx.resetAll();
        var heldNonce = null, raws = 0, late2 = false, r2a = null, r2b = null;
        var frpc = { getTransactionCount: function (a, cb) { if (!heldNonce) { heldNonce = cb; return; } cb(null, 1n); },
            gasPrice: function (cb) { cb(null, 1000000000n); }, baseFeePerGasOrZero: function (cb) { cb(null, 0n); },
            getBalance: function (a, cb) { cb(null, 1000000000000000000000000n); },   /* 0.1.97: plenty, the ETH reserve is tested in makergas.test.js */ sendRawTransaction: function (raw, cb) { raws++; cb(null, '0x' + ('a' + raws).repeat(32)); } };
        var o2 = EO.make(frpc, '0x' + '11'.repeat(32), '0x' + '9a'.repeat(20));
        o2.approve(EO.NET.usdt, 1n, function (e, h) { r2a = { e: e, h: h }; });
        o2.newContract('0x' + '11'.repeat(32), '0xdead', '0x' + '22'.repeat(32), 1800000000n, EO.NET.usdt, 5000000n, 1n, false,
            function (e, h) { r2b = { e: e, h: h }; }, function () { return late2 ? 'past the notice deadline' : null; });
        late2 = true; heldNonce(null, 0n);
        T.eq('R2: queued behind another send past its deadline → nothing signed or broadcast, a definite not-sent', [!!r2a && r2a.e, raws, !!(r2b && r2b.e && r2b.e.notSent && r2b.e.expired)], [null, 1, true]);
        AX.ethtx.resetAll();
        // R2 (re-review): …and between ENDPOINT attempts: the first endpoint takes until minute 31 and fails, the
        // fallback list must not be tried. A refusal = nothing went out (definite); a lost answer = unknown, still no retry.
        [['{"jsonrpc":"2.0","id":1,"error":{"message":"rate limit"}}', 'refused'], ['<html>502</html>', 'lost']].forEach(function (cs) {
            AX.ethtx.resetAll();
            var hits = [], late3 = false, r2c = null, rr = new AX.ethrpc.Rpc('https://first.example/');
            stub(AX.mds, 'netPost', function (url, data, cb) {
                if (JSON.parse(data).method === 'eth_sendRawTransaction') { hits.push(url); late3 = true; }   // minute 9 → 31
                cb({ status: true, response: cs[0] });
            });
            var frpc3 = { getTransactionCount: function (a, cb) { cb(null, 0n); }, gasPrice: function (cb) { cb(null, 1000000000n); },
                baseFeePerGasOrZero: function (cb) { cb(null, 0n); }, getBalance: function (a, cb) { cb(null, 1000000000000000000000000n); },   /* 0.1.97: plenty, the ETH reserve is tested in makergas.test.js */ sendRawTransaction: function (raw, cb, au) { rr.sendRawTransaction(raw, cb, au); } };
            EO.make(frpc3, '0x' + '11'.repeat(32), '0x' + '9a'.repeat(20)).newContract('0x' + '11'.repeat(32), '0xdead', '0x' + '33'.repeat(32),
                1800000000n, EO.NET.usdt, 5000000n, 1n, false, function (e, h) { r2c = { e: e, h: h }; }, function () { return late3 ? 'past the notice deadline' : null; });
            T.eq('R2: deadline passes during the first endpoint attempt (' + cs[1] + ') → no other endpoint is tried; '
                + (cs[1] === 'refused' ? 'a definite expired not-sent' : 'an unknown outcome'),
                [hits.length, !!(r2c && r2c.e), !!(r2c && r2c.e && r2c.e.notSent), !!(r2c && r2c.e && r2c.e.expired)],
                [1, true, cs[1] === 'refused', cs[1] === 'refused']);
            restore();
        });
        AX.ethtx.resetAll();

        // R3: the level check applies the maker's minimum trade size exactly as the responder does
        var o3 = O.make(); o3.usdtAvail = 1000; o3.minimaAvail = 1000;
        o3.pairs.USDT = O.pair(true, 0, 0, 50); o3.pairs.USDT.bids = [O.level(0.99, 100)]; o3.pairs.USDT.asks = [O.level(1.01, 100)];
        var c3 = { tokenid: TR.active().tokenId, tokenamount: '10', amount: '10', state: { '1': '9.9', '2': '[ETH:' + EO.NET.usdt + ']', '3': '1000', '4': '0x0B0B', '5': '0x' + '3a'.repeat(32), '6': '0xTAKERETH', '7': 'FALSE' } };
        T.eq('R3: min 50, 100 bid at 0.99, a 10-MxUSD part for 9.9 USDT: the responder rejects it, and so does the level check (sell and buy)',
            [R.acceptTakerSellMinima(o3, c3), B.levelCovers(o3, true, '10', '9.9'), B.levelCovers(o3, false, '10', '10.1'), B.levelCovers(o3, true, '50', '49.5')],
            [false, 'the maker takes at least 50 MxUSD in one swap (this part: 10 MxUSD)', 'the maker takes at least 50 MxUSD in one swap (this part: 10 MxUSD)', null]);
        o3.pairs.USDT.min = 0;
        var r3before = B.levelCovers(o3, true, '10', '9.9');
        o3.pairs.USDT.min = 50;   // raised while the split was being prepared: the check just before the lock reads it
        T.eq('R3: a minimum raised during split preparation refuses the part at lock time', [r3before, !!B.levelCovers(o3, true, '10', '9.9')], [null, true]);
        T.ok('R3: judged on the quantized amount the lock carries (grain6: 49.9999999 → 49.999999 < 50)', !!B.levelCovers(o3, false, '49.9999999', '50.5'));

        // R4–R6: the maker's USDT check-and-reserve. The mock answers BOTH the old reads (balanceOf / getContract at latest)
        // and the new snapshot reads (blockNumber / balanceOfAt / getContractAt), so 2db8f818 runs these unchanged.
        var rows8 = {}, nc8 = 0, dec8 = [], defer8 = null, q8 = [], bal8 = 100000000n, minedAt8 = {}, tip8 = 100;
        function wire8() {
            R._reset(); rows8 = {}; nc8 = 0; dec8 = []; defer8 = null; q8 = []; bal8 = 100000000n; minedAt8 = {}; tip8 = 100;
            function later(fn) { if (defer8) q8.push(fn); else fn(); }
            stub(DB, 'hasEvent', function (h, ev, cb) { cb(null, false); });
            stub(DB, 'getEvents', function (h, cb) { cb(null, []); });
            stub(DB, 'getSwap', function (h, cb) { later(function () { cb(null, rows8[h] || null); }); });   // async, as the real database
            stub(DB, 'allSwaps', function (cb) { cb(null, Object.keys(rows8).map(function (k) { return rows8[k]; })); });
            stub(DB, 'upsertSwap', function (sw, cb) { rows8[sw.hash] = sw; cb && cb(null); });
            stub(DB, 'deleteSwap', function (h, cb) { delete rows8[h]; cb && cb(null); });
            stub(DB, 'logEvent', function (h, ev, tok, amt, note, cb) { if (ev === DB.EV_DECLINED) dec8.push(note); cb && cb(null); });
            stub(EO, 'ensureAllowance', function (ops, tok, need, cb) { cb(null, true); });
            function balAt(b) { var spent = 0n; for (var k in minedAt8) if (minedAt8[k].at <= b) spent += minedAt8[k].raw; return bal8 - spent; }
            stub(EO, 'make', function () { return {
                blockNumber: function (cb) { cb(null, BigInt(tip8)); },
                balanceOf: function (t, cb) { var b = tip8; later(function () { cb(null, balAt(defer8 === 'stale' ? b - 1 : b)); }); },
                balanceOfAt: function (t, tag, cb) { var b = Number(BigInt(tag)); later(function () { cb(null, balAt(b)); }); },
                getContract: function (cid, cb) { cb(null, minedAt8[cid] && minedAt8[cid].at <= tip8 ? { owner: '0xMAKERETH' } : null); },
                getContractAt: function (cid, tag, cb) { cb(null, minedAt8[cid] && minedAt8[cid].at <= Number(BigInt(tag)) ? { owner: '0xMAKERETH' } : null); },
                newContract: function (mpk, recv, h, tl, tok, sell, req, otc, cb) { nc8++; cb(null, '0x' + 'f0'.repeat(32)); } }; });
            var o8 = O.make(); o8.pairs.USDT = O.pair(true, 0, 0, 0); o8.pairs.USDT.bids = [O.level(1, 1000)];
            R.configure({ rpc: { latestBlockTimestamp: function (cb) { cb(null, Math.floor(clock / 1000)); } }, ethPriv: '0x' + '11'.repeat(32),
                ethAddr: '0xMAKERETH', myMinimaPk: '0x0B0B', myMinimaAddr: 'MxADDR', getOrder: function () { return o8; }, notify: function () {} });
        }
        function take8(h, usdtAmt) { return { tokenid: TR.active().tokenId, tokenamount: usdtAmt, amount: usdtAmt, created: '90',
            state: { '1': usdtAmt, '2': '[ETH:' + EO.NET.usdt + ']', '3': '1000', '4': '0x0B0B', '5': h, '6': '0xTAKERETH', '7': 'FALSE' } }; }
        var H8A = '0x' + '8a'.repeat(32), H8B = '0x' + '8b'.repeat(32);
        clock = 1e12; R._setNow(function () { return clock; });
        // R4: two different hashes, 60 + 60 against 100, their balance reads overlapping
        wire8(); defer8 = true;
        R.onSellTake(take8(H8A, '60'), 100, function () {});
        R.onSellTake(take8(H8B, '60'), 100, function () {});
        while (q8.length) q8.shift()();
        T.eq('R4: two 60-USDT counter-legs against 100 USDT with overlapping reads → exactly one is sent, the other waits (short)',
            [nc8, Object.keys(rows8).length, dec8.some(function (d) { return /short/.test(d); })], [1, 1, true]);
        restore();
        // R5: the balance sampled BEFORE an earlier 60 lock mined, its contract read AFTER → still counted (one snapshot)
        wire8();
        R.onSellTake(take8(H8A, '60'), 100, function () {});                           // sent at block 100, not mined
        minedAt8[EO.contractId(H8A)] = { at: 101, raw: 60000000n }; tip8 = 101;         // mines in 101
        defer8 = 'stale'; tip8 = 100;                                                   // the balance read lands on block 100
        var gc8 = null;
        stub(EO, 'make', (function (mk) { return function () { var o = mk(); var g0 = o.getContract; o.getContract = function (cid, cb) { tip8 = 101; g0(cid, cb); }; return o; }; })(EO.make));
        R.onSellTake(take8(H8B, '60'), 100, function () {});
        while (q8.length) q8.shift()();
        T.eq('R5: balance at block 100 (before the first lock mined) + its contract seen at 101 → the second 60 is NOT sent (40 left)', [nc8, !rows8[H8B]], [1, true]);
        restore();
        // R6: a pending 60 lock never mines; 16 minutes later, and after a restart, it is still reserved
        wire8();
        R.onSellTake(take8(H8A, '60'), 100, function () {});
        clock += 16 * 60000;
        R.onSellTake(take8(H8B, '60'), 101, function () {});
        var r6a = nc8;
        R._reset();                                                                     // a restart: memory gone, rows kept
        R.onSellTake(take8(H8B, '60'), 102, function () {});
        T.eq('R6: a pending 60-USDT lock is still reserved after 16 minutes and after a restart (no second 60 sent against 100)', [r6a, nc8], [1, 1]);
        minedAt8[EO.contractId(H8A)] = { at: 103, raw: 60000000n }; bal8 = 160000000n; tip8 = 103; clock += 120000;
        R.onSellTake(take8(H8B, '60'), 103, function () {});
        T.eq('R6: released on chain evidence only — its contract in the snapshot block (and the balance covers) → the second locks', nc8, 2);
        restore();
        R._setNow(Date.now);

        // R7: a success-shaped reply without a valid full txpow id is NOT acceptance (notice, pinned notice, sweep lock post)
        buyWire(); noticeReply = { status: true, response: {} };
        rb = startBuyLeg(hooksB);
        T.ok('R7: notice answered {status:true, response:{}} → unknown, no USDT locked', ncCalls === 0 && rb && rb.e && rb.e.nothingLocked && !rb.e.notSent && /no clear answer/.test(rb.e.message));
        restore();
        var r7 = [];
        [{ status: true, response: {} }, { status: true, response: { txpowid: '0x1234' } }, { status: true, response: { txpowid: TX } }].forEach(function (reply) {
            globalThis.MDS = { log: function () {}, cmd: function (c, cb) {
                var verb = c.split(' ')[0];
                if (verb === 'txncheck') return cb({ status: true, response: { valid: { mmrproofs: true, scripts: true, basic: true }, validamounts: true, allsignaturesvalid: true, validtransaction: true, inputs: 1, scripts: 1 } });
                if (verb === 'txnpost' || verb === 'send') return cb(reply);
                if (verb === 'scripts') return cb({ status: true, response: { miniaddress: /address:(\S+)/.exec(c)[1] } });
                cb({ status: true, response: {} });
            } };
            var out = [];
            AX.take.send(me, maker.cid, me.publicId(), '0x' + '71'.repeat(32), function (e, id) { out.push(e ? 'unknown' : id); });
            AX.take.send(me, maker.cid, me.publicId(), '0x' + '72'.repeat(32), function (e, id) { out.push(e ? (e.notSent ? 'notsent' : 'unknown') : id); }, { ids: ['0xD07'], sum: '0.00001', change: CHG });
            H.lockFromCoins({ coinids: ['0xC07'], totalSelected: '10', amount: '10', requestAmount: '9.9', reqToken: EO.NET.usdt, receiverPubkey: maker.mpk,
                ownerEthKey: ME_ETH, hashlock: '0x' + '73'.repeat(32), timelockBlock: 100, otc: 'FALSE', myPubkey: '0x0B0B', tokenId: MX, nodeChange: CHG, pendingIsUnknown: true },
                function (e, id) { out.push(e ? (/^POSTED:/.test(e.message) ? 'unknown' : 'other') : id); });
            r7.push(out);
        });
        globalThis.MDS = savedMDS;
        T.eq('R7: empty / malformed txpow id → unknown on all three paths; a valid full id → accepted with that id', r7, [['unknown', 'unknown', 'unknown'], ['unknown', 'unknown', 'unknown'], [TX, TX, TX]]);

        // R8: a sweep part never runs the page's single-swap status callback (it would overwrite the sweep's line)
        stub(EO, 'ensureAllowance', function (o, t, n, cb) { cb(null, true); });
        wire(function (tok) { return tok === '0x00' ? [coin('0xM1', '1', '0x00'), coin('0xM2', '2', '0x00')] : [coin('0xP0', '10'), coin('0xP1', '20')]; });
        var notes8 = 0, single = function () { return { onNote: function () { notes8++; } }; };
        E.sweepBuy(B3.slice(0, 2), single, function (t) { said.push(t); });
        E.sweepSell(L3.slice(0, 2), single, function (t) { said.push(t); });
        T.eq('R8: buy and sell sweep parts carry no single-swap onNote', started.map(function (s) { return s.hooks.onNote == null; }), [true, true, true, true]);
        restore();

        // R9: the take channel's header names the Minima dollar token MxUSD
        T.ok('R9: lib/take.js never says mxUSDT', typeof SOURCE === 'function' && !/mxUSDT/.test(SOURCE('lib/take.js')));

        // ======================= 9. a sweep's waits never delay settlement (Android review: a sell sweep held claims, ===
        // withdraws and refunds for up to 40 minutes, longer than a 30-minute counter-leg). In ONE engine context (the
        // desktop runs the sweep and service.js's settle in the same vm) a sell sweep sits in its funding / split wait for 40
        // simulated minutes; at minutes 1, 20 and 40 a counter-leg withdraw, a claim and a refund each go out in that very poll.
        (function () {
            var acts = [], polled = [];
            wire(function () { return splits.length ? [] : [coin('0xBIG', '500')]; });
            E.sweepSell(SIX.slice(0, 2), function () { return {}; }, function (t) { said.push(t); });
            splits[0].cb(new Error('POSTED:the node queued the post for approval (pending) — its outcome is unknown'));   // the longest wait
            // from minute 19 its coin read never answers (stock mds.js drops a 4xx/5xx): the sweep is held in its wait
            var hung = [];
            stub(H, 'mySpendableCoins', function (tok, cb) { if (clock - 1e12 >= 19 * 60000) return hung.push(cb); cb(null, []); });
            ST._reset();
            ST.configure({ rpc: { latestBlockTimestamp: function (cb) { cb(null, 2000000000); } }, ethPriv: '0x' + '11'.repeat(32), ethAddr: '0xETH',
                myMinimaPk: '0x0B0B', myMinimaAddr: 'MxADDR', notify: function () {}, onSwapsChanged: function () {} });
            var rows = [], USDTT = TR.USDT_TOKENID;
            stub(DB, 'allSwaps', function (cb) { cb(null, rows.slice()); });
            stub(DB, 'getEvents', function (h, cb) { cb(null, []); });
            stub(DB, 'getSecret', function (h, cb) { cb(null, '0xSECRET'); });
            stub(DB, 'getRequest', function (h, cb) { cb(null, h === WH ? { reqAmount: '5', reqToken: 'ETH:' + EO.NET.usdt } : h === CH ? { reqAmount: '4.95', reqToken: 'minima' } : null); });
            stub(DB, 'hasEvent', function (h, ev, cb) { cb(null, false); });
            stub(DB, 'rememberLockCoin', function () { });
            stub(DB, 'logEvent', function (h, ev, tok, amt, note, cb) { cb && cb(null); });
            stub(DB, 'setSwapStatus', function (h, st, cb) { cb && cb(null); });
            stub(DB, 'getSwap', function (h, cb) { cb(null, { hash: h, status: 'STARTED', buyToken: 'USDT' }); });
            var WH = '0x' + '91'.repeat(32), CH = '0x' + '92'.repeat(32), RH = '0x' + '93'.repeat(32);
            var claimCoin = { coinid: '0xCC', tokenid: USDTT, tokenamount: '4.95', state: { '0': '0x0A0A', '2': '[ETH:' + EO.NET.usdt + ']', '3': '999999', '4': '0x0B0B', '5': CH, '1': '1', '6': '0x01' } };
            var myLock = { coinid: '0xRC', tokenid: USDTT, tokenamount: '4.95', state: { '0': '0x0B0B', '3': '50', '5': RH, '1': '1', '2': '[minima]', '6': '0x01' } };
            stub(H, 'currentBlock', function (cb) { cb(null, 100); });
            stub(H, 'scanByHash', function (h, ca, d, cb) { cb(null, h === CH ? [claimCoin] : []); });
            stub(H, 'scanByHashDeep', function (h, ca, d, cb) { cb(null, h === CH ? [claimCoin] : []); });
            stub(H, 'scanByKey', function (pk, ca, d, cb) { cb(null, rows.some(function (r) { return r.hash === RH; }) ? [myLock] : []); });
            stub(H, 'claim', function (c, h, sec, addr, cb) { acts.push('claim'); cb(null, '0xTXP'); });
            stub(H, 'refund', function (c, addr, cb) { acts.push('refund'); cb(null, '0xTXP'); });
            stub(EO, 'make', function () {
                return { getContract: function (cid, cb) { cb(null, !rows.some(function (r) { return r.hash === WH; }) ? null : { receiver: '0xeth', owner: '0x0A0A', amount: 5000000n, tokenContract: EO.NET.usdt, timelock: 3000000000, withdrawn: false, refunded: false }); },
                    withdraw: function (cid, sec, cb) { acts.push('withdraw'); cb(null, '0xETX'); } };
            });
            function minute(m) { while (timers.length && clock - 1e12 < m * 60000) { var t = timers[0]; if (clock + t.ms - 1e12 > m * 60000) break; tick(); } clock = 1e12 + m * 60000; }
            function pollNow(row) {
                rows = [row]; var n = acts.length, gateFree = false;
                AX.signgate.submit(function (release) { gateFree = true; release(); });   // the sweep holds no signing gate either
                ST.poll(function () {});
                polled.push([(clock - 1e12) / 60000, acts.slice(n), gateFree, started.length, !/^Sweep finished/.test(last())]);
            }
            minute(1);  pollNow({ hash: WH, myLegIsMinima: true, status: 'STARTED' });    // the maker's USDT counter-leg: withdraw
            minute(20); pollNow({ hash: CH, myLegIsMinima: false, status: 'STARTED' });   // a MxUSD leg locked to me: claim
            minute(40);                                                                  // held in its wait to minute 40
            pollNow({ hash: RH, myLegIsMinima: true, status: 'STARTED' });              // my expired lock: refund
            T.eq('9: a sell sweep held in its wait for 40 minutes (nothing locked, still waiting) never delays settlement: the withdraw (min 1), claim (min 20) and refund (min 40) each go out in that poll',
                polled, [[1, ['withdraw'], true, 0, true], [20, ['claim'], true, 0, true], [40, ['refund'], true, 0, true]]);
            restore();
        })();

        // ======================= 7. N parallel sweep writes on one key: never two signatures in flight =======================
        var pending7 = [], inSign = 0, maxSign = 0, signed = 0, gated = 0, seed7 = 7;
        function rnd7() { seed7 = (seed7 * 1103515245 + 12345) % 2147483648; return seed7 / 2147483648; }
        globalThis.MDS = { log: function () {}, cmd: function (c, cb) {
            var verb = c.split(' ')[0], signs = AX.signgate.signs(c);
            if (signs) { inSign++; maxSign = Math.max(maxSign, inSign); }
            pending7.push(function () {   // the node answers LATER, in a random order
                if (signs) { inSign--; gated++; if (verb === 'txnsign') signed++; }
                if (verb === 'txncheck') return cb({ status: true, response: { valid: { mmrproofs: true, scripts: true, basic: true }, validamounts: true, allsignaturesvalid: true, validtransaction: true, inputs: 1, scripts: 1 } });
                if (verb === 'txnpost') return cb({ status: true, response: { txpowid: TX } });
                if (verb === 'scripts') return cb({ status: true, response: { miniaddress: /address:(\S+)/.exec(c)[1] } });
                if (verb === 'runscript') return cb({ status: false, error: 'no' });
                cb({ status: true, response: {} });
            });
        } };
        var done7 = 0;
        for (var p7 = 0; p7 < 6; p7++) {
            H.lockFromCoins({ coinids: ['0xC0' + p7], totalSelected: '10', amount: '10', requestAmount: '9.9', reqToken: EO.NET.usdt, receiverPubkey: maker.mpk,
                ownerEthKey: ME_ETH, hashlock: '0x' + ('5' + p7).repeat(32), timelockBlock: 100, otc: 'FALSE', myPubkey: '0x0B0B', tokenId: MX, nodeChange: CHG, pendingIsUnknown: true },
                function () { done7++; });
            AX.take.send(me, maker.cid, me.publicId(), '0x' + ('6' + p7).repeat(32), function () { done7++; }, { ids: ['0xD0' + p7], sum: '0.00001', change: CHG });
        }
        while (pending7.length) pending7.splice(Math.floor(rnd7() * pending7.length), 1)[0]();
        T.eq('signing: 6 parallel locks + 6 parallel notices, answered in random order — 12 finish, 12 signatures, never two gated commands (txn* / sign) at once',
            [done7, signed, maxSign, gated >= 12 * 8], [12, 12, 1, true]);
        globalThis.MDS = savedMDS;
    } finally {
        restore();
        TR.setActive(savedActive);
        globalThis.MDS = savedMDS;
        E._setLater(null); E._setNow(Date.now); E._resetPinned();
    }
})();
