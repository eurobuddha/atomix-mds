/* 0.1.97 (review "Buy-side maker gas"): the ETH every open swap's withdraw or refund may still need is KEPT, for every
 * spend that signs with the wallet's key, and a withdraw or refund refused for lack of ETH is said out loud.
 * Real ethtx + ethops + wallet + responder + settle over a fake Ethereum node that enforces the balance as a mempool
 * does (the cost of every queued transaction counts against it; eth_getBalance answers the mined balance). */
(function () {
    var EO = AX.ethops, ST = AX.settle, DB = AX.swapdb, H = AX.htlc, W = AX.wallet, ETX = AX.ethtx, R = AX.responder,
        D = AX.dec, O = AX.order, TK = AX.take, ID = AX.identity;
    var GWEI = 1000000000n, PRICED = 10n * GWEI * 9n / 8n;
    var G = EO.NET.gas, WD = BigInt(G.withdraw), NC = BigInt(G.newContract);
    var undo = [];
    function stub(o, n, f) { undo.push([o, n, o[n]]); o[n] = f; }
    function restore() { for (var i = undo.length - 1; i >= 0; i--) undo[i][0][undo[i][1]] = undo[i][2]; undo = []; }

    function rlpList(hex) {   // a signed legacy tx: [nonce, gasPrice, gasLimit, to, value, data, v, r, s]
        var b = AX.hex.from(hex), out = [], p = b[0] <= 0xf7 ? 1 : 1 + (b[0] - 0xf7);
        function len(off, n) { var v = 0; for (var i = 0; i < n; i++) v = v * 256 + b[off + i]; return v; }
        while (p < b.length) {
            var c = b[p], s, l;
            if (c < 0x80) { s = p; l = 1; p += 1; }
            else if (c <= 0xb7) { s = p + 1; l = c - 0x80; p = s + l; }
            else { var nl = c - 0xb7; s = p + 1 + nl; l = len(p + 1, nl); p = s + l; }
            var x = 0n; for (var i = 0; i < l; i++) x = x * 256n + BigInt(b[s + i]);
            out.push(x);
        }
        return out;
    }
    function fakeNode(balanceWei, opts) {
        opts = opts || {};
        var pool = [];
        return {
            url: 'fake', endpoints: ['fake'], pool: pool,
            getTransactionCount: function (a, cb) { cb(null, BigInt(pool.length)); },
            getMinedCount: function (a, cb) { cb(null, 0n); },
            getBalance: function (a, cb) { if (opts.noBalance) return cb(new Error('balance read failed')); cb(null, balanceWei); },
            gasPrice: function (cb) { cb(null, 10n * GWEI); },
            baseFeePerGasOrZero: function (cb) { cb(null, 0n); },
            callOn: function (ep, m, p, cb) { cb(null, null); },
            sendRawTransaction: function (raw, cb) {
                var f = rlpList(raw), cost = f[1] * f[2] + f[4];
                var spent = pool.reduce(function (t, x) { return t + x.cost; }, 0n);
                if (opts.lose && opts.lose-- > 0) return cb(new Error('a: timeout'));
                if (spent + cost > balanceWei) {
                    var e = new Error('eth_sendRawTransaction failed on all RPCs: fake: insufficient funds for gas * price + value');
                    e.rejectedByAll = ['insufficient funds for gas * price + value'];
                    return cb(e);
                }
                pool.push({ cost: cost, gas: f[2], gp: f[1] });
                cb(null, '0x' + 'ab'.repeat(31) + ('0' + pool.length.toString(16)).slice(-2));
            }
        };
    }
    var PRIV = '0x' + '42'.repeat(32), ADDR = AX.eth.addressFromPriv(PRIV);
    var open = ['0x' + 'b1'.repeat(32)];   // the buy whose taker revealed the secret: its withdraw is owed
    function swapsOpen() { stub(DB, 'hasStore', function () { return true; }); stub(DB, 'activeHashes', function (cb) { cb(null, open.slice()); }); }
    function sync(f) { var r; f(function () { r = Array.prototype.slice.call(arguments); }); return r; }
    var withdrawCost = PRICED * WD;

    try {
        swapsOpen();
        // ---- each spend without a deadline, beside an owed withdraw ----
        function beside(label, balance, spend) {
            ETX.resetAll();
            var rpc = fakeNode(balance), ops = EO.make(rpc, PRIV, ADDR);
            var other = sync(function (k) { spend(rpc, ops, k); });
            var wd = sync(function (k) { ops.withdraw('0x' + '77'.repeat(32), '0x' + 'cd'.repeat(32), k); });
            return { other: other && other[0], withdraw: wd && wd[0], pool: rpc.pool.length };
        }
        var a = beside('lock', 5000000000000000n, function (rpc, ops, k) {
            ops.newContract('0x' + '0b'.repeat(32), '0x' + '0c'.repeat(20), '0x' + '0d'.repeat(32), 4000000000n, EO.NET.usdt, 1000000n, 1n, false, k);
        });
        T.ok('balance 5000000000000000 wei covers the withdraw alone (' + withdrawCost + ' wei)', 5000000000000000n >= withdrawCost);
        T.ok('(a) a USDT lock (a maker counter-leg, a taker start) is refused before signing: it would use the withdraw gas (6ac2a80: sent)',
            !!(a.other && a.other.reserve && a.other.notSent && /^ETH_RESERVE: /.test(a.other.message)));
        T.ok('(a) the refusal names the full address and the ETH missing', !!a.other && a.other.message.indexOf(ADDR) > 0 && /Send at least [0-9.]+ ETH more on Ethereum to 0x[0-9a-fA-F]{40} first/.test(a.other.message));
        T.eq('(a) then the buy withdraw goes out (6ac2a80: refused for funds)', [a.withdraw, a.pool], [null, 1]);
        var b = beside('forward', 2500000000000000n, function (rpc, ops, k) { W.sendUsdt(rpc, PRIV, ADDR, '0x' + '0e'.repeat(20), '5', k); });
        T.eq('(b) a USDT forward (Dexicon door, same key) is refused; the withdraw goes out (6ac2a80: forward sent, withdraw refused)',
            [!!(b.other && b.other.reserve), b.withdraw, b.pool], [true, null, 1]);
        var c = beside('approve', 2500000000000000n, function (rpc, ops, k) { ops.approve(EO.NET.usdt, 1000000n, k); });
        T.eq('(c) an approval is refused; the withdraw goes out', [!!(c.other && c.other.reserve), c.withdraw, c.pool], [true, null, 1]);
        var d = beside('eth', 2500000000000000n, function (rpc, ops, k) { W.sendEth(rpc, PRIV, ADDR, '0x' + '0f'.repeat(20), '0.0006', k); });
        T.eq('(d) a manual ETH send is refused; the withdraw goes out', [!!(d.other && d.other.reserve), d.withdraw, d.pool], [true, null, 1]);
        var e = beside('erc20', 2500000000000000n, function (rpc, ops, k) {
            ETX.send(rpc, PRIV, ADDR, EO.NET.chainId, '0x' + '1a'.repeat(20), '0xa9059cbb', 0n, W.GAS_ERC20, k);   // a desktop's token send
        });
        T.eq('(e) a manual token send (any ERC20) is refused; the withdraw goes out', [!!(e.other && e.other.reserve), e.withdraw, e.pool], [true, null, 1]);
        // a spend that leaves the kept ETH whole goes out
        var f = beside('fits', 10n ** 18n, function (rpc, ops, k) { W.sendUsdt(rpc, PRIV, ADDR, '0x' + '0e'.repeat(20), '5', k); });
        T.eq('a spend that leaves the kept ETH whole goes out, and so does the withdraw', [f.other, f.withdraw, f.pool], [null, null, 2]);

        // ---- withdraws and refunds are never refused by the reserve ----
        ETX.resetAll();
        var rw = fakeNode(withdrawCost * 2n), ow = EO.make(rw, PRIV, ADDR);
        open = ['0x' + 'b1'.repeat(32), '0x' + 'b2'.repeat(32), '0x' + 'b3'.repeat(32)];   // keeps 3 withdraws: more than the balance
        var w1 = sync(function (k) { ow.withdraw('0x' + '71'.repeat(32), '0x' + 'cd'.repeat(32), k); });
        var r1 = sync(function (k) { ow.refund('0x' + '72'.repeat(32), k); });
        T.eq('a withdraw and a refund go out even when the balance is below what is kept (they ARE what is kept)', [w1[0], r1[0], rw.pool.length], [null, null, 2]);
        open = ['0x' + 'b1'.repeat(32)];

        // ---- transactions not yet mined count against the balance (a node refuses an overdraft) ----
        ETX.resetAll();
        var rf = fakeNode(withdrawCost + PRICED * 100000n + PRICED * 50000n), of = EO.make(rf, PRIV, ADDR);
        var s1 = sync(function (k) { W.sendUsdt(rf, PRIV, ADDR, '0x' + '0e'.repeat(20), '1', k); });
        var s2 = sync(function (k) { W.sendUsdt(rf, PRIV, ADDR, '0x' + '0e'.repeat(20), '2', k); });
        var w2 = sync(function (k) { of.withdraw('0x' + '73'.repeat(32), '0x' + 'cd'.repeat(32), k); });
        T.eq('in flight: the first forward fits; the second is refused because the first is not mined yet; the withdraw goes out',
            [s1[0], !!(s2[0] && s2[0].reserve), w2[0], rf.pool.length], [null, true, null, 2]);

        // ---- live from the records: after a restart the kept ETH is the same ----
        ETX.resetAll();
        var rr = fakeNode(2500000000000000n);
        var s3 = sync(function (k) { W.sendUsdt(rr, PRIV, ADDR, '0x' + '0e'.repeat(20), '5', k); });
        T.ok('after a restart (all memory gone) the open swaps are read again: the forward is still refused', !!(s3[0] && s3[0].reserve));
        // an unreadable balance or swap list: a spend without a deadline waits, a withdraw still goes
        ETX.resetAll();
        var rn = fakeNode(10n ** 18n, { noBalance: true });
        var s4 = sync(function (k) { W.sendUsdt(rn, PRIV, ADDR, '0x' + '0e'.repeat(20), '5', k); });
        var w4 = sync(function (k) { EO.make(rn, PRIV, ADDR).withdraw('0x' + '74'.repeat(32), '0x' + 'cd'.repeat(32), k); });
        T.eq('balance unreadable: the forward is refused (notSent), the withdraw goes out', [!!(s4[0] && s4[0].reserve && s4[0].notSent), w4[0]], [true, null]);

        // ---- a second source (DexiconPro's other market on the same key; Dexicon's fixed share) ----
        ETX.resetAll();
        ETX.useReserve('other-market', function (cb) { cb(null, 2); });
        var rs = fakeNode(withdrawCost * 3n + PRICED * 100000n - 1n);
        var s5 = sync(function (k) { W.sendUsdt(rs, PRIV, ADDR, '0x' + '0e'.repeat(20), '5', k); });
        ETX.useReserve('other-market', null);
        var s6 = sync(function (k) { W.sendUsdt(rs, PRIV, ADDR, '0x' + '0e'.repeat(20), '5', k); });
        T.eq('a host-added source counts: 1 + 2 withdraws kept → refused; without it → sent', [!!(s5[0] && s5[0].reserve), s6[0]], [true, null]);

        // ---- the fee bump of a send without a deadline never dips into the kept ETH; the original bytes still go ----
        ETX.resetAll();
        var P2 = 12n * GWEI * 9n / 8n;   // the price after it rose: the bump would sign at 13.5 gwei, 2.25 gwei x 100000 gas more
        var rb = fakeNode(PRICED * 100000n + P2 * WD + 100000000000000n, { lose: 1 });
        var s7 = sync(function (k) { W.sendUsdt(rb, PRIV, ADDR, '0x' + '0e'.repeat(20), '5', k); });   // its answer is lost
        rb.gasPrice = function (cb) { cb(null, 12n * GWEI); };
        var w7 = sync(function (k) { EO.make(rb, PRIV, ADDR).withdraw('0x' + '75'.repeat(32), '0x' + 'cd'.repeat(32), k); });
        T.eq('fee bump of a forward is skipped (it would use the kept ETH): its original bytes go, then the withdraw',
            [!!s7[0], rb.pool.map(function (x) { return String(x.gp); }), w7[0] && w7[0].message], [true, [String(PRICED), String(P2)], null]);

        // ---- the maker's accept gate: a buy whose withdraw gas the free ETH cannot cover is not answered ----
        restore(); swapsOpen(); ETX.resetAll();
        var maker = ID.fromSeed('gas-maker', 'usdtswap'), NOW = 2000000000, evs = [], notes = [], locks = 0, bal = 10n ** 18n;
        stub(TK, 'notice', function (me, to, from, hash, state, reason, cb) { cb(null); });
        stub(DB, 'getEvents', function (h, cb) { cb(null, evs.filter(function (x) { return x.hash === DB.norm(h); })); });
        stub(DB, 'hasEvent', function (h, ev, cb) { cb(null, evs.some(function (x) { return x.hash === DB.norm(h) && x.event === ev; })); });
        stub(DB, 'logEvent', function (h, ev, t, a2, note, cb) { evs.push({ hash: DB.norm(h), event: ev, note: note }); cb && cb(null); });
        stub(DB, 'getSwap', function (h, cb) { cb(null, null); });
        stub(DB, 'upsertSwap', function (s, cb) { cb && cb(null); });
        var ord = O.make(), pr = O.pair(true, 0, 0, 1); pr.asks = [O.level(1.01, 100)]; ord.pairs.USDT = pr;
        var mrpc = { latestBlockTimestamp: function (cb) { cb(null, NOW); }, gasPrice: function (cb) { cb(null, 10n * GWEI); },
            baseFeePerGasOrZero: function (cb) { cb(null, 0n); }, getBalance: function (a2, cb) { cb(null, bal); }, getMinedCount: function (a2, cb) { cb(null, 0n); } };
        R._reset();
        R.configure({ rpc: mrpc, ethPriv: PRIV, ethAddr: ADDR, myMinimaPk: '0xMYPK', myMinimaAddr: 'MxADDR', myIdentity: maker,
            getOrder: function () { return ord; }, notify: function (t, m) { notes.push(t + ': ' + m); }, onSwapsChanged: function () {} });
        var contracts = {};
        stub(EO, 'make', function () { return { getContract: function (cid, cb) { cb(null, contracts[cid] || null); } }; });
        stub(H, 'myFreeCoins', function (tok, cb) { cb(null, [{ coinid: '0xC1', tokenamount: '500' }]); });
        stub(H, 'lockFromCoins', function (args, cb) { locks++; cb(null, '0xTXP'); });
        var wasPaused = H.ETH_FIRST_PAUSED; H.ETH_FIRST_PAUSED = false;
        var wasX = ST.secondEndpointAgrees; ST.secondEndpointAgrees = function (cid, cc, cb) { cb(true); };
        try {
            var hb = '0x' + 'c1'.repeat(32);
            contracts[EO.contractId(hb)] = { hashlock: hb, contractId: EO.contractId(hb), receiver: ADDR, timelock: NOW + 7000, tokenContract: EO.NET.usdt,
                requestAmount: D.parseUnits('50', 18), amount: D.parseUnits('51', 6), minimaPublicKey: '0xTAKERPK', withdrawn: false, refunded: false };
            bal = PRICED * WD * 2n - 1n;   // one open swap + this buy = two withdraws kept: one wei short
            R.processIncomingBuy(hb, 101, NOW, function () {});
            var dec1 = evs.filter(function (x) { return x.event === DB.EV_DECLINED; }).map(function (x) { return x.note; });
            T.ok('maker: a buy whose withdraw gas (with the open swap\'s) the ETH cannot cover is not answered, and nothing is locked (6ac2a80: locked)',
                locks === 0 && /^Maker not answering yet: its ETH .* does not cover the withdraw gas of this buy and its 1 other open swap/.test(dec1[0] || ''));
            T.ok('maker: the owner is told what to send, to the full address', notes.some(function (n) { return n.indexOf(ADDR) > 0 && /send at least [0-9.]+ ETH on Ethereum/.test(n); }));
            bal = PRICED * WD * 2n;
            R.processIncomingBuy(hb, 102, NOW, function () {});
            T.eq('maker: once the ETH covers it, the same buy is answered on the next block', locks, 1);
        } finally { H.ETH_FIRST_PAUSED = wasPaused; ST.secondEndpointAgrees = wasX; R._reset(); R.configure(null); }

        // ---- a withdraw refused for funds is loud: notification (full address + ETH needed), event, log; repeated ----
        restore();
        var now = 2000000000, logs = [], events = [], sn = [], tries = 0, secrets = {};
        var NSECRET = '0x' + 'cd'.repeat(32), HASH = '0x' + AXSHA256(AX.hex.from(NSECRET));
        var fundsErr = new Error('eth_sendRawTransaction failed on all RPCs: fake: insufficient funds for gas * price + value');
        fundsErr.rejectedByAll = ['insufficient funds for gas * price + value']; fundsErr.notSent = true; fundsErr.funds = true; fundsErr.shortWei = 123450000000000n;
        ST._reset(); ST._setNow(function () { return now * 1000; });
        ST.configure({ rpc: { latestBlockTimestamp: function (cb) { cb(null, now); } }, ethPriv: PRIV, ethAddr: ADDR, myMinimaPk: '0x0B0B', myMinimaAddr: 'MxADDR',
            log: function (m) { logs.push(m); }, notify: function (t, m) { sn.push(t + ': ' + m); }, onSwapsChanged: function () {} });
        var oldMDS = globalThis.MDS; globalThis.MDS = Object.assign({}, oldMDS || {}, { log: function (m) { logs.push(String(m)); } });
        try {
            stub(AX.mds, 'cmdR', function (cmd, cb) { var dd = cmd.match(/^hash type:sha2 data:(0x[0-9a-f]+)$/i); cb(null, dd ? { hash: '0x' + AXSHA256(AX.hex.from(dd[1])) } : null); });
            stub(DB, 'getEvents', function (h, cb) { cb(null, []); });
            stub(DB, 'allSwaps', function (cb) { cb(null, [{ hash: HASH, myLegIsMinima: true, status: 'LOCKED', buyToken: 'USDT', role: 'RESPONDER' }]); });
            stub(DB, 'getSecret', function (h, cb) { cb(null, secrets[h] || null); });
            stub(DB, 'insertSecret', function (h, s, cb) { if (!secrets[h]) secrets[h] = s; cb(null); });
            stub(DB, 'getRequest', function (h, cb) { cb(null, null); });
            stub(DB, 'hasEvent', function (h, ev, cb) { cb(null, false); });
            stub(DB, 'logEvent', function (h, ev, tok, amt, note, cb) { events.push(ev + ':' + note); cb && cb(null); });
            stub(DB, 'setSwapStatus', function (h, s, cb) { cb && cb(null); });
            stub(DB, 'getSwap', function (h, cb) { cb(null, { hash: h, status: 'LOCKED', buyToken: 'USDT' }); });
            stub(H, 'currentBlock', function (cb) { cb(null, 100); });
            stub(H, 'scanByHash', function (h, ca, dd, cb) { cb(null, []); });
            stub(H, 'scanByKey', function (pk, ca, dd, cb) { cb(null, []); });
            stub(H, 'scanNotifySecret', function (h, dd, cb) { cb(null, [{ state: { '100': NSECRET, '101': HASH } }]); });
            stub(EO, 'make', function () { return {
                getContract: function (cid, cb) { cb(null, { owner: '0xTAKERETH', receiver: ADDR, withdrawn: false, refunded: false, amount: 5000000n, tokenContract: EO.NET.usdt, timelock: now + 3600, preimage: '0x' + '00'.repeat(32) }); },
                withdraw: function (cid, secret, cb) { tries++; cb(fundsErr); }
            }; });
            for (var t = 0; t < 3600; t += 12) { now += 12; ST.poll(function () {}); }
        } finally { restore(); ST._reset(); globalThis.MDS = oldMDS; }
        var told = sn.filter(function (n) { return /^AtomiX needs ETH for gas: /.test(n); });
        T.ok('settle: the withdraw was retried through the hour', tries >= 20);
        T.ok('settle: a withdraw refused for funds is notified with the full address and the ETH needed (6ac2a80: nothing)',
            told.length > 0 && told[0].indexOf(ADDR) > 0 && told[0].indexOf(HASH) > 0 && /at least 0\.00012345 ETH/.test(told[0]));
        T.eq('settle: repeated every 10 minutes until it goes (an hour: 6), one ETH_SHORT event', [told.length, events.filter(function (x) { return /^ETH_SHORT:/.test(x); }).length], [6, 1]);
        T.ok('settle: every attempt is logged', logs.filter(function (l) { return /NOT SENT \(no ETH for gas\)/.test(l); }).length === tries);
    } finally { restore(); ETX.resetAll(); ETX.useReserve('other-market', null); }
})();
