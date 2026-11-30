/**
 * order — port of native swap/Order.java. The maker's advertised order: two-sided ladder per traded symbol
 * ("USDT"), wire-serialised as the signed state[99] blob. Byte-parity with native is an interop anchor, INCLUDING
 * the naming inversion: scalar `buy` = best ASK (maker SELLS mxUSDT, higher price), `sell` = best BID (maker BUYS
 * mxUSDT, lower); `bids` pair with `sell`, `asks` with `buy`. Attaches to AX.order.
 */
(function (g) {
    'use strict';
    var AX = g.AX = g.AX || {};
    var SYM = 'USDT';
    var MAX_LEVELS = 6;
    // The owner's trade limits (30 Nov 2026: "1 dollar minimum execution, $5 minimum market"), in USDT, as exact
    // decimal strings. MAKE_FLOOR_USD: a book level worth less is not published by its maker and is not shown to, nor
    // routed to by, takers. TAKE_MIN_USD: a swap worth less is not started by a taker and is declined by a maker.
    var MAKE_FLOOR_USD = '5', TAKE_MIN_USD = '1';

    function level(p, a) { return { p: Number(p), a: Number(a) }; }
    function pair(enable, buy, sell, min) {
        return { en: !!enable, buy: Number(buy) || 0, sell: Number(sell) || 0, min: Number(min) || 0, bids: [], asks: [] };
    }

    /** A fresh empty order for identity `id` (used for a tombstone / disarmed responder). */
    function make() {
        return {
            mpk: '', eth: '', cid: '', ts: 0, minimaAvail: 0, usdtAvail: 0,
            signerPk: '', coinid: '', pairs: {}
        };
    }

    function finite(v) { return (isFinite(v) && v > 0) ? v : 0; }
    /** MA-19: a non-empty hex string (optional 0x). Local copy so ingest validation has no load-order dependency. */
    function isHex(v) {
        if (v == null) return false;
        var s = String(v).trim().replace(/^0x/i, '');
        return s.length > 0 && /^[0-9a-fA-F]+$/.test(s);
    }

    // ---- worth in USDT: exact decimal math (AX.dec, resolved at call time), never a float product. A float gate once
    //      declined exactly-priced takes by 4 femto-USDT (0.1.38); these limits compare the same way. ----
    /** A number or string as a plain decimal string (no sign, no exponent), else null. */
    function plainDec(v) { var s = String(v == null ? '' : v).trim(); return /^[0-9]+(\.[0-9]+)?$/.test(s) ? s : null; }
    function decGte(a, b) { return AX.dec.sub(a, b).charAt(0) !== '-'; }
    /** USDT a level is worth as its maker's published balance backs it, truncated to 6 dp: a bid pays USDT,
     *  min(size × price, usdtAvail); an ask sells coins, min(size, minimaAvail) × price. '0' when any figure is not a
     *  plain decimal (a value in exponent form is below 1e-6 or above 1e21: dust or absurd, so it is never shown). */
    function levelWorth(o, l, bid) {
        var D = AX.dec, p = plainDec(l && l.p), a = plainDec(l && l.a), bal = plainDec(bid ? o.usdtAvail : o.minimaAvail);
        if (!p || !a || !bal) return '0';
        if (bid) { var w = D.mulFloor(a, p, 6), u = D.floorDp(bal, 6); return decGte(w, u) ? u : w; }
        return D.mulFloor(decGte(a, bal) ? bal : a, p, 6);
    }
    function meetsMakeFloor(o, l, bid) { return decGte(levelWorth(o, l, bid), MAKE_FLOOR_USD); }
    /** The USDT side of a swap truncated to 6 dp, trailing zeros removed ('0' when it is not a plain decimal). */
    function usdWorth(usdt) { var s = plainDec(usdt); return s ? AX.dec.floorDp(s, 6) : '0'; }
    function meetsTakeMin(usdt) { return decGte(usdWorth(usdt), TAKE_MIN_USD); }

    // ---- effective levels: enable-aware; a disabled pair advertises NOTHING (this is how a tombstone works).
    //      Every taker path (book rows, best-maker quote, sweep planner, makerLive) reads levels through these, so a
    //      level under MAKE_FLOOR_USD is neither shown nor routed to, from any maker, old or new. ----
    function effectiveBids(o, sym) {
        var p = o.pairs[sym];
        if (!p || !p.en) return [];
        var lv = p.bids.length ? p.bids : (p.sell > 0 ? [level(p.sell, o.usdtAvail > 0 ? o.usdtAvail / p.sell : 0)] : []);
        return lv.filter(function (l) { return meetsMakeFloor(o, l, true); });
    }
    function effectiveAsks(o, sym) {
        var p = o.pairs[sym];
        if (!p || !p.en) return [];
        var lv = p.asks.length ? p.asks : (p.buy > 0 ? [level(p.buy, o.minimaAvail)] : []);
        return lv.filter(function (l) { return meetsMakeFloor(o, l, false); });
    }
    /** Maker side: remove every level worth under MAKE_FLOOR_USD as this order's own balances back it, and re-derive
     *  the best-price scalars so an emptied side cannot come back as a synthetic whole-balance level. Returns how
     *  many levels were removed. */
    function dropUnderMakeFloor(o) {
        var n = 0;
        for (var sym in o.pairs) {
            var p = o.pairs[sym], before = p.bids.length + p.asks.length;
            p.bids = p.bids.filter(function (l) { return meetsMakeFloor(o, l, true); });
            p.asks = p.asks.filter(function (l) { return meetsMakeFloor(o, l, false); });
            n += before - p.bids.length - p.asks.length;
            p.sell = p.bids.length ? p.bids[0].p : 0;
            p.buy = p.asks.length ? p.asks[0].p : 0;
        }
        return n;
    }
    function hasLiquidity(o) {
        for (var sym in o.pairs) if (effectiveBids(o, sym).length || effectiveAsks(o, sym).length) return true;
        return false;
    }

    // ---- sanitize a pair: valid levels only, bids price-DESC / asks price-ASC (best first), ≤ MAX_LEVELS,
    //      derive the legacy best-price scalars. ----
    function validLevel(l) { return l && isFinite(l.p) && l.p > 0 && isFinite(l.a) && l.a > 0; }
    function sanitizePair(p) {
        p.bids = p.bids.filter(validLevel).sort(function (a, b) { return b.p - a.p; }).slice(0, MAX_LEVELS);
        p.asks = p.asks.filter(validLevel).sort(function (a, b) { return a.p - b.p; }).slice(0, MAX_LEVELS);
        p.sell = p.bids.length ? p.bids[0].p : 0;   // best (highest) bid
        p.buy = p.asks.length ? p.asks[0].p : 0;    // best (lowest) ask
    }
    function sanitize(o) { for (var sym in o.pairs) sanitizePair(o.pairs[sym]); return o; }

    /** Trim a pair's advertised ask ladder to its first k (best-price) tranches — a maker must never advertise
     *  a tranche its free balance can't back (native Order.trimAsks). If trimmed to nothing, ALSO clear the
     *  legacy best-ask scalar — else effectiveAsks would resurrect a synthetic single ask for the whole balance,
     *  exactly the unbacked tranche being avoided. */
    function trimAsks(p, k) {
        if (!p || !p.asks.length || k < 0) return;
        while (p.asks.length > k) p.asks.pop();
        if (!p.asks.length) p.buy = 0;
    }

    // ---- wire codec (exact native field names + inversion) ----
    function toJson(o) {
        var pairs = {};
        for (var sym in o.pairs) {
            var p = o.pairs[sym], j = { en: p.en, buy: p.buy, sell: p.sell, min: p.min };
            if (p.bids.length) j.bids = p.bids.map(function (l) { return { p: l.p, a: l.a }; });
            if (p.asks.length) j.asks = p.asks.map(function (l) { return { p: l.p, a: l.a }; });
            pairs[sym] = j;
        }
        // HTLC v1.3 (review 7 Nov, mirror of APK 0.2.6): asks this maker answers only for v1.3 takers travel as bal.m13 with
        // bal.m 0, so an older client (no funds = no asks) never offers a take this maker would decline.
        var bal = o.asksNeedHtlc13 ? { m: 0, m13: o.minimaAvail, u: o.usdtAvail } : { m: o.minimaAvail, u: o.usdtAvail };
        return { mpk: o.mpk, eth: o.eth, cid: o.cid, ts: o.ts, bal: bal, pairs: pairs };
    }
    function fromJson(j) {
        var o = make();
        o.mpk = j.mpk || ''; o.eth = j.eth || ''; o.cid = j.cid || ''; o.ts = Number(j.ts) || 0;
        // MA-19 (defence in depth): the Ed25519 signature proves AUTHORSHIP, not well-formedness. Blank a non-hex
        // mpk/eth so a hostile maker can't smuggle a node-command-injecting string through to htlc.lock. A blanked
        // key makes the order un-tradeable, not fatal.
        if (o.mpk && !isHex(o.mpk)) o.mpk = '';
        if (o.eth && !isHex(o.eth)) o.eth = '';
        if (j.bal) {
            o.asksNeedHtlc13 = j.bal.m13 != null;
            o.minimaAvail = finite(Number(o.asksNeedHtlc13 ? j.bal.m13 : j.bal.m)); o.usdtAvail = finite(Number(j.bal.u));
        }
        var jp = j.pairs || {};
        for (var sym in jp) {
            var v = jp[sym], p = pair(v.en, v.buy, v.sell, v.min);
            if (v.bids) for (var i = 0; i < v.bids.length; i++) p.bids.push(level(v.bids[i].p, v.bids[i].a));
            if (v.asks) for (var k = 0; k < v.asks.length; k++) p.asks.push(level(v.asks[k].p, v.asks[k].a));
            o.pairs[sym] = p;
        }
        return o;
    }

    /** Canonical signed bytes = JSON.stringify(toJson(o)) — the blob in state[99] the signature covers. */
    function canonicalJson(o) { return JSON.stringify(toJson(o)); }

    AX.order = {
        SYM: SYM, MAX_LEVELS: MAX_LEVELS, make: make, level: level, pair: pair, finite: finite,
        MAKE_FLOOR_USD: MAKE_FLOOR_USD, TAKE_MIN_USD: TAKE_MIN_USD, levelWorth: levelWorth, meetsMakeFloor: meetsMakeFloor,
        usdWorth: usdWorth, meetsTakeMin: meetsTakeMin, dropUnderMakeFloor: dropUnderMakeFloor,
        effectiveBids: effectiveBids, effectiveAsks: effectiveAsks, hasLiquidity: hasLiquidity,
        sanitize: sanitize, sanitizePair: sanitizePair, trimAsks: trimAsks,
        toJson: toJson, fromJson: fromJson, canonicalJson: canonicalJson
    };
})(typeof globalThis !== 'undefined' ? globalThis : this);
