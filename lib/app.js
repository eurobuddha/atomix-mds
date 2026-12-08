/**
 * app — the browser controller. Boots identity, configures the taker engine (ETH RPC + wallet + swap identity),
 * wires the UI's read-refresh handlers to the live node (order book, balances, activity), drives the poll cadence,
 * and drives the TAKER path: review (single or best-price-first sweep) → lock, with the maker-live chokepoint and
 * the buy handshake. Settlement (claims/refunds) runs ONLY in service.js. Requires the AX.* stack + AX.ui.
 * Attaches to AX.app.
 */
(function (g) {
    'use strict';
    var AX = g.AX = g.AX || {};
    var M = AX.mds, TR = AX.trading, B = AX.book, UI = AX.ui, F = AX.flow,
        EO = AX.ethops, EN = AX.engine, SP = AX.swapplan, DEC = AX.dec, FMT = AX.fmt;
    var EPS = 1e-9;
    var BOOT_RETRY_MS = 15000;   // self-heal: re-check after the user grants WRITE trust / unlocks the vault
    var rpc = null, booting = false, bootTimer = null;

    function start() {
        UI.onRetryBoot = attemptBoot;
        attemptBoot();
    }

    /** Run the boot sequence; on failure show the SPECIFIC instruction card (permission / locked / other) and
     *  keep retrying — so granting WRITE trust in the hub brings the app up without a reload. Re-entry guarded. */
    function attemptBoot() {
        if (booting || UI.state.paired) return;
        booting = true;
        clearTimeout(bootTimer);
        AX.boot.init(function (err, ctx) {
            booting = false;
            if (err) {
                UI.state.paired = false;
                UI.state.bootError = { permission: !!err.permission, locked: !!err.locked, message: err.message };
                UI.render();
                bootTimer = setTimeout(attemptBoot, BOOT_RETRY_MS);
                return;
            }
            UI.state.bootError = null;
            AX.ethtx.useReserve('dexicon-on-this-node', AX.boot.dexiconShare);   // 0.1.98: Dexicon on this node shares the ETH key
            onBooted(ctx);
        });
    }

    function onBooted(ctx) {
            UI.state.ctx = ctx; UI.state.paired = true;
            // configure the taker engine: ETH RPC + wallet key + my swap identity key. No change address: a sweep reads a
            // fresh one from the node (0.1.80), never the persisted identity.
            rpc = new AX.ethrpc.Rpc(EO.NET.rpcs[0]);
            EN.configure({ rpc: rpc, ethPriv: ctx.eth.privKey, ethAddr: ctx.eth.address,
                myMinimaPk: ctx.htlc.publickey, onSwapsChanged: refreshSwaps });
            UI.onRefreshBook = refreshBook;
            UI.onEnterBookTab = function () { refreshBook(); refreshMarketHistory(); };
            UI.onRefreshBal = function () { toast('Refreshing balances…'); refreshBalances(); refreshEthBalances(); };   // native parity: both sides
            UI.onCopy = copyText; UI.onCoinDump = onCoinDump; UI.onSendMax = onSendMax; UI.onSendReview = onSendReview;
            UI.onSwapDetail = onSwapDetail;
            UI.onRefundNow = onRefundNow;
            UI.onExportCsv = onExportCsv;
            UI.onThemeSaved = function (dark) { M.kvSet('theme', dark ? 'dark' : 'light'); };
            UI.onSwitchCurrency = switchCurrency;
            UI.onReview = onReview;
            UI.onTake = onTake;
            UI.onPublish = onPublish;
            UI.onSaveOrder = onSaveOrder;
            UI.onWithdraw = onWithdraw;
            UI.toast = toast;
            // maker controller (browser side): the UI publishes on user action; the service keeps it alive.
            // OTC negotiation (browser): the UI drives PROPOSE/COUNTER/ACCEPT + executes leg 1 on the instigator side.
            // configureMakerOtc RE-RUNS on a currency switch — these contexts CAPTURE the active identity, and a
            // stale capture publishes/signs the new currency's book as the OLD currency (0.1.2-regression class).
            configureMakerOtc(ctx);
            AX.maker.loadConfig(function () { var st = AX.maker._state(); UI.state.makerCfg = st.cfg; UI.state.makerManual = st.manual; });
            UI.onOtcGoLive = onOtcGoLive; UI.onOtcWithdraw = onOtcWithdraw; UI.onOtcPropose = onOtcPropose;
            UI.onOtcAccept = onOtcAccept; UI.onOtcCounter = onOtcCounter; UI.onOtcReject = onOtcReject;
            AX.otc.initDb(function () { refreshOtc(); });
            M.kvGet('theme', 'dark', function (t) {
                UI.dark = (t !== 'light');
                document.documentElement.setAttribute('data-theme', UI.dark ? 'dark' : 'light');
                UI.render();
                refreshBlock(); refreshBalances(); refreshEthBalances(); refreshBook(); refreshSwaps(); checkIdentity();
                UI.onEnterOtc = refreshOtc;
                setInterval(function () {
                    refreshBlock(); refreshBalances(); refreshEthBalances(); checkIdentity();
                    if (UI.state.tab === 'swap' || UI.state.tab === 'market') refreshBook();
                    if (UI.state.tab === 'market') refreshMarketHistory();
                    refreshSwaps();
                    if (UI.state.tab === 'otc') refreshOtc();
                }, 90000);
                // first-run welcome (native showWelcome — once, then via the header ? pill)
                M.kvGet('seen_welcome', '', function (v) {
                    if (!v) { UI.welcomeDialog(); M.kvSet('seen_welcome', '1', function () { }); }
                });
            });
    }

    /** 0.1.80: the page runs the same identity check service.js runs on its poll (throttled to 5 min inside, a halt
     *  only on two COMPLETE key reads), so the wallet-mismatch overlay (ui.js) can appear here at all: every new swap
     *  is started from this page, and before this the page never asked. 0.1.81: quiet — only service.js notifies. */
    function checkIdentity() {
        var was = AX.identitywatch.halted();
        AX.identitywatch.check(UI.state.ctx, function () { if (AX.identitywatch.halted() !== was) UI.render(); }, true);
    }

    /** (Re)wire the identity-capturing contexts for the ACTIVE currency — at boot and after every switch. */
    function configureMakerOtc(ctx) {
        AX.maker.configure({ identity: AX.boot.activeIdentity(ctx), myMinimaPk: ctx.htlc.publickey, ethAddr: ctx.eth.address,
            notify: function (t, b) { toast(t + ' — ' + b); }, onOrder: function () { } });
        AX.otc.configure({ identity: AX.boot.activeIdentity(ctx), myMinimaPk: ctx.htlc.publickey, ethAddr: ctx.eth.address,
            notify: function (t, b) { toast(t + ' — ' + b); }, onDealsChanged: refreshDeals,
            onExecute: function (deal, cb) { AX.engine.executeOtc(deal, cb); }, onIncomingHash: function () { } });
    }

    function myId() { return UI.state.ctx ? AX.boot.activeIdentity(UI.state.ctx).publicId() : null; }
    function ccy() { return TR.active().coinLabel; }
    function buySlippage() { return (AX.ui.slip || 0) / 100; }

    // ---------- reads ----------
    function refreshBlock() { M.cmdR('block', function (err, r) { if (!err && r) { UI.block = r.block || r; UI.render(); } }); }
    function refreshBook() { if (UI.state.ctx) B.scan(function (err, book) { if (!err) { UI.state.book = book; UI.setState({ book: book }); } }); }
    /** Arm a one-shot balance pulse (native firePendingPulses) when a displayed value actually changed. */
    function armPulse(key, oldVal, newVal) {
        if (oldVal !== '0' && oldVal !== newVal) { UI.state.pulse = UI.state.pulse || {}; UI.state.pulse[key] = true; }
    }
    function refreshBalances() {
        M.cmdR('balance tokenid:' + TR.active().tokenId, function (err, r) {
            UI.state.balsRead = UI.state.balsRead || {};
            UI.state.balsRead.minima = !err && Array.isArray(r);
            UI.state.balsRaw.minimaSendable = !err && Array.isArray(r) ? (r.length ? String(r[0].sendable) : '0') : null;
            if (!err && Array.isArray(r) && !r.length) UI.state.bals.minima = '0';   // no coins of it: a real zero
            if (!err && r && r[0]) {
                armPulse('minima', UI.state.bals.minima, trim6(r[0].sendable));
                UI.state.bals.minima = trim6(r[0].sendable);
                // Minima card breakdown (native minimaBreakdown parity): keep the full balance shape + a stamp.
                UI.state.balsMeta = { confirmed: r[0].confirmed, unconfirmed: r[0].unconfirmed,
                    sendable: r[0].sendable, coins: r[0].coins, at: Date.now() };
            }
            UI.render();
        });
    }
    /** ETH + USDT balances via the ETH RPC (read-only): getBalance(18dp) + ERC20 balanceOf(6dp). RAW values are
     *  kept too — send validation must never trust the rounded display strings. */
    function refreshEthBalances() {
        if (!UI.state.ctx || !rpc) return;
        var addr = UI.state.ctx.eth.address;
        // Native fetchEthBalances (m:732) parity: an all-RPC failure shows '—' AND surfaces the reason, and the
        // NEXT good read clears it. ethErr is assigned unconditionally — set-only would pin the banner until
        // reload after one transient RPC/DNS blip (the native 0.1.12 bug fixed in 0.1.13).
        rpc.getBalance(addr, function (e, wei) {
            UI.state.ethErr = e ? (e.message || String(e)) : null;
            if (e) { UI.state.bals.eth = '—'; UI.render(); return; }
            UI.state.balsRaw.ethWei = wei.toString(); armPulse('eth', UI.state.bals.eth, trim6(DEC.formatUnits(wei, 18))); UI.state.bals.eth = trim6(DEC.formatUnits(wei, 18)); UI.render();
        });
        // Per-token failure is reported in the token's own card ('—'), never in the ETH banner — native m:750.
        EO.make(rpc, UI.state.ctx.eth.privKey, addr).balanceOf(EO.NET.usdt, function (e, raw) {
            UI.state.balsRead = UI.state.balsRead || {};
            UI.state.balsRead.usdt = !e;
            if (e) { UI.state.bals.usdt = '—'; UI.render(); return; }
            UI.state.balsRaw.usdtRaw = raw.toString(); armPulse('usdt', UI.state.bals.usdt, DEC.formatUnits(raw, 6)); UI.state.bals.usdt = DEC.formatUnits(raw, 6); UI.render();
        });
    }

    // ---------- market history (page READS the service-collected SQL; never writes) ----------
    function refreshMarketHistory() {
        // The SELECTED market's prints only. Unscoped, the chart plotted mxUSD's parity ~1.00 alongside
        // MINIMA's ~0.004 in one series, under an axis labelled with whichever currency happened to be active.
        var tok = TR.active().tokenId;
        AX.swapdb.executedTrades(200, tok, function (e, chart) {
            AX.swapdb.recentTrades(50, tok, function (e2, recent) {
                UI.state.market = { chart: chart || [], recent: recent || [] };
                UI.render();
            });
        });
    }

    // ---------- swap inspector (native checkNow/inspect: live both-legs report) ----------
    function usdtDp(tokenAddr) { return String(tokenAddr).toLowerCase() === EO.NET.usdt.toLowerCase() ? EO.NET.usdtDecimals : 18; }
    function onSwapDetail(hash) {
        toast('Checking…');
        var DB = AX.swapdb, H = AX.htlc, ctx = UI.state.ctx;
        DB.getSwap(hash, function (e, s) {
            if (!s) return UI.swapReportDialog(hash, ['No record of this swap.']);
            H.currentBlock(function (eB, block) {
                if (eB) block = -1;
                // DEEP: a swap worth inspecting is usually OLD — the shallow walk-back reported fully-locked
                // coins as "not found" (native parity: atomix 0.1.17).
                H.scanByHashDeep(hash, 2, 1024, function (eS, coins) {
                    var myMin = null, cpMin = null, myPk = ctx.htlc.publickey;
                    (coins || []).forEach(function (c) {
                        if (!c || H.normKey(H.stateAt(c, 5) || '') !== H.normKey(hash)) return;
                        if (H.normKey(H.stateAt(c, 0) || '') === H.normKey(myPk)) myMin = c;
                        if (H.normKey(H.stateAt(c, 4) || '') === H.normKey(myPk)) cpMin = c;
                    });
                    DB.getSecret(hash, function (e2, secret) {
                        DB.getEvents(hash, function (e3, events) {
                         // Whether we recorded the coin decides what the report can honestly promise about an
                         // out-of-range lock: refundable from the record, or needing manual recovery.
                         DB.rememberedLockCoin(hash, function (eR, recorded) {
                            var ops = EO.make(rpc, ctx.eth.privKey, ctx.eth.address);
                            var facts = { swap: s, block: block, secretKnown: !!secret, myMin: myMin, cpMin: cpMin,
                                minimaError: eS ? eS.message : null, gc: null, gcAmountHuman: '', myEthStillLocked: null,
                                recordedLockCoin: !!recorded, events: events || [] };
                            function report() { UI.swapReportDialog(hash, AX.inspect.buildReport(facts)); }
                            // Keyed on whose leg is on which chain, NOT direction: direction names the INITIATOR's
                            // flow, so a RESPONDER row would read my OWN ETH lock as the "counterparty leg".
                            if (s.myLegIsMinima) {
                                ops.getContract(EO.contractId(hash), function (e4, gc) {
                                    facts.ethError = e4 ? e4.message : null;
                                    if (gc) { facts.gc = gc; facts.gcAmountHuman = DEC.formatUnits(gc.amount, usdtDp(gc.tokenContract)); }
                                    report();
                                });
                            } else {
                                ops.canCollect(s.contractId, function (e4, still) { facts.myEthStillLocked = e4 ? null : !!still; report(); });
                            }
                         });
                        });
                    });
                });
            });
        });
    }

    // ---------- wallet: copy / coin dump / send (MDS-only send — see PARITY.md) ----------
    function copyText(text, doneMsg) {
        function fallback() {
            try {
                var ta = document.createElement('textarea');
                ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
                document.body.appendChild(ta); ta.select();
                document.execCommand('copy'); document.body.removeChild(ta);
                toast(doneMsg);
            } catch (e) { toast('Copy failed — select the text and copy manually'); }
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function () { toast(doneMsg); }, fallback);
        } else fallback();
    }
    // Export ALL my swaps to a CSV — each row tagged Maker (RESPONDER) / Taker (INITIATOR), with the on-chain leg tx
    // ids joined from the events log. Same columns/format as the desktop + native peers. Saves to the MiniDapp file
    // area via MDS.file.save; on failure, falls back to copying the CSV to the clipboard.
    function axRoleLabel(r) { return r === 'RESPONDER' ? 'Maker' : (r === 'INITIATOR' ? 'Taker' : (r || '')); }
    /** The market a recorded swap traded in, for the CSV's Currency column. '' when unattributable. */
    function axCcyLabel(s) { var c = TR.forSwap(s.sellToken, s.buyToken); return c ? c.coinLabel : ''; }
    /** "Sell <coin>" / "Buy <coin>" where <coin> is the row's OWN Minima-leg coin. The direction constants are
     *  shared by both markets (MINIMA_TO_ERC20 is used for mxUSDT swaps too), so a hard-coded "MINIMA" here
     *  labelled every dollar swap as a Minima one. */
    function axDirLabel(s) {
        var c = TR.forSwap(s.sellToken, s.buyToken), coin = c ? c.coinLabel : 'MINIMA', d = s.direction;
        if (d === 'MINIMA_TO_ERC20') return 'Sell ' + coin;
        if (d === 'ERC20_TO_MINIMA') return 'Buy ' + coin;
        return d || '';
    }
    function axIso(ms) { var n = Number(ms); return (n > 0 && isFinite(n)) ? new Date(n).toISOString() : ''; }
    function axPrice(s) {   // USDT per MINIMA, comparable across both directions
        var sell = parseFloat(s.sellAmount), buy = parseFloat(s.buyAmount);
        if (!(sell > 0) || !(buy > 0)) return '';
        var p = s.direction === 'MINIMA_TO_ERC20' ? buy / sell : (s.direction === 'ERC20_TO_MINIMA' ? sell / buy : 0);
        return p > 0 ? String(Number(p.toPrecision(8))) : '';
    }
    function axIsTx(v) { return /^0x[0-9a-fA-F]{16,}$/.test(String(v == null ? '' : v)); }
    function axPickTx(ev, minimaLeg) {   // events: {event,token,amount,note(=txnhash),date}; filter to real 0x ids
        var seen = [];
        for (var k = 0; k < ev.length; k++) {
            var e = ev[k];
            var m = minimaLeg ? (String(e.token) === 'minima') : (String(e.token || '').slice(0, 3) === 'ETH');
            if (m && axIsTx(e.note) && seen.indexOf(e.note) < 0) seen.push(e.note);
        }
        return seen.join(';');
    }
    function axCsvCell(v) {   // always quoted; neutralize spreadsheet formula-injection (leading = + - @ TAB CR)
        var s = String(v == null ? '' : v);
        if (s.length && '=+-@\t\r'.indexOf(s.charAt(0)) >= 0) s = "'" + s;
        return '"' + s.replace(/"/g, '""') + '"';
    }
    function axCsvRow(s, ev) {
        return [axIso(s.created), axRoleLabel(s.role), axDirLabel(s),
            s.sellAmount, TR.labelForToken(s.sellToken), s.buyAmount, TR.labelForToken(s.buyToken), axPrice(s),
            s.counterparty, String(s.status == null ? '' : s.status).toLowerCase(), s.contractId,
            axPickTx(ev, true), axPickTx(ev, false), axCcyLabel(s)].map(axCsvCell).join(',');
    }
    function onExportCsv() {
        AX.swapdb.allSwaps(function (err, all) {
            if (err || !all || !all.length) { toast('No swaps to export'); return; }
            // Currency is APPENDED, never inserted, and no existing header is renamed: the reconciliation ledger
            // (tools/dexHistory/atomix_ledger.py) reads these columns BY NAME, "Price (USDT/MINIMA)" included.
            var lines = ['Date,Role,Direction,Sold Amount,Sold Token,Bought Amount,Bought Token,Price (USDT/MINIMA),Counterparty,Status,Contract Id,Minima Tx,Eth Tx,Currency'];
            var i = 0;
            (function next() {
                if (i >= all.length) return finish();
                var s = all[i++];
                AX.swapdb.getEvents(s.hash, function (e2, ev) { lines.push(axCsvRow(s, ev || [])); next(); });
            })();
            function finish() {
                var csv = lines.join('\r\n');
                try {
                    MDS.file.save('atomix-trades.csv', csv, function (r) {
                        if (r && r.status) toast('Saved ' + all.length + ' trades → atomix-trades.csv (MiniDapp files)');
                        else copyText(csv, 'File save failed — CSV copied to clipboard instead');
                    });
                } catch (ex) { copyText(csv, 'CSV copied to clipboard'); }
            }
        });
    }
    function onCoinDump() {
        AX.htlc.myRelevantCoins(TR.active().tokenId, function (err, resp) {
            if (err) { toast(err.message); return; }
            var rows = (!err && Array.isArray(resp)) ? resp.map(function (c) {
                return { amount: AX.htlc.coinAmount(c), coinid: c.coinid || '' };
            }) : [];
            rows.sort(function (a, b) { return Number(b.amount) - Number(a.amount); });
            UI.coinsDialog(rows.slice(0, 50));
        });
    }
    /** Fill the Send form's Max: ETH = balance − the ETH kept for open swaps' withdraws/refunds (0.1.97, AX.ethtx.reserve,
     *  the same rule the send itself is held to) − this send's gas; USDT = full raw balance. */
    function onSendMax(asset, cb) {
        if (asset === 'usdt') return cb(DEC.formatUnits(BigInt(UI.state.balsRaw.usdtRaw), 6));
        rpc.gasPrice(function (e, gp) {
            if (e) { toast('Could not read gas price — try again'); return; }
            AX.ethtx.reserve(rpc, UI.state.ctx.eth.address, 0, function (eR, r) {
                if (eR) { toast(eR.message); return; }
                var spare = r.balance - r.inFlight - r.keep;
                cb(DEC.formatUnits(AX.wallet.maxEthSendWei(spare > 0n ? spare : 0n, gp), 18));
            });
        });
    }
    /** Validate + price the send, then show the review dialog; broadcast only on its confirm. */
    function onSendReview(asset, to, amt) {
        rpc.gasPrice(function (e, gp) {
            if (e) { toast('Could not read gas price — try again'); return; }
            var chk = AX.wallet.checkSend(asset, to, amt, BigInt(UI.state.balsRaw.ethWei), BigInt(UI.state.balsRaw.usdtRaw), gp);
            if (!chk.ok) { toast(chk.err); return; }
            var gasLimit = asset === 'eth' ? AX.wallet.GAS_ETH : AX.wallet.GAS_ERC20;
            var feeEth = trim6(DEC.formatUnits(AX.wallet.gasReserveWei(gp, gasLimit), 18));
            UI.sendReviewDialog(asset, to, amt, feeEth, function () { doSend(asset, to, amt); });
        });
    }
    /** 0.1.88 (fourth review of 0.1.86): transfers whose outcome was unknown (or an ETH_GAP after one), for this page
     *  session, by transferKey: { txHash, warned }. The engine answers a retry of the same transfer with the earlier tx
     *  only within ETX.STALE_MS (120 s); after that a retry is signed again. So a retry of the SAME transfer, at any age,
     *  never goes out on one press: the first press says what may already have gone out, the second sends. */
    var unsureSends = {};
    /** asset + recipient + amount in base units ('500' and '500.0' are one transfer). */
    function transferKey(asset, to, amt) {
        var units;
        try { units = DEC.parseUnits(String(amt).trim(), asset === 'eth' ? 18 : EO.NET.usdtDecimals).toString(); } catch (e) { units = String(amt).trim(); }
        return asset + '|' + String(to).trim().toLowerCase() + '|' + units;
    }
    function doSend(asset, to, amt) {
        var ctx = UI.state.ctx, key = transferKey(asset, to, amt), prior = unsureSends[key];
        if (prior && !prior.warned) {
            prior.warned = true;
            UI.setStatus('An earlier attempt of this exact transfer (tx ' + prior.txHash + ') may have gone out. Check it on a block explorer. '
                + 'Press Send again to send it anyway.');
            return;
        }
        UI.setStatus('Broadcasting…');
        var send = asset === 'eth' ? AX.wallet.sendEth : AX.wallet.sendUsdt;
        send(rpc, ctx.eth.privKey, ctx.eth.address, to, amt, function (err, txHash) {
            if (err) {
                // unknown outcome: this transfer's own signed tx MAY be out. Any other failure (an ETH_GAP among them) keeps an
                // earlier record and asks for the second press again (a gap with no record names some other call: this
                // transfer signed nothing, here or before, in this page session).
                if (!err.notSent) unsureSends[key] = { txHash: err.txHash || '(hash unavailable)', warned: false };
                else if (unsureSends[key]) unsureSends[key].warned = false;
                UI.setStatus(AX.wallet.sendErrorText(err)); return;
            }
            delete unsureSends[key];    // confirmed: the transfer (or the earlier attempt the engine found) is on the network
            UI.state.sendForm = null;   // clear the form only after a successful broadcast
            UI.setStatus('✓ Sent — tx ' + txHash + ' (balance updates once mined)');
            setTimeout(refreshEthBalances, 15000);
            refreshEthBalances();
        });
    }
    function refreshSwaps() {
        M.sql('SELECT * FROM swaps ORDER BY created DESC', function (r) {
            if (r && r.status && r.rows) {
                // swap-status visibility (0.1.39): one query for every card's deadlines / maker notice / refund tx.
                AX.swapdb.statusEvents(function (eE, evs) {
                UI.state.swaps = r.rows.map(function (row) {
                    // mytimelock + mylegminima are carried for the history scoping rule (TR.visibleIn): they are
                    // what decides whether an OTHER-currency swap is still actionable enough to pierce the filter.
                    var sw = { hash: row.HASH, role: row.ROLE, direction: row.DIRECTION, selltoken: row.SELLTOKEN,
                        sellamount: row.SELLAMOUNT, buytoken: row.BUYTOKEN, buyamount: row.BUYAMOUNT, status: row.STATUS,
                        mytimelock: row.MYTIMELOCK, mylegminima: row.MYLEGMINIMA };
                    var rowEvs = (evs || {})[AX.swapdb.norm(row.HASH)] || [];
                    sw.vis = AX.settle.visibility({ role: row.ROLE, status: row.STATUS, myTimelock: Number(row.MYTIMELOCK),
                        myLegIsMinima: Number(row.MYLEGMINIMA) !== 0, sellAmount: row.SELLAMOUNT, sellToken: TR.labelForToken(row.SELLTOKEN) },
                        rowEvs);
                    // 0.1.78: a lock that never existed is closed, not live — the card says so, with the evidence's words
                    sw.neverLocked = row.STATUS === AX.swapdb.ST_ERROR ? AX.inspect.neverLockedNote(rowEvs) : null;
                    return sw;
                });
                UI.render();
                });
            }
        });
    }
    /** "Refund now": the page answers WHEN (settle.refundNow, unconfigured here); once the refund is open it asks
     *  service.js — which owns settlement — to clear its retry window and run a pass now. */
    function onRefundNow(hash) {
        AX.settle.refundNow(hash, function (msg, opened) {
            if (opened) { try { MDS.comms.solo(JSON.stringify({ ax: 'refundNow', hash: hash })); } catch (e) { msg = 'Could not reach the background engine: ' + e.message; } }
            UI.dialog({ title: 'Refund', lines: [{ text: msg }, { text: 'Swap ' + hash, cls: 'dim mono' }], cancelText: 'Close' });
            refreshSwaps();
        });
    }

    function switchCurrency(target) {
        // 0.1.5 parity: tombstone the OLD market + wipe the peg BEFORE switching, so a maker order in the old
        // currency doesn't stay live (mispriced) after the switch. Then flip currency + re-read the new book.
        AX.maker.onCurrencySwitch(makerBalances(), function (err) {
            // A failed tombstone or a failed kv write ABORTS the switch, loudly. Proceeding regardless (as this
            // did) left either the old ladder live and mispriced under the new currency, or a split brain: the
            // page trading as the new currency while the kv, service.js and the next boot stayed on the old.
            if (err) { toast('Currency switch aborted — could not withdraw the current market: ' + (err.message || err)); UI.render(); return; }
            // 0.1.16 parity (native MainActivity.doSwitchCurrency): OTC quiesces WITH the order side. The OTC
            // board sentinel is per-currency, so an offer left armed here re-advertises the LEAVING currency's
            // sizes on the ARRIVING currency's board. Disarm only — the old board's coin ages out, exactly as
            // native leaves it; native additionally clears its persisted otc_enable/otc_auto, which the MDS has
            // no equivalent of (myOffer is in-memory and the service never arms it).
            AX.otc.setMyOffer(false, 0, 0);
            M.kvSet('trading_currency', target.key, function (e2) {
                if (e2) { toast('Currency switch aborted — could not save the setting: ' + (e2.message || e2) + '. Your market is withdrawn; switch again.'); UI.render(); return; }
                TR.setActive(target);
                if (UI.state.balsRead) UI.state.balsRead.minima = false;   // the old token's balance is not this one's
                configureMakerOtc(UI.state.ctx);   // re-capture the NEW currency's identity (maker + OTC contexts)
                UI.state.book = {}; UI.state.quote = null; UI.state.amount = ''; UI.state.makerCfg = null; UI.state.makerManual = null; UI.state.editing = false;
                UI.state.otcBoard = [];            // per-currency board — never show the leaving currency's LPs
                AX.maker.loadConfig(function () { var st = AX.maker._state(); UI.state.makerCfg = st.cfg; UI.state.makerManual = st.manual; UI.render(); refreshBalances(); refreshEthBalances(); refreshBook(); refreshOtc(); });
            });
        });
    }

    // ---------- taker: route → review → lock ----------
    /** Route the Swap-tab CTA: within the best level → single swap; larger → best-price-first market sweep.
     *  state.amount is the mxUSDT (ccy) amount for BOTH directions (the ccy-anchored field). */
    function onReview(state) {
        var sell = state.sell, amtStr = state.amount;
        if (!amtStr) { toast('Enter how much ' + ccy() + ' to ' + (sell ? 'sell' : 'buy')); return; }
        refreshBook();   // kick a fresh scan (async) so the startLeg liveness guard re-checks the fresh book
        var q = B.bestMakers(state.book, myId());
        var bestMaker = sell ? q.bidMaker : q.askMaker;
        var bestPrice = sell ? q.bestBid : q.bestAsk;
        var bestCap = sell ? q.bidCap : q.askCap;
        if (!bestMaker || bestPrice <= 0) { toast('No quote available right now.'); return; }
        var want = Number(amtStr);
        if (!(want > 0)) { toast('Enter a valid ' + ccy() + ' amount.'); return; }

        if (sell) {
            if (want > Number(state.bals.minima) + EPS) { toast('You only have ~' + FMT.abbrev(Number(state.bals.minima)) + ' ' + ccy() + ' to sell.'); return; }
            var bmin = (bestMaker.pairs.USDT && bestMaker.pairs.USDT.min) || 0;   // a sub-min single SELL would lock then be
            if (want <= bestCap + EPS && !(bmin > 0 && want < bmin - 1e-6)) { reviewSingle(bestMaker, amtStr, bestPrice, bestCap); return; }   // declined on-chain → route below-best-min amounts to the sweep planner, which skips the best maker + fills a deeper/lower-min one (or reports below-min)
            var plan = SP.buildSweepPlan(state.book, true, amtStr, 0, myId());
            if (!plan.legs.length) { toast(sweepEmptyMsg(plan)); return; }
            reviewSweep(plan); return;
        }
        // BUY: mxUSDT-target-driven with slippage; the whole spend must fit the USDT balance.
        var bplan = SP.buildSweepPlan(state.book, false, amtStr, buySlippage(), myId());
        if (!bplan.legs.length) { toast(sweepEmptyMsg(bplan)); return; }
        // FAIL CLOSED on an unknown balance: a failed ERC20 read shows '—', and Number('—') is NaN — every
        // comparison against NaN is false, so a bare `total > Number(bals.usdt)` would WAVE THE SPEND THROUGH
        // exactly when we cannot see the balance. Never let an unreadable balance read as "enough".
        var haveUsdt = Number(state.bals.usdt);
        if (!isFinite(haveUsdt)) {
            toast('Can’t read your USDT balance right now — tap Refresh on the Wallet tab, then try again.'); return;
        }
        if (bplan.totalUsdt > haveUsdt + EPS) {
            toast('Need ≈ ' + trimSig(bplan.totalUsdt) + ' USDT for ' + FMT.abbrev(bplan.filledMinima) + ' ' + ccy() + ' — you have ' + trimSig(haveUsdt) + '.'); return;
        }
        reviewSweep(bplan);
    }

    function sweepEmptyMsg(p) {
        if (p.stopReason === 'below-take-min') return takeMinMsg(p.underTakeMin);
        return p.stopReason === 'below-min' ? "That's below the makers' minimum trade size." : 'No liquidity available to fill that right now.';
    }
    /** Said before Start, in the same words the engine refuses with (AX.order.TAKE_MIN_USD, exact USDT worth). */
    function takeMinMsg(usdt) { return 'The smallest swap is $' + AX.order.TAKE_MIN_USD + '; this one is worth $' + AX.order.usdWorth(usdt) + '.'; }

    /** SELL single swap — sized within one maker's best level. */
    function reviewSingle(maker, ccyAmt, price, cap) {
        var minima = SP.legMinima(Number(ccyAmt)), usdt = SP.computeUsdt(minima, price);
        if (!minima || !usdt) { toast('Enter a valid amount'); return; }
        if (!AX.order.meetsTakeMin(usdt)) { toast(takeMinMsg(usdt)); return; }
        if (cap > 0 && Number(minima) > cap + EPS) { toast('Best level takes up to ' + FMT.abbrev(cap) + ' ' + ccy() + ' — reduce the amount'); return; }
        UI.dialog({
            title: 'Review — Sell ' + ccy(),
            lines: [
                { text: 'Sell  ' + minima + ' ' + ccy() },
                { text: 'Receive  ≈ ' + usdt + ' USDT' },
                { text: 'Best price ' + FMT.px(price) + ' USDT/' + ccy(), cls: 'dim' },
                { text: 'Counterparty  ' + maker.signerPk, cls: 'dim' },
                { text: B.seenText(maker), cls: 'dim' },
                { text: 'This locks your ' + ccy() + ' on-chain.', cls: 'dim' }
            ],
            confirmText: 'Start swap',
            onConfirm: function () { startSingle(maker, true, minima, usdt); }
        });
    }

    /** Multi-leg sweep (SELL split, or any BUY) — blended metrics + per-part breakdown + totals + partial note. */
    function reviewSweep(plan) {
        var sell = plan.sell, n = plan.legs.length;
        var lines = [{ text: 'Avg ' + FMT.px(plan.avgPrice) + '  ·  worst ' + FMT.px(plan.worstPrice) + ' USDT/' + ccy()
            + (!sell && plan.slippagePct > 0 ? '  ·  within ' + trimSig(plan.slippagePct) + '% slippage' : ''), cls: 'dim' }];
        plan.legs.forEach(function (leg, i) {
            lines.push({ text: 'Part ' + (i + 1) + ' · ' + leg.minima + ' ' + ccy() + ' @ ' + FMT.px(leg.price) + ' → ' + leg.usdt + ' USDT · ' + leg.maker.signerPk
                + (B.seenText(leg.maker) ? ' · ' + B.seenText(leg.maker) : ''), cls: 'mono' });
        });
        lines.push({ text: sell ? ('Total: sell ' + trimSig(plan.filledMinima) + ' ' + ccy() + ' · receive ≈ ' + trimSig(plan.totalUsdt) + ' USDT')
            : ('Total: pay ≈ ' + trimSig(plan.totalUsdt) + ' USDT · receive ≈ ' + trimSig(plan.filledMinima) + ' ' + ccy()), cls: 'accent' });
        if (plan.partial) lines.push({ text: 'Fills ' + FMT.abbrev(plan.filledMinima) + ' of ' + FMT.abbrev(plan.target) + ' ' + ccy() + ' — '
            + (!sell && plan.stopReason === 'slippage' ? 'the rest is priced beyond your ' + trimSig(plan.slippagePct) + '% slippage.' : "the rest isn't available in the book right now."), cls: 'red' });
        if (!sell) lines.push({ text: 'Each part is a separate Ethereum transaction — you pay ETH gas ' + n + (n === 1 ? ' time.' : ' times.'), cls: 'dim' });
        UI.dialog({
            title: sell ? ('Sell ' + FMT.abbrev(plan.filledMinima) + ' ' + ccy() + ' in ' + n + (n === 1 ? ' part' : ' parts'))
                : ('Buy ≈ ' + FMT.abbrev(plan.filledMinima) + ' ' + ccy() + ' for ≈ ' + trimSig(plan.totalUsdt) + ' USDT in ' + n + (n === 1 ? ' part' : ' parts')),
            lines: lines, confirmText: n > 1 ? 'Start sweep' : 'Start swap',
            onConfirm: function () { startSweep(plan); }
        });
    }

    /** leg = { minima, usdt } of this part (0.1.89): its maker's CURRENT level must still take it at its price and size. */
    function makeHooks(maker, sellMinima, leg) {
        return {
            // a fresh scan, right before the lock: the maker must be in the book at THIS chain tip (0.1.76) and, since
            // 0.1.89, still take this part at its price and size. A scan that fails proves nothing, so nothing is locked.
            makerLive: function (cb) {
                B.scan(function (err, book) {
                    if (err) return cb(false);
                    UI.state.book = book; UI.setState({ book: book });
                    var cur = book[maker.signerPk];
                    if (!B.makerLive(cur, sellMinima)) return cb(false);
                    var why = leg ? B.levelCovers(cur, sellMinima, leg.minima, leg.usdt) : null;
                    cb(!why, why ? 'Not started, nothing was locked: ' + why + '.' : null);
                });
            },
            me: AX.boot.activeIdentity(UI.state.ctx),
            myPublicId: myId(),
            onWithdrawn: function () { refreshBook(); },
            onNote: function (tag) {
                if (tag === 'buy-notified') UI.setStatus('✓ Buy started — maker notified, watching.');
                else if (tag && tag.indexOf('buy-notify-failed') === 0) UI.setStatus('Buy locked, but maker notify failed.');
            }
        };
    }

    function startSingle(maker, sellMinima, minima, usdt) {
        UI.setStatus('Starting swap…');
        EN.startLeg(maker, 'USDT', sellMinima, minima, usdt, makeHooks(maker, sellMinima, { minima: minima, usdt: usdt }), function (err, hash) {
            if (err) { UI.setStatus('Swap failed: ' + err.message); return; }
            UI.setStatus('✓ Swap started — leg 1 locked. Watching for the counterparty.');
            UI.state.amount = ''; refreshSwaps();
        });
    }

    // Both sweeps start every part at once (0.1.89): SELL parts on disjoint PINNED coins (engine.sweepSell), BUY parts each
    // telling its maker first from its own pinned MINIMA coin (engine.sweepBuy).
    function startSweep(plan) {
        if (!plan.legs.length) return;
        UI.state.amount = '';
        if (plan.sell) startSweepSell(plan); else startSweepBuy(plan);
    }
    /** 0.1.79 (owner: parts independent, best price first, in parallel): engine.sweepSell locks every part it can fund
     *  from disjoint pinned coins at once (0.1.89: one split first when the coins cannot fund every part); buys run in
     *  parallel too, each telling its maker before it locks. Each status line names every part. */
    function startSweepSell(plan) {
        EN.sweepSell(plan.legs, function (leg) { return makeHooks(leg.maker, true, leg); },
            function (text) { UI.setStatus(text); refreshSwaps(); });
    }
    function startSweepBuy(plan) {
        EN.sweepBuy(plan.legs, function (leg) { return makeHooks(leg.maker, false, leg); },
            function (text) { UI.setStatus(text); refreshSwaps(); });
    }

    // ---------- maker: publish / edit / withdraw ----------
    /** The balances a publish may carry, or null when either has not been READ (a failed read used to publish as 0,
     *  taking the market off every taker's book). maker.publish refuses null with a plain message. */
    function makerBalances() {
        // the exact node / chain figures, not the 6dp display strings (those are rounded for the eye)
        var ok = UI.state.balsRead || {}, raw = UI.state.balsRaw || {};
        if (!ok.minima || !ok.usdt || raw.minimaSendable == null || raw.usdtRaw == null) return null;
        var a = { minima: Number(raw.minimaSendable), usdt: Number(DEC.formatUnits(raw.usdtRaw, 6)) };
        return AX.maker.validAvail(a) ? a : null;
    }
    function onPublish() {
        AX.maker.refreshPeg(function () {
            UI.setStatus('Publishing your market…');
            AX.maker.publish(makerBalances(), function (err, info) {
                UI.setStatus(publishStatus(err, info, '✓ Market published.'));
                refreshBook();
            }, true);   // 0.1.86: the user's own Publish: clears the user-off key a Withdraw set
        });
    }
    /** The status line after a publish: the error, or the ok text plus what the make floor left out (never silent). */
    function publishStatus(err, info, ok) {
        if (err) return 'Publish failed: ' + err.message;
        if (info && !info.live) return AX.maker.floorNote(info.dropped, false);
        var note = info ? AX.maker.floorNote(info.dropped, true) : '';
        return note ? ok + ' ' + note : ok;
    }
    function onSaveOrder(cfg, manual) {
        AX.maker.saveConfig(cfg, manual, function () {
            UI.state.makerCfg = cfg; UI.state.makerManual = manual;
            AX.maker.refreshPeg(function () {
                UI.setStatus('Publishing your market…');
                AX.maker.publish(makerBalances(), function (err, info) {
                    UI.setStatus(publishStatus(err, info, '✓ Market saved + published.'));
                    refreshBook();
                }, true);   // 0.1.86: the user's own Save
            });
        });
    }
    function onWithdraw() {
        // 0.1.86: the user's own Withdraw (user = true): the background service stops answering and never re-publishes it
        // until the user's own Publish / Save, even if this tombstone's send failed
        AX.maker.tombstone(makerBalances(), function (err) {
            // 0.1.88: "stays off" only when the user-off key was recorded (err.offNotRecorded: it may come back)
            UI.setStatus(!err ? 'Market withdrawn.' : err.offNotRecorded ? 'Withdraw failed: ' + err.message
                : 'Withdraw failed: ' + err.message + ' Your market stays off: the background engine answers no take from it, does not re-publish it, and sends the withdraw again.');
            refreshBook();
        }, null, true);
    }

    /** Tapping a market depth row: set the direction (bid → I sell, ask → I buy) and open the Swap tab to size it. */
    function onTake(maker, isBid) {
        UI.state.sell = isBid; UI.state.tab = 'swap'; UI.render();
        toast('Enter an amount to ' + (isBid ? 'sell' : 'buy') + ' — the best price is used.');
    }

    // ---------- OTC ----------
    function refreshOtc() {
        AX.otc.scanBoard(function (e, offers) { if (!e) { UI.state.otcBoard = offers || []; UI.render(); } });
        AX.otc.scanChat(function () { refreshDeals(); });
    }
    function refreshDeals() {
        AX.otc.allDeals(function (e, deals) { if (!e) { UI.state.otcDeals = (deals || []).filter(function (d) { return d.status !== 'EXPIRED' && d.status !== 'REJECTED' && d.status !== 'COMPLETE'; }); UI.render(); } });
    }
    function onOtcGoLive(sell, buy) {
        AX.otc.setMyOffer(true, Number(sell) || 0, Number(buy) || 0);
        AX.otc.publishOffer(function (err) { UI.setStatus(err ? ('OTC publish failed: ' + err.message) : '✓ Availability published.'); });
    }
    function onOtcWithdraw() { AX.otc.setMyOffer(false, 0, 0); AX.otc.publishOffer(function () { UI.setStatus('OTC availability withdrawn.'); }); }
    function onOtcPropose(lp, side, amount, price) {
        AX.otc.propose(lp, side, amount, price, function (err) { UI.setStatus(err ? ('Propose failed: ' + err.message) : '✓ Deal proposed — waiting on the LP.'); refreshDeals(); });
    }
    function onOtcAccept(d) { AX.otc.accept(d, function (err) { UI.setStatus(err ? err.message : '✓ Deal accepted.'); refreshDeals(); }); }
    function onOtcCounter(d, amount, price) { AX.otc.counter(d, amount, price, function (err) { UI.setStatus(err ? err.message : '✓ Counter sent.'); refreshDeals(); }); }
    function onOtcReject(d) { AX.otc.reject(d, function () { UI.setStatus('Deal rejected.'); refreshDeals(); }); }

    // ---------- helpers ----------
    function toast(msg) {
        var t = document.getElementById('toast'); if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.appendChild(t); }
        t.textContent = msg; t.className = 'show';
        clearTimeout(toast._t); toast._t = setTimeout(function () { t.className = ''; }, 2200);
    }
    function trim6(v) { var n = parseFloat(v); return isFinite(n) ? (Math.round(n * 1e6) / 1e6).toString() : '0'; }
    function trimSig(n) { n = Number(n); return isFinite(n) ? (Math.round(n * 1e6) / 1e6).toString() : '0'; }

    // onBalance: NEWBALANCE fires on a Minima balance change — refresh the (cheap) node balance; ETH/USDT stay on
    // the 90s timer so a balance event can't hammer the shared public RPCs.
    AX.app = { start: start, onBalance: function () { refreshBalances(); }, _makerBalances: makerBalances, _checkIdentity: checkIdentity, _doSend: doSend, _onWithdraw: onWithdraw };
})(typeof globalThis !== 'undefined' ? globalThis : this);
