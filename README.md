# Arch Perps SDK

Public SDKs for Arch perpetual futures: markets, positions, orders, agent keys, funding, and
withdrawals. Both SDKs target the engine’s `/v2` API. Each package is standalone and contains no frontend dependencies.

- [TypeScript](./typescript/README.md) — Node.js 22.12+, using `@arch-network/arch-sdk` for chain primitives.
- [Python](./python/README.md) — Python 3.11+, native async HTTP, signing, and WebSocket support.

Both packages are maintained manually alongside the private SDK. GitHub Actions runs their tests;
there is no private-to-public sync automation. Neither package has been published yet.
