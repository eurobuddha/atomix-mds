/* startgate — a swap is not started when it could only stall (0.1.72, mirror of native 0.2.46 GasPromptTest):
 * the Ethereum wallet must cover the taker's gas BEFORE anything is recorded or locked; unreadable never blocks. */
(function () {
    var E = AX.engine, DB = AX.swapdb, H = AX.htlc, EO = AX.ethops, ETX = AX.ethtx;

    var undo = [];
    function stub(obj, name, fn) { undo.push([obj, name, obj[name]]); obj[name] = fn; }
    function restore() { for (var i = undo.length - 1; i >= 0; i--) undo[i][0][undo[i][1]] = undo[i][2]; undo = []; }

    var ADDR = '0x8f3cf7ad23cd3cadbd9735aff958023239c6a063';
    var HASH = '0x' + '33'.repeat(32);
    var maker = { mpk: '0xMAKERMPK', eth: '0xMAKERETH', cid: '0x' + 'aa'.repeat(64) };
    var GWEI = 1000000000n;

    // ---- pure helpers ----
    T.eq('gas: a buyer needs approve + newContract', E.startGasLimit(true).toString(), '455000');
    T.eq('gas: a seller needs only the withdraw', E.startGasLimit(false).toString(), '160000');

    var need = 200000000000000n;   // 0.0002 ETH
    var m = E.startGasShortfall(0n, need, ADDR);
    T.ok('gas: shortfall says nothing was locked', m.indexOf('Not started, nothing was locked. ') === 0);
    T.ok('gas: shortfall names the amount', m.indexOf('needs about 0.0002 more ETH for gas') >= 0);
    T.ok('gas: shortfall names the FULL wallet address', m.indexOf('Send ETH on Ethereum to ' + ADDR) >= 0);
    T.ok('gas: no ellipsis anywhere', m.indexOf('…') < 0 && m.indexOf('...') < 0);
    T.ok('gas: exactly the shortfall, never rounded', E.startGasShortfall(150000000000000n, need, ADDR).indexOf('0.00005 more ETH') >= 0);
    T.ok('gas: one wei short is told as one wei', E.startGasShortfall(need - 1n, need, ADDR).indexOf('0.000000000000000001 more ETH') >= 0);
    T.eq('gas: exactly enough starts', E.startGasShortfall(need, need, ADDR), null);
    T.eq('gas: more than enough starts', E.startGasShortfall(need + 1n, need, ADDR), null);
    T.eq('gas: unread balance never blocks', E.startGasShortfall(null, need, ADDR), null);
    T.eq('gas: unread need never blocks', E.startGasShortfall(0n, null, ADDR), null);

    // ---- wiring: what was touched ----
    function rpc(balance, gasPrice, baseFee) {
        return {
            latestBlockTimestamp: function (cb) { cb(null, 1700000000); },
            getBalance: function (a, cb) { if (balance instanceof Error) return cb(balance, 0n); if (balance === 'throw') throw new Error('no such call'); cb(null, balance); },
            gasPrice: function (cb) { if (gasPrice instanceof Error) return cb(gasPrice, 0n); cb(null, gasPrice); },
            baseFeePerGasOrZero: function (cb) { cb(null, baseFee || 0n); }
        };
    }
    var touched;
    function wire(r) {
        touched = [];
        E.configure({ rpc: r, ethPriv: '0x' + '11'.repeat(32), ethAddr: ADDR, myMinimaPk: '0x0B0B' });
        E._resetApprovals();
        stub(DB, 'insertSecret', function (h, s, cb) { touched.push('secret'); cb(null, true); });
        stub(DB, 'insertMyHtlc', function (h, a, t, cb) { touched.push('myhtlc'); cb(null); });
        stub(DB, 'upsertSwap', function (sw, cb) { touched.push('upsert'); cb(null); });
        stub(DB, 'logEvent', function (h, e, t, a, x, cb) { touched.push('event'); cb(null); });
        stub(H, 'generateSecret', function (cb) { touched.push('secretgen'); cb(null, { secret: '0xSEC', hash: HASH }); });
        stub(H, 'currentBlock', function (cb) { cb(null, 1000); });
        stub(H, 'lock', function (p, cb) { touched.push('lock'); cb(null, '0xTXPOW'); });
        stub(AX.take, 'send', function (me, cid, pub, h, cb) { touched.push('takesend'); cb(null); });
        stub(EO, 'make', function () {
            return {
                allowance: function (t, cb) { touched.push('allowance'); cb(null, E.MAX_UINT); },
                approve: function (t, a, cb) { touched.push('approve'); cb(null, '0xAPP'); },
                newContract: function (a, b, c, d, e, f, g2, h, cb) { touched.push('newContract'); cb(null, '0xETHTX'); },
                getContract: function (id, cb) { cb(null, null); }
            };
        });
    }

    try {
        var gp = 10n * GWEI, perGas = ETX.priced(gp, 0n);

        // BUY refused: nothing recorded, no allowance read, no approve, no lock, no take notice
        wire(rpc(0n, gp));
        var res = null;
        E.startBuy(maker, 'USDT', '5', '4.95', false, function (e, h) { res = { e: e, h: h }; });
        T.ok('buy gate: refused', res && res.e && !res.h);
        T.eq('buy gate: the shortfall is approve+lock at the broadcast price', res.e.message,
            E.startGasShortfall(0n, perGas * 455000n, ADDR));
        T.eq('buy gate: nothing was touched', touched, []);
        restore();

        // the same through startLeg (single swap / sweep leg) and executeOtc
        wire(rpc(0n, gp));
        res = null;
        E.startLeg(maker, 'USDT', false, '4.95', '5', { me: { publicId: function () { return 'ME'; } } }, function (e, h) { res = { e: e, h: h }; });
        T.ok('leg buy gate: refused', res && res.e && res.e.message.indexOf('Not started, nothing was locked.') === 0);
        T.eq('leg buy gate: nothing touched, no take notice', touched, []);
        res = null;
        E.executeOtc({ side: 'SELL', amount: '10', price: '1', peerMinimaPk: '0xP', peerEthAddr: '0xE', peerCommsId: '0xC' }, function (e, h) { res = { e: e, h: h }; });
        T.ok('otc buy gate: refused, nothing touched', res && res.e && touched.length === 0);
        restore();

        // SELL refused: the withdraw must be payable before the Minima lock
        wire(rpc(perGas * 160000n - 1n, gp));
        res = null;
        E.startSell(maker, '1.5', 'USDT', '1.485', false, function (e, h) { res = { e: e, h: h }; });
        T.ok('sell gate: refused', res && res.e && !res.h);
        T.ok('sell gate: one wei short', res.e.message.indexOf('0.000000000000000001 more ETH') >= 0);
        T.eq('sell gate: nothing touched', touched, []);
        res = null;
        E.executeOtc({ side: 'BUY', amount: '10', price: '1', peerMinimaPk: '0xP', peerEthAddr: '0xE', peerCommsId: '0xC' }, function (e, h) { res = { e: e, h: h }; });
        T.ok('otc sell gate: refused, nothing touched', res && res.e && touched.length === 0);
        restore();

        // enough → starts as before
        wire(rpc(perGas * 160000n, gp));
        res = null;
        E.startSell(maker, '1.5', 'USDT', '1.485', false, function (e, h) { res = { e: e, h: h }; });
        T.ok('sell gate: exactly enough starts', res && !res.e && res.h === HASH && touched.indexOf('lock') >= 0);
        restore();
        wire(rpc(perGas * 455000n, gp));
        res = null;
        E.startBuy(maker, 'USDT', '5', '4.95', false, function (e, h) { res = { e: e, h: h }; });
        T.ok('buy gate: exactly enough starts', res && !res.e && res.h === HASH && touched.indexOf('newContract') >= 0);
        restore();

        // the base fee raises the price exactly as the broadcast does
        wire(rpc(perGas * 455000n, gp, 100n * GWEI));
        res = null;
        E.startBuy(maker, 'USDT', '5', '4.95', false, function (e, h) { res = { e: e, h: h }; });
        T.ok('buy gate: the base-fee floor counts', res && res.e && res.e.message === E.startGasShortfall(perGas * 455000n, ETX.priced(gp, 100n * GWEI) * 455000n, ADDR));
        restore();

        // unreadable never blocks a start
        var cases = [['balance read failed', rpc(new Error('down'), gp)], ['gas price read failed', rpc(0n, new Error('down'))],
            ['host without getBalance', rpc('throw', gp)], ['quote above the signing ceiling', rpc(0n, ETX.MAX_GAS_PRICE_WEI * 2n)]];
        for (var i = 0; i < cases.length; i++) {
            wire(cases[i][1]);
            res = null;
            E.startBuy(maker, 'USDT', '5', '4.95', false, function (e, h) { res = { e: e, h: h }; });
            T.ok('unreadable never blocks (buy): ' + cases[i][0], res && !res.e && res.h === HASH);
            restore();
            wire(cases[i][1]);
            res = null;
            E.startSell(maker, '1.5', 'USDT', '1.485', false, function (e, h) { res = { e: e, h: h }; });
            T.ok('unreadable never blocks (sell): ' + cases[i][0], res && !res.e && res.h === HASH);
            restore();
        }
    } finally { restore(); }
})();
