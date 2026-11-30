/**
 * ethtx — signs + broadcasts a legacy (EIP-155) Ethereum tx via ethrpc, a faithful port of native EthTx.java.
 *
 * Per-address nonce serializer (F1): a market sweep fires several ETH locks back-to-back and the poll loop can
 * issue a claim/withdraw concurrently; the RPC "pending" count lags a just-broadcast tx, so two sends would read
 * the SAME nonce and one is silently dropped. Native holds a per-address lock across read→sign→broadcast→commit;
 * here — callbacks, no threads — we get the same atomicity with a per-address JOB QUEUE (one send in flight per
 * address). We hand out strictly-increasing nonces and SELF-HEAL a dropped own-tx by falling back to "pending"
 * once it has sat stuck-behind us for STALE_MS. A false heal is fund-safe: it's an RBF of an in-flight nonce — if
 * the original is fine it wins and the heal-send is rejected ("nonce too low"), so send() errors and nothing is
 * committed. F5: floor the gasPrice at base fee +12.5% + a 0.2 gwei tip so a stale value can't sit below a risen base fee and hang (0.1.40: was 2× base — over-reserved ~4× and starved new wallets).
 * Cross-instance (UI vs service) handoff still relies on a fresh "pending" at cold start.
 * Requires AX.ethrpc, AX.eth (signLegacyTx), AX.flow. Attaches to AX.ethtx.
 */
(function (g) {
    'use strict';
    var AX = g.AX = g.AX || {};

    var FALLBACK_GAS_PRICE = 1000000000n;   // 1 gwei (only used when eth_gasPrice returns ≤0)
    var PRIORITY_TIP_WEI = 200000000n;      // 0.2 gwei tip on the base-fee floor
    var STALE_MS = 120000;
    // Hard fee ceiling, checked AFTER the headroom and the base-fee floor, BEFORE signing: eth_gasPrice and the base fee
    // come from an RPC endpoint, and an absurd quote (hostile or broken) would otherwise be signed as is: gasLimit x
    // gasPrice can be the whole ETH balance. 8000 gwei sits just above the highest price the desktop host itself can
    // produce (its ETH_MAX_GAS_PRICE anchor cap of 5000 gwei x High tier 170% / 1.2 x 9/8 = 7968.749999999 gwei) and
    // ~5x the native app's 1500 gwei cap, so no real fee spike blocks a claim or refund near its deadline; above it the
    // send is refused with ETH_FEE_REFUSED (nothing signed, nonce untouched) and the caller's retry/notice path shows it.
    var MAX_GAS_PRICE_WEI = 8000000000000n;   // 8000 gwei

    // address → { st:{next,syncAtMs,unk}, q:[jobs], busy:bool }. next=-1 means cold (read "pending"). unk (0.1.84) =
    // { nonce, raw, at } — the newest attempt whose broadcast outcome is UNKNOWN, its signed bytes kept to re-broadcast.
    var ADDR = {};
    var _now = function () { return Date.now(); };   // seam for tests

    // Cross-instance broadcast lock (wired at boot via useLock). Unwired → no lock (per-instance queue + F1 only).
    var _acquire = null, _release = null;
    function useLock(acquireFn, releaseFn) { _acquire = acquireFn; _release = releaseFn; }
    function acquire(cb) { if (_acquire) _acquire(cb); else cb(true); }
    function release(cb) { if (_release) _release(cb); else cb(); }
    function busyErr() { var e = new Error('ETH_BUSY: another instance is broadcasting — retry'); e.busy = true; e.notSent = true; return e; }

    // 0.1.83 (live 30 Nov 2026: a maker's USDT counter-leg failed, its row stayed LOCKED and was never retried): every
    // send error says whether the tx PROVABLY went nowhere. err.notSent = true: it failed before eth_sendRawTransaction,
    // or EVERY endpoint answered the broadcast with one of these refusals (a refused tx is in no pool). Anything else (a
    // lost or non-JSON answer, "already known", an ambiguous error) MAY have been broadcast: err.nonce and err.txHash name
    // the attempt, and its signed bytes are kept and re-broadcast before the next send (0.1.84, see doSend).
    // 0.1.84 (review of 0.1.83, B1): a JSON-RPC refusal that proves the endpoint did not take the tx is "not accepted",
    // not "unknown": rate limiting (429 / Too Many Requests), nonce too high, a fee over the node's cap, gas limits,
    // a malformed tx, a method the endpoint does not serve. "nonce too high" in particular was self-reinforcing: a gap
    // made every later send "unknown", which skipped yet another nonce.
    var REFUSED = new RegExp(['nonce too low', 'nonce too high', 'replacement transaction underpriced', 'insufficient funds', 'overdraft',
        'intrinsic gas too low', 'gas limit', 'transaction underpriced', 'less than block base fee', 'fee too low', 'invalid sender',
        'tx fee \\(.*\\) exceeds', 'exceeds the configured cap', 'rate.?limit', 'too many requests', '\\b429\\b', 'malformed', 'rlp',
        'could not decode', 'invalid transaction', 'method not found', 'not allowed', 'not supported', 'not available'].join('|'), 'i');
    var SLOT_TAKEN = /nonce too low|replacement transaction underpriced/i, KNOWN = /already known|known transaction|already imported/i;
    function notSent(e) { e.notSent = true; return e; }
    function refusedByAll(e) {
        var r = e && e.rejectedByAll;
        if (!r || !r.length) return false;
        for (var i = 0; i < r.length; i++) if (!REFUSED.test(r[i]) || KNOWN.test(r[i])) return false;
        return true;
    }
    function txHashOf(raw) { try { return '0x' + AX.hex.to(AX.eth.keccakBytes(AX.hex.from(raw))); } catch (e) { return ''; } }

    function slot(address) {
        return ADDR[address] || (ADDR[address] = { st: { next: -1, syncAtMs: 0, unk: null }, q: [], busy: false });
    }
    /** Forget all cached nonce state — call on a chain/endpoint switch so we cold-start from the new node. */
    function resetAll() { ADDR = {}; }

    /**
     * send(rpc, privHex, address, chainId, to, data, value, gasLimit, cb(err, txHash)). value/gasLimit are
     * BigInt (value may be null → 0). Serialised per address: concurrent calls queue and run one at a time.
     */
    function send(rpc, privHex, address, chainId, to, data, value, gasLimit, cb) {
        var s = slot(address);
        s.q.push({ rpc: rpc, privHex: privHex, address: address, chainId: chainId, to: to, data: data,
            value: value == null ? 0n : value, gasLimit: gasLimit, cb: AX.flow.once(cb) });
        pump(s);
    }

    function pump(s) {
        if (s.busy) return;
        var job = s.q.shift();
        if (!job) return;
        s.busy = true;
        // once(): a double-fired RPC callback inside doSend must NOT release the queue twice (which would let two
        // jobs run concurrently and read the same nonce) — the exact collision the serializer exists to prevent.
        doSend(s.st, job, AX.flow.once(function (err, hash) {
            s.busy = false;
            job.cb(err, hash);
            pump(s);                 // drain the next queued send for this address
        }));
    }

    function doSend(st, job, done) {
        var rpc = job.rpc, alloc, newNext, newSync;
        rpc.getTransactionCount(job.address, function (e1, pendingBig) {
            if (e1) return done(notSent(e1));
            var pending = Number(pendingBig), now = _now();
            if (st.next < 0 || pending >= st.next) {          // cold | in-sync | external tx advanced us
                alloc = pending; newNext = pending + 1; newSync = now;
            } else if (now - st.syncAtMs >= STALE_MS) {       // stuck behind too long → our tx dropped → HEAL
                alloc = pending; newNext = pending + 1; newSync = now;
            } else {                                          // pending just lagging our broadcast → keep counting
                alloc = st.next; newNext = st.next + 1; newSync = st.syncAtMs;
            }
            var u = st.unk;
            if (u && pending > u.nonce) st.unk = u = null;    // the chain is past it: in a pool or mined (ours or not)
            if (!u) return price();
            // 0.1.84 (B1): an earlier attempt's outcome is unknown and the chain has not passed its nonce. If it never
            // reached a node it is a GAP: everything signed above it would queue behind it and never mine (the time-
            // critical withdraw that reveals a secret, a refund, a counter-leg). Re-broadcast THOSE SAME BYTES first:
            // the same transaction, so it cannot pay twice; accepted / "already known" = the gap is filled, sign above it.
            rpc.sendRawTransaction(u.raw, function (eR, hR) {
                var inPool = (!eR && hR && String(hR).indexOf('0x') === 0) || (eR && KNOWN.test(String(eR.message)));   // any endpoint has it
                if (inPool) return above();
                if (eR && refusedByAll(eR) && eR.rejectedByAll.some(function (m) { return SLOT_TAKEN.test(m); })) { st.unk = null; return above(); }
                if (_now() - u.at >= STALE_MS) {
                    // the bytes did not go in for STALE_MS since the attempt first failed: the existing stale-nonce recovery
                    // takes the slot (a new tx at that nonce; if the old one still surfaces, exactly one of the two mines)
                    st.unk = null; alloc = pending; newNext = pending + 1; newSync = _now();
                    return price();
                }
                var ge = new Error('ETH_GAP: an earlier Ethereum transaction (nonce ' + u.nonce + ', tx ' + txHashOf(u.raw)
                    + ') may not have reached the network and was re-sent without a clear answer (' + (eR ? eR.message : 'no tx hash') + '). '
                    + 'Nothing new was signed, so nothing can queue behind it; retried on the next pass, at most '
                    + Math.round(STALE_MS / 1000) + ' s after the first failure.');
                ge.notSent = true; ge.gap = true;
                done(ge);
            });
            /** The re-broadcast attempt is in a pool (or its slot is spent): this send signs strictly above it. */
            function above() {
                if (alloc <= u.nonce) { alloc = u.nonce + 1; newNext = alloc + 1; }
                price();
            }
        });
        function price() {
            rpc.gasPrice(function (e2, gp0) {
                if (e2) return done(notSent(e2));
                rpc.baseFeePerGasOrZero(function (_e3, baseFee) {
                    var gp = priced(gp0, baseFee);
                    if (gp <= MAX_GAS_PRICE_WEI) return sign(gp);
                    // One endpoint's word is not enough to refuse a claim/refund near its deadline, nor to sign an
                    // absurd fee: ask two OTHER endpoints of the fallback list and take the median of the three.
                    requote(rpc, gp, function (median, quotes) {
                        if (median !== null && median <= MAX_GAS_PRICE_WEI) return sign(median);
                        var fe = new Error('ETH_FEE_REFUSED: the Ethereum RPC quoted a gas price of ' + gp.toString() + ' wei'
                            + (quotes ? ' (median with two other endpoints ' + median.toString() + ' wei; quotes ' + quotes + ')' : ' and no two other endpoints answered a re-quote')
                            + ', above the ' + MAX_GAS_PRICE_WEI.toString() + ' wei (8000 gwei) safety ceiling. Nothing was signed or sent. '
                            + 'No real network prices this high: check or change the ETH RPC endpoint.');
                        fe.feeRefused = true; fe.notSent = true;
                        done(fe);
                    });
                });
            });
            /** Never hand nonce n out again (it is taken, or may hold a tx of ours). 0.1.84: the heal clock is NOT restarted
             *  (it was set to now on every failure, so repeated failures postponed the STALE_MS heal for ever): it keeps the
             *  value this send's allocation computed (now only when it allocated from an in-sync or healed "pending"). */
            function skip(n) { if (st.next < n + 1) st.next = n + 1; st.syncAtMs = newSync; }
            function sign(gp) {
                var raw;
                try {
                    raw = AX.eth.signLegacyTx(
                        { nonce: alloc, gasPriceWei: gp, gasLimit: job.gasLimit, to: job.to, value: job.value, data: job.data },
                        job.privHex, job.chainId);
                } catch (e) { return done(notSent(e)); }
                // Cross-instance lock (if wired): serialise the actual broadcast with the OTHER instance so the
                // UI + service never clash a nonce on the shared wallet. On contention → a BUSY error (the caller
                // retries next cycle, no worse than F1). The lock is released regardless of the broadcast outcome.
                acquire(function (won) {
                    if (!won) return done(busyErr());
                    rpc.sendRawTransaction(raw, function (e4, txHash) {
                        release(function () {
                            if (e4 && refusedByAll(e4)) {
                                // refused everywhere: nothing went out. A taken slot (another instance's tx, or a lagging
                                // "pending" read) is skipped from now on instead of being refused again until the heal.
                                if (e4.rejectedByAll.some(function (m) { return SLOT_TAKEN.test(m); })) skip(alloc);
                                return done(notSent(e4));
                            }
                            if (e4 || !txHash || String(txHash).indexOf('0x') !== 0) {   // MAY have gone out
                                var eu = e4 || new Error('send failed: ' + txHash);
                                skip(alloc); eu.nonce = alloc; eu.txHash = txHashOf(raw);
                                // keep the bytes: the next send re-broadcasts them first (an older unknown below this one was
                                // accepted on its own re-broadcast, or this send would not have been signed)
                                st.unk = { nonce: alloc, raw: raw, at: _now() };
                                return done(eu);
                            }
                            st.next = newNext; st.syncAtMs = newSync;    // commit ONLY after a successful broadcast
                            done(null, txHash);
                        });
                    });
                });
            }
        }
    }

    /** The price a send signs: +12.5% headroom on the quote, floored at base fee +12.5% + tip (F5). 0.1.40: was 2× base
     *  — the old floor with a fixed 500k gas limit forced a near-empty node-derived wallet to pre-hold ~0.0005 ETH for a
     *  ~0.00005 ETH op, so new users' swaps silently mutual-refunded. */
    function priced(gp, baseFee) {
        if (!(gp > 0n)) gp = FALLBACK_GAS_PRICE;
        gp = (gp * 9n) / 8n;
        if (baseFee > 0n) { var floor = (baseFee * 9n) / 8n + PRIORITY_TIP_WEI; if (gp < floor) gp = floor; }
        return gp;
    }
    /** Re-quote an over-ceiling price on two OTHER endpoints of the existing fallback list (in list order, skipping the
     *  one that quoted; the list itself is shared with three other copies and never changed here), each priced exactly
     *  as doSend prices. cb(median of the three as BigInt, 'a, b, c' wei) — or cb(null) when fewer than two answered. */
    function requote(rpc, first, cb) {
        if (!rpc || typeof rpc.callOn !== 'function' || !AX.ethrpc) return cb(null, '');
        var eps = AX.ethrpc.FALLBACKS.filter(function (u) { return u !== rpc.url; }), got = [first], i = 0;
        (function next() {
            if (got.length === 3) {
                var sorted = got.slice().sort(function (a, b) { return a < b ? -1 : a > b ? 1 : 0; });
                return cb(sorted[1], got.join(', '));
            }
            if (i >= eps.length) return cb(null, '');
            var ep = eps[i++];
            rpc.callOn(ep, 'eth_gasPrice', [], function (e, r) {
                var q; try { q = e || r == null || r === '' ? null : AX.ethrpc.hexToBig(r); } catch (x) { q = null; }
                if (q === null) return next();
                rpc.callOn(ep, 'eth_getBlockByNumber', ['latest', false], function (e2, blk) {
                    var bf = 0n;
                    try { if (!e2 && blk && typeof blk === 'object' && blk.baseFeePerGas) bf = AX.ethrpc.hexToBig(blk.baseFeePerGas); } catch (x2) { bf = 0n; }
                    got.push(priced(q, bf)); next();
                });
            });
        })();
    }

    AX.ethtx = { send: send, priced: priced, resetAll: resetAll, useLock: useLock, _setNow: function (fn) { _now = fn; }, STALE_MS: STALE_MS, MAX_GAS_PRICE_WEI: MAX_GAS_PRICE_WEI };
})(typeof globalThis !== 'undefined' ? globalThis : this);
