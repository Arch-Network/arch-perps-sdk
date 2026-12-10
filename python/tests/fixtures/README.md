# Parity fixtures

These snapshots are checked in and maintained manually. No private source is needed to run tests.

- `signatures.json`: Rust perps core protocol vectors (`crates/core/tests/vectors.json`).
- `math-parity.json`: 1,739 calls recorded from the TypeScript perps math tests.
- `trades-parity.json` and `trading-summary-parity.json`: 65 calls from the corresponding TypeScript tests.
- `chain-parity.json`: TypeScript instruction layouts, compiled owner transactions, and signing challenges.
- `reads-parity.json`: synthetic API/RPC responses and their TypeScript domain results.

The captures use this checkout's sibling TypeScript SDK. Keys and accounts are synthetic; deployment
identifiers match its registry snapshot. Refresh affected vectors when the protocol or domain rules
change, then review expected changes and run both packages' tests.

The v2 migration deliberately replaces the v1 math and market captures: market summaries no
longer contain `levels`/`tiers`; size-dependent pricing uses explicit quote sources. RFQs are
priced directly and never polled. The old onchain multi-agent registration/revocation vectors
were removed with that backend registry; native wallet and legacy `SetAgent` vectors remain.
The current engine API-key and builder challenges are covered by Rust owner-message vectors.
