/*
 * Browser-UI render smoke (jsdom) — ui.js/app.js use `document`, so they run outside the Rhino sandbox. This
 * renders every tab from a fake live book + swaps and asserts structure (no throw, correct elements/copy). Catches
 * DOM-build regressions the pure-logic harness can't. Run: node test/ui_render.js
 */
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const dom = new JSDOM('<!DOCTYPE html><html data-theme="dark" data-ccy="mxusdt"><body><div id="root"></div></body></html>');
global.window = dom.window;
global.document = dom.window.document;
globalThis.document = dom.window.document;
// entropy for any seal path (not used in render, but ax_sodium.setPRNG must be callable)
const nc = require('crypto');

const FILES = [
    'lib/rhino_shim.js', 'vendor/nacl.js', 'vendor/blake.js', 'vendor/sha256.js', 'vendor/sha512.js', 'vendor/sha3.js', 'vendor/elliptic.js',
    'lib/hex.js', 'lib/flow.js', 'crypto/ax_sodium.js', 'crypto/ax_eth.js', 'lib/decimal.js', 'lib/identity.js', 'lib/trading.js',
    'lib/order.js', 'lib/orderbook.js', 'lib/swapplan.js', 'lib/abi.js', 'lib/ethhtlc.js', 'lib/ethrpc.js', 'lib/ethtx.js', 'lib/ethops.js', 'lib/wallet.js', 'lib/htlc.js', 'lib/mdsw.js', 'lib/swapdb.js', 'lib/inspect.js', 'lib/identitywatch.js', 'vendor/qrcode.js', 'lib/fmt.js', 'lib/ui.js'
];
const vm = require('vm');
for (const f of FILES) { try { vm.runInThisContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), { filename: f }); } catch (e) { console.error('LOAD', f, e); process.exit(1); } }
AX.sodium.setPRNG((x, n) => { const b = nc.randomBytes(n); for (let i = 0; i < n; i++) x[i] = b[i]; });

let pass = 0, fail = 0, fails = [];
const ok = (n, c) => c ? pass++ : (fail++, fails.push(n));

// fake state: two makers at the same best price (deepest first), balances, an in-flight swap
function mk(signer, ts, bid, ask, size, u) { var o = AX.order.make(); o.signerPk = signer; o.ts = ts; o.usdtAvail = u; o.minimaAvail = 500; var p = AX.order.pair(true, ask, bid, 0.01); p.asks.push(AX.order.level(ask, size)); p.bids.push(AX.order.level(bid, size)); o.pairs.USDT = p; return o; }
const me = AX.identity.fromSeed('ui-smoke-seed', 'usdtswap');
AX.ui.state.ctx = { identities: { minima: AX.identity.fromSeed('ui-smoke-seed', 'minimaswap'), mxusdt: me },
    eth: { address: '0x7373cf1ff0677a59e9ec7d327c1de0dd67dd625e', privKey: '0x' + '11'.repeat(32) } };
AX.ui.state.balsMeta = { confirmed: '500.3', unconfirmed: '0', sendable: '493.8', coins: 7, at: Date.now() };
AX.ui.state.book = { '0xAA': mk('0xAA', 200, 0.99, 1.01, 30, 29.7), '0xBB': mk('0xBB', 100, 0.99, 1.01, 5, 4.95) };
AX.ui.state.bals = { minima: '493.8', usdt: '8.44', eth: '0.01' };
AX.ui.state.swaps = [{ hash: '0xh', role: 'INITIATOR', direction: 'MINIMA_TO_ERC20', selltoken: AX.trading.USDT_TOKENID, sellamount: '6.5', buytoken: 'ETH', buyamount: '6.435', status: 'STARTED' }];
AX.ui.setState({ book: AX.ui.state.book });   // recomputes quote

function root() { return document.getElementById('root'); }
['swap', 'wallet', 'activity', 'market', 'otc'].forEach(function (t) {
    AX.ui.state.tab = t;
    try { AX.ui.render(); } catch (e) { fail++; fails.push('render ' + t + ' threw: ' + e); return; }
    ok(t + ': #app built', !!root().querySelector('#app'));
    ok(t + ': brand present', root().textContent.indexOf('AtomiX') > -1);
    ok(t + ': 5 tabs', root().querySelectorAll('#tabbar .tab').length === 5);
    ok(t + ': mainnet chip', root().textContent.indexOf('Mainnet') > -1);
});

// tab-specific structure
AX.ui.state.tab = 'swap'; AX.ui.render();
ok('swap: Review CTA', root().textContent.indexOf('Review swap') > -1);
ok('swap: best price line', root().textContent.indexOf('Best price 0.99') > -1);
ok('swap: YOUR SWAP tracker', root().textContent.indexOf('YOUR SWAP') > -1);
ok('swap: in-flight leg copy', root().textContent.indexOf('Locked your 6.5') > -1);

AX.ui.state.tab = 'market'; AX.ui.render();
ok('market: order book count', root().textContent.indexOf('Order book  ·  2 live') > -1);
ok('market: depth rows rendered', root().querySelectorAll('.depth').length >= 1);
ok('market: best row deepest-first (cap30 before cap5)', root().querySelector('.depth.best').textContent.indexOf('30') > -1);
ok('market: legend', root().textContent.indexOf('SELL MxUSD (bid)') > -1);
// 0.1.76: a book row says how fresh its maker is (blocks since its newest order was mined, ~50 s each)
AX.ui.state.book['0xAA'].age = 8; AX.ui.render();
ok('market: row shows the maker age', root().querySelector('.depth.best').textContent.indexOf('0xAA · last seen ~7 min ago (8 blocks)') > -1);
delete AX.ui.state.book['0xAA'].age; AX.ui.render();
// market history (empty state → chart canvas + no-backfill note)
ok('market: history header', root().textContent.indexOf('MARKET HISTORY') > -1);
ok('market: chart canvas present', !!root().querySelector('canvas'));
ok('market: stats line', root().textContent.indexOf('price only (buy/sell not shown)') > -1);
ok('market: no-backfill note', root().textContent.indexOf('can’t backfill') > -1);
// with data: rows + status pills
AX.ui.state.market = { chart: [{ price: 0.99, createdBlock: 100 }, { price: 1.01, createdBlock: 200 }],
    recent: [{ price: 1.01, sizeMinima: '5', status: 'EXECUTED', observedAt: Date.now() - 60000 },
             { price: 0.98, sizeMinima: '2', status: 'OPEN', observedAt: Date.now() - 5000 },
             { price: 0.97, sizeMinima: '1', status: 'REFUNDED', observedAt: Date.now() - 7200000 }] };
AX.ui.render();
ok('market: last price in stats', root().textContent.indexOf('last 1.01 USDT/MxUSD') > -1);
ok('market: filled/open counts', root().textContent.indexOf('1 filled · 1 open') > -1);
ok('market: filled pill', root().textContent.indexOf('filled') > -1 && root().textContent.indexOf('cancelled') > -1);
ok('market: relative time', root().textContent.indexOf('min. ago') > -1);
AX.ui.state.market = { chart: [], recent: [] };

// welcome dialog (header ? pill)
root().querySelectorAll('.pill').forEach(function (p) { if (p.textContent === '?') p.dispatchEvent(new dom.window.Event('click')); });
AX.ui.render();
ok('welcome: title', root().textContent.indexOf('Welcome to AtomiX') > -1);
ok('welcome: MDS-correct requirement (Write permission, not Minima Core)', root().textContent.indexOf('Write permission') > -1 && root().textContent.indexOf('Minima Core') < 0);
ok('welcome: tab guide', root().textContent.indexOf('OTC (private deals)') > -1);
AX.ui.closeDialog();

// activity: detail hint + the swap-report dialog
AX.ui.state.tab = 'activity'; AX.ui.render();
ok('activity: inspect hint', root().textContent.indexOf('Tap to inspect both legs live') > -1);
AX.ui.swapReportDialog('0xh', ['Sell 6.5 mxUSDT → 6.435 USDT  ·  started', '• Your 6.5 mxUSDT: LOCKED — refundable at block 999', '• Secret: known (you can claim)']);
ok('report: title', root().textContent.indexOf('Swap status') > -1);
ok('report: leg line', root().textContent.indexOf('LOCKED — refundable at block 999') > -1);
ok('report: check again', root().textContent.indexOf('Check again') > -1);
AX.ui.closeDialog();

AX.ui.state.tab = 'wallet'; AX.ui.render();
ok('wallet: minima balance', root().textContent.indexOf('493.8 MxUSD') > -1);
ok('wallet: USDT card', root().textContent.indexOf('8.44 USDT') > -1);
ok('wallet: ETH address sub-line in FULL (RULE 1)', root().textContent.indexOf('0x7373cf1ff0677a59e9ec7d327c1de0dd67dd625e') > -1 && root().textContent.indexOf('…dd625e') < 0);
ok('wallet: Minima breakdown line', root().textContent.indexOf('confirmed 500.3') > -1 && root().textContent.indexOf('7 coins') > -1);
ok('wallet: Send pill present', root().textContent.indexOf('↑  Send') > -1);
ok('wallet: NO stub button behavior text', root().textContent.indexOf('Coming in a later phase') < 0);

// ETH-RPC failure banner (native m:2589). The pin-forever bug: a set-only assignment left this on screen after
// the network recovered, so assert BOTH directions — it shows on failure AND clears on the next good refresh.
AX.ui.state.ethErr = 'eth_getBalance failed on all RPCs: Unable to resolve host "eth.drpc.org"';
AX.ui.render();
ok('wallet: RPC error banner shown', root().textContent.indexOf('⚠ eth_getBalance failed on all RPCs') > -1);
AX.ui.state.ethErr = null;
AX.ui.render();
ok('wallet: RPC error banner CLEARS (never pinned)', root().textContent.indexOf('failed on all RPCs') < 0);

// receive dialog: full address + a real QR <img> + the all-EVM note + Copy
root().querySelectorAll('.pill').forEach(function (p) { if (p.textContent.indexOf('Fund / QR') > -1) p.dispatchEvent(new dom.window.Event('click')); });
AX.ui.render();
ok('receive: title', root().textContent.indexOf('Receive / Fund · Ethereum') > -1);
ok('receive: full address selectable', root().textContent.indexOf('0x7373cf1ff0677a59e9ec7d327c1de0dd67dd625e') > -1);
ok('receive: QR img rendered', !!root().querySelector('.modal-card img'));
ok('receive: all-EVM note', root().textContent.indexOf('Same address on all EVM networks') > -1);
ok('receive: Copy address button', root().textContent.indexOf('Copy address') > -1);
AX.ui.closeDialog();

// export key: warning step → reveal step shows the key
root().querySelectorAll('.pill').forEach(function (p) { if (p.textContent.indexOf('Export key') > -1) p.dispatchEvent(new dom.window.Event('click')); });
AX.ui.render();
ok('export: warning first', root().textContent.indexOf('This key controls your ETH funds') > -1);
ok('export: reveal CTA', root().textContent.indexOf('Reveal key') > -1);
root().querySelectorAll('.cta').forEach(function (b) { if (b.textContent === 'Reveal key') b.dispatchEvent(new dom.window.Event('click')); });
AX.ui.render();
ok('export: key revealed', root().textContent.indexOf('0x' + '11'.repeat(32)) > -1);
ok('export: secret warning', root().textContent.indexOf('Keep this secret') > -1);
AX.ui.closeDialog();

// send dialog: form fields render; typing state survives a re-render (the never-wipe-a-live-form rule)
root().querySelectorAll('.pill').forEach(function (p) { if (p.textContent.indexOf('↑  Send') > -1) p.dispatchEvent(new dom.window.Event('click')); });
AX.ui.render();
ok('send: form title', root().textContent.indexOf('Send from this wallet') > -1);
ok('send: asset pills', root().textContent.indexOf('USDT') > -1 && root().querySelector('.modal-card input') != null);
var sendInput = root().querySelector('.modal-card input');
sendInput.value = '0xabc'; sendInput.dispatchEvent(new dom.window.Event('input'));
AX.ui.render();   // poll-style re-render
ok('send: typed value SURVIVES a re-render', root().querySelector('.modal-card input').value === '0xabc');
ok('send: irreversibility note', root().textContent.indexOf('Sends are irreversible') > -1);
AX.ui.closeDialog();

// coins dialog (breakdown tap target)
AX.ui.coinsDialog([{ amount: '400.3', coinid: '0x' + 'aa'.repeat(32) }, { amount: '93.5', coinid: '0x' + 'bb'.repeat(32) }]);
ok('coins: title', root().textContent.indexOf('Your MxUSD coins') > -1);
ok('coins: rows', root().textContent.indexOf('400.3') > -1 && root().textContent.indexOf('93.5') > -1);
AX.ui.closeDialog();

// custom slippage: form dialog opens from the pill (slippage row renders in BUY mode)
AX.ui.state.tab = 'swap'; AX.ui.state.sell = false; AX.ui.render();
root().querySelectorAll('.pill').forEach(function (p) { if (p.textContent === 'Custom') p.dispatchEvent(new dom.window.Event('click')); });
AX.ui.render();
ok('slippage: custom dialog', root().textContent.indexOf('Custom max slippage') > -1);
AX.ui.closeDialog();

AX.ui.state.tab = 'activity'; AX.ui.render();
ok('activity: swap card', root().textContent.indexOf('6.5') > -1 && root().textContent.indexOf('waiting') > -1);

// swap-status visibility (0.1.39): maker notice, timeout, refund countdown → Refund now, refund tx IN FULL
(function () {
    const now = Math.floor(Date.now() / 1000), sw = AX.ui.state.swaps[0], TX = '0x' + 'ab'.repeat(32);
    let asked = null; AX.ui.onRefundNow = function (h) { asked = h; };
    sw.vis = { blocks: false, respondBy: now - 60, refundAt: now + 3000, steps: ['Locked your 6.5 USDT', 'Maker notified'], timedOut: true,
        notice: { state: 'declined', reason: 'Maker wallet: TOO_MANY_COINS — it consolidates automatically and retries.', at: 1 }, refundSent: '', refunded: false };
    AX.ui.render();
    const txt = () => root().textContent, btn = () => Array.from(root().querySelectorAll('button')).find(b => b.textContent.indexOf('Refund now') === 0);
    ok('vis: steps shown', txt().indexOf('✓ Locked your 6.5 USDT') > -1 && txt().indexOf('Maker notified') > -1);
    ok('vis: maker notice shown', txt().indexOf('Maker declined: Maker wallet: TOO_MANY_COINS') > -1);
    ok('vis: refund-open time shown after the timeout', txt().indexOf('Refund opens') > -1 && txt().indexOf('automatic, app open or not') > -1);
    ok('vis: Refund now disabled with a countdown before refundAt', btn() && btn().disabled && /opens in \d+ min/.test(btn().textContent));
    sw.vis.timedOut = false; sw.vis.respondBy = now + 600; AX.ui.render();
    ok('vis: respond-by shown while waiting', txt().indexOf('Maker must respond by') > -1 && txt().indexOf('Refund opens') < 0);
    sw.vis.refundAt = now - 1; AX.ui.render();
    ok('vis: Refund now enabled after refundAt', btn() && !btn().disabled);
    btn().dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    ok('vis: Refund now calls onRefundNow with the swap hash (and not the inspect dialog)', asked === '0xh' && !AX.ui.state.modal);
    sw.status = 'REFUNDED'; sw.vis.refundSent = TX; sw.vis.refunded = true; AX.ui.render();
    ok('vis: refund tx shown IN FULL + Refunded', txt().indexOf('Refund sent: ' + TX) > -1 && txt().indexOf('Refunded') > -1 && !btn());
    // 0.1.78: a lock that never existed (the node refused it) is closed: plain words, the node's own, no deadline, no refund
    const NOTE = 'the node refused the lock: Insufficient funds.. you only have 95.68826522 require:110.092292';
    sw.status = 'ERROR'; sw.neverLocked = NOTE;
    sw.vis = { blocks: true, respondBy: 10, refundAt: 20, steps: [], timedOut: true, notice: null, refundSent: '', refunded: false };
    AX.ui.render();
    ok('never locked: the card says nothing was locked, and why, in the node\'s words',
        txt().indexOf('Never locked — nothing was locked, so there is nothing to refund. Why: ' + NOTE + '.') > -1);
    ok('never locked: shown as "never locked", not waiting', txt().indexOf('never locked') > -1 && txt().indexOf('waiting') < 0 && txt().indexOf('Maker must respond by') < 0);
    ok('never locked: no refund line and no Refund now button', txt().indexOf('Refund opens') < 0 && !btn());
    sw.status = 'STARTED'; delete sw.vis; delete sw.neverLocked; AX.ui.render();
})();

// currency re-theme flips data-ccy → accent
AX.trading.setActive(AX.trading.MINIMA); AX.ui.render();
ok('minima re-theme sets data-ccy', document.documentElement.getAttribute('data-ccy') === 'minima');
ok('minima label in header', root().textContent.indexOf('MINIMA') > -1);
AX.trading.setActive(AX.trading.MXUSDT);

// boot-failure states (the Classic first-run): permission card with the exact grant command, no native-isms
AX.ui.state.paired = false; AX.ui.state.bootError = { permission: true }; AX.ui.render();
ok('boot: permission card title', root().textContent.indexOf('needs Write permission') > -1);
ok('boot: exact grant command shown', root().textContent.indexOf('mds action:permission uid:') > -1);
ok('boot: retry button', root().textContent.indexOf('Retry now') > -1);
ok('boot: NO minimaCore native-ism anywhere', root().textContent.indexOf('Minima Core') < 0);
AX.ui.state.bootError = { locked: true }; AX.ui.render();
ok('boot: locked card', root().textContent.indexOf('password-locked') > -1);
AX.ui.state.bootError = null; AX.ui.render();
ok('boot: no error → starting banner copy', root().textContent.indexOf('Starting AtomiX') > -1);
AX.ui.state.paired = true; AX.ui.state.bootError = null; AX.ui.render();
ok('boot: paired → no overlay', root().textContent.indexOf('needs Write permission') < 0);

// 0.1.81: the identity halt is a banner at the top of every tab that covers nothing. It was a full-screen overlay with no
// way past it — over the Wallet tab (Export key / Send) its own text says to open, and over Refund now / Check.
(function () {
    const IW = AX.identitywatch, KEY = '0x' + 'AB'.repeat(32), txt = () => root().textContent;
    const now = Math.floor(Date.now() / 1000), sw = AX.ui.state.swaps[0];
    let refunded = null, checked = null;
    AX.ui.onRefundNow = function (h) { refunded = h; }; AX.ui.onSwapDetail = function (h) { checked = h; };
    IW._reset(); IW._setMismatch(true, false); IW.verdict().orphanedPk = KEY;
    AX.ui.state.tab = 'swap'; AX.ui.state.modal = null; AX.ui.render();
    const bar = root().querySelector('#scroll .haltbar');
    ok('halt: a banner inside the page flow, no overlay anywhere', !!bar && !root().querySelector('.modal-ov'));
    ok('halt: the banner keeps its text — title, what stops, the key IN FULL, rescue first',
        bar && bar.textContent.indexOf('⛔ Wallet mismatch — AtomiX halted') === 0 && bar.textContent.indexOf('Trading, publishing and new swaps are stopped. Swaps already in flight keep settling.') > 0
        && bar.textContent.indexOf(KEY) > 0 && bar.textContent.indexOf('Rescue first: open Wallet → Export key / Send') > 0);
    ok('halt: the tab bar is still there under it', root().querySelectorAll('#tabbar .tab').length === 5);
    AX.ui.state.tab = 'wallet'; AX.ui.render();
    ok('halt: Wallet tab renders with the banner above it', !!root().querySelector('#scroll .haltbar') && txt().indexOf('Export key') > -1 && txt().indexOf('↑  Send') > -1);
    root().querySelectorAll('.pill').forEach(function (p) { if (p.textContent.indexOf('Export key') > -1) p.dispatchEvent(new dom.window.Event('click')); });
    AX.ui.render();   // a poll re-render must keep the dialog while halted
    ok('halt: Export key opens its dialog and it survives a re-render', txt().indexOf('This key controls your ETH funds') > -1 && !!root().querySelector('.modal-ov .modal-card'));
    AX.ui.closeDialog();
    root().querySelectorAll('.pill').forEach(function (p) { if (p.textContent.indexOf('↑  Send') > -1) p.dispatchEvent(new dom.window.Event('click')); });
    AX.ui.render();
    ok('halt: Send opens its form', txt().indexOf('Send from this wallet') > -1);
    AX.ui.closeDialog();
    sw.vis = { blocks: false, respondBy: now - 600, refundAt: now - 1, steps: [], timedOut: true, notice: null, refundSent: '', refunded: false };
    AX.ui.state.tab = 'activity'; AX.ui.render();
    const rbtn = Array.from(root().querySelectorAll('button')).find(b => b.textContent === 'Refund now');
    ok('halt: Activity shows the swap and an enabled Refund now', !!root().querySelector('#scroll .haltbar') && rbtn && !rbtn.disabled);
    rbtn.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    ok('halt: Refund now reaches onRefundNow', refunded === '0xh');
    Array.from(root().querySelectorAll('.card')).find(c => c.textContent.indexOf('Tap to inspect') > -1).dispatchEvent(new dom.window.Event('click'));
    AX.ui.swapReportDialog('0xh', ['• Your 6.5 MxUSD: locked']);
    ok('halt: tapping the swap asks for its report, and the report (Check again) shows', checked === '0xh' && txt().indexOf('Swap status') > -1 && txt().indexOf('Check again') > -1);
    AX.ui.closeDialog(); delete sw.vis;
    IW._reset(); AX.ui.render();
    ok('no halt: no banner', !root().querySelector('.haltbar'));
    AX.ui.state.tab = 'swap';
})();

// 0.1.88 (fourth review of 0.1.86): the Wallet's Send (app.js doSend, page only). A retry of the SAME transfer after an
// unknown outcome, at ANY age, needs two presses; a different amount / recipient / asset is unaffected; a confirmed success
// clears it. AX.wallet's senders are stubbed: what matters is whether the page called them.
vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'lib/app.js'), 'utf8'), { filename: 'lib/app.js' });
(function () {
    const W = AX.wallet, real = { eth: W.sendEth, usdt: W.sendUsdt, setTimeout: global.setTimeout, now: Date.now };
    const TO = '0x' + 'bb'.repeat(20), OTHER = '0x' + 'cc'.repeat(20), h = c => '0x' + c.repeat(32);
    const calls = [], next = [];
    W.sendUsdt = function (rpc, pk, from, to, amt, cb) { calls.push('usdt ' + to + ' ' + amt); cb.apply(null, next.shift()); };
    W.sendEth = function (rpc, pk, from, to, amt, cb) { calls.push('eth ' + to + ' ' + amt); cb.apply(null, next.shift()); };
    global.setTimeout = function () { return 0; };   // doSend's 15 s balance refresh
    const unknown = hash => { const e = new Error('no clear answer: null'); e.txHash = hash; e.nonce = 7; return [e]; };
    const gap = hash => { const e = new Error('ETH_GAP: an earlier attempt of this same transaction (tx ' + hash + ') got no clear answer'); e.notSent = true; e.gap = true; return [e]; };
    const sent = hash => [null, hash];
    const send = (a, to, amt) => AX.app._doSend(a, to, amt), status = () => AX.ui.state.status;
    const warning = hash => 'An earlier attempt of this exact transfer (tx ' + hash + ') may have gone out. Check it on a block explorer. Press Send again to send it anyway.';

    next.push(unknown(h('a1'))); send('usdt', TO, '500');
    ok('send: an unknown outcome says MAY have gone out, with the full hash', calls.length === 1 && status().indexOf('The transfer MAY have gone out') === 0 && status().indexOf(h('a1')) > 0);
    Date.now = () => real.now() + 86400000;          // a day later: the engine's 120 s window is long gone
    send('usdt', TO, '500');
    ok('send: the same transfer a day later does NOT go out on one press; the full earlier hash is shown', calls.length === 1 && status() === warning(h('a1')));
    next.push(sent(h('b2'))); send('usdt', '0x' + 'BB'.repeat(20), '500.000');   // the same transfer, spelled differently
    ok('send: the second press sends it (mixed-case address, 500.000 = 500)', calls.length === 2 && status().indexOf('✓ Sent — tx ' + h('b2')) === 0);
    next.push(sent(h('c3'))); send('usdt', TO, '500');
    ok('send: a confirmed success cleared it: the next identical transfer goes out on one press', calls.length === 3);

    next.push(unknown(h('d4'))); send('usdt', TO, '7');
    next.push(sent(h('e5'))); send('usdt', TO, '8');
    next.push(sent(h('f6'))); send('usdt', OTHER, '7');
    next.push(sent(h('a7'))); send('eth', TO, '7');
    ok('send: a different amount, recipient or asset is unaffected (one press each)', calls.length === 7 && status().indexOf('✓ Sent — tx ' + h('a7')) === 0);
    send('usdt', TO, '7');
    ok('send: the unknown 7 USDT asks first', calls.length === 7 && status() === warning(h('d4')));
    next.push(gap(h('d4'))); send('usdt', TO, '7');
    ok('send: the second press went to the engine, which answered ETH_GAP (nothing new signed)', calls.length === 8 && status().indexOf('Nothing new was sent, but an earlier attempt') === 0);
    send('usdt', TO, '7');
    ok('send: after that gap the next press asks again (same earlier hash)', calls.length === 8 && status() === warning(h('d4')));
    next.push(unknown(h('b8'))); send('usdt', TO, '7');
    send('usdt', TO, '7');
    ok('send: a second unknown outcome replaces the hash shown', calls.length === 9 && status() === warning(h('b8')));
    next.push(sent(h('b8'))); send('usdt', TO, '7');
    next.push(sent(h('c9'))); send('usdt', TO, '7');
    ok('send: the engine found the earlier tx (success): cleared, the next one is one press', calls.length === 11);
    const busy = new Error('ETH_BUSY: another instance is broadcasting'); busy.notSent = true; busy.busy = true;
    next.push([busy]); send('eth', TO, '1');
    next.push(sent(h('d0'))); send('eth', TO, '1');
    ok('send: a provable non-send with no earlier unknown leaves nothing to confirm (one press)', calls.length === 13 && status().indexOf('✓ Sent — tx ' + h('d0')) === 0);
    W.sendEth = real.eth; W.sendUsdt = real.usdt; global.setTimeout = real.setTimeout; Date.now = real.now;
})();
// 0.1.88: the Withdraw status only claims "stays off" when the user-off key was recorded
(function () {
    const realMaker = AX.maker, realScan = AX.book.scan, flags = [];
    let res = null;
    AX.maker = { validAvail: () => true, tombstone: function (avail, cb, why, user) { flags.push(user); cb(res); } };
    AX.book.scan = function () {};
    const status = () => AX.ui.state.status;
    res = null; AX.app._onWithdraw();
    ok('withdraw: success', status() === 'Market withdrawn.');
    res = Object.assign(new Error('could not record the withdraw; the market may come back: try again'), { offNotRecorded: true }); AX.app._onWithdraw();
    ok('withdraw: an unrecorded key says so and does NOT claim the market stays off', status() === 'Withdraw failed: could not record the withdraw; the market may come back: try again');
    res = new Error('node busy'); AX.app._onWithdraw();
    ok('withdraw: a failed send with the key recorded: stays off, and the background engine sends it again', status().indexOf('Withdraw failed: node busy Your market stays off') === 0 && status().indexOf('sends the withdraw again') > 0);
    ok('withdraw: always the user\'s own (user = true)', flags.length === 3 && flags.every(f => f === true));
    AX.maker = realMaker; AX.book.scan = realScan;
})();

console.log('\n' + (fail === 0 ? '✅ UI RENDER PASS' : '❌ UI RENDER FAIL') + ` — ${pass} passed, ${fail} failed`);
if (fail) { console.log(fails.join('\n')); process.exit(1); }
