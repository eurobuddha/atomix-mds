# PARITY — native AtomiX ↔ AtomiX MDS feature ledger

**This file is the only thing allowed to claim "parity."** Every native screen, control, dialog and behavior
gets a row. A release may not describe itself as parity-complete while any row is ⏳. Statuses:
✅ implemented + covered by tests · 📱 additionally verified on a real node · ⏳ gap · ✖ n/a (reason given).
The browser-chain gate additionally asserts NO stub helper exists in the UI (a "coming later" button once
shipped to a real node — never again).

Native references are `MainActivity.java` (m), `SwapEngine.java` (e) in `minima-core-android-atomix` @ 0.1.8.

**FIELD EVIDENCE (2026-07-19): two real mainnet interop swaps — AtomiX MDS 0.1.6 (TAKER, minimega node) ↔
native AtomiX (MAKER, Z Fold): mxUSDT→USDT and USDT→mxUSDT, both settled cleanly, balances reconciled.**
Validates: identity seal/open interop, book read, take handshake, HTLC lock construction, ETH signing, both
taker settlement claims. Still pending field-verification: the MDS MAKER/responder side (matrix cases 3+4),
MINIMA mode, OTC cross-peer, refund, tombstone-cross-peer, sweep, mid-swap switch.

**THIRD PEER — minimaCore DESKTOP (2026-07-19): the MDS engine reused BYTE-IDENTICAL in an Electron `vm`, exactly
as PandaPools was ([[pandapools-parity]] pattern).** `~/Projects/minimacore-desktop` v0.8.0, "AtomiX" tab, all 5
views (Swap/Market/Activity/OTC/Wallet). The engine files under `main/atomix/` are copies of atomix-mds @0.1.9
(6f8376f), enforced by `scripts/atomix-parity-check.sh` (38 files) — a desktop change is a file COPY from this
repo, never a hand-edit; this repo stays the canonical engine donor. Desktop-only glue = the MDS shim
(loader.js), orchestrator (main/atomix.js), renderer tab. VERIFIED on the user's real desktop node over CDP:
engine boots + derives its own identity/ETH address, reads the REAL mainnet book (the user's live makers at
0.99/1.01), all 5 views render, Fund/QR shows a scannable address. Cross-realm `instanceof Array` footgun
(fixed at the shim by marshalling cmd responses into the vm realm). Lockstep governance = [[atomix-lockstep]]
now THREE-way; desktop keeps its own semver (pandapools precedent), feature-tracked by this ledger.

## Shell
| Native | MDS | Status |
|---|---|---|
| 5 tabs Swap/Wallet/Activity/Market/OTC (m:131) | ui.js tabbar | 📱 |
| Currency pill switch + full re-theme f(currency×dark/light) | ui.js header + data-ccy CSS | 📱 |

| **Every new lock names the receiver's address at port 253** (native 0.2.32) — a node keeps a coin and notices its spend only when a state value equals an address it tracks; a Trading Account receiver appears in a lock only as a public key (port 4), so its node never saw the lock's claim and a hand-imported lock stayed as a phantom balance (3.08677 MxUSD, 10 Nov 2026). Port 253 = the CLEAN address of `RETURN SIGNEDBY(<port 4 key>)` from the node's read-only `runscript` (a counter-leg key off Ethereum is lowercase; nodes track the cleaned script). No contract reads it — HTLC v1.2/v1.3 and their addresses unchanged; a lookup the node cannot answer leaves the lock as before; timelocks untouched | htlc.js `receiverAddress` (once-only callback) in `lock` and `lockFromCoins`; test/receiver253.test.js (incl. lowercase key, refused and malformed lookups) | ✅ 0.1.55 |
| **Accept-gates compare exactly, as native's BigDecimal always did** — the JS gates computed `amount × price` as a DOUBLE, and `44.4 × 0.99` is `43.955999999999996`, so a take priced EXACTLY on the published bid (the common case: the native taker computes its request with BigDecimal) was silently declined every poll until it refunded at timelock. Live on 2026-10-05: the Fold's 44.4 MxUSD @ 0.99 never appeared on the desktop maker. Which amounts survive was a per-amount rounding lottery (2.5 and 15.5 happened to round UP and worked). Native needs no change | responder.js `cmpAmtMul` (scaled-BigInt exact compare; scientific-notation inputs fall back to the float compare) in both gates' tranche loops and legacy-scalar branches | ✅ 0.1.38 |
| **A lock that ages out of the scan window is still refundable** (native 0.1.68/0.1.69) — `coins depth:` is a fixed walk back from the tip, so our own HTLC lock eventually falls out of view, and from that moment the engine could never refund it: FINDING it was a precondition of refunding it. Live on 2026-10-01 a 26.99025 MxUSD lock, 1,304 blocks old and provably unspent in the archive, was invisible to the app and reported to its owner as "spent/claimed" purely because the scan came back empty. Four columns record the coin on FIRST sighting, write-once, and the expired sweep refunds from the record when the scan can no longer see it. The review fixes matter as much as the feature: an EMPTY scan triggers the fallback but a FAILED one never does (refund signs before txncheck, so refunding against a coin we could not look up burns a one-time Winternitz leaf for nothing, exactly when the node is unreachable), and the reconstructed coin carries `tokenamount` as well as `amount` plus state ports 3 and 5, so it is the shape a real coin has rather than one whose `amount` means something different by a factor of ~10^36 | swapdb.js 4 columns + `rememberLockCoin` (write-once in SQL: `WHERE mycoinid IS NULL OR mycoinid=''`) / `rememberedLockCoin`; settle.js records on sight BEFORE the expiry gate and falls back only on an empty result; inspect.js + app.js stop reporting an empty bounded scan as "spent/claimed" and name the 1024-block limit and the recovery path. Desktop additionally sync-flushes the record (0.17.27): its sqlite image is debounced 400ms, and a crash eating the row IS the stranded-coin bug | ✅ 0.1.37 |
| Ring animator hygiene (native 0.1.67) — no allocation inside `draw()`, and the glow stops while backgrounded | ✖ n/a — both are `android.graphics.drawable.Drawable` concerns. The MDS ring is a CSS conic gradient: there is no draw callback to allocate in, and the browser suspends animations on a hidden document itself | ✖ |
| **The currency switch's ring MOVES, in the other currency's colour** (native 0.1.66) — 0.1.65 stopped it being mistaken for the Mainnet badge but said nothing about what the button DOES: a 1px breathing border, too quiet to notice and too static to invite. What communicates is the colour of the moving part — it is the market you would switch TO. Dollar (green pill) → a tight orange stop reads as a DOT ORBITING; MINIMA (orange pill) → a wide green stop reads as an ARC SWEEPING. One conic-gradient technique, two gradients, `--ccy-other` per `data-ccy`. This is dynamic WITHOUT the hazard: the label still names the market your money is in, so nothing on screen ever claims you are in the currency you are not trading | assets/style.css `@property --ccy-angle` + `.pill.ccy::after` conic ring + `@keyframes ccyspin`, reduced-motion pins it as a full static rim | ✅ 0.1.36 |

| **The currency switch reads as a control, not a badge** (native 0.1.65) — it carried the same fill, text colour and radius as the Mainnet status pill sitting two elements away, which is not clickable, so users were correctly reading a badge and never tried it. Users reported not realising it was a button at all. A ⇄ glyph and an accent border separate the two; a slow border/box-shadow glow draws the eye on top. Both marks are STATIC by design — the glow is dropped wholesale under `prefers-reduced-motion` (and `ValueAnimator.areAnimatorsEnabled()` natively), so it can never be the thing carrying the affordance. The label is never animated: it names the market your money is in, and a chip that periodically showed the currency you are NOT trading would be a real-funds hazard | lib/ui.js:160 `pill accent ccy` + `aria-label`; assets/style.css `.pill.ccy` + `@keyframes ccyglow` + reduced-motion guard. Glyph is `::before`, not a child node, because the desktop mirror rewrites this label with `textContent` on every status poll and would eat a real element | ✅ 0.1.35 |
| Dark/light toggle | ui.js | 📱 |
| Welcome/help dialog (m:2650) | ui.js welcomeDialog (first-run once + header ? pill; MDS-correct Write-permission bullet) — native title fixed to AtomiX in 0.1.9 | ✅ |

## Swap tab
| Native | MDS | Status |
|---|---|---|
| Bidirectional dual-amount card, best-price quote | ui.js swap card + swapplan | 📱 |
| Single-swap + best-price-first sweep routing (largest-cap-first at equal price) | swapplan/orderbook (RoutingOrder tests ported) | ✅ |
| Slippage pills 2% / 4.2% | ui.js slippageRow | 📱 |
| Custom slippage input | ui.js customSlippageDialog (clamp 0.1–50) | ✅ 0.1.6 |
| Take-time makerLive guard + periodic book re-scan | engine.startLeg + app.js 90s scan | ✅ |
| **A swap is not started when the Ethereum wallet cannot pay its gas** (native 0.2.46) — the per-step check spoke only once a swap was under way, and a sell had already locked its Minima leg by then. Before ANYTHING is recorded or locked: a buy (the taker locks USDT) needs approve + newContract gas, a sell (the taker later withdraws USDT) the withdraw gas, at the price the engine broadcasts (`AX.ethtx.priced`). The refusal says nothing was locked, the exact shortfall and the wallet in full; an unreadable balance or price (or a quote above the signing ceiling) never blocks a start. MDS reads fresh on every start (no poll-cached reading needed: the start is already async) | engine.js `startGasLimit`/`startGasShortfall` + `gasForStart` at the top of startBuy/startSell (so startLeg, sweep legs and executeOtc all pass it); test/startgate.test.js | ✅ 0.1.72 |
| Swap stages tracker ("YOUR SWAP") | ui.js stages() | 📱 |

## Wallet tab
| Native | MDS | Status |
|---|---|---|
| Minima card + breakdown sub-line (confirmed/locked/unconfirmed/coins/updated) (m:2521,665) | ui.js walletCard + balsMeta | ✅ 0.1.6 |
| Coin dump (long-press → tap on web) (m:2523) | app.js onCoinDump → ui.coinsDialog | ✅ 0.1.6 |
| ETH card with shortAddr sub-line, tap → receive (m:2526) | ui.js walletTab | ✅ 0.1.6 |
| USDT card | ui.js walletCard | 📱 |
| Refresh pill (both chains) (m:2544) | app.js onRefreshBal | ✅ 0.1.6 |
| ETH-RPC failure line under the action pills, balance → '—', cleared by the next good read (m:2589,763) | ui.js walletTab `S.ethErr` + app.js refreshEthBalances — assigned unconditionally in BOTH apps | ✅ 0.1.13 |
| Fund/QR receive dialog: full address + QR(plain address, white quiet-zone) + all-EVM note + Copy (m:3222) | ui.js receiveDialog (vendored qrcode.js, MIT) | ✅ 0.1.6 |
| Export key 2-step warning → reveal → Copy (m:3264/3275) | ui.js exportKeyDialog/revealKeyDialog | ✅ 0.1.6 |
| Balance pulse on swap completion (m:2569) | ui.js walletCard pulse (one-shot on value change) | ✅ 0.1.7 |
| **Manual Send ETH/USDT** | BOTH apps (user reversed the divergence 2026-07-19): MDS lib/wallet.js 0.1.6 ↔ native eth/EthSend 0.1.9 — identical validation rules (raw balances, gas reserve ×1.2, USDT-needs-gas-ETH), mirrored test suites (wallet.test.js ↔ EthSendTest) | ✅ both |

## Activity tab
| Native | MDS | Status |
|---|---|---|
| Per-swap cards with live status | ui.js activityTab (reads swaps SQL) | 📱 |
| Swap detail breakdown (legs found/claimable) (e:400-484 inspect + m:2930 checkNow) | lib/inspect.js buildReport (pure, native strings) + app.js onSwapDetail live reads + ui.swapReportDialog w/ Check again | ✅ 0.1.7 |
| Export CSV — ALL my swaps in one file, each row tagged Maker (RESPONDER)/Taker (INITIATOR), + on-chain leg tx ids from the events log (m:doExportCsv via SAF CreateDocument, no FileProvider) | ui.js activityTab Export button → app.js onExportCsv (allSwaps+getEvents → MDS.file.save, clipboard fallback) · desktop: renderAxActivity → atomix.js exportSwaps → api.exportCsv save-dialog. Identical columns/format/CSV-injection-escaping across all 3 | ✅ 0.1.12 |

## Market tab
| Native | MDS | Status |
|---|---|---|
| Live order book, deepest-first at equal price, tombstone-aware | orderbook.js + ui.js depth rows | 📱 |
| Maker order editor (peg ladder, levels 1–6 default 1, manual ladder) | maker.js + ui.js editor | ✅ |
| **Per-rung editable ladder (6 ASK + 6 BID rows, each own price+size) + auto-fill generator (mid·step·levels·ask-size·bid-size seeds the rungs)** | ui.js orderEditor/wireAutofill/saveEditor + app.js makerManual | ✅ 0.1.10 (native m: existed; MDS added) |
| **Independent ask/bid sizes + single-sided markets (blank a side); auto-reprice peg honours per-side size + skip-empty** | peg.js applyPeg askSize/bidSize + maker.js pegCfg (native PriceOracle.applyPeg + P_ASK_SIZE/P_BID_SIZE) | ✅ 0.1.10 |
| **Matching min-gate fix: a best-price maker's high `min` no longer `break`s the whole sweep — skip only it, fill deeper lower-min makers; 6dp grain tolerance; below-min only when nothing fills** | swapplan.js buildSweepPlan + app.js reviewSingle (native m: buildSweepPlan) | ✅ 0.1.10 |
| Publish / keep-alive / withdraw / currency-switch tombstone | maker.js + service reloadShared | ✅ |
| Market history + price chart (MarketCollector + MarketChartView) | lib/market.js collector (service-only writer, reconcile EXECUTED/REFUNDED/confirm-window) + swapdb market_trades restored + ui.js canvas chart (native geometry/empty-states) + history rows/stats | ✅ 0.1.7 |

## OTC tab
| Native | MDS | Status |
|---|---|---|
| LP availability publish/withdraw, board, propose/counter/accept/reject/execute, deals list | otc.js + ui.js | ✅ |
| **OTC quiesces WITH the order side on a currency switch** — the OTC board sentinel is per-currency, so an armed offer must not carry across (native 0.1.16 `doSwitchCurrency` clears `otc_enable`/`otc_auto` and parks them per currency alongside `otc_sell_size`/`otc_buy_size`) | app.js switchCurrency → `otc.setMyOffer(false,0,0)`; `otcBoard` cleared and rescanned for the ARRIVING currency. Native's persisted-flag half is ✖ n/a here — MDS `myOffer` is in-memory and the service never arms it, so there is no cross-currency publish stamp to leak | ✅ 0.1.16 |

## Background engine (service.js ↔ native SwapService)
| Native | MDS | Status |
|---|---|---|
| **Bounded wallet reads and confirmed settlement** (native 0.1.46–0.1.56) — avoid the Android Binder kill with fresh balance caps; expose declines and uncertain scans; validate transactions and confirm claim/refund receipts before finalizing. `htlc.js`, `responder.js`, `maker.js`, `settle.js`, `inspect.js`, `app.js` | balance caps, validation, receipts and honest diagnostics | ✅ 0.1.26 |
| Taker settlement (claim/withdraw/refund, F1 confirm-from-chain) | settle.js | 📱 2 mainnet interop swaps (taker both directions, 2026-07-19) |
| Responder counter-legs (accept-gates, strict chain clock, record-before-broadcast) | responder.js | ✅ |
| Secret harvests (ETH preimage + notify state[100]) | settle.js (0.1.2) | ✅ |
| Peg oracle + keep-alive/reprice/tombstone | peg.js + maker.js | ✅ |
| Ladder BACKING CLAMP (e:177 checkLadderCoins — native REMOVED pre-splitting; clamp asks to the cumulative-backed prefix, fail-safe to 1) | maker.clampAsks at publish + order.trimAsks; dead splitCoins deleted | ✅ 0.1.7 |
| Doze keep-alive stack | ✖ n/a — MDS service lives as long as the node (platform difference) | ✖ |
| Persistent FGS notification: title + market-health status line (native 0.1.16 un-hardcoded a legacy `usdtSwap` title and made every state line name the currency) | ✖ n/a — no notification shade. The MDS equivalents already name the currency via `TR.active().coinLabel` (maker.js:158, otc.js, responder.js), and MDS.notify carries the dapp.conf name "AtomiX". The only `usdtswap` literals here are the HKDF identity contexts (trading.js:28, identity.js:20), which MUST NOT change — they are the legacy comms domain | ✖ |
| Book-presence belt: reconcile my published coin vs the book, warn "isn't landing on-chain" after 2 misses (native 0.1.16 made the warning retractable + currency/stream attributed, on fixed ids) | ✖ n/a — no reconcile pass exists in service.js; the MDS keep-alive runs off in-memory `lastPublishMs` with no persisted ok-stamp, so there is no stamp that can lie and no shade to leave a stale warning in. Revisit if an MDS presence belt is ever added | ✖ |
| **Claim discovery goes DEEP** — per-hash counter-leg discovery via scanByHashDeep + REFUND_SCAN_DEPTH, throttled to ONE scan per poll cycle per ETH_RETRY_SECS window, round-robin (native 0.1.17 SwapEngine runMinimaChecks: the secret arrives on the counterparty's schedule, so the coin can outlive the shallow 256-block walk — the claim-side twin of the 0.1.15 stranded-refund bug; unthrottled it saturated the node's single command thread) | settle.js runMinimaChecks claim loop: dueClaim pick + claimScan: marker + scanByHashDeep | ✅ 0.1.17 |
| **Inspector tells the truth for responder rows** — counter-leg branch keyed on myLegIsMinima, NOT direction (direction names the INITIATOR's flow, so responder rows read my own ETH lock as "the counterparty leg — withdrawn (complete)" on stuck swaps); inspect scan deep (1024) | inspect.js buildReport + app.js onSwapDetail | ✅ 0.1.17 |
| **Identity guard** — on every start compare the persisted swap identity against the node's real key set; alarm + do-not-trade notification on mismatch (native 0.1.17 setMyPubkeys: a node reset with a different seed silently orphans the persisted identity — change + incoming legs route to unsignable keys; cost 7.86 USDT + hours of frozen-fund diagnosis in the field) | ⚠ **NOT APPLICABLE AS WRITTEN, BUT NOT SAFE EITHER — see the row below.** MDS cannot ORPHAN its identity (htlc.js setup → getaddress at every boot, always a live node key), so there is no persisted key to guard. It has the opposite defect instead | ⚠ |
| **Identity SELF-HEAL** (native 0.1.18) | ✖ n/a — nothing persisted, nothing to heal | ✖ |
| **Identity HALT (no self-heal)** — keep verifying that our keys still belong to the node (startup + every ~5 min + on re-pair); on a Minima-orphan or a stale ETH wallet, stop all NEW liabilities and drive the user to rescue-then-reinstall (native 0.1.19 IdentityWatch: both identities were established once per PROCESS, so a reseed mid-session left a real user trading on a wallet their node no longer owned for ~10 hours) | lib/identitywatch.js (verdict + throttle + probes) · responder.ready() gate (the one place fresh money is committed) · maker.keepAlive / otc.publishOffer gates · ui.js mismatchCard overlay · service.js poll drives the check | ✅ 0.1.19 |
| **Swap identity is PERSISTED** — fixes this dapp's own rotating-identity defect: `getaddress` is core `Wallet.getDefaultAddress()` → `new Random().nextInt(numkeys)`, a RANDOM default key per call, so the published receiver key changed on every restart and claim discovery stopped recognising counter-legs locked to the previous boot's key | htlc.js setup() stores/reads `swap_identity` in ax_kv, and verifies node ownership on adopt (halt, never re-pick) | ✅ 0.1.19 |
| **Android backup must never restore the identity** (native 0.1.20: `allowBackup` was true with empty rules, so Auto Backup restored the ORPHANED swap_addr/swap_pk on reinstall — the halt survived uninstall + node reset + reinstall — and shipped the `secrets` table off-device; now allowBackup=false with explicit excludes in both backup_rules.xml and data_extraction_rules.xml incl. <device-transfer>) | ✖ n/a — no Android backup in play: a MiniDapp reinstall gets a fresh minidapp uid and therefore a fresh SQL store, so `swap_identity` in ax_kv cannot survive a reinstall. The user-facing half (say plainly how to force a clean reset) is covered by the mismatchCard text | ✖ |
| **Command-injection guards (MA-19)** — Minima node commands are flat space-separated key:value strings, so a space in a peer/on-chain value would inject an extra parameter into a fund-moving command. Reject non-hex/non-decimal at every interpolated value in lock/lockFromCoins/claim/refund + the state-filter scans. `reqToken` accepts hex OR the literal `minima` (the mxUSDT counter-leg marker) — native **0.1.35** fixed a regression where an over-strict hex guard rejected EVERY mxUSDT counter-leg lock (broke all ERC20→mxUSDT buys); this mirror whitelists `minima` from the start. Order ingest blanks a non-hex mpk/eth (the Ed25519 signature proves authorship, not well-formedness) | lib/htlc.js `isHex`/`isHexOrMinima`/`isDecimal` + per-field guards; lib/order.js `fromJson` blanks mpk/eth | ✅ 0.1.20 |
| **Inbound OTC offer expiry** (native 0.1.43) — an inbound offer awaiting MY move (PROPOSED/COUNTERED + my turn) was exempt from expireStale, so an ignored offer sat forever while the proposer's side had already expired after 1h — a zombie deal showing a days-stale price as actionable. Now ages out after INBOUND_EXPIRE_MS (24h), then prunes on the normal terminal path | lib/otc.js INBOUND_EXPIRE_MS + expireStale my-turn branch; two expireStale tests in test/otc.test.js | ✅ 0.1.23 |
| **Role-aware refund reason + Minima-leg notify** (native 0.1.44) — the Minima-leg refund said only "Timelock passed"; refundReason claimed "never locked their side" even for a RESPONDER whose counter-leg exists because the counterparty DID lock (what failed was their claim — proven live 2026-08-27, first-time buyer, 438 USDT). Both legs now state the role-correct reason; EV_MISMATCH note still wins | lib/settle.js refundReason (getSwap role branch) + checkExpiredMinima notify | ✅ 0.1.24 |

| **History is scoped to the ACTIVE currency** (native 0.1.58) — AtomiX trades ONE currency at a time over a SHARED swap DB, so the Activity tab listed BOTH markets at once: switching to MINIMA still showed the dollar history. The rows always carried their market (baseSwap stamps `TradingContext.active().coinLabel` into selltoken/buytoken); the list just never read it. Present since the combine gave the app a second currency over currency-blind display reads. A swap's own market always shows it; the OTHER market only while it is still actionable (non-terminal AND inside its timelock, +1 day grace) — settlement is currency-agnostic, so an in-flight leg must never be hidden, but a long-dead row belongs in its own currency's history. Every unknown fails OPEN | lib/trading.js `forCoinLabel`/`forSwap` (one canonical label → market map, accepts the legacy `mxUSDT` spelling, never the bare `USDT`) + `visibleIn`/`withinWindow`; lib/ui.js activityTab filter; lib/app.js refreshSwaps carries mytimelock/mylegminima; lib/settle.js expectedTokenId reuses the map; test/visibility.test.js | ✅ 0.1.27 |

| **Market prints are tagged with their market** (native 0.1.59) — `market_trades` had no token column, so the Market-history tab mixed both currencies into one series: parity prints (~1.00) plotted alongside MINIMA's (~0.004) under an axis labelled with whichever currency was active. Collection was already token-scoped (`scanAllHtlcCoins` sends `tokenid:` + the active token); only the persisted rows and the display reads were blind. The same gap silently CORRUPTED data — the collector reconciles every OPEN row missing from the current scan as spent, but that scan is token-filtered, so after a switch the other market's open locks were absent by construction and got marked EXECUTED/REFUNDED wholesale | lib/swapdb.js `market_trades.tokenid` + `ALTER TABLE … ADD COLUMN IF NOT EXISTS` and a one-time price-band back-attribution (0.5 sits in the ~200x gap between the two markets; display only); `openTrades`/`recentTrades`/`executedTrades` take the token; lib/market.js stamps + scopes the reconcile; lib/app.js refreshMarketHistory passes the active token; test/market.test.js asserts both | ✅ 0.1.28 |

| **The recorded-transaction line is always printed** (native 0.1.61) — the missing-leg branch said "check the recorded transaction" and then printed nothing whenever no event carried a txpow id. That is exactly the phantom-row case: the swap row and secret are saved BEFORE the lock is broadcast (so a lost reply cannot strand a claimable leg), and only a successful post writes an id — so "no recorded transaction" is the evidence that nothing was posted, and the report was discarding it. Found live 2026-09-20 on a 7500 MINIMA leg the 1024-block lookup could not find | lib/inspect.js `recordedTxnSummary(count)`, appended unconditionally; the my-leg sentence now points at a line that always exists; test/safety.test.js covers both branches | ✅ 0.1.34 |

| **"Add ETH for gas" names the wallet in full** (native 0.1.60) | ✖ n/a — the MDS engine has no gas-affordability precheck and no notifier (the lib keeps no logger); the low-ETH prompt is a native-only surface, the same deliberate asymmetry recorded for native 0.1.40. The MDS Wallet view already shows the ETH address in full |

| **A wedged node is not a revoked permission** (native 0.1.62) | ✖ n/a — the native defect is specific to broadcast IPC: `NodeApi.cmd`'s timeout called `noteEnabled(false)`, so three silent commands manufactured a permissions verdict the node never gave, and a wedged node was reported as "Enable AtomiX in Minima Core → Apps" (live 2026-09-21: a node 3d21h up, Dalvik heap at 93% of the 512MB cap, thrashing GC, no longer following the chain). A MiniDapp runs INSIDE the node over MDS — there is no pairing handshake and no silence to misread. `boot.js` raises `permErr`/`lockedErr` only from an explicit `checkmode` reply (`writemode === false` / `dblocked === true`) or an explicit `pending === true`, never from a timeout, and `lib/mdsw.js` has no timeout path at all. `ui.js bootErrorCard` already branches permission / locked / other. Verified, not assumed — nothing to mirror |
| Wallet keeper: auto-merge >30 token / >120 MINIMA coins, split <2 (native SwapEngine.keepWallet, 0.1.84) | responder.js keepPlan/keepWallet | 📱 0.1.39 |
| Maker decline reasons recorded + sealed notice to taker (recordDecline, SwapTake.notice, max 3/hash) | responder.js recordDecline, take.js notice | 📱 0.1.39 |
| Taker: TAKE_SENT, onMakerNotice (own INITIATOR swap, notified maker only), deadlines, timeout notice, REFUND_SENT, refundNow | engine.js, settle.js, service.js MDSCOMMS refundNow | 📱 0.1.39 |
| Swap card: maker notice, deadlines, refund tx, Refund now (statusView) | ui.js card + app.js onRefundNow | 📱 0.1.39 |
| pollEthOnly (settle ETH legs with no Minima node) | — | ✖ n/a: the MDS service always runs beside its node |

## Platform-specific (no native equivalent required)
| Item | Status |
|---|---|
| WRITE-permission preflight + instruction card + self-healing boot (Classic trust model) | 📱 0.1.4/0.1.5 |
| lib/mdsw.js naming (node hijacks any *mds.js path) + browser-chain serving gate | 📱 0.1.5 |

Android 0.1.54 also hardens its Activity/SDK lifetime and persists uncertain IPC writes with a Wallet reconciliation action. Those Android-specific classes have no MDS Activity equivalent. The shared JavaScript signing gate retains an uncertain hold until its callback returns; it no longer treats elapsed time as cancellation. Its existing per-context/node-synchronization scope remains unchanged.
