# `free-read` (MIT Local Edition)

Local Salesforce-to-SQLite snapshot & MCP query service for AI agents (Claude Code, Cursor, Codex, GitHub Copilot, Antigravity).

We built `free-read` because Salesforce's updated API pricing for AI agents made routine read operations untenable. Instead of paying metered agent API surcharges every time an agent inspects schemas or iterates on queries, `free-read` syncs a personal read-only SQLite snapshot to your machine once and answers `describe` and `query` calls locally via `stdio` MCP.

## Packages

- [`@free-read/cli`](./packages/cli) (`packages/cli`): Local CLI (`free-read` binary), `stdio` MCP server, loopback HTTP MCP server, and local Web UI (`npx @free-read/cli`).
- [`@free-read/core`](./packages/core) (`packages/core`): Core SOQL-to-SQLite compiler, formula recalculation engine, worker-thread query pool, sync coordinator, personal Salesforce snapshot source, and Hono MCP server factory.
- [`@free-read/website`](./packages/website) (`packages/website`): Minimal static GitHub Pages site with `llms.txt`, `llms-full.txt`, `install.md`, and `install.json` for agentic discovery.

## Platforms

- **Salesforce**: Supported now (Bulk API 2.0 + REST personal snapshots, SOQL-to-SQLite compilation, and query-time formula recalculation).
- **HubSpot, Airtable, and more**: Planned on top of the pluggable `SnapshotSource` architecture in `@free-read/core`.

## Quick Start

```bash
npx @free-read/cli init          # Optional: isolate ./.free-read/ in this workspace
npx @free-read/cli login         # Connect Salesforce org (sf CLI or OAuth PKCE)
npx @free-read/cli sync          # Download personal snapshot locally
npx @free-read/cli install-mcp   # Auto-register stdio MCP server for your AI client
npx @free-read/cli serve --open  # Optional: localhost Web UI + HTTP MCP (127.0.0.1)
```

See [INSTALL.md](./INSTALL.md) for the full onboarding guide.

> **Enterprise & Multi-User Cloud:** Team-wide multi-user Salesforce Role/Sharing/FLS enforcement, OAuth 2.1 Authorization Server, PATs, and hosted SaaS / Enterprise Self-Host deployments are offered separately as commercial editions at [www.getpixeltag.com](https://www.getpixeltag.com).

> **Note:** AI was used in building this project.

## License

[MIT](./LICENSE)
