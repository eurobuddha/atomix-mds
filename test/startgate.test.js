/* startgate — a swap is not started when it could only stall (mirror of native GasPromptTest):
 * 0.1.72 (native 0.2.46) the Ethereum wallet must cover the taker's gas BEFORE anything is recorded or locked;
 * 0.1.73 (native 0.2.47) a buyer's wallet must hold a speck of MINIMA for the take notice, else the faucet is asked.
 * Unreadable never blocks. */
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
    var touched, cmds, gets;
    var MX = 'MxG0865V9S2UC51ANNP3RDWZ7B25P6R0A1WAKUD793F4FUFZ9ZWAQ0FPBZFVE4K';
    function bal(sendable, confirmed, unconfirmed) {
        return [{ token: 'Minima', tokenid: '0x00', confirmed: confirmed, unconfirmed: unconfirmed, sendable: sendable, coins: '1' }];
    }
    // node: { balance: response|Error|'throw', getaddress: response|Error }, faucet: the MDS.net reply object
    function wire(r, node, faucet) {
        touched = []; cmds = []; gets = [];
        node = node || { balance: bal('1', '1', '0') };
        stub(AX.mds, 'cmdR', function (c, cb) {
            cmds.push(c);
            var v = c === 'balance tokenid:0x00' ? node.balance : c === 'getaddress' ? node.getaddress : new Error('unexpected ' + c);
            if (v === 'throw') throw new Error('no MDS');
            if (v instanceof Error) return cb(v, null, { status: false });
            cb(null, v, { status: true, response: v });
        });
        stub(AX.mds, 'netGet', function (url, cb) { gets.push(url); cb(faucet === undefined ? {} : faucet); });
        E.configure({ rpc: r, ethPriv: '0x' + '11'.repeat(32), ethAddr: ADDR, myMinimaPk: '0x0B0B' });
        E._resetApprovals();
        stub(DB, 'insertSecret', function (h, s, cb) { touched.push('secret'); cb(null, true); });
        stub(DB, 'insertMyHtlc', function (h, a, t, cb) { touched.push('myhtlc'); cb(null); });
        stub(DB, 'upsertSwap', function (sw, cb) { touched.push('upsert'); cb(null); });
        stub(DB, 'allSwaps', function (cb) { cb(null, []); });
        stub(DB, 'logEvent', function (h, e, t, a, x, cb) { touched.push('event'); cb(null); });
        stub(H, 'generateSecret', function (cb) { touched.push('secretgen'); cb(null, { secret: '0xSEC', hash: HASH }); });
        stub(H, 'currentBlock', function (cb) { cb(null, 1000); });
        stub(H, 'lock', function (p, cb) { touched.push('lock'); cb(null, '0xTXPOW'); });
        stub(AX.take, 'send', function (me, cid, pub, h, cb) { touched.push('takesend'); cb(null); });
        stub(EO, 'make', function () {
            return {
                blockNumber: function (cb) { cb(null, 100n); }, balanceOfAt: function (t, b, cb) { cb(null, 10n ** 30n); }, getContractAt: function (c, b, cb) { cb(null, null); }, 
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

        // ======== 0.1.73: a buyer needs a speck of MINIMA for the take notice ========
        T.eq('notice: one spendable nano is enough', E.noticeFunds('0.000000001', '0.000000001', '0'), 'ok');
        T.eq('notice: plenty is enough', E.noticeFunds('12.5', '12.5', '0'), 'ok');
        T.eq('notice: an empty wallet is none', E.noticeFunds('0', '0', '0'), 'none');
        T.eq('notice: under one nano spendable, nothing coming, is none', E.noticeFunds('0.0000000009', '0', '0'), 'none');
        T.eq('notice: the faucet coin unconfirmed is wait', E.noticeFunds('0', '0', '0.0001'), 'wait');
        T.eq('notice: confirmed but not spendable is wait', E.noticeFunds('0', '0.0001', '0'), 'wait');
        T.eq('notice: an unreadable balance never blocks (null)', E.noticeFunds(null, '0', '0'), 'ok');
        T.eq('notice: an unreadable balance never blocks (garbage)', E.noticeFunds('?', '0', '0'), 'ok');

        [null, 'Faucet is recharging. Try again in 120 seconds.', 'no answer'].forEach(function (err) {
            var fm = E.noticeFaucetMessage(MX, err);
            T.ok('notice: faucet message says nothing was locked (' + err + ')', fm.indexOf('Not started, nothing was locked. ') === 0);
            T.ok('notice: faucet message names the FULL address (' + err + ')', fm.indexOf(MX) >= 0);
            T.ok('notice: faucet message has no ellipsis (' + err + ')', fm.indexOf('…') < 0 && fm.indexOf('...') < 0);
            T.ok('notice: faucet message names the trading wallet (' + err + ')', fm.indexOf('MINIMA in the wallet this app trades from to tell the maker about it, and it has none.') >= 0);
        });
        T.eq('notice: faucet asked, exact text', E.noticeFaucetMessage(MX, null),
            'Not started, nothing was locked. A swap needs a speck of MINIMA in the wallet this app trades from to tell the maker about it, and it has none. A little was requested for you from the Minima faucet, to ' + MX + '. It arrives in a few minutes: then start the swap again.');
        T.eq('notice: faucet failed, exact text', E.noticeFaucetMessage(MX, 'no answer'),
            'Not started, nothing was locked. A swap needs a speck of MINIMA in the wallet this app trades from to tell the maker about it, and it has none. The Minima faucet could not help (no answer). Send any small amount of MINIMA to ' + MX + ' and start the swap again.');
        T.eq('notice: wait, exact text', E.noticeWaitMessage(),
            'Not started, nothing was locked. The MINIMA in the wallet this app trades from is still confirming, and a speck of it is needed to tell the maker about your swap. Start the swap again in a few minutes.');

        T.eq('faucet: sent is no error', E.faucetError({ status: true, message: 'Sent 0.0001 Minima to your address' }), null);
        T.eq('faucet: its cooldown is not a failure', E.faucetError({ status: false, message: 'Faucet is recharging. Try again in 412 seconds.' }), null);
        T.eq('faucet: a refusal is its own words', E.faucetError({ status: false, message: 'Node communication failed. Try again later.' }), 'Node communication failed. Try again later.');
        T.eq('faucet: no reply', E.faucetError(null), 'no answer');
        T.eq('faucet: a refusal without words', E.faucetError({ status: false }), 'it refused');
        T.eq('faucet: control characters are cleaned', E.faucetError({ status: false, message: 'bad\nthing' }), 'bad thing');

        var rich = rpc(10n ** 18n, gp);   // gas is never the issue below
        function buy() { var out = null; E.startBuy(maker, 'USDT', '5', '4.95', false, function (e, h) { out = { e: e, h: h }; }); return out; }
        var SENT = { status: true, response: '{"status":true,"message":"Sent 0.0001 Minima to your address"}' };
        var t0 = 1800000000000;
        E._setNow(function () { return t0; });
        E._resetFaucet();

        // enough MINIMA → starts; the faucet is not asked; the read went through the take channel's own cmdR
        wire(rich, { balance: bal('1', '1', '0') }, SENT);
        res = buy();
        T.ok('notice: spendable MINIMA starts', res && !res.e && res.h === HASH && touched.indexOf('newContract') >= 0);
        T.eq('notice: read through AX.mds.cmdR, the take channel', cmds, ['balance tokenid:0x00']);
        T.eq('notice: faucet not asked', gets, []);
        restore();

        // still confirming → wait; nothing touched; no faucet
        wire(rich, { balance: bal('0', '0', '0.0001') }, SENT);
        res = buy();
        T.eq('notice: confirming → wait message', res && res.e && res.e.message, E.noticeWaitMessage());
        T.eq('notice: confirming → nothing touched', touched, []);
        T.eq('notice: confirming → faucet not asked', gets, []);
        restore();

        // none → the faucet is asked for the wallet's own address; nothing locked or recorded
        wire(rich, { balance: bal('0', '0', '0'), getaddress: { address: '0xABC', miniaddress: MX } }, SENT);
        res = buy();
        T.eq('notice: none → faucet asked message', res && res.e && res.e.message, E.noticeFaucetMessage(MX, null));
        T.eq('notice: none → the faucet URL carries the full address', gets, ['https://eurobuddha.com/faucet/api/request?address=' + MX]);
        T.eq('notice: none → balance then getaddress, both on cmdR', cmds, ['balance tokenid:0x00', 'getaddress']);
        T.eq('notice: none → nothing touched', touched, []);
        restore();

        // asked within ten minutes → not asked again, same message
        wire(rich, { balance: bal('0', '0', '0'), getaddress: { miniaddress: MX } }, SENT);
        res = buy();
        T.eq('notice: within 10 min → same message', res && res.e && res.e.message, E.noticeFaucetMessage(MX, null));
        T.eq('notice: within 10 min → faucet not asked again', gets, []);
        restore();

        // after ten minutes → asked again; a cooldown reply counts as asked
        t0 += E.FAUCET_AGAIN_MS;
        wire(rich, { balance: bal('0', '0', '0'), getaddress: { miniaddress: MX } }, { status: true, response: '{"status":false,"message":"Faucet is recharging. Try again in 412 seconds."}' });
        res = buy();
        T.eq('notice: after 10 min → asked again', gets.length, 1);
        T.eq('notice: cooldown → told it was requested', res && res.e && res.e.message, E.noticeFaucetMessage(MX, null));
        restore();

        // faucet failures: told to fund by hand, not remembered (the next start asks again)
        t0 += E.FAUCET_AGAIN_MS;
        wire(rich, { balance: bal('0', '0', '0'), getaddress: { miniaddress: MX } }, { status: true, response: '{"status":false,"message":"Node communication failed. Try again later."}' });
        res = buy();
        T.eq('notice: faucet refusal → fund by hand', res && res.e && res.e.message, E.noticeFaucetMessage(MX, 'Node communication failed. Try again later.'));
        T.eq('notice: faucet refusal → nothing touched', touched, []);
        restore();
        wire(rich, { balance: bal('0', '0', '0'), getaddress: { miniaddress: MX } }, {});
        res = buy();
        T.eq('notice: a refusal is not remembered (asked again)', gets.length, 1);
        T.eq('notice: host refused the URL / no body → no answer', res && res.e && res.e.message, E.noticeFaucetMessage(MX, 'no answer'));
        restore();

        // a desktop host hands the body over already parsed
        wire(rich, { balance: bal('0', '0', '0'), getaddress: { miniaddress: MX } }, { response: { status: true, message: 'Sent 0.0001 Minima to your address' } });
        res = buy();
        T.eq('notice: parsed body (desktop shape) works', res && res.e && res.e.message, E.noticeFaucetMessage(MX, null));
        restore();
        E._resetFaucet();

        // unreadable never blocks a start
        [['balance read failed', { balance: new Error('down') }],
         ['no MDS at all', { balance: 'throw' }],
         ['balance with no rows', { balance: [] }],
         ['address read failed', { balance: bal('0', '0', '0'), getaddress: new Error('down') }],
         ['address malformed', { balance: bal('0', '0', '0'), getaddress: { miniaddress: 'Mx..' } }]
        ].forEach(function (c) {
            wire(rich, c[1], SENT);
            res = buy();
            T.ok('notice: unreadable never blocks: ' + c[0], res && !res.e && res.h === HASH);
            T.eq('notice: unreadable never asks the faucet: ' + c[0], gets, []);
            restore();
        });

        // a sell never needs it; the gas refusal comes first on a buy
        wire(rich, { balance: bal('0', '0', '0'), getaddress: { miniaddress: MX } }, SENT);
        res = null;
        E.startSell(maker, '1.5', 'USDT', '1.485', false, function (e, h) { res = { e: e, h: h }; });
        // (0.1.78: the only command a sell sends first is the sendable read of the token it sells — never the MINIMA notice reads)
        T.ok('notice: a sell is not gated on it', res && !res.e && res.h === HASH && gets.length === 0
            && JSON.stringify(cmds) === JSON.stringify(['balance tokenid:' + AX.trading.active().tokenId]));
        restore();
        wire(rpc(0n, gp), { balance: bal('0', '0', '0'), getaddress: { miniaddress: MX } }, SENT);
        res = buy();
        T.ok('notice: the gas refusal comes first', res && res.e && res.e.message.indexOf('more ETH for gas') >= 0 && cmds.length === 0 && gets.length === 0);
        restore();

        // a host that answers a read twice cannot start the swap twice
        var twice = rpc(10n ** 18n, gp);
        twice.getBalance = function (a, cb) { cb(null, 10n ** 18n); cb(null, 10n ** 18n); };
        wire(twice, { balance: bal('1', '1', '0') }, SENT);
        var starts = 0;
        E.startBuy(maker, 'USDT', '5', '4.95', false, function (e) { if (!e) starts++; });
        T.eq('a double answer starts once', [starts, touched.filter(function (x) { return x === 'newContract'; }).length], [1, 1]);
        restore();

        // through startLeg: refused before the lock, so no take notice is ever sent
        wire(rich, { balance: bal('0', '0', '0'), getaddress: { miniaddress: MX } }, SENT);
        res = null;
        E.startLeg(maker, 'USDT', false, '4.95', '5', { me: { publicId: function () { return 'ME'; } } }, function (e, h) { res = { e: e, h: h }; });
        T.ok('notice: startLeg buy refused, no lock, no take send', res && res.e && touched.length === 0);
        restore();
        E._resetFaucet();

        // 0.1.74 (review): a blank balance field is unreadable, not zero: it never asks the faucet nor blocks a start
        T.eq('notice: blank fields are unreadable', [E.noticeFunds('', '', ''), E.noticeFunds('0', ' ', '0')], ['ok', 'ok']);
        // 0.1.74 (review): the ten-minute memo is per ADDRESS: a different wallet is asked for itself, and named itself
        var MX2 = MX.substring(0, MX.length - 2) + (MX.slice(-2) === 'ZZ' ? 'YY' : 'ZZ');
        wire(rich, { balance: bal('0', '0', '0'), getaddress: { miniaddress: MX } }, SENT);
        buy(); var askedA = gets.length; restore();
        wire(rich, { balance: bal('0', '0', '0'), getaddress: { miniaddress: MX2 } }, SENT);
        res = buy();
        T.ok('faucet memo: another address is asked for itself and named itself',
            askedA === 1 && gets.length === 1 && gets[0].indexOf(encodeURIComponent(MX2)) >= 0 && res && res.e && res.e.message.indexOf(MX2) >= 0 && res.e.message.indexOf(MX + '.') < 0);
        restore();
        E._resetFaucet();
    } finally { restore(); E._setNow(function () { return Date.now(); }); E._resetFaucet(); }
})();
