/* 0.1.91 (re-review of 0.1.90: R4, R6, N1, N2, N3): ONE wallet-wide check-and-reserve for EVERY lock of my USDT,
 * the taker's buys and the maker's counter-legs alike, across the page and the service (two contexts, one wallet, one
 * database). Each scenario runs two separate engines on ONE real SQL database (SQL_DB, SQLite in memory) and one fake
 * Ethereum wallet holding 100 USDT, where nothing sent is mined yet (every lock is still a commitment). */
(function () {
    var USDT = 1000000n, MYPK = '0x' + '0c'.repeat(32), ME_ETH = '0x' + '9a'.repeat(20);
    var noop = function () {};

    function world() {
        var w = { t: 1e12, sql: SQL_DB(), hold: null, held: [], sent: [], ncHold: false, ncHeld: [], balHold: false, balHeld: [], failSwapWrite: false, n: 0,
            failReadAfterInsert: false, failNextRead: false, failNextDelete: false, holdRelease: false, released: [] };
        // every engine's MDS.sql: the shared database, with a test gate that can hold (or fail) a write to `swaps`
        w.gatedSql = function (q, cb) {
            var swapWrite = /^\s*(INSERT|MERGE)\s+INTO\s+`swaps`/i.test(q);
            if (swapWrite && w.failSwapWrite) return cb({ status: false, error: 'disk full' });
            if (swapWrite && w.hold) { w.hold = null; return w.held.push(function () { w.sql(q, cb); }); }
            if (w.failResidAlter && /ADD COLUMN `resid`/i.test(q)) { w.failResidAlter--; return cb({ status: false, error: 'disk full' }); }
            if (w.holdNextDelete && /^\s*DELETE\s+FROM\s+`swaps`/i.test(q)) { w.holdNextDelete = false; return; }   // never answers
            if (w.failNextDelete && /^\s*DELETE\s+FROM\s+`swaps`/i.test(q)) { w.failNextDelete = false; return cb({ status: false, error: 'delete failed' }); }
            if (w.holdRelease && /^\s*UPDATE\s+`ax_ethlock`\s+SET\s+`owner`=''/i.test(q)) { w.holdRelease = false; return w.released.push(function () { w.sql(q, cb); }); }
            if (/^\s*INSERT\s+INTO\s+`swaps`/i.test(q) && w.failReadAfterInsert) { w.failReadAfterInsert = false; w.failNextRead = true; }
            else if (w.failNextRead && /^\s*SELECT \* FROM `swaps` WHERE `hash`/i.test(q)) { w.failNextRead = false; return cb({ status: false, error: 'read failed' }); }
            w.sql(q, cb);
        };
        return w;
    }
    function engine(w, name, globals) {
        var A = FRESH_ENGINE(function () { return w.t; }, Object.assign({
            MDS: { sql: w.gatedSql, log: noop, cmd: function (c, cb) {
                if (/^random/.test(c)) return cb({ status: true, response: { random: '0x' + name + '0000000000000000' } });
                cb({ status: false, error: 'not in this test: ' + c });
            } }
        }, globals || {}));
        A.swapdb.init(noop); A.mds.ethLockInit(noop);
        A.trading.loadKey('minima');
        A.ethops.ensureAllowance = function (o, t, n, cb) { cb(null, true); };
        A.ethops.make = function () {
            return {
                blockNumber: function (cb) { cb(null, 100n); },
                balanceOfAt: function (t, tag, cb) { var go = function () { cb(null, 100n * USDT); }; w.balHold ? (w.balHold = false, w.balHeld.push(go)) : go(); },
                getContractAt: function (c, tag, cb) { cb(null, null); },          // nothing sent is in a block yet
                getContract: function (c, cb) { cb(null, null); },
                allowance: function (t, cb) { cb(null, A.ethops.MAX_UINT); },
                newContract: function () {
                    var a = arguments, rec = { by: name, hash: String(a[2]).toLowerCase(), usdt: Number(a[5] / USDT) };
                    var go = function () { w.sent.push(rec); a[8](null, '0x' + ('0' + (++w.n).toString(16)).slice(-2).repeat(32)); };
                    if (w.ncFail) { w.ncFail = false; var x = new Error('ETH_FEE_REFUSED: refused before signing'); x.notSent = true; x.feeRefused = true; return a[8](x); }
                    w.ncHold ? (w.ncHold = false, w.ncHeld.push(go)) : go();
                }
            };
        };
        var rpc = { latestBlockTimestamp: function (cb) { cb(null, Math.floor(w.t / 1000)); } };
        var order = A.order.make(); order.pairs.USDT = A.order.pair(true, 0, 0, 0); order.pairs.USDT.bids = [A.order.level(0.003, 1000000)];
        A.responder._reset();
        A.responder.configure({ rpc: rpc, ethPriv: '0x' + '11'.repeat(32), ethAddr: ME_ETH, myMinimaPk: MYPK, myMinimaAddr: 'MxADDR',
            getOrder: function () { return order; }, notify: noop, onSwapsChanged: noop });
        A.engine.configure({ rpc: rpc, ethPriv: '0x' + '11'.repeat(32), ethAddr: ME_ETH, myMinimaPk: MYPK, onSwapsChanged: noop });
        var k = 0;
        A.htlc.generateSecret = function (cb) { k++; cb(null, { secret: '0x' + '77'.repeat(32), hash: '0x' + (name.charCodeAt(0).toString(16) + ('0' + k).slice(-2)).repeat(16).slice(0, 64) }); };
        return A;
    }
    /** a taker's lock of my maker key asking `usdt` USDT for usdt/0.003 MxUSD (a ladder take of the 0.003 bid) */
    function lockFor(A, id, usdt) {
        var amt = String(Math.ceil(usdt / 0.003 - 1e-9));   // at or under the 0.003 bid
        return { coinid: '0xC' + id, tokenid: A.trading.active().tokenId, amount: amt, tokenamount: amt, created: '4999',
            state: { '1': String(usdt), '2': '[ETH:' + A.ethops.NET.usdt + ']', '3': '5600', '4': MYPK, '5': '0x' + id.repeat(32), '6': '0x' + 'ee'.repeat(20), '7': 'FALSE' } };
    }
    function maker(A, id, usdt) { A.responder.onSellTake(lockFor(A, id, usdt), 5000, noop); }
    function taker(A, usdt) { var r = null; A.engine.startBuy({ mpk: '0xMAKERMPK', eth: '0x' + 'ab'.repeat(20) }, 'USDT', String(usdt), String(usdt / 0.003), false, function (e, h) { r = { e: e, h: h }; }); return r; }
    /** the kind of the decline recorded for lock `id` ('' if none): 'short' = my USDT does not cover it */
    function declined(A, id) { var k = ''; A.swapdb.getEvents('0x' + id.repeat(32), function (e, evs) { (evs || []).forEach(function (x) { if (x.event === A.swapdb.EV_DECLINED) k = x.token; }); }); return k; }
    function out(w) { return w.sent.reduce(function (s, x) { return s + x.usdt; }, 0); }
    function rowOf(A, hash) { var r = null; A.swapdb.getSwap(hash, function (e, x) { r = x; }); return r; }

    // ===== R4: the taker's buy goes through the SAME check-and-reserve as the maker's counter-leg (one context) =====
    var w = world(), D = engine(w, 'd');
    maker(D, 'a1', 60);
    var t1 = taker(D, 60);
    T.eq('R4: maker 60 then taker 60 against 100 USDT (one context): the buy is refused before anything locks, 60 out',
        [w.sent.length, out(w), !!(t1 && t1.e && t1.e.nothingLocked), /USDT is short/.test(t1 && t1.e && t1.e.message)], [1, 60, true, true]);
    w = world(); D = engine(w, 'd');
    var t2 = taker(D, 60);
    maker(D, 'a2', 60);
    T.eq('R4: taker 60 then maker 60 against 100 USDT: the counter-leg is declined (short), 60 out',
        [!!(t2 && !t2.e), w.sent.length, out(w), declined(D, 'a2')], [true, 1, 60, 'short']);

    // ===== R4, across the page and the service: the step is serialised through the database lease =====
    w = world(); var page = engine(w, 'p'), svc = engine(w, 's');
    w.balHold = true;
    maker(svc, 'b1', 60);                                  // the service's step holds the lease, waiting on its balance read
    var t3 = taker(page, 60);
    T.ok('R4: while the service reserves, the page\'s buy is refused (busy), nothing locked', !!(t3 && t3.e && t3.e.nothingLocked) && w.sent.length === 0);
    w.balHeld.shift()();
    var t4 = taker(page, 60);
    T.eq('R4: page taker 60 + service maker 60 against 100: exactly one locks (60 out), the other is refused short',
        [w.sent.length, out(w), !!(t4 && t4.e && /USDT is short/.test(t4.e.message))], [1, 60, true]);

    // the page waits for the lease (it has timers): its buy is checked after the service's 60, so refused short, never 120
    w = world(); var timers = [];
    svc = engine(w, 's'); page = engine(w, 'p', { setTimeout: function (fn, ms) { if (ms === 1000) timers.push(fn); } });   // the 1 s busy retries (not the gate's own timeout)
    w.balHold = true;
    maker(svc, 'b3', 60);
    var t8 = null;
    page.engine.startBuy({ mpk: '0xMAKERMPK', eth: '0x' + 'ab'.repeat(20) }, 'USDT', '60', '20000', false, function (e, h) { t8 = { e: e, h: h }; });
    var waited = t8 === null && timers.length === 1;
    w.balHeld.shift()();
    if (timers.length) timers.shift()();
    T.eq('R4: a page buy meeting the service\'s lease waits for it, then is checked against the service\'s 60: refused short, 60 out',
        [waited, w.sent.map(function (x) { return x.by + ':' + x.usdt; }), !!(t8 && t8.e && /USDT is short/.test(t8.e.message))], [true, ['s:60'], true]);

    // a step that hangs past the lease TTL loses it: the other context takes it, and the stale check never writes
    w = world(); page = engine(w, 'p'); svc = engine(w, 's');
    w.hold = true;                                         // the service checked (100 covers 60); its row write hangs…
    maker(svc, 'b2', 60);
    w.t += 3 * 60 * 1000;                                  // …3 minutes (lease TTL 2)
    var t5 = taker(page, 60);                              // the page takes the stale lease, checks (no row yet), locks 60
    w.held.shift()();                                      // the service's write from its old check lands now
    T.eq('R4: a service step that hung past its lease: the page reserves and locks 60; the stale counter-leg writes no row and sends nothing (120 before)',
        [!!(t5 && !t5.e), w.sent.map(function (x) { return x.by + ':' + x.usdt; }), rowOf(svc, '0x' + 'b2'.repeat(32))], [true, ['p:60'], null]);

    // ===== N1: a reservation that was not written is never broadcast =====
    w = world(); svc = engine(w, 's');
    w.failSwapWrite = true;
    maker(svc, 'c1', 10);
    T.eq('N1: the counter-leg\'s reservation write fails → no newContract (it passed every gate before the write)', [w.sent.length, declined(svc, 'c1')], [0, '']);
    var t6 = taker(svc, 10);
    T.eq('N1: the buy\'s reservation write fails → no newContract, nothing locked', [w.sent.length, !!(t6 && t6.e && t6.e.nothingLocked)], [0, true]);
    w.failSwapWrite = false;

    // ===== N3: a stale step can neither overwrite nor delete a newer attempt's reservation =====
    w = world(); svc = engine(w, 's');
    w.hold = true;                                         // pass A's row write is slow…
    maker(svc, 'd1', 60);
    w.t += 16 * 60 * 1000;                                 // …16 minutes: A's step is given up (2 min), its hash no longer in flight (15 min)
    w.ncHold = true;
    maker(svc, 'd1', 60);                                  // pass B reserves the same lock and starts its send (in flight)
    w.held.shift()();                                      // A's write finally lands, then A sees it was given up
    var rowB = rowOf(svc, '0x' + 'd1'.repeat(32));
    maker(svc, 'd2', 70);                                  // a third lock of 70 against 100 - B's 60
    w.ncHeld.forEach(function (go) { go(); });
    T.eq('N3: B\'s reservation survives A\'s stale write and give-up; the 70 lock is declined; 60 out, never 130',
        [!!rowB, w.sent.map(function (x) { return x.usdt; }), out(w) <= 100, declined(svc, 'd2')], [true, [60], true, 'short']);

    // ===== N2: a buy whose lock definitely never went out stops reserving at once =====
    w = world(); D = engine(w, 'd');
    w.ncFail = true;
    var t7 = taker(D, 60);
    var r7 = t7 && t7.e && rowOf(D, '0x' + ('6401').repeat(16));
    maker(D, 'e1', 60);
    T.eq('N2: a buy refused before signing (nothing locked) is closed (ERROR + never-locked evidence) and no longer withholds USDT: the maker answers 60',
        [!!(t7 && t7.e && t7.e.nothingLocked), r7 && r7.status, w.sent.map(function (x) { return x.by + ':' + x.usdt; })], [true, 'ERROR', ['d:60']]);
    // ===== 0.1.92, third review T2: ownership is a unique id, not the `created` timestamp two contexts can share =====
    w = world(); var A1 = engine(w, 'a'), B1 = engine(w, 'b');
    function resRow() { return { hash: '0x' + 'f1'.repeat(32), role: 'RESPONDER', direction: 'MINIMA_TO_ERC20', sellToken: 'USDT', sellAmount: '60',
        buyToken: 'MxUSD', buyAmount: '20000', counterparty: '0x' + 'ee'.repeat(20), status: 'LOCKED', contractId: '', myTimelock: 1, myLegIsMinima: false }; }
    var rA = resRow(), rB = resRow(), ra = null, rb = null;
    A1.ethops.reserveUsdt(A1.ethops.make(), rA, 60n * USDT, function (e) { ra = e ? e.message : 'ok'; });
    B1.ethops.reserveUsdt(B1.ethops.make(), rB, 60n * USDT, function (e) { rb = e ? e.message : 'ok'; });   // same hash, same ms
    var stored = rowOf(A1, rA.hash);
    T.eq('T2: two contexts reserve one hashlock in the same millisecond: only the first owns it; the second is refused and leaves the first\'s row',
        [ra, rb !== 'ok', !!stored && stored.sellAmount], ['ok', true, '60']);

    // ===== T3: a committed reservation whose read-back failed is removed (nothing locked, nothing withheld) =====
    w = world(); D = engine(w, 'd');
    w.failReadAfterInsert = true;
    var t9 = taker(D, 60);
    var r9 = rowOf(D, '0x' + ('6401').repeat(16));
    maker(D, 'e2', 60);
    T.eq('T3: the buy\'s reservation committed but its read-back failed: refused, its row removed, and the maker still answers 60 against 100',
        [!!(t9 && t9.e && t9.e.nothingLocked), r9, w.sent.map(function (x) { return x.by + ':' + x.usdt; })], [true, null, ['d:60']]);

    // ===== T4: a hung step is given up by a timer, so the buys queued behind it are answered without a new request =====
    w = world(); var gate = [];
    page = engine(w, 'p', { setTimeout: function (fn, ms) { if (ms > 1000) gate.push(fn); } });
    w.balHold = true;                                      // the first buy's balance read never answers
    var outs = [];
    for (var q = 0; q < 4; q++) page.engine.startBuy({ mpk: '0xMAKERMPK', eth: '0x' + 'ab'.repeat(20) }, 'USDT', '60', '20000', false,
        (function (q) { return function (e) { outs[q] = e ? (/USDT is short/.test(e.message) ? 'short' : 'refused') : 'ok'; }; })(q));
    var before = outs.filter(Boolean).length;
    w.t += 3 * 60 * 1000;
    while (gate.length) gate.shift()();
    T.eq('T4: three minutes after a step hung, the timer gave it up: every queued buy is answered (one 60 locks, the rest short), none waits for a fifth request',
        [before, outs, w.sent.map(function (x) { return x.by + ':' + x.usdt; })], [0, ['refused', 'ok', 'short', 'short'], ['p:60']]);
    // ===== 0.1.93, fourth review F2: a reservation's clean-up that fails, or a lease release that hangs, never leaks it =====
    w = world(); D = engine(w, 'd');
    w.failReadAfterInsert = true; w.failNextDelete = true;   // committed, read-back failed, and its clean-up delete failed too
    var t10 = taker(D, 60);
    var leaked = rowOf(D, '0x' + ('6401').repeat(16));
    maker(D, 'e3', 60);                                      // the next reserve step retries the clean-up first
    T.eq('F2: a failed clean-up is retried on the next reserve step: the unconfirmed 60 is removed and the maker answers 60 against 100',
        [!!(t10 && t10.e && t10.e.nothingLocked), !!leaked, rowOf(D, '0x' + ('6401').repeat(16)), w.sent.map(function (x) { return x.by + ':' + x.usdt; })], [true, true, null, ['d:60']]);
    w = world(); gate = [];
    page = engine(w, 'p', { setTimeout: function (fn, ms) { if (ms > 1000) gate.push(fn); } });
    w.holdRelease = true;                                    // the reservation is written and read back; releasing the lease hangs
    var t11 = null;
    page.engine.startBuy({ mpk: '0xMAKERMPK', eth: '0x' + 'ab'.repeat(20) }, 'USDT', '60', '20000', false, function (e, h) { t11 = { e: e, h: h }; });
    w.t += 3 * 60 * 1000;
    while (gate.length) gate.shift()();
    T.eq('F2: a lease release that hangs after the reservation was made does not undo it: the buy locks its 60 (0.1.92: refused, its row left reserving)',
        [!!(t11 && !t11.e), w.sent.map(function (x) { return x.by + ':' + x.usdt; })], [true, ['p:60']]);
    // ===== 0.1.94 (fifth review, Later): a retried clean-up that HANGS keeps its entry for the next step =====
    w = world(); gate = [];
    page = engine(w, 'p', { setTimeout: function (fn, ms) { if (ms > 1000) gate.push(fn); } });
    w.failReadAfterInsert = true; w.failNextDelete = true;
    var t14 = taker(page, 60);
    w.holdNextDelete = true;
    var t15 = null;                                          // its step retries the clean-up first, and that delete hangs
    page.engine.startBuy({ mpk: '0xMAKERMPK', eth: '0x' + 'ab'.repeat(20) }, 'USDT', '10', String(10 / 0.003), false, function (e, h) { t15 = { e: e, h: h }; });
    w.t += 3 * 60 * 1000;
    while (gate.length) gate.shift()();                      // the hung step is given up
    maker(page, 'e4', 60);                                   // the next step retries it again: removed, 60 against 100
    T.eq('Later: a retried clean-up that hangs is not lost: the next step removes the unconfirmed 60 and the maker answers 60 (0.1.93: kept reserving, the maker was refused as short)',
        [!!(t14 && t14.e && t14.e.nothingLocked), !!(t15 && t15.e), rowOf(page, '0x' + ('7001').repeat(16)), w.sent.map(function (x) { return x.by + ':' + x.usdt; })], [true, true, null, ['p:60']]);
    // ===== F3: the `resid` column is required, checked, and retried — never silently missing =====
    w = world(); w.failResidAlter = 2;                       // the migration fails at init and once more
    D = engine(w, 'd');
    var t12 = taker(D, 10);
    var t13 = taker(D, 10);                                   // the next reservation adds the column and goes on
    T.eq('F3: a failed `resid` migration refuses USDT locks with the reason, then is retried: the next buy adds the column and locks (0.1.92: refused for ever)',
        [!!(t12 && t12.e && t12.e.nothingLocked && /resid/.test(t12.e.message)), !!(t13 && !t13.e), w.sent.map(function (x) { return x.by + ':' + x.usdt; })], [true, true, ['d:10']]);
})();
