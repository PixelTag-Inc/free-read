# `@free-read/core`

MIT-licensed core engine for `free-read`:
- SOQL-to-SQLite compiler (`@jetstreamapp/soql-parser-js`) with query-time formula recalculation and `ROLLUP`/`CUBE` support
- Worker-thread read-only SQLite query pool with timeout abort/respawn and generation file swapping
- Salesforce Bulk API 2.0 + REST snapshot sync pipeline (`SalesforcePersonalSnapshotSource`)
- `SqliteCoreStore` control plane, AES-256-GCM `EnvelopeCrypto`, and mode-agnostic Hono MCP/REST server (`createCoreApp`)

Built around a pluggable `SnapshotSource` abstraction — Salesforce is supported today, with HubSpot, Airtable, and additional platforms planned.

## License

[MIT](./LICENSE)
