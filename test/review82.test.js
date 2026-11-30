/* review82 — 0.1.82, fixes from the review of 0.1.81. Everything stubbed is restored.
 *   1. HALTED (wallet mismatch) = no live order from ANY path: maker.publish refuses (the page's Publish / Save order
 *      reached it ungated once the halt became a banner); a healthy wallet still publishes;
 *   2. HALTED = no new OTC liability: propose / counter / accept refuse with the reason, publishOffer SAYS it did not
 *      publish, executeDeal neither claims nor locks. */
(function () {
    var MK = AX.maker, B = AX.book, M = AX.mds, IW = AX.identitywatch, O = AX.otc;
    var undo = [];
    function stub(o, n, f) { undo.push([o, n, o[n]]); o[n] = f; }
    function restore() { for (var i = undo.length - 1; i >= 0; i--) undo[i][0][undo[i][1]] = undo[i][2]; undo = []; }
    var kv = {}, published = [], paused = AX.htlc.ETH_FIRST_PAUSED;
    try {
        stub(M, 'kvGet', function (k, d, cb) { cb(k in kv ? kv[k] : d); });
        stub(M, 'kvSet', function (k, v, cb) { kv[k] = v; cb && cb(null); });
        stub(B, 'publishFresh', function (me, order, cb) { published.push(order); cb(null); });
        AX.htlc.ETH_FIRST_PAUSED = false;
        MK.configure({ identity: { publicId: function () { return '0xid'; } }, myMinimaPk: '0x' + 'ab'.repeat(32), ethAddr: '0x' + 'cd'.repeat(20), notify: function () {}, onOrder: function () {} });
        MK.saveConfig({ pegEnable: false }, { bids: [{ p: 0.99, a: 10 }], asks: [{ p: 1.01, a: 10 }] }, function () {});

        IW._reset(); IW._setMismatch(true, false);
        var e1 = 'unset';
        MK.publish({ minima: 500, usdt: 500 }, function (err) { e1 = err && err.message; });
        T.eq('1: halted → maker.publish sends nothing and says why', [published.length, e1], [0, 'Not published. ' + IW.summary()]);

        var out = [];
        var deal = { ref: '0x' + '11'.repeat(16), role: 'INSTIGATOR', status: 'AGREED', whoseTurn: 'ME', side: 'SELL', amount: '20', price: '0.99' };
        var HALT = 'Not sent. ' + IW.summary();
        O.propose({ commsPublicId: '0x' + 'aa'.repeat(64), minimaPublicKey: '0x' + 'bb'.repeat(32), ethAddress: '0x' + 'cc'.repeat(20) }, 'SELL', '20', '0.99', function (e) { out.push(e && e.message); });
        O.counter(deal, '20', '0.98', function (e) { out.push(e && e.message); });
        O.accept(deal, function (e) { out.push(e && e.message); });
        T.eq('2: halted → OTC propose, counter and accept refuse with the halt reason', out, [HALT, HALT, HALT]);
        var pe = 'unset';
        O.publishOffer(function (e) { pe = e && e.message; });
        T.eq('2: halted → publishOffer says it did not publish (it used to report success)', pe, 'Not published. ' + IW.summary());
        var ran = 'no';
        O.executeDeal(deal, function (e) { ran = e ? 'err' : 'quiet'; });
        T.eq('2: halted → executeDeal returns quietly at once (no claim, no lock, no notification)', ran, 'quiet');

        IW._reset();
        var e2 = 'unset';
        MK.publish({ minima: 500, usdt: 500 }, function (err) { e2 = err ? err.message : null; });
        T.eq('1: not halted → the same publish goes out', [published.length, e2], [1, null]);
    } finally { restore(); AX.htlc.ETH_FIRST_PAUSED = paused; IW._reset(); try { MK.configure(null); } catch (e) { } }
})();
