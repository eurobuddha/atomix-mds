/**
 * AtomiX-MDS test harness — loads the vendored globals + app modules into ONE isolated VM context that mimics the
 * Rhino/MDS environment (no require, no module, no Node built-ins beyond the primitives Rhino provides), then runs
 * every test file against it. This is the closest we can get to Rhino without a live node, and it asserts the
 * production modules (not the spike copies) reproduce the native interop vectors byte-for-byte.
 *
 * Run: node test/run.js
 */
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// A minimal sandbox: the JS primitives Rhino exposes. Deliberately NO require / module / process / Buffer /
// TextEncoder / WebAssembly — if a module needs one of those it will fail here exactly as it would in Rhino.
const sandbox = {
    Uint8Array, Int8Array, Uint32Array, ArrayBuffer, DataView, Array, Object, Math, Date, JSON,
    Error, TypeError, RangeError, parseInt, parseFloat, isNaN, isFinite, String, Number, Boolean, Symbol,
    Map, Set, BigInt, Function, RegExp, encodeURIComponent, decodeURIComponent
};
sandbox.globalThis = sandbox;
const ctx = vm.createContext(sandbox);

// Load order: vendored crypto globals, then hex, then the modules that depend on them.
const FILES = [
    'lib/rhino_shim.js',
    'vendor/nacl.js', 'vendor/blake.js', 'vendor/sha256.js', 'vendor/sha512.js', 'vendor/sha3.js', 'vendor/elliptic.js',
    'lib/hex.js', 'lib/flow.js', 'crypto/ax_sodium.js', 'crypto/ax_eth.js', 'lib/abi.js', 'lib/decimal.js', 'lib/identity.js', 'lib/trading.js',
    'lib/signgate.js', 'lib/mdsw.js', 'lib/htlc.js', 'lib/prng.js', 'lib/boot.js', 'lib/order.js', 'lib/orderbook.js', 'lib/fmt.js', 'lib/ethhtlc.js',
    'lib/ethrpc.js', 'lib/ethtx.js', 'lib/ethops.js', 'lib/wallet.js', 'lib/inspect.js', 'lib/identitywatch.js', 'lib/swapdb.js', 'lib/market.js', 'lib/take.js', 'lib/swapplan.js', 'lib/engine.js', 'lib/settle.js', 'lib/peg.js', 'lib/responder.js', 'lib/maker.js', 'lib/otc.js'
];
for (const f of FILES) {
    try { vm.runInContext(read(f), ctx, { filename: f }); }
    catch (e) { console.error('LOAD FAILED (Rhino-incompatible?):', f, '\n', e); process.exit(1); }
}

// Wire a PRNG for seal() (Rhino/MDS supplies node-random; here we use Node crypto — same interface).
const nodeCrypto = require('crypto');
vm.runInContext('AX.sodium.setPRNG(__fill)', Object.assign(ctx, { __fill: (x, n) => { const b = nodeCrypto.randomBytes(n); for (let i = 0; i < n; i++) x[i] = b[i]; } }));

// Test seam (0.1.91): the mocks keep swap rows behind stubbed getSwap/upsertSwap. insertSwapIfAbsent is ONE atomic SQL
// insert in production; while a test has stubbed upsertSwap it is emulated on those stubs with the same contract
// (nothing written over an existing row; mine = this attempt's row is the one stored). Unstubbed, the real SQL runs.
const SEAM = `(function (DB) {
    var realUpsert = DB.upsertSwap, realGet = DB.getSwap, realInsert = DB.insertSwapIfAbsent, realDel = DB.deleteSwap, realDelIf = DB.deleteSwapIf;
    DB.deleteSwapIf = function (h, created, cb) {
        if (DB.deleteSwap === realDel) return realDelIf(h, created, cb);
        if (DB.getSwap === realGet) return DB.deleteSwap(h, cb);
        DB.getSwap(h, function (e, r) { if (e || !r || Number(r.created) !== Number(created)) return cb && cb(e || null); DB.deleteSwap(h, cb); });
    };
    DB.insertSwapIfAbsent = function (s, cond, cb) {
        if (DB.upsertSwap === realUpsert) return realInsert(s, cond, cb);
        if (DB.getSwap === realGet) return DB.upsertSwap(s, function (e) { cb(e || null, !e); });   // a mock with no row store
        DB.getSwap(s.hash, function (e, r) {
            if (e || r) return cb(e || null, false);
            DB.upsertSwap(s, function (e2) { cb(e2 || null, !e2); });
        });
    };
})(AX.swapdb)`;
vm.runInContext(SEAM, ctx);

// Tiny assert kit exposed into the sandbox for the test files.
let pass = 0, fail = 0;
const fails = [];
sandbox.T = {
    eq: (name, got, want) => { const c = JSON.stringify(got) === JSON.stringify(want); c ? pass++ : (fail++, fails.push(name + '\n    got  ' + JSON.stringify(got) + '\n    want ' + JSON.stringify(want))); },
    ok: (name, cond) => { cond ? pass++ : (fail++, fails.push(name)); },
    log: (s) => console.log(s)
};
sandbox.VECTORS = JSON.parse(read('test/interop_vectors.json'));
// A source file's text, for tests that check what a file says (R9: the token's name).
sandbox.SOURCE = (p) => read(p);
// A SECOND, fully separate engine (its own module state, same files), for tests where two contexts share one kv: the
// MiniDapp page and its background service. now() is its clock (Date.now and new Date()).
sandbox.FRESH_ENGINE = function (now, globals) {
    class ClockDate extends Date { constructor(...a) { if (a.length) super(...a); else super(now()); } static now() { return now(); } }
    const sb = Object.assign({}, sandbox, { Date: ClockDate }, globals || {});
    delete sb.AX; delete sb.T; delete sb.VECTORS; delete sb.FRESH_ENGINE;
    sb.globalThis = sb;
    const c = vm.createContext(sb);
    for (const f of FILES) vm.runInContext(read(f), c, { filename: f });
    vm.runInContext(SEAM, c);
    return sb.AX;
};

// A REAL SQL database for tests where the page and the service share one (0.1.91, re-review R4/N1/N3): an in-memory
// SQLite behind an MDS.sql-shaped function, the statements translated as the desktop host's sqlshim does (H2 MERGE …
// KEY → INSERT OR REPLACE, auto_increment). Rows come back with upper-case column names, as MDS (H2) returns them.
sandbox.SQL_DB = function () {
    const warn = process.emitWarning;
    process.emitWarning = (w, ...a) => (/SQLite/.test(String(w)) ? undefined : warn.call(process, w, ...a));
    const { DatabaseSync } = require('node:sqlite');
    process.emitWarning = warn;
    const db = new DatabaseSync(':memory:');
    return function sql(q, cb) {
        let t = String(q).replace(/`?\bid`?\s+bigint\s+auto_increment\s+PRIMARY KEY/gi, '`id` INTEGER PRIMARY KEY AUTOINCREMENT');
        if (/^\s*MERGE\s+INTO/i.test(t)) t = t.replace(/^\s*MERGE\s+INTO/i, 'INSERT OR REPLACE INTO').replace(/\s+KEY\s*\([^)]*\)\s*/i, ' ');
        let r;
        try {
            if (/^\s*SELECT/i.test(t)) r = { status: true, rows: db.prepare(t).all().map((o) => { const u = {}; for (const k of Object.keys(o)) u[k.toUpperCase()] = o[k] == null ? o[k] : String(o[k]); return u; }) };
            else { db.exec(t); r = { status: true }; }
        } catch (e) { r = { status: false, error: e.message }; }
        cb(JSON.parse(JSON.stringify(r)));
    };
};

// Run every *.test.js file inside the SAME context (so they see AX + T + VECTORS).
const testDir = path.join(ROOT, 'test');
for (const f of fs.readdirSync(testDir).filter((x) => x.endsWith('.test.js')).sort()) {
    console.log('\n### ' + f);
    vm.runInContext('AX.mds._resetLocks()', ctx);   // a boot test wires the DB locks to its own mock MDS; never carry that over
    try { vm.runInContext(read('test/' + f), ctx, { filename: 'test/' + f }); }
    catch (e) { fail++; fails.push('test file threw: ' + f + ' — ' + e); console.error(e); }
}

console.log('\n' + (fail === 0 ? '✅ ALL PASS' : '❌ FAILURES') + ` — ${pass} passed, ${fail} failed`);
if (fail) { console.log('\n' + fails.join('\n')); process.exit(1); }
