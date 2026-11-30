/**
 * engine — the taker (initiator) leg of the atomic swap, a faithful port of native SwapEngine's user-driven start
 * paths. Two directions, each locking MY first leg and generating the secret, with record-before-broadcast so a
 * lost RPC response never loses funds:
 *   • startSell  (MINIMA_TO_ERC20): give the active currency (mxUSDT/MINIMA), receive ERC20 USDT — lock the Minima
 *     coin FIRST (block + 144), state[0..7]; the responder locks USDT and I claim by revealing the secret.
 *   • startBuy   (ERC20_TO_MINIMA): give ERC20 USDT, receive the active currency — approve (F4 zero-first) then
 *     newContract FIRST (chain-time + 7200s), then hand the maker our hashlock over the TAKE channel so they can
 *     locate the lock via getContract (contractId = sha256(hash)).
 * confirmMyLock gates a sweep's next (worse-priced) leg on the current leg actually landing on-chain.
 * First of all (0.1.75) a swap whose USDT side is worth under AX.order.TAKE_MIN_USD is not started (takeMinRefusal).
 * Before EITHER direction records or locks anything (0.1.72, native 0.2.46) the Ethereum wallet must cover the gas
 * the taker will pay (gasForStart); a shortfall refuses the start, an unreadable wallet or price never does.
 * A buy additionally needs a speck of MINIMA to pay its take notice (0.1.73, native 0.2.47, minimaForNotice); a wallet
 * with none is given some from the Minima faucet (AX.mds.netGet — every host must allow eurobuddha.com).
 *
 * Platform note (vs native): native's UI-initiated buy BLOCKS on an allowance-confirm poll (Thread.sleep). MDS/
 * Rhino has no blocking sleep or event loop, so — exactly like native's non-blocking watcher approveIfReady — a
 * short allowance submits the approve (TTL-guarded) and asks the user to retry once it confirms; a wallet that
 * already has MAX allowance (the common case on the shared seed-derived wallet) locks in one shot.
 *
 * configure(ctx) before use: ctx = { rpc, ethPriv, ethAddr, myMinimaPk, onSwapsChanged? }. Active currency
 * (label + tokenId) is read live from AX.trading. Requires AX.swapdb, AX.htlc, AX.ethops, AX.dec, AX.flow,
 * AX.trading, AX.take. Attaches to AX.engine.
 */
(function (g) {
    'use strict';
    var AX = g.AX = g.AX || {};
    var DB = AX.swapdb, H = AX.htlc, EO = AX.ethops, D = AX.dec, F = AX.flow, TR = AX.trading, M = AX.mds;

    var HTLC_SCAN_DEPTH = 256;
    var MAX_UINT = EO.MAX_UINT;

    var C = null;                          // context (set by configure)
    var _now = function () { return Date.now(); };

    function configure(ctx) { C = ctx; }
    function ready() { return !!(C && C.rpc && C.ethPriv && C.ethAddr && C.myMinimaPk); }
    function ops() { return EO.make(C.rpc, C.ethPriv, C.ethAddr); }
    function usdt() { return { address: EO.NET.usdt, decimals: EO.NET.usdtDecimals }; }
    function notifyChanged() { if (C && typeof C.onSwapsChanged === 'function') C.onSwapsChanged(); }

    /** Unix seconds from CHAIN time for the initiator's first ETH timelock (F2); device-clock fallback is safe here
     *  — it only makes MY leg LONGER, and a slow clock is independently rejected by the responder's half-window. */
    function ethChainNow(cb) {
        C.rpc.latestBlockTimestamp(function (e, ts) { cb(e ? Math.floor(_now() / 1000) : ts); });
    }

    function baseSwap(hash, role, dir, sellTok, sellAmt, buyTok, buyAmt, cp, timelock, legIsMinima, contractId) {
        return {
            hash: hash, role: role, direction: dir, sellToken: sellTok, sellAmount: sellAmt,
            buyToken: buyTok, buyAmount: buyAmt, counterparty: cp, status: DB.ST_STARTED,
            contractId: contractId || '', myTimelock: timelock, myLegIsMinima: !!legIsMinima
        };
    }

    /** Record the secret + myhtlc request + swap row BEFORE broadcasting the lock (record-before-broadcast). */
    function recordStart(hash, secret, reqAmount, reqToken, swap, cb) {
        F.waterfall([
            function (n) { DB.insertSecret(hash, secret, function (e) { n(e); }); },
            function (n) { DB.insertMyHtlc(hash, reqAmount, reqToken, function (e) { n(e); }); },
            function (n) { DB.upsertSwap(swap, function (e) { n(e); }); }
        ], cb);
    }

    // ---- 0.1.72 (native 0.2.46): a swap is not started when the Ethereum wallet cannot pay its gas ----
    // The per-step check only spoke once a swap was under way, and a sell had already locked its Minima leg by then.
    var NOT_STARTED = 'Not started, nothing was locked. ';

    // ---- 0.1.75 (owner, 30 Nov 2026): the smallest swap is TAKE_MIN_USD, measured on its USDT side ----
    /** null when the swap's USDT side is worth at least AX.order.TAKE_MIN_USD; otherwise what the taker is told
     *  INSTEAD of starting. Checked first, before the gas and MINIMA reads and before anything is recorded or locked. */
    function takeMinRefusal(usdtAmount) {
        if (AX.order.meetsTakeMin(usdtAmount)) return null;
        return NOT_STARTED + 'The smallest swap is $' + AX.order.TAKE_MIN_USD + '; this one is worth $' + AX.order.usdWorth(usdtAmount) + '.';
    }

    /** The gas a TAKER must be able to pay before a swap is started (BigInt). Buying (the taker locks USDT on
     *  Ethereum): approve + newContract. Selling (the taker locks on Minima first): the later USDT withdraw. */
    function startGasLimit(takerLocksOnEthereum) {
        var G = AX.ethhtlc.NET.gas;
        return BigInt(takerLocksOnEthereum ? G.approve + G.newContract : G.withdraw);
    }

    /** null when haveWei covers needWei (or either is unreadable); otherwise what the taker is told INSTEAD of
     *  starting: the exact shortfall (never rounded) and the wallet's FULL address (RULE 1). */
    function startGasShortfall(haveWei, needWei, ethAddress) {
        try {
            if (haveWei == null || needWei == null || haveWei >= needWei) return null;
            return NOT_STARTED + 'This swap needs about ' + D.formatUnits(needWei - haveWei, 18)
                + ' more ETH for gas. Send ETH on Ethereum to ' + ethAddress;
        } catch (e) { return null; }   // an unreadable value never blocks a start
    }

    /** Start one read whose callback is cb(err, ...); a read that THROWS (host without that call) reports an error
     *  instead. A throw from inside cb itself is not swallowed, and a host that answers twice cannot start twice. */
    function guarded(start, cb) {
        var called = false;
        try { start(function () { if (called) return; called = true; cb.apply(null, arguments); }); }
        catch (e) { if (called) throw e; cb(e); }
    }

    /** cb(message|null): a fresh read of the ETH balance and of the price the engine BROADCASTS at (AX.ethtx.priced:
     *  the quote +12.5%, floored at base fee +12.5% + tip). null = start; anything unreadable lets the start go on —
     *  the per-step checks stay the safety net. */
    function gasForStart(takerLocksOnEthereum, cb) {
        guarded(function (k) { C.rpc.getBalance(C.ethAddr, k); }, function (e, bal) {
            if (e) return cb(null);
            guarded(function (k) { C.rpc.gasPrice(k); }, function (e2, gp) {
                if (e2) return cb(null);
                guarded(function (k) { C.rpc.baseFeePerGasOrZero(k); }, function (e3, bf) {
                    var price;
                    try { price = AX.ethtx.priced(gp, e3 ? 0n : bf); } catch (x) { return cb(null); }
                    // a quote above the signing ceiling is refused by the broadcast itself (ETH_FEE_REFUSED): it is
                    // no reason to ask the user for ETH
                    if (!(price <= AX.ethtx.MAX_GAS_PRICE_WEI)) return cb(null);
                    cb(startGasShortfall(bal, price * startGasLimit(takerLocksOnEthereum), C.ethAddr));
                });
            });
        });
    }

    // ---- 0.1.73 (native 0.2.47): a buyer needs a speck of MINIMA to tell the maker ----
    // A buy locks USDT on Ethereum and then TELLS the maker with a 1-nano Minima message (take.js). A new user who
    // arrives with USDT and ETH holds no MINIMA: the message could not be sent, the maker never heard, and the USDT sat
    // locked until its refund. So before a buy locks anything, the MINIMA of the wallet the notice is paid from is read
    // (through the SAME command channel take.js sends on, AX.mds.cmdR), and an empty wallet is given a little from the
    // Minima faucet, automatically.
    var FAUCET_API = 'https://eurobuddha.com/faucet/api/request';
    var FAUCET_AGAIN_MS = 10 * 60 * 1000;   // the faucet's own per-address cooldown
    var faucetAskedAt = 0, faucetAskedFor = null;

    /** 'ok' = the notice can be paid; 'wait' = MINIMA is here but not spendable yet; 'none' = the wallet holds none.
     *  Exact decimal compares; anything unreadable is 'ok' (it never blocks a start). */
    function noticeFunds(sendable, confirmed, unconfirmed) {
        try {
            if (sendable == null || confirmed == null || unconfirmed == null) return 'ok';
            if (String(sendable).trim() === '' || String(confirmed).trim() === '' || String(unconfirmed).trim() === '') return 'ok';   // 0.1.74: a blank field is unreadable, not zero
            if (D.sub(sendable, AX.take.AMOUNT).charAt(0) !== '-') return 'ok';
            return D.gt0(confirmed) || D.gt0(unconfirmed) ? 'wait' : 'none';
        } catch (e) { return 'ok'; }
    }
    function noticeWaitMessage() {
        return NOT_STARTED + 'The MINIMA in the wallet this app trades from is still confirming, and a speck of it is needed to tell the maker about your swap. Start the swap again in a few minutes.';
    }
    /** faucetError null = the faucet accepted the request (or was asked in the last ten minutes). The address in full. */
    function noticeFaucetMessage(address, faucetError) {
        var why = 'A swap needs a speck of MINIMA in the wallet this app trades from to tell the maker about it, and it has none. ';
        return NOT_STARTED + why + (faucetError == null
            ? 'A little was requested for you from the Minima faucet, to ' + address + '. It arrives in a few minutes: then start the swap again.'
            : 'The Minima faucet could not help (' + faucetError + '). Send any small amount of MINIMA to ' + address + ' and start the swap again.');
    }
    /** The faucet's reply ({status, message}, already parsed) as an error, or null when it sent OR only says this
     *  address was served in the last ten minutes ("Faucet is recharging. Try again in N seconds."): the MINIMA is
     *  already on its way. The reason is the faucet's own text, cleaned like a maker notice. */
    function faucetError(reply) {
        if (!reply || typeof reply !== 'object') return 'no answer';
        if (reply.status === true) return null;
        var msg = typeof reply.message === 'string' && reply.message ? reply.message : 'it refused';
        return /recharging/i.test(msg) ? null : AX.take.cleanReason(msg);
    }

    /** cb(message|null). null = start; a balance or address that cannot be read lets the start go on. */
    function minimaForNotice(cb) {
        guarded(function (k) { M.cmdR('balance tokenid:0x00', k); }, function (e, r) {
            var b = !e && r && r[0];
            if (!b) return cb(null);
            var state = noticeFunds(b.sendable, b.confirmed, b.unconfirmed);
            if (state === 'ok') return cb(null);
            if (state === 'wait') return cb(noticeWaitMessage());
            guarded(function (k) { M.cmdR('getaddress', k); }, function (e2, a) {
                var mx = !e2 && a && typeof a.miniaddress === 'string' ? a.miniaddress : '';
                if (!/^Mx[0-9A-Z]{20,80}$/.test(mx)) return cb(null);
                if (faucetAskedFor === mx && _now() - faucetAskedAt < FAUCET_AGAIN_MS) return cb(noticeFaucetMessage(mx, null));   // 0.1.74: per address, as the faucet's own cooldown is
                guarded(function (k) { M.netGet(FAUCET_API + '?address=' + encodeURIComponent(mx), function (res) { k(null, res); }); }, function (e3, res) {
                    var reply = null;
                    try { reply = e3 ? null : JSON.parse(M.netText(res)); } catch (x) { reply = null; }
                    var err = faucetError(reply);
                    if (err === null) { faucetAskedAt = _now(); faucetAskedFor = mx; }
                    cb(noticeFaucetMessage(mx, err));
                });
            });
        });
    }

    // ---- 0.1.78: a sell is sent only when the wallet can send it (live 30 Nov 2026, 14:47-14:49 UTC) ----
    // A sweep sold 110.1 MxUSD in two parts. Part 2 started once part 1's lock had ONE confirmation, but a node spends
    // only coins 3 deep (GlobalParams.MINIMA_CONFIRM_DEPTH), so the change from the coin part 1 spent was not sendable
    // yet: "send: Insufficient funds.. you only have 95.68826522 require:110.092292". The wallet's `balance` SENDABLE is
    // exactly what `send` may spend (confirmed, simple-address coins), read on the channel the lock's send uses.
    var SENDABLE_POLL_MS = 10 * 1000, SENDABLE_WAIT_MS = 5 * 60 * 1000;
    var CONFIRM_POLL_MS = 5000, CONFIRM_TRIES = 24;
    var _later = function (fn, ms) { g.setTimeout(fn, ms); };   // the page only: Rhino has no timers and never sweeps

    /** cb(have|null): the wallet's sendable of tokenId exactly as the node states it (an empty answer is '0'); null
     *  when it cannot be read. */
    function sendableOf(tokenId, cb) {
        guarded(function (k) { M.cmdR('balance tokenid:' + tokenId, k); }, function (e, r) {
            if (e || !Array.isArray(r)) return cb(null);
            if (!r.length) return cb('0');
            var s = r[0] && r[0].sendable;
            cb(H.isDecimal(s) ? String(s) : null);
        });
    }
    /** have >= need, exact decimals (AX.dec, never floats); null when either is not a plain decimal. */
    function covers(have, need) {
        if (!H.isDecimal(have) || !H.isDecimal(need)) return null;
        return D.sub(have, need).charAt(0) !== '-';
    }
    function spendableWhy() {
        return 'Coins that arrived in the last 3 blocks — such as the change from a swap you just started — can be sent only once they have 3 confirmations (about 3 minutes).';
    }
    /** null when the wallet can send `need`, or its sendable cannot be read (an unreadable wallet never blocks a start;
     *  the node still refuses what it cannot send). Otherwise what the seller is told INSTEAD of starting. */
    function sellFundsRefusal(have, need, label) {
        if (have == null || covers(have, need) !== false) return null;
        return NOT_STARTED + 'Your wallet can send ' + have + ' ' + label + ' right now and this swap needs ' + need + ' ' + label + '. ' + spendableWhy();
    }

    /** Close a row the node DEFINITELY refused to lock (H.lock's refusal): the never-locked evidence event FIRST (the
     *  node's own words), then ERROR, as settle.finalizeIfNeverLocked does for an ETH lock. cb(). */
    function closeNeverLocked(hash, amount, refusal, cb) {
        DB.logEvent(hash, DB.EV_NEVER_LOCKED, 'minima', amount, 'the node refused the lock: ' + refusal, function (eL) {
            if (eL) { notifyChanged(); return cb(); }   // no evidence written → the row stays as it is
            DB.setSwapStatus(hash, DB.ST_ERROR, function () { notifyChanged(); cb(); });
        });
    }

    // ---- SELL: give active currency (Minima leg), receive ERC20 USDT ----
    function startSell(maker, sellMinima, symbol, buyTokenAmount, otc, cb) {
        if (!ready()) return cb(new Error('Not ready'));
        var small = takeMinRefusal(buyTokenAmount);
        if (small) return cb(new Error(small));
        var token = usdt();
        var reqToken = 'ETH:' + token.address;
        var actTok = TR.active().tokenId, actLabel = TR.active().coinLabel;
        gasForStart(false, function (noGas) {
        if (noGas) return cb(new Error(noGas));
        sendableOf(actTok, function (have) {
        var short = sellFundsRefusal(have, H.maybeGrain(sellMinima, actTok), actLabel);
        if (short) return cb(new Error(short));
        H.generateSecret(function (e, sec) {
            if (e) return cb(e);
            H.currentBlock(function (e2, block) {
                if (e2) return cb(e2);
                var timelock = block + H.TIMELOCK_BLOCKS;
                var swap = baseSwap(sec.hash, 'INITIATOR', 'MINIMA_TO_ERC20', actLabel, sellMinima, symbol, buyTokenAmount, maker.eth, timelock, true, null);
                recordStart(sec.hash, sec.secret, buyTokenAmount, reqToken, swap, function (eRec) {
                    if (eRec) return cb(eRec);
                    notifyChanged();
                    H.lock({
                        amount: sellMinima, requestAmount: buyTokenAmount, reqToken: token.address,
                        receiverPubkey: maker.mpk, ownerEthKey: C.ethAddr, hashlock: sec.hash,
                        timelockBlock: timelock, otc: otc ? 'TRUE' : 'FALSE', myPubkey: C.myMinimaPk, tokenId: actTok
                    }, function (eLock, txpowid, refusal) {
                        // unknown outcome (lost reply, timeout, pending approval, exception): the row stays open, as before
                        if (eLock && !refusal) return cb(eLock);
                        if (eLock) return closeNeverLocked(sec.hash, sellMinima, refusal, function () {
                            cb(new Error(NOT_STARTED + 'The node refused the lock: ' + refusal));
                        });
                        DB.logEvent(sec.hash, DB.EV_STARTED, 'minima', sellMinima, txpowid, function () { cb(null, sec.hash); });
                    });
                });
            });
        });
        });
        });
    }

    // ---- BUY: give ERC20 USDT, receive active currency (Minima leg) ----
    function startBuy(maker, symbol, sellTokenAmount, buyMinima, otc, cb) {
        if (!ready()) return cb(new Error('Not ready'));
        var small = takeMinRefusal(sellTokenAmount);
        if (small) return cb(new Error(small));
        var token = usdt();
        var reqMinima = D.grain6(buyMinima);                   // M1: quantize the request to the 6dp fillable grain
        var sellRaw = D.parseUnits(sellTokenAmount, token.decimals);   // USDT at 6dp
        var reqRaw = D.parseUnits(reqMinima, 18);              // requestAmount carried at 18dp (interop constant)
        var actLabel = TR.active().coinLabel;
        var o = ops();
        gasForStart(true, function (noGas) {
        if (noGas) return cb(new Error(noGas));
        minimaForNotice(function (noMinima) {
        if (noMinima) return cb(new Error(noMinima));
        ensureAllowance(o, token.address, sellRaw, function (eAllow, ok) {
            if (eAllow) return cb(eAllow);
            if (!ok) return cb(new Error('Approving USDT spend — try the buy again in ~30s'));
            H.generateSecret(function (e, sec) {
                if (e) return cb(e);
                ethChainNow(function (now) {
                    var timelock = now + Number(H.TIMELOCK_SECS);
                    var swap = baseSwap(sec.hash, 'INITIATOR', 'ERC20_TO_MINIMA', symbol, sellTokenAmount, actLabel, reqMinima, maker.mpk, timelock, false, EO.contractId(sec.hash));
                    recordStart(sec.hash, sec.secret, reqMinima, 'minima', swap, function (eRec) {
                        if (eRec) return cb(eRec);
                        notifyChanged();
                        o.newContract(C.myMinimaPk, maker.eth, sec.hash, BigInt(timelock), token.address, sellRaw, reqRaw, !!otc, function (eNc, txhash) {
                            if (eNc) return cb(eNc);
                            DB.logEvent(sec.hash, DB.EV_STARTED, 'ETH:' + token.address, sellTokenAmount, txhash, function () { cb(null, sec.hash); });
                        });
                    });
                });
            });
        });
        });
        });
    }

    /** Non-blocking allowance gate (approveIfReady semantics) — the SINGLE shared copy lives in AX.ethops so the
     *  taker engine and the maker responder can't each fire a duplicate MAX approve from independent pending maps. */
    function ensureAllowance(o, token, needed, cb) { EO.ensureAllowance(o, token, needed, cb); }

    /**
     * startLeg — the single fund-safety chokepoint for BOTH the single-swap path and every sweep leg (mirrors
     * native MainActivity.startLeg). Re-checks the maker is still live right before locking (a maker that switched
     * currency / withdrew publishes a no-liquidity tombstone → makerLive false; locking against it would strand the
     * leg to the ~2h refund; since 0.1.76 so does a maker whose order aged out: it stopped re-publishing), then
     * dispatches by direction. For BUYs it seals our hashlock to the maker after the USDT locks.
     * hooks = { makerLive(cb(live)), me:identity, myPublicId, onWithdrawn(), onNote(tag) }. makerLive answers from a
     * book scanned NOW (the page's book can be minutes old, and a sweep part can start minutes after its review).
     * cb(err, hash).
     */
    function startLeg(maker, symbol, sellMinima, minima, usdtAmt, hooks, cb) {
        hooks = hooks || {};
        if (!hooks.makerLive) return placeLeg(maker, symbol, sellMinima, minima, usdtAmt, hooks, cb);
        hooks.makerLive(function (live) {
            if (live) return placeLeg(maker, symbol, sellMinima, minima, usdtAmt, hooks, cb);
            if (hooks.onWithdrawn) hooks.onWithdrawn();
            cb(new Error('that market was just withdrawn — refreshing the book, try again in a moment'));
        });
    }
    function placeLeg(maker, symbol, sellMinima, minima, usdtAmt, hooks, cb) {
        if (sellMinima) {
            startSell(maker, minima, symbol, usdtAmt, false, cb);
        } else {
            startBuy(maker, symbol, usdtAmt, minima, false, function (e, hash) {
                if (e) return cb(e);
                cb(null, hash);                               // leg placed — report before the (async) handshake
                if (!hooks.me || !maker.cid) { if (hooks.onNote) hooks.onNote('buy-started-no-contact'); return; }
                var myPub = hooks.myPublicId || hooks.me.publicId();   // keep the sealed "from" consistent with the sender
                // Record WHO was told first: a maker notice is accepted only from this comms id (settle.onMakerNotice).
                noteTakeSent(hash, maker.cid, function () {
                    AX.take.send(hooks.me, maker.cid, myPub, hash, function (te) {
                        if (hooks.onNote) hooks.onNote(te ? ('buy-notify-failed:' + te.message) : 'buy-notified');
                    });
                });
            });
        }
    }

    /** Taker: remember which maker comms id I told about this lock — the only sender whose notice I accept
     *  (native SwapEngine.noteTakeSent, 0.1.84). Once per hash. cb(). */
    function noteTakeSent(hash, makerPublicId, cb) {
        cb = cb || function () {};
        if (!hash || !makerPublicId) return cb();
        DB.hasEvent(hash, DB.EV_TAKE_SENT, function (e, have) {
            if (e || have) return cb();
            DB.logEvent(hash, DB.EV_TAKE_SENT, '', '', String(makerPublicId), function () { cb(); });
        });
    }

    // ---- confirmMyLock: is MY first leg visible on-chain yet? (gates the next sweep leg / halts on a dropped leg) ----
    function normKey(pk) { return H.normKey(pk); }
    function isMyPublishKey(pk) { return C && C.myMinimaPk && normKey(pk) === normKey(C.myMinimaPk); }
    function sameHash(a, b) {
        if (!a || !b) return false;
        a = String(a).replace(/^0x/i, ''); b = String(b).replace(/^0x/i, '');
        return a !== '' && a.toLowerCase() === b.toLowerCase();
    }
    function confirmMyLock(hash, myLegIsMinima, cb) {
        if (myLegIsMinima) {
            H.scanByHash(hash, 1, HTLC_SCAN_DEPTH, function (e, arr) {
                if (e) return cb(false);
                for (var i = 0; i < arr.length; i++) {
                    var c = arr[i];
                    if (c && isMyPublishKey(H.stateAt(c, 0)) && sameHash(H.stateAt(c, 5), hash)) return cb(true);
                }
                cb(false);
            });
        } else {
            ops().getContract(EO.contractId(hash), function (e, c) { cb(!e && !!c && c.amount != null && c.amount > 0n); });
        }
    }

    // ---- the SELL sweep (moved here from app.js in 0.1.78 so it can be tested; the page drives it) ----
    /** Poll confirmMyLock until the leg is on-chain, at most CONFIRM_TRIES x CONFIRM_POLL_MS (~2 min). cb(confirmed). */
    function pollConfirm(hash, cb) {
        var tries = 0;
        (function loop() {
            AX.engine.confirmMyLock(hash, true, function (found) {
                if (found) return cb(true);
                if (++tries > CONFIRM_TRIES) return cb(false);
                _later(loop, CONFIRM_POLL_MS);
            });
        })();
    }
    /** Poll the wallet's sendable of tokenId every SENDABLE_POLL_MS until it covers need, for at most SENDABLE_WAIT_MS.
     *  onWait(have) on each short read. cb(true) when covered; cb(false, have) on timeout (have = the last figure the
     *  node gave, null when it could not be read). */
    function waitSendable(tokenId, need, onWait, cb) {
        var until = _now() + SENDABLE_WAIT_MS;
        (function check() {
            sendableOf(tokenId, function (have) {
                if (have != null && covers(have, need) !== false) return cb(true);
                if (_now() >= until) return cb(false, have);
                onWait(have);
                _later(check, SENDABLE_POLL_MS);
            });
        })();
    }
    /**
     * Lock a sell plan's parts one at a time. Part N+1 starts only once part N's lock is on-chain (confirmMyLock) AND,
     * since 0.1.78, the wallet's sendable covers part N+1 — the change from part N's coin is spendable only 3 blocks
     * deep. A wait longer than SENDABLE_WAIT_MS STOPS the sweep and says exactly what was sent and why the rest was not.
     * legs = [{maker, minima, usdt}], hooksFor(leg) → startLeg hooks, say(text) for every status line. A partial sweep
     * is safe: nothing is sent after a stop.
     */
    function sweepSell(legs, hooksFor, say) {
        var n = legs.length, tok = TR.active().tokenId, label = TR.active().coinLabel;
        function notSent(i) { return n - i === 1 ? 'part ' + n + ' was' : 'parts ' + (i + 1) + '–' + n + ' were'; }
        (function part(i) {
            if (i >= n) return say('✓ Sweep done — ' + n + '/' + n + ' parts locked.');
            var leg = legs[i], need = H.maybeGrain(leg.minima, tok);
            function go() {
                say('Locking part ' + (i + 1) + '/' + n + '…');
                AX.engine.startLeg(leg.maker, 'USDT', true, leg.minima, leg.usdt, hooksFor(leg), function (err, hash) {
                    if (err) return say('Sweep stopped at part ' + (i + 1) + ': ' + err.message);
                    // an unconfirmed coin must never be raced by the next unpinned lock (double-select): STOP if it lags
                    pollConfirm(hash, function (confirmed) {
                        if (confirmed) return part(i + 1);
                        say('Locked ' + (i + 1) + '/' + n + ' parts — part ' + (i + 1) + ' is still confirming; remaining parts not sent. Try again shortly.');
                    });
                });
            }
            if (i === 0) return go();   // part 1: startSell's own pre-check refuses what the wallet cannot send
            var told = false;
            waitSendable(tok, need, function (have) {
                if (told) return; told = true;
                say('Part ' + i + '/' + n + ' locked. Waiting for your wallet to be able to send part ' + (i + 1) + ' (have '
                    + (have == null ? 'an unreadable balance' : have + ' ' + label) + ', need ' + need + ' ' + label + ')…');
            }, function (ok, have) {
                if (ok) return go();
                say('Sweep stopped: ' + i + ' of ' + n + ' parts sent; ' + notSent(i) + ' NOT sent. '
                    + (have == null
                        ? 'Your wallet balance could not be read for ' + (SENDABLE_WAIT_MS / 60000) + ' minutes.'
                        : 'The change from the earlier parts had not become spendable within ' + (SENDABLE_WAIT_MS / 60000)
                            + ' minutes: have ' + have + ' ' + label + ', need ' + need + ' ' + label + '. ' + spendableWhy())
                    + ' Start the rest again once your balance shows it.');
            });
        })(0);
    }

    /** Instigator: execute an AGREED OTC deal — lock leg 1 (otc=TRUE) in the direction the deal side implies.
     *  side SELL (LP sells mxUSDT → I BUY): lock USDT. side BUY (LP buys mxUSDT → I SELL): lock mxUSDT. cb(err, hash). */
    function executeOtc(deal, cb) {
        var lp = { mpk: deal.peerMinimaPk, eth: deal.peerEthAddr, cid: deal.peerCommsId };
        var usdt = D.mulFloor(deal.amount, deal.price, 6);   // USDT = amount × price, floored to the 6dp grain
        if (deal.side === 'SELL') startBuy(lp, 'USDT', usdt, deal.amount, true, cb);
        else startSell(lp, deal.amount, 'USDT', usdt, true, cb);
    }

    AX.engine = {
        configure: configure, ready: ready,
        startSell: startSell, startBuy: startBuy, startLeg: startLeg, executeOtc: executeOtc,
        confirmMyLock: confirmMyLock, ensureAllowance: ensureAllowance, noteTakeSent: noteTakeSent,
        sweepSell: sweepSell, waitSendable: waitSendable, sendableOf: sendableOf, sellFundsRefusal: sellFundsRefusal,
        SENDABLE_POLL_MS: SENDABLE_POLL_MS, SENDABLE_WAIT_MS: SENDABLE_WAIT_MS,
        _setLater: function (fn) { _later = fn || function (f, ms) { g.setTimeout(f, ms); }; },
        startGasLimit: startGasLimit, startGasShortfall: startGasShortfall, takeMinRefusal: takeMinRefusal,
        noticeFunds: noticeFunds, noticeWaitMessage: noticeWaitMessage, noticeFaucetMessage: noticeFaucetMessage,
        faucetError: faucetError, FAUCET_API: FAUCET_API, FAUCET_AGAIN_MS: FAUCET_AGAIN_MS,
        _resetFaucet: function () { faucetAskedAt = 0; faucetAskedFor = null; },
        _setNow: function (fn) { _now = fn; EO._setNow(fn); }, _resetApprovals: function () { EO._resetApprovals(); },
        MAX_UINT: MAX_UINT, HTLC_SCAN_DEPTH: HTLC_SCAN_DEPTH
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
