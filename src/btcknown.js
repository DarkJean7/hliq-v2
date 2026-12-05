// Whale Flows' on-chain half: publicly known Bitcoin addresses (src/flowcalc.js, serve-prod
// /whale-flows). The same rules as the Popular leaderboard (src/lbknown.js):
//   - a FULL address from a named source -- never a truncated "bc1qh…" completed by guesswork;
//   - a label from a tracker is an attribution, not a fact, and the note says whose;
//   - disputed, superseded or empty addresses are left out, and listed here with the reason.
// Each was checked against mempool.space when added (it exists, and holds what the source says).
//
// Left out on purpose (Dec 2026):
//   - the spot ETFs (BlackRock IBIT and the rest): the trackers publish them only truncated
//     ("bc1qh"), and Arkham's entity pages are not a source we can cite address by address;
//   - Bhutan / Druk Holding: tracked by Arkham, but no full address in any reporting;
//   - "Bitfinex cold wallet" bc1qgdjq…jwvw97: Arkham labels the same address Upbit's;
//   - El Salvador's 32ixEd…uwnqzo: superseded -- the reserve was split across 14 new addresses
//     in 2025, so tracking the old one would report the old one;
//   - Mt. Gox's 1JbezD…KLAPs6 (Arkham's "cold wallet"): empty since the estate sent its BTC on in
//     2024-25 to addresses no source has labelled in full;
//   - a "Robinhood" address and a "Bitfinex hack" bc1q address: no source tying them at all.
//
// Coinbase and Binance HOT wallets are deliberately not here either: exchanges rotate them, and a
// stale hot-wallet label is the fastest way to publish a wrong number under a famous name.
export const BTC_KNOWN = [
  { addr: '34xp4vRoCGJym3xR7yCVPFHoCNxv4Twseo', name: 'Binance', tag: 'Exchange · cold wallet',
    note: 'The largest single BTC address. Labelled by Arkham; not confirmed by Binance.',
    src: 'Crypto Briefing', url: 'https://cryptobriefing.com/binance-cold-wallet-largest-bitcoin-address/' },
  { addr: '3M219KR5vEneNb47ewrPfWyb5jQ2DjxRP6', name: 'Binance', tag: 'Exchange · cold wallet',
    note: 'Its second-largest cold wallet, per the same reporting. Labelled by trackers; not confirmed by Binance.',
    src: 'Crypto Briefing', url: 'https://cryptobriefing.com/binance-cold-wallet-largest-bitcoin-address/' },
  { addr: 'bc1qa5wkgaew2dkv56kfvj49j0av5nml45x9ek9hz6', name: 'US Government', tag: 'Government · seized',
    note: 'The ~69,370 BTC seized in 2020 from "Individual X", who had stolen it from Silk Road. Labelled by Arkham.',
    src: 'Arkham', url: 'https://info.arkm.com/announcements/the-us-government-is-now-an-entity-on-arkham' },
]
