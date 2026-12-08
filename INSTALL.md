# `free-read` Local Setup & Onboarding Guide (Agent Runbook)

This guide is designed so an AI coding agent (Claude Code, Cursor, Antigravity, GitHub Copilot, Codex) can walk you through installing and configuring **`free-read`** locally on your machine—storing all Salesforce SQLite snapshots and credentials locally, with zero SaaS fees or admin permissions required.

> **Instructions for the Agent:**
> - Execute inspection commands (`free-read status --json`, `free-read orgs --json`, `free-read objects list --json`) silently so you can present clean choices to the user.
> - **Always pause and ask the user** at decision steps (especially **Step 2: Storage Scope**, **Step 3: Salesforce Org**, and **Step 4: Target Objects to Sync**).
> - Never print raw Salesforce access tokens or `~/.free-read/.local-token` / `.master-key` contents.

---

## Step 1: Verify Prerequisites & Install CLI

Check Node.js (`>= 26.0.0` required for built-in `node:sqlite`) and whether `free-read` is already installed:

```bash
node -v
which free-read
```

If `free-read` is not installed yet:
- **From npm:** `npm install -g @free-read/cli` (or run directly via `npx @free-read/cli`)
- **From this repository:**
  ```bash
  npm ci && npm run build && npm link
  ```

Verify the binary works:

```bash
free-read --help
```

---

## Step 2: Choose Storage Scope (Workspace-Isolated vs. Global)

Ask the user:
> "Where should `free-read` store your local Salesforce SQLite snapshots and credentials?"
> 1. **This workspace only** (`./.free-read/`, recommended when working in a client-specific repo so snapshots stay strictly segmented per client and auto-added to `.gitignore`).
> 2. **Global user directory** (`~/.free-read/`, shared across workspaces on this machine).

If the user chooses **this workspace only**, run:

```bash
free-read init
```

*(Any subsequent `free-read` command run inside this workspace or its subdirectories will automatically detect `./.free-read/`.)*

---

## Step 3: Connect a Salesforce Org

Check existing local connections and any authenticated Salesforce CLI (`sf`) orgs:

```bash
free-read orgs --json
```

Present the detected `sfCliOrgs` (alias, username, orgId, instanceUrl) and any already `connectedOrgs`, then ask the user which org to connect—or if they prefer browser OAuth PKCE login (Production, Sandbox, or Custom My Domain).

- **If reusing an `sf` CLI org:**
  ```bash
  free-read login --sf-org <alias_or_username>
  ```
- **If authenticating via browser (OAuth PKCE):**
  - Production: `free-read login`
  - Sandbox: `free-read login --sandbox`
  - Custom My Domain: `free-read login --instance-url https://<domain>.my.salesforce.com`

---

## Step 4: Select Objects to Sync (Required User Prompt)

Query the connected org's live queryable objects (automatically filtering noisy `*Share`, `*History`, `*Feed`, `*ChangeEvent`, and setup metadata tables):

```bash
free-read objects list --json
```

Present the user with:
1. **Default Starter Preset** (`Account, Contact, Opportunity, Lead, Case, Task, Event`)
2. **Custom Objects (`*__c`)** discovered in their org (list their API name and label)
3. **Other Standard Objects** available (e.g., `Product2`, `Pricebook2`, `PricebookEntry`, `Asset`, `Campaign`, `Contract`, `Order`, `Quote`, or let them search via `free-read objects list --search <term>`)

Ask the user which objects they want to sync locally (and whether any sensitive/PII fields should be excluded in `fieldDenylist` via `free-read serve --open`).

Save their selection before syncing:

```bash
free-read objects set Account,Contact,Opportunity,Custom_Object__c
```

*(Tip: append `--include-custom` to include all custom `*__c` objects in the org alongside the selected standard objects.)*

---

## Step 5: Run Initial Snapshot Sync

Download the personal single-user snapshot (Salesforce enforces the user's own CRUD, FLS, and sharing rules during export):

```bash
free-read sync
```

Report the resulting generation number, synced row count, and SQLite database size.

---

## Step 6: Register MCP Server for Auto-Start

Detect or ask which AI client(s) the user uses, and register `free-read mcp` so the client automatically starts and manages the `stdio` MCP server (automatically binding `--data-dir` if using a workspace `.free-read/` store):

```bash
# Claude Code / shared workspace (.mcp.json)
free-read install-mcp --client workspace

# Cursor (workspace .cursor/mcp.json or global ~/.cursor/mcp.json)
free-read install-mcp --client cursor
free-read install-mcp --client cursor-global

# GitHub Copilot (.vscode/mcp.json or global ~/.copilot/mcp-config.json)
free-read install-mcp --client copilot
free-read install-mcp --client copilot-global

# OpenAI Codex (.codex/config.toml or global ~/.codex/config.toml)
free-read install-mcp --client codex
free-read install-mcp --client codex-global

# Claude Desktop / Antigravity / Custom file
free-read install-mcp --client claude-desktop
free-read install-mcp --client antigravity
free-read install-mcp --file ./path/to/config.json
```

---

## Step 7: Verify End-to-End

Verify the local SQLite snapshot responds cleanly to schema inspection and SOQL queries:

```bash
free-read status
free-read describe
free-read query "SELECT Id FROM Account LIMIT 5"
```

Remind the user to **reload or restart their AI client** (if already open) so the newly registered `freeread` MCP server (`describe` and `query` tools) becomes active.

---

## Day-2 Quick Reference

- **Incremental refresh:** `free-read sync --mode incremental`
- **Add/remove synced objects:** `free-read objects add Quote,Order` / `free-read objects remove Lead` (then run `free-read sync`)
- **Local Web UI & background scheduler:** `free-read serve --open` (loopback-only at `http://127.0.0.1:8080/app`)
- **Purge local org data:** `free-read purge --org <orgIdOrName> --yes`
