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

        // ======================= 1. the SWEEP: part N+1 waits until the wallet can send it =======================
        var timers, clock, said, legsStarted, sendables;
        function sweepWire(seq) {
            timers = []; clock = 1e12; said = []; legsStarted = []; sendables = seq.slice();
            E._setLater(function (fn, ms) { timers.push({ fn: fn, ms: ms }); });
            E._setNow(function () { return clock; });
            globalThis.MDS = { log: function () {}, cmd: function (c, cb) {
                if (c.indexOf('balance tokenid:' + MX) !== 0) return cb({ status: false, error: 'unexpected ' + c });
                var v = sendables.length > 1 ? sendables.shift() : sendables[0];
                if (v instanceof Error) return cb({ status: false, error: v.message });
                cb({ status: true, response: [{ tokenid: MX, sendable: v, confirmed: '200', unconfirmed: '14.4', coins: '2' }] });
            } };
            stub(E, 'startLeg', function (mk, sym, sellMinima, minima, usdt, hooks, cb) { legsStarted.push(minima); cb(null, '0x' + String(legsStarted.length).repeat(64)); });
            stub(E, 'confirmMyLock', function (h, minimaLeg, cb) { cb(true); });
        }
        /** run the next pending timer after `ms` of clock */
        function tick() { var t = timers.shift(); if (!t) return false; clock += t.ms; t.fn(); return true; }
        var EVID = [{ maker: maker, minima: '0.007708', usdt: '0.0077' }, { maker: maker, minima: '110.092292', usdt: '110.0' }];

        // the evidence case: part 1 locks, its change is not spendable yet → part 2 WAITS, then goes once sendable covers it
        sweepWire(['95.68826522', '95.68826522', '110.10']);
        E.sweepSell(EVID, function () { return {}; }, function (t) { said.push(t); });
        T.eq('sweep: part 1 locked, part 2 NOT started while sendable 95.68826522 < 110.092292', legsStarted, ['0.007708']);
        T.eq('sweep: the wait is said once, with exact figures', said, ['Locking part 1/2…',
            'Part 1/2 locked. Waiting for your wallet to be able to send part 2 (have 95.68826522 MxUSD, need 110.092292 MxUSD)…']);
        T.eq('sweep: polled every SENDABLE_POLL_MS (10 s)', timers.map(function (t) { return t.ms; }), [E.SENDABLE_POLL_MS]);
        tick();
        T.eq('sweep: still short at the next poll → still waiting', legsStarted, ['0.007708']);
        tick();
        T.eq('sweep: sendable 110.10 covers 110.092292 → part 2 goes, sweep done', [legsStarted, said[said.length - 1]],
            [['0.007708', '110.092292'], '✓ Sweep done — 2/2 parts locked.']);
        restore();

        // ... and when the change never becomes spendable: STOP after ~5 min, say exactly what was sent and why
        sweepWire(['95.68826522']);
        E.sweepSell(EVID, function () { return {}; }, function (t) { said.push(t); });
        var polls = 0; while (tick()) polls++;
        T.eq('sweep timeout: part 2 never sent', legsStarted, ['0.007708']);
        T.eq('sweep timeout: bounded at SENDABLE_WAIT_MS (5 min) of 10 s polls', [E.SENDABLE_WAIT_MS, polls], [300000, 30]);
        T.eq('sweep timeout: the stop says how many parts were sent, that the rest were NOT, and why with exact figures', said[said.length - 1],
            'Sweep stopped: 1 of 2 parts sent; part 2 was NOT sent. The change from the earlier parts had not become spendable within 5 minutes: '
            + 'have 95.68826522 MxUSD, need 110.092292 MxUSD. Coins that arrived in the last 3 blocks — such as the change from a swap you just '
            + 'started — can be sent only once they have 3 confirmations (about 3 minutes). Start the rest again once your balance shows it.');
        restore();

        // three parts, stopped before part 2: both remaining parts are named
        sweepWire(['5']);
        E.sweepSell([EVID[0], EVID[1], { maker: maker, minima: '20', usdt: '20' }], function () { return {}; }, function (t) { said.push(t); });
        while (tick()) { }
        T.ok('sweep timeout (3 parts): "parts 2–3 were NOT sent"', said[said.length - 1].indexOf('Sweep stopped: 1 of 3 parts sent; parts 2–3 were NOT sent.') === 0);
        restore();

        // an unreadable balance waits too, and a timeout says it could not be read (nothing is sent blind)
        sweepWire([new Error('down')]);
        E.sweepSell(EVID, function () { return {}; }, function (t) { said.push(t); });
        while (tick()) { }
        T.eq('sweep: unreadable throughout → stopped, part 2 not sent, said plainly', [legsStarted, said[said.length - 1]],
            [['0.007708'], 'Sweep stopped: 1 of 2 parts sent; part 2 was NOT sent. Your wallet balance could not be read for 5 minutes. Start the rest again once your balance shows it.']);
        restore();

        // the existing confirmation gate still comes first: an unconfirmed part 1 stops the sweep without a balance read
        sweepWire(['500']);
        var reads = 0, mdsCmd = globalThis.MDS.cmd; globalThis.MDS.cmd = function (c, cb) { reads++; mdsCmd(c, cb); };
        stub(E, 'confirmMyLock', function (h, minimaLeg, cb) { cb(false); });
        E.sweepSell(EVID, function () { return {}; }, function (t) { said.push(t); });
        while (tick()) { }
        T.eq('sweep: part 1 never confirms → stopped as before, no balance read, part 2 not sent', [legsStarted, reads, said[said.length - 1]],
            [['0.007708'], 0, 'Locked 1/2 parts — part 1 is still confirming; remaining parts not sent. Try again shortly.']);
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
