/* Third review of 0.1.84 (0.1.85): the ethtx re-broadcast (B1) must not pay a wallet transfer twice, must not resurrect
   an old attempt in front of an urgent tx, and must classify refusals as the review asked; the applied peg mid moves
   only on a confirmed publish. Ports of the reviewer's p1/f1_double_pay.js and p1/f2_stale_resurrect.js. */
(function () {
    var ETX = AX.ethtx, W = AX.wallet, EO = AX.ethops, PEG = AX.peg, MK = AX.maker, B = AX.book, MDS = AX.mds;
    var PRIV = '0x' + '11'.repeat(32), TO = '0x' + 'bb'.repeat(20), t = 1800000000000;
    var undo = [];
    function stub(o, n, f) { undo.push([o, n, o[n]]); o[n] = f; }
    function hashOf(raw) { return '0x' + AX.hex.to(AX.eth.keccakBytes(AX.hex.from(raw))); }

    // ---- a geth-like account + pool (the reviewer's p1/sim.js), with eth_getTransactionByHash on every endpoint ----
    var txs = {}, realSign = AX.eth.signLegacyTx;
    function chain() {
        var S = { nonce: 7, pool: {}, mined: [], baseFee: 1000000000n, quote: 1000000000n, net: 'ok', seen: [], signed: [], lookupDown: false, lag: null };
        txs = {};
        function accept(raw) {
            var x = txs[raw]; if (!x) return 'invalid transaction';
            if (x.nonce < S.nonce) return 'nonce too low';
            var cur = S.pool[x.nonce];
            if (cur && cur.raw === raw) return 'already known';
            if (cur && x.gp * 10n < cur.gp * 11n) return 'replacement transaction underpriced';
            S.pool[x.nonce] = x; return null;
        }
        S.pending = function () { var n = S.nonce; while (S.pool[n]) n++; return n; };
        S.mine = function () { while (S.pool[S.nonce] && S.pool[S.nonce].gp >= S.baseFee) { S.mined.push(S.pool[S.nonce]); delete S.pool[S.nonce]; S.nonce++; } };
        S.transfers = function () { return S.mined.filter(function (x) { return String(x.to).toLowerCase() === EO.NET.usdt.toLowerCase(); }).length; };
        function known(h) {
            for (var n in S.pool) if (S.pool[n].hash === h) return true;
            return S.mined.some(function (x) { return x.hash === h; });
        }
        S.rpc = { url: 'https://a.example', endpoints: ['https://a.example', 'https://b.example', 'https://c.example'],
            getMinedCount: function (a, cb) { cb(null, BigInt(S.nonce)); },
            getTransactionCount: function (a, cb) { if (S.lag !== null) { var l = S.lag; S.lag = null; return cb(null, BigInt(l)); } cb(null, BigInt(S.pending())); },
            gasPrice: function (cb) { cb(null, S.quote); }, baseFeePerGasOrZero: function (cb) { cb(null, S.baseFee); },
            getBalance: function (a, cb) { cb(null, 1000000000000000000000000n); },   /* 0.1.97: plenty, the ETH reserve is tested in makergas.test.js */ sendRawTransaction: function (raw, cb) {
                S.seen.push(raw);
                var e;
                if (S.net === 'lost') { e = new Error('eth_sendRawTransaction failed on all RPCs: transport'); e.rejectedByAll = null; return cb(e); }
                var why = accept(raw);
                if (S.net === 'lostAfter') { e = new Error('eth_sendRawTransaction failed on all RPCs: transport'); e.rejectedByAll = null; return cb(e); }
                if (why) { e = new Error('eth_sendRawTransaction failed on all RPCs: ' + why); e.rejectedByAll = [why, why, why]; return cb(e); }
                cb(null, hashOf(raw));
            },
            callOn: function (ep, method, params, cb) {
                if (method !== 'eth_getTransactionByHash') return cb(new Error('unexpected ' + method));
                if (S.lookupDown) return cb(new Error(ep + ' non-JSON: 502 Bad Gateway'));
                cb(null, known(params[0]) ? { hash: params[0], nonce: '0x7' } : null);
            } };
        return S;
    }
    stub(AX.eth, 'signLegacyTx', function (tx, k, id) {
        var raw = realSign(tx, k, id);
        txs[raw] = { nonce: tx.nonce, gp: tx.gasPriceWei, to: tx.to, data: tx.data, value: tx.value, raw: raw, hash: hashOf(raw) };
        if (cur) cur.signed.push(txs[raw]);
        return raw;
    });
    var cur = null;
    function fresh() { ETX.resetAll(); ETX.useLock(null, null); cur = chain(); return cur; }
    function usdt(S, amt, out) { W.sendUsdt(S.rpc, PRIV, '0xWALLET', TO, amt, function (e, h) { out.push(e ? e : h); }); }

    try {
        ETX._setNow(function () { return t; });

        // ---- F1 (BLOCKING): a wallet transfer whose answer was lost, then the user presses Send again ----
        // (a) lost BEFORE any node took it: the retry re-broadcasts the same bytes and IS that transfer
        var S = fresh(), out = [];
        S.net = 'lost'; usdt(S, '500', out);
        S.net = 'ok'; t += 5000; usdt(S, '500', out);
        S.mine();
        T.eq('F1 (a): first answer lost before any node took it: the retry is answered with the FIRST tx, signed once, paid once',
            [!out[0].notSent, out[1], S.signed.length, S.transfers()], [true, out[0].txHash, 1, 1]);
        var txt = W.sendErrorText(out[0]);
        T.ok('F1: the unknown outcome says the transfer MAY have gone out and prints the full tx hash, never "Send failed"',
            /MAY have gone out/.test(txt) && txt.indexOf(out[0].txHash) >= 0 && /^0x[0-9a-f]{64}$/.test(out[0].txHash) && !/send failed/i.test(txt));
        var gapTxt = W.sendErrorText({ notSent: true, gap: true, message: 'ETH_GAP: an earlier attempt 0x' + 'ab'.repeat(32) + ' has no clear answer yet. Nothing new was signed.' });
        T.ok('0.1.87: a gap never says "nothing went out", says an earlier attempt MAY have gone out, and keeps the whole hash',
            !/nothing went out/i.test(gapTxt) && /MAY have gone out/.test(gapTxt) && gapTxt.indexOf('0x' + 'ab'.repeat(32)) >= 0);
        T.ok('F1: a provably unsent failure says nothing went out', /^Not sent, nothing went out: /.test(W.sendErrorText({ notSent: true, message: 'x' })));
        // (a2) the same, with no endpoint answering lookups: the accepted re-broadcast itself proves it is in a pool
        S = fresh(); out = [];
        S.net = 'lost'; usdt(S, '500', out);
        S.net = 'ok'; S.lookupDown = true; t += 5000; usdt(S, '500', out);
        T.eq('F1 (a2): the re-broadcast was accepted: the retry is that tx even with every lookup failing', [out[1], S.signed.length], [out[0].txHash, 1]);

        // (b) lost AFTER a node took it (paid twice in every version): the chain is past its nonce, the lookup finds it
        S = fresh(); out = [];
        S.net = 'lostAfter'; usdt(S, '500', out);
        S.net = 'ok'; t += 5000; usdt(S, '500', out);
        S.mine();
        T.eq('F1 (b): first answer lost after a node took it: the retry finds it by hash, signs nothing, paid once',
            [out[1], S.signed.length, S.transfers()], [out[0].txHash, 1, 1]);

        // (c) no endpoint answers the lookup: nothing new is signed (notSent ETH_GAP); answered later: the first tx
        S = fresh(); out = [];
        S.net = 'lostAfter'; usdt(S, '500', out);
        S.net = 'ok'; S.lookupDown = true; t += 5000; usdt(S, '500', out);
        T.eq('F1 (c) / 0.1.94: the lookup unanswered: the first attempt is still tracked (a pending count does not settle it), its bytes are "already known": answered with the first tx, nothing signed',
            [out[1], S.signed.length], [out[0].txHash, 1]);
        S.lookupDown = false; t += 5000; usdt(S, '500', out); S.mine();
        T.eq('F1 (c): asked again: the first tx, paid once', [out[2], S.signed.length, S.transfers()], [out[0].txHash, 1, 1]);

        // (d) our own tx was taken and MINED, a lagging "pending" read: the re-broadcast is "nonce too low" everywhere
        S = fresh(); out = [];
        S.net = 'lostAfter'; usdt(S, '500', out);
        S.net = 'ok'; S.mine(); S.lag = 7; t += 5000; usdt(S, '500', out); S.mine();
        T.eq('F1 (d): slot spent by the very tx: the retry finds it by hash, paid once', [out[1], S.signed.length, S.transfers()], [out[0].txHash, 1, 1]);

        // (e) a DIFFERENT transfer after an unknown one is signed as usual (above it)
        S = fresh(); out = [];
        S.net = 'lostAfter'; usdt(S, '500', out);
        S.net = 'ok'; t += 5000; usdt(S, '300', out); S.mine();
        T.eq('F1 (e): another transfer is signed above it, both go out', [typeof out[1], S.signed.map(function (x) { return x.nonce; }), S.transfers()], ['string', [7, 8], 2]);

        // (f) the same transfer retried STALE_MS after an attempt that never left: 0.1.94, its bytes go out again (never a
        //     new signature by age) and the retry IS that transfer
        S = fresh(); out = [];
        S.net = 'lost'; usdt(S, '500', out);
        S.net = 'ok'; t += ETX.STALE_MS; usdt(S, '500', out); S.mine();
        T.eq('F1 (f): retried STALE_MS later: the same tx, signed once, paid once', [S.signed.map(function (x) { return x.nonce; }), out[1], S.transfers()], [[7], out[0].txHash, 1]);

        // ---- F2 (BLOCKING): an unknown attempt that never reached a node, no ETH send for 7 hours, gas has risen, then
        //      the time-critical withdraw (reveals a secret) or refund ----
        S = fresh(); out = [];
        var VAULT = EO.NET.htlc;
        S.baseFee = 300000000n; S.quote = 300000000n;
        S.net = 'lost'; ETX.send(S.rpc, PRIV, '0xWALLET', 1, VAULT, '0xaaaa', 0n, 160000n, function (e) { out.push(e); });
        var rawA = S.seen[0];
        S.net = 'ok'; t += 7 * 3600 * 1000; S.baseFee = 2000000000n; S.quote = 2000000000n;
        ETX.send(S.rpc, PRIV, '0xWALLET', 1, VAULT, '0xbbbb', 0n, 160000n, function (e, h) { out.push(e || h); });
        var blocks = 0, w = S.signed[S.signed.length - 1];
        while (blocks < 150 && S.mined.indexOf(w) < 0) { S.mine(); blocks++; }
        var a2 = S.signed[1];
        T.eq('F2 / 0.1.94: the 7-hour-old attempt\'s OWN call is signed again at its nonce at today\'s price (its old bytes are not re-sent); the withdraw signs 8; both mine within 30 min',
            [S.seen.filter(function (r) { return r === rawA; }).length, a2.nonce, a2.data, S.mined.indexOf(a2) >= 0, w.nonce, w.data, S.mined.indexOf(w) >= 0], [1, 7, '0xaaaa', true, 8, '0xbbbb', true]);

        // ---- (c) non-blocking: refusal words ----
        function classify(msg) {
            ETX.resetAll(); var got = null;
            var r = { url: 'u', getTransactionCount: function (a, cb) { cb(null, 7n); }, gasPrice: function (cb) { cb(null, 1000000000n); },
                baseFeePerGasOrZero: function (cb) { cb(null, 0n); },
                getBalance: function (a, cb) { cb(null, 1000000000000000000000000n); },   /* 0.1.97: plenty, the ETH reserve is tested in makergas.test.js */ sendRawTransaction: function (raw, cb) { var e = new Error('eth_sendRawTransaction failed on all RPCs: ' + msg); e.rejectedByAll = [msg, msg]; cb(e); } };
            ETX.send(r, PRIV, '0xCLS', 1, TO, '0x', 1n, 21000n, function (e) { got = e; });
            return got && got.notSent ? 'notSent' : 'unknown';
        }
        T.eq('(c) only a METHOD that is not allowed / supported / available is a refusal; bare words are not; AlreadyKnown stays possibly sent',
            ['Method not allowed', 'the method eth_sendRawTransaction does not exist/is not available', 'method not supported', 'unsupported method',
                'service not available', 'not allowed by policy', 'feature not supported yet', 'AlreadyKnown'].map(classify),
            ['notSent', 'notSent', 'notSent', 'notSent', 'unknown', 'unknown', 'unknown', 'unknown']);

        (function () {   // KNOWN matches "AlreadyKnown" too: a re-broadcast answered so is in a pool, the next call signs above it
            ETX.resetAll(); var seq = ['lost', 'AlreadyKnown', 'ok'], got = [], nonces = [];
            var r = { url: 'u', getTransactionCount: function (a, cb) { cb(null, 7n); }, gasPrice: function (cb) { cb(null, 1000000000n); },
                baseFeePerGasOrZero: function (cb) { cb(null, 0n); },
                getBalance: function (a, cb) { cb(null, 1000000000000000000000000n); },   /* 0.1.97: plenty, the ETH reserve is tested in makergas.test.js */ sendRawTransaction: function (raw, cb) {
                    var m = seq.shift(); if (m === 'ok') { nonces.push(txs[raw].nonce); return cb(null, hashOf(raw)); }
                    var e = new Error('eth_sendRawTransaction failed on all RPCs: ' + m); e.rejectedByAll = m === 'lost' ? null : [m, m]; cb(e);
                } };
            ETX.send(r, PRIV, '0xKN', 1, TO, '0x01', 0n, 50000n, function (e, h) { got.push(e || h); });
            ETX.send(r, PRIV, '0xKN', 1, TO, '0x02', 0n, 50000n, function (e, h) { got.push(e || h); });
            T.eq('(c) a re-broadcast answered "AlreadyKnown" counts as in a pool: the next call signs above it', [typeof got[1], nonces], ['string', [8]]);
        })();

        // ---- (c) non-blocking: a non-JSON rate-limit page is judged on the same 80 characters ethtx is handed ----
        var savedMDS = globalThis.MDS, rej = {};
        try {
            [['early', '<html><head><title>429 Too Many Requests</title></head></html>'],
                ['late', '<html><head><meta charset="utf-8"><title>Gateway</title><style>body{margin:0}</style></head><body>Too Many Requests</body></html>']]
                .forEach(function (c) {
                    globalThis.MDS = { net: { POST: function (url, data, cb) { cb({ response: c[1] }); } } };
                    new AX.ethrpc.Rpc('https://ethereum-rpc.publicnode.com').sendRawTransaction('0x00', function (e) { rej[c[0]] = e.rejectedByAll; });
                });
        } finally { globalThis.MDS = savedMDS; }
        T.eq('(c) ethrpc: a rate-limit page recognised in its first 80 characters is a refusal; past them it is a lost answer (as ethtx reads it)',
            [!!rej.early && rej.early.length > 0, rej.late], [true, null]);

        // ---- (d) pre-existing: the applied peg mid moves only on a confirmed publish ----
        var kv = {}, pubFail = false;
        stub(MDS, 'kvGet', function (k, d, cb) { cb(k in kv ? kv[k] : d); });
        stub(MDS, 'kvSet', function (k, v, cb) { kv[k] = v; cb && cb(null); });
        stub(MDS, 'kvDel', function (k, cb) { delete kv[k]; cb && cb(null); });
        stub(B, 'publishFresh', function (me, o, cb) { cb(pubFail ? new Error('txnpost failed') : null); });
        MK.configure({ identity: { publicId: function () { return '0x' + 'ab'.repeat(64); } }, myMinimaPk: '0xMYPK', ethAddr: '0xETH', notify: function () {}, onOrder: function () {} });
        PEG._reset(); PEG._setPrice(1.0, 0);
        var cfg = { pegEnable: true, step: 1, size: 10, bias: 0, levels: 1, min: 0, reprice: 1 };
        MK.saveConfig(cfg, { bids: [], asks: [] }, function () {});
        var errs = [];
        MK.publish({ minima: 500, usdt: 500 }, function (e) { errs.push(e); });
        var liveBid = MK.currentOrder().pairs.USDT.bids[0].p;
        PEG._setPrice(1.05, 0);   // a confirmed move of +5% (over JUMP_FRACTION): the live order is outdated
        T.ok('(d) after a confirmed move the live order is outdated', PEG.pegOutdated());
        pubFail = true; MK.publish({ minima: 500, usdt: 500 }, function (e) { errs.push(e); });
        T.eq('(d) the re-price publish FAILED: the old order still answers, and it is still outdated (0.1.84: cleared)',
            [!!errs[1], MK.currentOrder().pairs.USDT.bids[0].p === liveBid, PEG.pegOutdated()], [true, true, true]);
        var scratch = AX.order.make(); scratch.pairs.USDT = AX.order.pair(true, 0, 0, 0);
        PEG.applyPeg(scratch, MK.pegCfg());   // a host's ladder preview runs applyPeg on a scratch order
        T.ok('(d) a ladder preview does not clear it either', PEG.pegOutdated());
        pubFail = false; MK.publish({ minima: 500, usdt: 500 }, function (e) { errs.push(e); });
        T.eq('(d) a confirmed publish of the new price clears it', [!errs[2], PEG.pegOutdated(), PEG.appliedMid()], [true, false, 1.05]);
    } finally {
        for (var i = undo.length - 1; i >= 0; i--) undo[i][0][undo[i][1]] = undo[i][2];
        ETX.resetAll(); ETX._setNow(function () { return Date.now(); }); PEG._reset();
    }
})();
