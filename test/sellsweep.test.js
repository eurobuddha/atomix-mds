/* sellsweep — 0.1.78, three sell-sweep fixes. Evidence (30 Nov 2026, 14:47-14:49 UTC, a phone running the native twin of
 * this engine): 110.1 MxUSD sold in two parts; part 1 locked 0.007708 MxUSD (coin
 * 0x5BC51397071ACD0C7B5257F9BE13E68DDD65F9B583F177A85C552F34ECA2DD95); part 2 started once part 1 had ONE confirmation, but
 * a node spends coins only 3 deep, so the node refused it: "Insufficient funds.. you only have 95.68826522
 * require:110.092292". Part 2's row had been recorded before the send, and sat "waiting for the maker" forever.
 *   1. a sell part waits for the wallet's SENDABLE to cover it (bounded); a single sell is not started when it cannot be sent;
 *   2. a lock the node DEFINITELY refused closes its row at once as never locked, with the node's words; anything less
 *      certain leaves the row open exactly as before;
 *   3. a sell row left by such a refusal before this version is closed by chain evidence only.
 * Everything stubbed is restored. */
(function () {
    var E = AX.engine, ST = AX.settle, DB = AX.swapdb, H = AX.htlc, EO = AX.ethops, TR = AX.trading, INS = AX.inspect;
    var undo = [];
    function stub(o, n, f) { undo.push([o, n, o[n]]); o[n] = f; }
    function restore() { for (var i = undo.length - 1; i >= 0; i--) undo[i][0][undo[i][1]] = undo[i][2]; undo = []; }

    var REFUSED = 'Insufficient funds.. you only have 95.68826522 require:110.092292';
    var HASH = '0x' + '5a'.repeat(32);
    var ME_ETH = '0x8f3cf7ad23cd3cadbd9735aff958023239c6a063';
    var maker = { mpk: '0x' + 'cd'.repeat(32), eth: '0x' + 'ef'.repeat(20), cid: '0x' + 'aa'.repeat(64) };
    var MX = TR.MXUSDT.tokenId;
    var savedActive = TR.active(), savedMDS = globalThis.MDS;

    try {
        TR.setActive(TR.MXUSDT);

        // ======================= 2. what counts as a DEFINITE refusal (htlc.sendRefusal) =======================
        T.eq('refusal: send.java\'s own {status:false, message} is definite, the node\'s words kept',
            H.sendRefusal({ command: 'send', status: false, message: REFUSED }), REFUSED);
        T.eq('refusal: "Token script is not simple" (also returned before signing) is definite',
            H.sendRefusal({ status: false, message: 'Token script is not simple : RETURN FALSE' }), 'Token script is not simple : RETURN FALSE');
        [['a pending / approval reply', { status: false, pending: true, pendinguid: '0x01', error: 'This command needs to be confirmed and is now pending..' }],
         ['a pending uid without the flag', { status: false, pendinguid: '0x01', message: 'x' }],
         ['an exception reply (the 120 s mine runs after signing)', { status: false, error: 'FAILED TO MINE txn in 120 seconds !?' }],
         ['a refusal that also carries a response', { status: false, message: REFUSED, response: { txpowid: '0x' + '12'.repeat(32) } }],
         ['a reply with no reason', { status: false }],
         ['a blank reason', { status: false, message: '   ' }],
         ['status not the boolean false', { status: 'false', message: REFUSED }],
         ['a lost reply', undefined], ['a null reply', null], ['a malformed (string) reply', 'Insufficient funds']
        ].forEach(function (c) { T.eq('refusal: unknown outcome → null: ' + c[0], H.sendRefusal(c[1]), null); });

        // ======================= the engine, wired to a fake node =======================
        var log, rows, lockReply, sendable, sendCount;
        function node(c, cb) {
            log.push(c.split(' ')[0] + (c.indexOf('balance ') === 0 ? ' ' + c.split(' ')[1] : ''));
            if (c.indexOf('balance tokenid:') === 0) {
                if (sendable instanceof Error) return cb({ status: false, error: sendable.message });
                return cb({ status: true, response: [{ token: 'MxUSD', tokenid: MX, confirmed: '200', unconfirmed: '0', sendable: sendable, coins: '3' }] });
            }
            if (c.indexOf('runscript ') === 0) return cb({ status: false, error: 'no' });
            if (c.indexOf('send ') === 0) { sendCount++; return cb(lockReply); }
            cb({ status: false, error: 'unexpected ' + c });
        }
        function wire() {
            log = []; rows = []; sendCount = 0;
            globalThis.MDS = { cmd: node, log: function () {} };
            E.configure({ rpc: { getBalance: function (a, cb) { cb(new Error('unread')); }, gasPrice: function (cb) { cb(new Error('unread')); },
                baseFeePerGasOrZero: function (cb) { cb(null, 0n); }, latestBlockTimestamp: function (cb) { cb(null, 1700000000); } },
                ethPriv: '0x' + '11'.repeat(32), ethAddr: ME_ETH, myMinimaPk: '0x' + '0b'.repeat(32), onSwapsChanged: function () { rows.push('changed'); } });
            stub(H, 'generateSecret', function (cb) { cb(null, { secret: '0x' + '77'.repeat(32), hash: HASH }); });
            stub(H, 'currentBlock', function (cb) { cb(null, 2447500); });
            stub(DB, 'insertSecret', function (h, s, cb) { rows.push('secret'); cb(null); });
            stub(DB, 'insertMyHtlc', function (h, a, t, cb) { rows.push('myhtlc'); cb(null); });
            stub(DB, 'upsertSwap', function (sw, cb) { rows.push('row:' + sw.status); cb(null); });
            stub(DB, 'logEvent', function (h, ev, tok, amt, note, cb) { rows.push('event:' + ev + ':' + tok + ':' + note); cb && cb(null); });
            stub(DB, 'setSwapStatus', function (h, s, cb) { rows.push('status:' + s); cb && cb(null); });
        }
        function sell(amount) {
            var res = null;
            E.startSell(maker, amount, 'USDT', '110.092292', false, function (e, h) { res = { e: e, h: h }; });
            return res;
        }

        // ---- 1. single sell: not started when the wallet cannot send it (no wait) ----
        wire(); sendable = '95.68826522'; lockReply = { status: true, response: { txpowid: '0x' + '01'.repeat(32) } };
        var r1 = sell('110.092292');
        T.eq('single sell: refused before anything is recorded, with exact figures (never rounded)', r1 && r1.e && r1.e.message,
            'Not started, nothing was locked. Your wallet can send 95.68826522 MxUSD right now and this swap needs 110.092292 MxUSD. '
            + 'Coins that arrived in the last 3 blocks — such as the change from a swap you just started — can be sent only once they have 3 confirmations (about 3 minutes).');
        T.eq('single sell: nothing recorded, nothing sent, one balance read', [rows, sendCount, log], [[], 0, ['balance tokenid:' + MX]]);
        restore();
        wire(); sendable = '110.092292';
        var r2 = sell('110.092292');
        T.ok('single sell: sendable exactly covering the amount starts (exact compare)', r2 && !r2.e && r2.h === HASH && sendCount === 1);
        restore();
        wire(); sendable = '110.0922919';
        T.ok('single sell: one unit short at the 7th decimal is refused (no float rounding)', /can send 110\.0922919 MxUSD/.test((sell('110.092292') || {}).e.message));
        restore();
        wire(); sendable = new Error('down');
        T.ok('single sell: an unreadable balance never blocks (the node judges)', (function () { var r = sell('110.092292'); return r && !r.e && sendCount === 1; })());
        restore();

        // ---- 2. a DEFINITE refusal closes the row at once, the node's words kept ----
        wire(); sendable = new Error('down'); lockReply = { command: 'send', status: false, message: REFUSED };
        var r3 = sell('110.092292');
        T.eq('refused lock: the caller is told, in the node\'s words', r3 && r3.e && r3.e.message, 'Not started, nothing was locked. The node refused the lock: ' + REFUSED);
        T.eq('refused lock: recorded first, then the never-locked evidence, THEN ERROR', rows.filter(function (x) { return x !== 'changed'; }),
            ['secret', 'myhtlc', 'row:STARTED', 'event:ETH_NEVER_LOCKED:minima:the node refused the lock: ' + REFUSED, 'status:ERROR']);
        restore();

        // ---- 2. every unknown outcome leaves the row OPEN exactly as before ----
        [['pending approval (mdsw treats it as accepted)', { status: false, pending: true, pendinguid: '0x01', error: 'This command needs to be confirmed and is now pending..' }, false],
         ['an exception reply', { status: false, error: 'FAILED TO MINE txn in 120 seconds !?' }, true],
         ['a lost (null) reply', null, true],
         ['a malformed reply', 'garbage', true],
         ['a refusal carrying a response', { status: false, message: REFUSED, response: { txpowid: '0x' + '12'.repeat(32) } }, true]
        ].forEach(function (c) {
            wire(); sendable = new Error('down'); lockReply = c[1];
            var r = sell('110.092292');
            var closed = rows.some(function (x) { return x.indexOf('ETH_NEVER_LOCKED') >= 0 || x === 'status:ERROR'; });
            T.ok('unknown outcome leaves the row open: ' + c[0], !closed && rows.indexOf('row:STARTED') >= 0 && (c[2] ? !!(r && r.e) : !!(r && !r.e)));
            restore();
        });
        wire(); sendable = new Error('down');
        var realCmdR = AX.mds.cmdR;   // a send whose reply never comes (dropped below the signing gate, so the gate is not held)
        stub(AX.mds, 'cmdR', function (c, cb) { if (c.indexOf('send ') === 0) { sendCount++; return; } realCmdR(c, cb); });
        var r4 = sell('110.092292');
        T.ok('unknown outcome leaves the row open: a reply that never comes (timeout)', r4 === null && rows.indexOf('row:STARTED') >= 0
            && !rows.some(function (x) { return x === 'status:ERROR'; }));
        restore();
        wire(); sendable = new Error('down');
        lockReply = { status: true, response: { txpowid: '0x' + '34'.repeat(32), istransaction: false } };
        var r5 = sell('110.092292');
        T.ok('istransaction:false (asynchronous mining) is success, never a failure: HTLC_STARTED logged, row open',
            r5 && !r5.e && rows.indexOf('event:HTLC_STARTED:minima:0x' + '34'.repeat(32)) >= 0 && rows.indexOf('status:ERROR') < 0);
        restore();

        // ======================= 0.1.79: a sweep part locks exactly its pinned coins; never-locked still applies per part =======================
        function pinWire(failAt) {
            var cmds = [];
            rows = [];
            globalThis.MDS = { log: function () {}, cmd: function (c, cb) {
                cmds.push(c);
                var verb = c.split(' ')[0];
                if (verb === 'scripts') { var mx = /address:(\S+)/.exec(c)[1]; return cb({ status: true, response: { miniaddress: mx } }); }
                if (verb === 'runscript' || verb === 'balance' || verb === 'send') return cb({ status: false, error: 'unexpected ' + verb });
                if (verb === failAt) return cb({ status: false, error: 'Input spent or invalid proof' });
                if (verb === 'txncheck') return cb({ status: true, response: { valid: { mmrproofs: true, scripts: true, basic: true }, validamounts: true,
                    allsignaturesvalid: true, validtransaction: true, inputs: 2, scripts: 2 } });
                if (verb === 'txnpost') return cb({ status: true, response: { txpowid: '0x' + '56'.repeat(32) } });
                cb({ status: true, response: {} });
            } };
            E.configure({ rpc: { getBalance: function (a, cb) { cb(new Error('unread')); }, gasPrice: function (cb) { cb(new Error('unread')); },
                baseFeePerGasOrZero: function (cb) { cb(null, 0n); }, latestBlockTimestamp: function (cb) { cb(null, 1700000000); } },
                ethPriv: '0x' + '11'.repeat(32), ethAddr: ME_ETH, myMinimaPk: '0x' + '0b'.repeat(32), myMinimaAddr: ORPHAN, onSwapsChanged: function () {} });
            stub(H, 'generateSecret', function (cb) { cb(null, { secret: '0x' + '77'.repeat(32), hash: HASH }); });
            stub(H, 'currentBlock', function (cb) { cb(null, 2447500); });
            stub(DB, 'insertSecret', function (h, x, cb) { rows.push('secret'); cb(null); });
            stub(DB, 'insertMyHtlc', function (h, a, t, cb) { rows.push('myhtlc'); cb(null); });
            stub(DB, 'upsertSwap', function (sw, cb) { rows.push('row:' + sw.status); cb(null); });
            stub(DB, 'logEvent', function (h, ev, tok, amt, note, cb) { rows.push('event:' + ev + ':' + note); cb && cb(null); });
            stub(DB, 'setSwapStatus', function (h, st, cb) { rows.push('status:' + st); cb && cb(null); });
            return cmds;
        }
        // 0.1.80: the change goes to the address the sweep read fresh from the node (pin.change), never to the persisted swap
        // identity — configured here as an ORPHANED one (the node no longer owns its key after a reseed/restore/migration)
        var ORPHAN = 'MxG0ORPHANEDIDENTITYADDRESS0000000000000000000000000000000000';
        var CHG = 'MxG0812BTV5M3JTYA7ZNS1ZW0RY9N2PEC8EBQ3A4M6BJ6GRWPTGTVTFD7Q8D3G0';
        var pin = { ids: ['0x' + 'c1'.repeat(32), '0x' + 'c2'.repeat(32)], sum: '15', change: CHG }, pr = null;
        var pc = pinWire(null);
        E.startSell(maker, '12', 'USDT', '11.88', false, function (e, h) { pr = { e: e, h: h }; }, pin);
        T.ok('pinned part: locked, HTLC_STARTED with the txpow id', pr && !pr.e && rows.indexOf('event:HTLC_STARTED:0x' + '56'.repeat(32)) >= 0 && pin.sent === true);
        T.ok('pinned part: exactly its two coins as inputs, change 3 to the node\'s fresh address, no node-picked send, no balance read',
            pc.filter(function (c) { return c.indexOf('txninput ') === 0; }).map(function (c) { return c.split('coinid:')[1]; }).join() === pin.ids.join()
            && pc.some(function (c) { return c.indexOf('txnoutput ') === 0 && c.indexOf(' amount:3 address:' + CHG + ' ') > 0; })
            && !pc.some(function (c) { return c.indexOf(ORPHAN) >= 0; })
            && pc.some(function (c) { return /^txnoutput .* amount:12 address:/.test(c) && c.indexOf(H.ADDRESS) > 0; })
            && !pc.some(function (c) { return /^(send|balance) /.test(c); }));
        restore();
        // a pin with no valid change address is NOT sent: nothing recorded, no transaction built, the coins free
        [['no change address', undefined], ['a blank one', ''], ['the 0x form', '0x' + 'AB'.repeat(32)], ['a lower-case one', CHG.toLowerCase()],
         ['one carrying a space (command injection)', CHG + ' tokenid:0x00']].forEach(function (c) {
            pin = { ids: ['0x' + 'c1'.repeat(32)], sum: '15', change: c[1] }; pr = null; pc = pinWire(null);
            E.startSell(maker, '12', 'USDT', '11.88', false, function (e, h) { pr = { e: e, h: h }; }, pin);
            T.ok('pinned part with ' + c[0] + ': not sent, nothing recorded, no transaction, coins free (never the identity)',
                pr && pr.e && pr.e.message === 'Not started, nothing was locked. The wallet\'s own address for the change could not be read, so this part was not sent.'
                && rows.length === 0 && !pc.some(function (x) { return /^txn/.test(x); }) && !pin.sent);
            restore();
        });
        pin = { ids: ['0x' + 'c1'.repeat(32)], sum: '15', change: CHG }; pr = null; pc = pinWire('txninput');
        E.startSell(maker, '12', 'USDT', '11.88', false, function (e, h) { pr = { e: e, h: h }; }, pin);
        T.ok('pinned part refused in the build (nothing posted): row closed never-locked, the coins free again',
            pr && pr.e && /^Not started, nothing was locked\. The node refused the lock: cmd failed: txninput/.test(pr.e.message)
            && rows.indexOf('status:ERROR') >= 0 && pin.sent === false && pc.some(function (c) { return c.indexOf('txndelete ') === 0; }));
        restore();
        pin = { ids: ['0x' + 'c1'.repeat(32)], sum: '15', change: CHG }; pr = null; pc = pinWire('txnpost');
        E.startSell(maker, '12', 'USDT', '11.88', false, function (e, h) { pr = { e: e, h: h }; }, pin);
        T.ok('pinned part whose txnpost failed (may have broadcast): row stays OPEN, the coins stay reserved',
            pr && pr.e && /^POSTED:/.test(pr.e.message) && rows.indexOf('status:ERROR') < 0 && pin.sent === true);
        restore();

        // ======================= 0.1.79: the SELL sweep — independent parts, best price first, in parallel =======================
        // (0.1.78's sequential "part N+1 after part N confirms" tests are replaced: the owner's rule replaced that design)
        var timers, clock, said, started, coinsNow, coinReads, addrReply, addrReads;
        function coin(id, amt) { return { coinid: id, tokenamount: amt, amount: amt, tokenid: MX }; }
        function sweepWire(coinSeq) {
            timers = []; clock = 1e12; said = []; started = []; coinReads = 0; addrReads = 0;
            coinsNow = coinSeq; addrReply = { miniaddress: CHG };
            E._resetPinned();
            stub(AX.mds, 'cmdR', function (c, cb) {
                if (c !== 'getaddress') return cb(new Error('unexpected ' + c));
                addrReads++;
                if (addrReply instanceof Error) return cb(addrReply);
                cb(null, addrReply, { status: true });
            });
            E._setLater(function (fn, ms) { timers.push({ fn: fn, ms: ms }); });
            E._setNow(function () { return clock; });
            stub(H, 'mySpendableCoins', function (tok, cb) {
                coinReads++;
                var v = typeof coinsNow === 'function' ? coinsNow(coinReads) : coinsNow;
                if (v instanceof Error) return cb(v);
                cb(null, v);
            });
            // startLeg is held open: each part's lock finishes when the test says so (it marks its coins sent, as startSell does)
            stub(E, 'startLeg', function (mk, sym, sellMinima, minima, usdt, hooks, cb) {
                started.push({ minima: minima, coins: hooks.coins, done: function (err) { if (!err || err.sent) hooks.coins.sent = true; cb(err || null, err ? undefined : '0xh'); } });
            });
        }
        function tick() { var t = timers.shift(); if (!t) return false; clock += t.ms; t.fn(); return true; }
        function last() { return said[said.length - 1]; }
        var EVID = [{ maker: maker, minima: '0.007708', usdt: '0.0077' }, { maker: maker, minima: '110.092292', usdt: '110.0' }];
        var M3 = [{ maker: maker, minima: '10', usdt: '9.9' }, { maker: maker, minima: '20', usdt: '19.7' }, { maker: maker, minima: '30', usdt: '29.4' }];

        // three parts, three separate coins: all three lock in the SAME tick, best price first, each on its own coin
        sweepWire([coin('0xC30', '30'), coin('0xC10', '10'), coin('0xC20', '20')]);
        E.sweepSell(M3, function () { return {}; }, function (t) { said.push(t); });
        T.eq('parallel: all three parts start at once, in best-price (plan) order, before any finishes',
            started.map(function (x) { return [x.minima, x.coins.ids]; }), [['10', ['0xC10']], ['20', ['0xC20']], ['30', ['0xC30']]]);
        T.eq('parallel: one coin read, no timer', [coinReads, timers.length], [1, 0]);
        started[2].done(); started[0].done(); started[1].done();
        T.eq('parallel: the result names every part', last(),
            'Sweep finished — part 1/3 (10 MxUSD): locked · part 2/3 (20 MxUSD): locked · part 3/3 (30 MxUSD): locked');
        restore();

        // the 30 Nov case: one 110.1 coin. The best-priced 0.007708 part takes it and locks; the 110.092292 part needs
        // that lock's change, WAITS, and locks once the change coin is 3 deep
        var CHANGE = '110.092292';   // 110.1 - 0.007708
        sweepWire(function (n) { return n === 1 ? [coin('0xBIG', '110.1')] : n < 4 ? [] : [coin('0xCHG', CHANGE)]; });
        E.sweepSell(EVID, function () { return {}; }, function (t) { said.push(t); });
        T.eq('30 Nov: the best-priced part locks first, on the only coin', started.map(function (x) { return [x.minima, x.coins.ids]; }), [['0.007708', ['0xBIG']]]);
        T.eq('30 Nov: the other part waits for change, with exact figures', last(),
            'Sweep in progress — part 1/2 (0.007708 MxUSD): locking… · part 2/2 (110.092292 MxUSD): waiting for change — have 0 MxUSD, need 110.092292 MxUSD');
        started[0].done();
        tick(); tick();
        T.eq('30 Nov: still waiting while the change is under 3 confirmations', started.length, 1);
        tick();
        T.eq('30 Nov: the change coin is spendable → part 2 locks on it', started.map(function (x) { return x.coins.ids[0]; }), ['0xBIG', '0xCHG']);
        started[1].done();
        T.eq('30 Nov: the result', last(), 'Sweep finished — part 1/2 (0.007708 MxUSD): locked · part 2/2 (110.092292 MxUSD): locked after waiting for change');
        restore();

        // a refused middle part never stops the parts after it; its failure text is its own, not the sweep's
        sweepWire([coin('0xA', '10'), coin('0xB', '20'), coin('0xC', '30')]);
        E.sweepSell(M3, function () { return {}; }, function (t) { said.push(t); });
        started[1].done(new Error('Not started, nothing was locked. The node refused the lock: Input spent or invalid proof. Nothing was posted.'));
        started[0].done(); started[2].done();
        T.eq('refused middle part: parts 1 and 3 lock, part 2 says why in its own words', last(),
            'Sweep finished — part 1/3 (10 MxUSD): locked · part 2/3 (20 MxUSD): did not lock — Not started, nothing was locked. The node refused the lock: Input spent or invalid proof. Nothing was posted. · part 3/3 (30 MxUSD): locked');
        restore();

        // a part that sent nothing frees its coins at once: a waiting part can take them on the next poll
        sweepWire([coin('0xONLY', '25')]);
        E.sweepSell([{ maker: maker, minima: '10', usdt: '9.9' }, { maker: maker, minima: '20', usdt: '19.7' }], function () { return {}; }, function (t) { said.push(t); });
        started[0].done(new Error('that market was just withdrawn — refreshing the book, try again in a moment'));
        tick();
        T.eq('released: part 1 sent nothing → its coin funds part 2', started.map(function (x) { return [x.minima, x.coins.ids]; }), [['10', ['0xONLY']], ['20', ['0xONLY']]]);
        restore();
        // ... but coins of a part that MAY have gone out (unknown outcome) are never assigned again
        sweepWire([coin('0xONLY', '25')]);
        E.sweepSell([{ maker: maker, minima: '10', usdt: '9.9' }, { maker: maker, minima: '20', usdt: '19.7' }], function () { return {}; }, function (t) { said.push(t); });
        var unk = new Error('POSTED:cmd failed: txnpost — no reason given'); unk.sent = true;
        started[0].done(unk);
        while (tick()) { }
        T.ok('reserved: a part with an unknown outcome keeps its coin; the other is never given it', started.length === 1
            && /part 2\/2 \(20 MxUSD\): NOT sent — the change from the other parts had not become spendable within 5 minutes: have 0 MxUSD, need 20 MxUSD$/.test(last()));
        restore();

        // the timeout path: change never spendable → NOT sent after the bounded wait, with have/need; the rest unaffected
        sweepWire(function (n) { return n === 1 ? [coin('0xBIG', '110.1')] : [coin('0xOTHER', '95.68826522')]; });
        E.sweepSell(EVID, function () { return {}; }, function (t) { said.push(t); });
        started[0].done();
        var polls = 0; while (tick()) polls++;
        T.eq('timeout: bounded at SENDABLE_WAIT_MS (5 min) of 10 s polls; part 2 never started', [E.SENDABLE_WAIT_MS, polls, started.length], [300000, 30, 1]);
        T.eq('timeout: the result names both parts, part 2 NOT sent with exact have/need', last(),
            'Sweep finished — part 1/2 (0.007708 MxUSD): locked · part 2/2 (110.092292 MxUSD): NOT sent — the change from the other parts had not become spendable within 5 minutes: have 95.68826522 MxUSD, need 110.092292 MxUSD');
        restore();

        // a wallet that cannot fund a part at all: reported at once, the rest carry on
        sweepWire([coin('0xA', '10')]);
        E.sweepSell([{ maker: maker, minima: '500', usdt: '495' }, { maker: maker, minima: '10', usdt: '9.9' }], function () { return {}; }, function (t) { said.push(t); });
        T.eq('cannot fund: part 1 (500) waits only because part 2 is locking; part 2 locks', started.map(function (x) { return x.minima; }), ['10']);
        restore();
        sweepWire([coin('0xA', '10')]);
        E.sweepSell([{ maker: maker, minima: '500', usdt: '495' }], function () { return {}; }, function (t) { said.push(t); });
        T.eq('cannot fund, nothing in flight: NOT sent at once, have/need', [started.length, timers.length, last()],
            [0, 0, 'Sweep finished — part 1/1 (500 MxUSD): NOT sent — your wallet cannot fund it: have 10 MxUSD, need 500 MxUSD']);
        restore();
        // an unreadable wallet is waited out, not given up on after one read
        sweepWire(function (n) { return n < 3 ? new Error('coins: invalid reply') : [coin('0xA', '10')]; });
        E.sweepSell([{ maker: maker, minima: '10', usdt: '9.9' }], function () { return {}; }, function (t) { said.push(t); });
        T.ok('unreadable: waiting, nothing started', started.length === 0 && /waiting for change — your coins could not be read \(coins: invalid reply\)/.test(last()));
        tick(); tick();
        T.eq('unreadable: locks once the coins read', started.map(function (x) { return x.coins.ids; }), [['0xA']]);
        restore();

        // ======================= 0.1.80 (review of 0.1.79) =======================
        var seed4 = 1130;
        function rnd4() { seed4 = (seed4 * 1103515245 + 12345) % 2147483648; return seed4 / 2147483648; }
        var L3 = [{ maker: maker, minima: '60', usdt: '59.4' }, { maker: maker, minima: '50', usdt: '49.5' }, { maker: maker, minima: '40', usdt: '39.6' }];
        // a node that locks at once and makes each lock's change spendable 170 s later (3 blocks + mining)
        function chainWire(start) {
            sweepWire([]);
            var avail = start.slice(), pend = [], nchg = 0;
            stub(H, 'mySpendableCoins', function (tok, cb) {
                coinReads++;
                pend = pend.filter(function (c) { if (clock >= c.at) { avail.push(c.coin); return false; } return true; });
                cb(null, avail.slice());
            });
            stub(E, 'startLeg', function (mk, sym, sellMinima, minima, usdt, hooks, cb) {
                var pick = hooks.coins; pick.sent = true; started.push({ minima: minima, coins: pick, at: clock });
                avail = avail.filter(function (c) { return pick.ids.indexOf(c.coinid) < 0; });
                pend.push({ at: clock + 170000, coin: coin('0xCHG' + (++nchg), AX.dec.sub(pick.sum, minima)) });
                cb(null, '0xh');
            });
        }
        // 2. three parts on ONE coin: every lock restarts the wait of the parts still waiting
        chainWire([coin('0xBIG', '200')]);
        E.sweepSell(L3, function () { return {}; }, function (t) { said.push(t); });
        while (tick()) { }
        T.eq('one 200 MxUSD coin, parts 60/50/40, change spendable 170 s after each lock: all three lock', last(),
            'Sweep finished — part 1/3 (60 MxUSD): locked · part 2/3 (50 MxUSD): locked after waiting for change · part 3/3 (40 MxUSD): locked after waiting for change');
        T.eq('… each on the change of the one before, 170 s apart', started.map(function (x) { return [x.coins.ids[0], (x.at - 1e12) / 1000]; }),
            [['0xBIG', 0], ['0xCHG1', 170], ['0xCHG2', 340]]);
        // 1. one fresh address read for the whole sweep; every part's change goes to it
        T.eq('change address: ONE getaddress for the sweep (not per part, not per poll), every part\'s change to it',
            [addrReads, started.map(function (x) { return x.coins.change; })], [1, [CHG, CHG, CHG]]);
        restore();
        // the restarted budget is still bounded: 5 minutes from the LAST lock, then NOT sent
        sweepWire(function () { return [coin('0xBIG', '200')]; });
        E.sweepSell([{ maker: maker, minima: '60', usdt: '59.4' }, { maker: maker, minima: '500', usdt: '495' }], function () { return {}; }, function (t) { said.push(t); });
        for (var k10 = 0; k10 < 10; k10++) tick();
        started[0].done();   // part 1's lock comes back 100 s in
        while (tick()) { }
        T.eq('bounded: the waiting part gets a fresh 5 minutes from the lock (100 s), then is NOT sent at 400 s', [(clock - 1e12) / 1000, started.length,
            /part 2\/2 \(500 MxUSD\): NOT sent — the change from the other parts had not become spendable within 5 minutes/.test(last())], [400, 1, true]);
        restore();

        // 1. no change address from the node → no part is sent; nothing is pinned or read
        [[new Error('node busy'), 'node busy'], [{ miniaddress: '0x' + 'AB'.repeat(32) }, 'the reply carried no Mx address'],
         [{ miniaddress: CHG.toLowerCase() }, 'the reply carried no Mx address'], [null, 'the reply carried no Mx address']].forEach(function (c) {
            sweepWire([coin('0xA', '10'), coin('0xB', '20')]); addrReply = c[0];
            E.sweepSell(M3.slice(0, 2), function () { return {}; }, function (t) { said.push(t); });
            T.eq('no valid change address (' + c[1] + '): no part sent, no coin read, no wait', [started.length, coinReads, timers.length, last()],
                [0, 0, 0, 'Sweep finished — part 1/2 (10 MxUSD): NOT sent — the wallet\'s own address for the change could not be read (' + c[1] + '), so nothing was locked'
                    + ' · part 2/2 (20 MxUSD): NOT sent — the wallet\'s own address for the change could not be read (' + c[1] + '), so nothing was locked']);
            restore();
        });

        // 5. a part whose lock MAY have gone out never reads "did not lock"
        sweepWire([coin('0xA', '10')]);
        E.sweepSell(M3.slice(0, 1), function () { return {}; }, function (t) { said.push(t); });
        var unk5 = new Error('POSTED:cmd failed: txnpost — no reason given'); unk5.sent = true;
        started[0].done(unk5);
        T.eq('unknown outcome: the part MAY have locked and its card stays open', last(),
            'Sweep finished — part 1/1 (10 MxUSD): MAY have locked (POSTED:cmd failed: txnpost — no reason given) — its swap card stays open until the lock is found or refunded');
        restore();

        // 4. one reservation for every sweep in this page: overlapping sweeps never pin the same coin
        sweepWire([coin('0xA', '10')]);
        var sayA = [], sayB = [], sayC = [];
        E.sweepSell(M3.slice(0, 1), function () { return {}; }, function (t) { sayA.push(t); });
        E.sweepSell(M3.slice(0, 1), function () { return {}; }, function (t) { sayB.push(t); });
        T.eq('overlap: the second sweep cannot have the coin the first is locking with', [started.length, started[0].coins.ids, sayB[sayB.length - 1]],
            [1, ['0xA'], 'Sweep finished — part 1/1 (10 MxUSD): NOT sent — your wallet cannot fund it: have 0 MxUSD, need 10 MxUSD']);
        started[0].done(new Error('that market was just withdrawn — refreshing the book, try again in a moment'));
        E.sweepSell(M3.slice(0, 1), function () { return {}; }, function (t) { sayC.push(t); });
        T.eq('overlap: a part that sent nothing frees its coin for any sweep', [started.length, started[1].coins.ids], [2, ['0xA']]);
        started[1].done();
        E.sweepSell(M3.slice(0, 1), function () { return {}; }, function (t) { sayC.push(t); });
        T.eq('overlap: coins of a part that went out are released when its sweep finishes (a coin still listed is one nothing spent)',
            [started.length, started[2].coins.ids], [3, ['0xA']]);
        restore();
        // property: random overlapping sweeps on one wallet never hold one coin twice at the same time
        var bad4 = 0;
        for (var t4 = 0; t4 < 200; t4++) {
            var cs4 = [];
            for (var c4 = 0; c4 < 1 + Math.floor(rnd4() * 6); c4++) cs4.push(coin('0x' + t4 + 'c' + c4, String(1 + Math.floor(rnd4() * 40))));
            sweepWire(cs4);
            for (var s4 = 0; s4 < 2 + Math.floor(rnd4() * 3); s4++) {
                var lg4 = [];
                for (var q4 = 0; q4 < 1 + Math.floor(rnd4() * 3); q4++) lg4.push({ maker: maker, minima: String(1 + Math.floor(rnd4() * 30)), usdt: '1' });
                E.sweepSell(lg4, function () { return {}; }, function () { });
                if (rnd4() < 0.4 && started.length) { var f4 = started[Math.floor(rnd4() * started.length)]; if (!f4.fin) { f4.fin = true; f4.done(rnd4() < 0.5 ? new Error('refused') : null); } }
            }
            var live4 = {};
            started.forEach(function (x) { if (x.fin) return; x.coins.ids.forEach(function (id) { if (live4[id]) bad4++; live4[id] = true; }); });
            restore();
        }
        T.eq('property (200 runs of 2-4 overlapping sweeps): no coin is pinned by two unfinished locks', bad4, 0);

        // the coin read is 3 deep and excludes coins spent in the mempool
        var coinCmd = null;
        stub(AX.mds, 'cmdR', function (c, cb) {
            if (c.indexOf('balance ') === 0) return cb(null, [{ coins: '1', sendable: '5', confirmed: '5', unconfirmed: '0', tokenid: MX }], { status: true });
            coinCmd = c; cb(null, [], { status: true });
        });
        H.mySpendableCoins(MX, function () {});
        T.eq('coins read: relevant, sendable, coinage:3, checkmempool', coinCmd, 'coins relevant:true sendable:true tokenid:' + MX + ' coinage:3 checkmempool:true');
        restore();

        // ---- property: no coin is ever assigned to two parts; each pick covers its part; best price keeps priority ----
        var seed = 20261130;
        function rnd() { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }
        function dec() { return String(Math.floor(rnd() * 5000) / 100 + 0.000001 * Math.floor(rnd() * 3)); }
        var bad = 0, trials = 400;
        for (var tr = 0; tr < trials; tr++) {
            var cs = [], nc = Math.floor(rnd() * 12), np = 1 + Math.floor(rnd() * 6), needs = [], res = {};
            for (var ci = 0; ci < nc; ci++) cs.push(coin('0x' + tr + '_' + ci, AX.dec.floorDp(dec(), 6)));
            if (rnd() < 0.2 && cs.length) cs.push(cs[0]);   // a duplicated row must not be used twice either
            for (var pi = 0; pi < np; pi++) needs.push(AX.dec.floorDp(dec(), 6));
            var a = E.assignCoins(cs, needs, rnd() < 0.3 && cs.length ? (res[cs[0].coinid] = true, res) : {});
            var seen = {};
            a.picks.forEach(function (pk, k) {
                if (!pk) return;
                var sum = '0';
                pk.ids.forEach(function (id) {
                    if (seen[id] || res[id]) bad++;
                    seen[id] = true;
                    var c = cs.filter(function (x) { return x.coinid === id; })[0];
                    sum = AX.dec.sub(sum, AX.dec.sub('0', c.tokenamount));
                });
                if (AX.dec.sub(sum, needs[k]).charAt(0) === '-' || /[1-9]/.test(AX.dec.sub(sum, pk.sum))) bad++;   // covers, and sum is exact
            });
        }
        T.eq('property (' + trials + ' random coin sets × part sizes): no coin in two parts, none reserved, every pick covers its part', bad, 0);
        T.eq('assign: best fit — the smallest single coin that covers', E.assignCoins([coin('a', '50'), coin('b', '12'), coin('c', '11')], ['10.5'], {}).picks[0].ids, ['c']);
        T.eq('assign: an earlier unfundable part takes nothing and does not block a later one',
            E.assignCoins([coin('a', '5'), coin('b', '6')], ['100', '6'], {}).picks.map(function (p) { return p && p.ids; }), [null, ['b']]);

        // ======================= the BUY sweep: best price first, one at a time, parts independent =======================
        function buyWire() {
            timers = []; clock = 1e12; said = []; started = [];
            E._setLater(function (fn, ms) { timers.push({ fn: fn, ms: ms }); });
            E._setNow(function () { return clock; });
            stub(E, 'startLeg', function (mk, sym, sellMinima, minima, usdt, hooks, cb) { started.push({ usdt: usdt, hooks: hooks, cb: cb }); });
        }
        var B3 = [{ maker: maker, minima: '10', usdt: '10.1' }, { maker: maker, minima: '20', usdt: '20.2' }, { maker: maker, minima: '30', usdt: '30.3' }];
        buyWire();
        E.sweepBuy(B3, function () { return {}; }, function (t) { said.push(t); });
        T.eq('buy: still one at a time (the notice MINIMA and the gas are per wallet)', started.length, 1);
        started[0].cb(null, '0xh1'); started[0].hooks.onNote('buy-notified');
        T.eq('buy: the next part starts once the previous maker was told', started.length, 2);
        started[1].cb(new Error('Not started, nothing was locked. The smallest swap is $1; this one is worth $0.5.'));
        T.eq('buy: a refused part does not stop the next', started.length, 3);
        started[2].cb(null, '0xh3'); started[2].hooks.onNote('buy-notify-failed:take send: down');
        T.eq('buy: the result names every part, each in its own words', last(),
            'Buy sweep finished — part 1/3 (10.1 USDT): locked, maker notified · part 2/3 (20.2 USDT): did not lock — Not started, nothing was locked. The smallest swap is $1; this one is worth $0.5. · part 3/3 (30.3 USDT): locked, but its maker could not be told (take send: down) — it refunds by itself after its timelock');
        restore();
        buyWire();
        E.sweepBuy(B3.slice(0, 2), function () { return {}; }, function (t) { said.push(t); });
        started[0].cb(new Error(E.noticeWaitMessage()));
        T.eq('buy: notice MINIMA still confirming → that part waits and retries (nothing locked), the next is not started yet', [started.length, timers.length], [1, 1]);
        tick();
        started[1].cb(null, '0xh'); started[1].hooks.onNote('buy-notified');
        T.eq('buy: retried and locked, then the next part goes', started.length, 3);
        restore();
        buyWire();
        E.sweepBuy(B3.slice(0, 1), function () { return {}; }, function (t) { said.push(t); });
        started[0].cb(new Error(E.noticeWaitMessage()));
        while (timers.length) { tick(); var s0 = started[started.length - 1]; s0.cb(new Error(E.noticeWaitMessage())); }
        T.ok('buy: the MINIMA wait is bounded (5 min), then the part did not lock with its own words',
            started.length === 31 && last().indexOf('part 1/1 (10.1 USDT): did not lock — ' + E.noticeWaitMessage()) > 0);
        restore();
        // 3. a part locked but its maker could not be told: the rest are NOT started (a notice failure is common to all)
        buyWire();
        E.sweepBuy(B3, function () { return {}; }, function (t) { said.push(t); });
        started[0].cb(null, '0xh1'); started[0].hooks.onNote('buy-notify-failed:cmd failed: send — wallet is locked');
        T.eq('buy untold: no further USDT is locked; every later part says why', [started.length, timers.length, last()], [1, 0,
            'Buy sweep finished — part 1/3 (10.1 USDT): locked, but its maker could not be told (cmd failed: send — wallet is locked) — it refunds by itself after its timelock'
            + ' · part 2/3 (20.2 USDT): not started: the maker of part 1 could not be told (cmd failed: send — wallet is locked), so no further USDT was locked'
            + ' · part 3/3 (30.3 USDT): not started: the maker of part 1 could not be told (cmd failed: send — wallet is locked), so no further USDT was locked']);
        restore();
        buyWire();
        E.sweepBuy(B3, function () { return {}; }, function (t) { said.push(t); });
        started[0].cb(new Error('Not started, nothing was locked. This swap needs about 0.001 more ETH for gas. Send ETH on Ethereum to ' + ME_ETH));
        started[1].cb(null, '0xh2'); started[1].hooks.onNote('buy-started-no-contact');
        T.eq('buy: a part REFUSED before locking still does not stop the next; a maker with no contact stops the rest', [started.length, last()], [2,
            'Buy sweep finished — part 1/3 (10.1 USDT): did not lock — Not started, nothing was locked. This swap needs about 0.001 more ETH for gas. Send ETH on Ethereum to ' + ME_ETH
            + ' · part 2/3 (20.2 USDT): locked, but its maker could not be told (no contact id for that maker) — it refunds by itself after its timelock'
            + ' · part 3/3 (30.3 USDT): not started: the maker of part 2 could not be told (no contact id for that maker), so no further USDT was locked']);
        restore();
        E._setLater(null); E._setNow(Date.now);

        // ======================= 3. ghosts left before this version: chain evidence only =======================
        var TL = 2447644, CREATED = TL - H.TIMELOCK_BLOCKS, MARGIN = 72, GH = '5a'.repeat(32);   // DB rows hold the hash without 0x
        function ghost(o) {
            o = o || {};
            var calls = [], tip = o.tip || TL + MARGIN + 1, now = 1e12, scans = 0;
            var row = { hash: GH, role: o.role || 'INITIATOR', direction: o.direction || 'MINIMA_TO_ERC20', myLegIsMinima: true,
                status: o.status || 'STARTED', sellAmount: '110.092292', sellToken: 'MxUSD', buyAmount: '110.0', buyToken: 'USDT', myTimelock: TL };
            var events = o.events || [];
            ST._reset(); ST._setNow(function () { return now; });
            ST.configure({ rpc: { latestBlockTimestamp: function (cb) { cb(null, now / 1000); } }, ethPriv: '0x' + '11'.repeat(32), ethAddr: ME_ETH,
                myMinimaPk: '0x' + '0b'.repeat(32), myMinimaAddr: 'MxADDR', notify: function () {}, onSwapsChanged: function () { calls.push('changed'); } });
            stub(DB, 'allSwaps', function (cb) { cb(null, [row]); });
            stub(DB, 'getSwap', function (h, cb) { cb(null, row); });
            stub(DB, 'getEvents', function (h, cb) { if (o.eventsErr) return cb(new Error('sql down'), []); cb(null, events.slice()); });
            stub(DB, 'getSecret', function (h, cb) { cb(null, '0x' + '77'.repeat(32)); });
            stub(DB, 'getRequest', function (h, cb) { cb(null, null); });
            stub(DB, 'hasEvent', function (h, ev, cb) { cb(null, events.some(function (r) { return r.event === ev; })); });
            stub(DB, 'logEvent', function (h, ev, tok, amt, note, cb) { calls.push('log:' + ev + ':' + tok + ':' + note); events.push({ event: ev, token: tok, note: note }); cb && cb(null); });
            stub(DB, 'setSwapStatus', function (h, st, cb) { calls.push('status:' + st); row.status = st; cb && cb(null); });
            stub(DB, 'rememberedLockCoin', function (h, cb) { if (o.recordedErr) return cb(new Error('sql down'), null); cb(null, o.recorded || null); });
            stub(DB, 'tradeByHash', function (h, cb) { cb(null, null); });
            stub(H, 'currentBlock', function (cb) { cb(null, tip); });
            stub(H, 'scanByHash', function (h, ca, d, cb) { cb(null, []); });
            stub(H, 'scanByKey', function (pk, ca, d, cb) { cb(null, []); });
            stub(H, 'scanByHashDeep', function (h, ca, d, cb) {
                scans++;
                var v = typeof o.scan === 'function' ? o.scan(scans) : (o.scan || []);
                if (v instanceof Error) return cb(v, []);
                cb(null, v);
            });
            stub(EO, 'make', function () { return { getContract: function (cid, cb) { if (o.ethErr) return cb(new Error('rpc down')); cb(null, null); } }; });
            ST.poll(function () {});
            return { calls: calls, row: row, again: function (blocks) { now += (ST.ETH_RETRY_SECS + 1) * 1000; tip += blocks; ST.poll(function () {}); } };
        }
        function closed(g) { return g.calls.indexOf('status:ERROR') >= 0; }
        function evidence(g) { return g.calls.filter(function (c) { return c.indexOf('log:ETH_NEVER_LOCKED:') === 0; }); }

        var g1 = ghost();
        T.ok('ghost: one empty read is not enough (the two-reads caution)', !closed(g1) && evidence(g1).length === 0);
        g1.again(3);
        var ev1 = evidence(g1);
        T.ok('ghost: a second empty read, a retry window and 3 blocks later, closes it: evidence FIRST, then ERROR',
            ev1.length === 1 && closed(g1) && g1.calls.indexOf(ev1[0]) < g1.calls.indexOf('status:ERROR') && g1.calls.indexOf('changed') >= 0);
        T.ok('ghost: the evidence names the FULL hashlock, BOTH full HTLC addresses, both read blocks and the refund block',
            ev1[0].indexOf('log:ETH_NEVER_LOCKED:minima:nothing was ever locked: no coin for hashlock 0x' + GH + ' at either HTLC address ('
                + H.ADDRESS + ', ' + H.ADDRESS_V13 + ') in two reads, at blocks ' + (TL + MARGIN + 1) + ' and ' + (TL + MARGIN + 4)
                + ', both past its refund block ' + TL + ' + 72') === 0);
        g1.again(3);
        T.ok('ghost: a closed row is not re-checked', evidence(g1).length === 1);
        restore();

        function untouched(name, o, more) {
            var g = ghost(o); if (more) more(g); g.again(3); g.again(3);
            T.ok('ghost left alone: ' + name, !closed(g) && evidence(g).length === 0 && g.row.status === (o.status || 'STARTED'));
            restore();
        }
        untouched('inside its refund block + 72 (reads at + 66, + 69, + 72)', { tip: TL + MARGIN - 6 });
        var gB = ghost({ tip: TL + MARGIN }); gB.again(1);
        T.ok('ghost boundary: a read AT refund block + 72 does not count — + 73 is only the first read', !closed(gB));
        gB.again(3);
        T.ok('ghost boundary: … and + 76 is the second, which closes it', closed(gB));
        restore();
        untouched('a lock coin exists for the hash (merely slow, or not yet refunded)', { scan: [{ coinid: '0x01', state: [{ port: 5, data: '0x' + GH.toUpperCase() }] }] });
        untouched('a lock coin appears at the second read (first read empty)', { scan: function (n) { return n >= 3 ? [{ coinid: '0x02', state: { '5': '0x' + GH } }] : []; } });
        untouched('a lock that existed and was spent: its coin was remembered', { recorded: { coinid: '0x5BC51397071ACD0C7B5257F9BE13E68DDD65F9B583F177A85C552F34ECA2DD95' } });
        untouched('a lock that was sent: HTLC_STARTED recorded (incl. a pending approval with no txpow id)', { events: [{ event: 'HTLC_STARTED', token: 'minima', note: '' }] });
        untouched('a lock that was refunded: MINIMA_REFUND_SUBMITTED', { events: [{ event: 'MINIMA_REFUND_SUBMITTED', token: '0x00', note: '0x' + '9'.repeat(64) }] });
        untouched('a lock the maker claimed: my secret went out (SECRET_REVEALED)', { events: [{ event: 'SECRET_REVEALED', token: '', note: '' }] });
        untouched('a collected swap (CPTXN_COLLECT)', { events: [{ event: 'CPTXN_COLLECT', token: 'ETH', note: 'confirmed on-chain' }] });
        untouched('a row past STARTED (CLAIMING: a counter-leg was seen)', { status: 'CLAIMING' });
        untouched('a BUY row (my leg on Ethereum is the ETH rule\'s)', { direction: 'ERC20_TO_MINIMA' });
        untouched('a RESPONDER row', { role: 'RESPONDER' });
        untouched('read failure: the HTLC scan errors', { scan: new Error('coins failed') });
        untouched('read failure: the second scan errors', { scan: function (n) { return n >= 3 ? new Error('coins failed') : []; } });
        untouched('read failure: the events read errors', { eventsErr: true });
        untouched('read failure: the remembered-coin read errors', { recordedErr: true });
        untouched('read failure: the ETH counter-leg read errors', { ethErr: true });
        untouched('past the deep scan\'s reach (an unspent lock would be invisible there)', { tip: CREATED + 1000 });
        var g2 = ghost({ events: [{ event: 'MAKER_TIMEOUT', token: '', note: '' }] }); g2.again(3);
        T.ok('ghost: a MAKER_TIMEOUT notice (written by the clock, not the chain) does not protect a ghost', closed(g2));
        restore();
        var g3 = ghost({ events: [{ event: 'ETH_NEVER_LOCKED', token: 'minima', note: 'the node refused the lock: ' + REFUSED }] });
        T.ok('ghost: evidence already written (status write lost) → ERROR without a second event', closed(g3) && evidence(g3).length === 0);
        restore();

        // a malformed coins reply is a failed read, not "no coins" (htlc.acrossAddresses)
        var gotErr = null;
        stub(AX.mds, 'cmd', function (c, cb) { cb({ status: true }); });
        stub(AX.mds, 'cmdR', function (c, cb) { cb(null, { not: 'a list' }, { status: true }); });
        H.scanByHashDeep(HASH, 0, 1024, function (e, coins) { gotErr = e; });
        T.ok('scan: a reply that is not a coin list is an error', gotErr && /invalid reply/.test(gotErr.message));
        restore();

        // ======================= the card: never locked, not live, no refund =======================
        var note = 'the node refused the lock: ' + REFUSED;
        T.eq('card: a never-locked row says plainly nothing was locked, and why (the node\'s words)',
            INS.statusDetail({ status: 'ERROR', role: 'INITIATOR', neverLocked: note, sellamount: '110.092292', selltoken: 'MxUSD' }),
            'Never locked — nothing was locked, so there is nothing to refund. Why: the node refused the lock: Insufficient funds.. you only have 95.68826522 require:110.092292.');
        T.eq('card: an ERROR row without that evidence keeps its old text', INS.statusDetail({ status: 'ERROR', role: 'INITIATOR' }), 'Failed — see the Check report.');
        T.eq('card: the note is read from the events', INS.neverLockedNote([{ event: 'MAKER_TIMEOUT', note: '' }, { event: 'ETH_NEVER_LOCKED', note: note }]), note);
        var rep = INS.buildReport({ swap: { hash: HASH, status: 'ERROR', role: 'INITIATOR', myLegIsMinima: true, sellAmount: '110.092292', sellToken: 'MxUSD',
            buyAmount: '110.0', buyToken: 'USDT', myTimelock: TL }, block: TL + 80, secretKnown: true, myMin: null, cpMin: null, gc: null,
            events: [{ event: 'ETH_NEVER_LOCKED', note: note }] });
        T.ok('report: my leg reads NEVER LOCKED with the node\'s words, not "needs manual recovery"',
            rep.some(function (l) { return l.indexOf('• Your 110.092292 MxUSD: NEVER LOCKED — Never locked — nothing was locked') === 0 && l.indexOf(REFUSED) > 0; })
            && !rep.some(function (l) { return /manual recovery/.test(l); }));
    } finally {
        restore(); globalThis.MDS = savedMDS; TR.setActive(savedActive); try { E.configure(null); } catch (e) { }
    }
})();
