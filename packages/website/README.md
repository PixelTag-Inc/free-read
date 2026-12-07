# `@free-read/website`

Minimal, agentic-discovery-first static website for [`free-read`](../../README.md), built with zero runtime npm dependencies and deployed via GitHub Pages.

## Scripts

```bash
npm run dev -w @free-read/website        # Build and serve locally at http://127.0.0.1:4173
npm run build -w @free-read/website      # Build static bundle into packages/website/dist/
npm run typecheck -w @free-read/website  # Typecheck build, dev, and test scripts
npm test -w @free-read/website           # Run static build & discovery contract tests
```

## Environment Variables

- `SITE_URL` *(optional)*: Canonical base URL (automatically set in GitHub Actions from `actions/configure-pages`; falls back automatically on Vercel to `VERCEL_PROJECT_PRODUCTION_URL` in production or `VERCEL_URL` on previews). Used for `<link rel="canonical">`, OpenGraph `og:url`, JSON-LD `url`s, `sitemap.xml`, `robots.txt`, and absolute links inside `llms.txt` / `install.json`.
- `GITHUB_REPOSITORY` *(optional)*: `owner/repo` slug (also auto-detected on Vercel from `VERCEL_GIT_REPO_OWNER` / `VERCEL_GIT_REPO_SLUG`) used to emit the repository link in the header, `llms.txt`, and `install.json`.

## Vercel Deployment

The repo includes [root `vercel.json`](../../vercel.json) (`buildCommand: "npm run build -w @free-read/website"`, `outputDirectory: "packages/website/dist"`) and [`packages/website/vercel.json`](./vercel.json) (`outputDirectory: "dist"` if Vercel's Root Directory is set to `packages/website`), along with `Content-Type` and CORS headers for `llms.txt`, `llms-full.txt`, `install.md`, `install.json`, and `.well-known/agent-install.json`.

## Generated Discovery Endpoints

Every file in `dist/` is static and readable via raw HTTP `GET` without JavaScript execution:

- `index.html` — Minimal landing page with embedded `<link rel="alternate">` discovery tags and Schema.org `SoftwareApplication` JSON-LD
- `llms.txt` — Concise `llmstxt.org` summary, rationale, quickstart commands, and discovery links
- `llms-full.txt` — Self-contained single-fetch reference with CLI commands, MCP tools, platform roadmap, and the full `INSTALL.md` runbook
- `install.md` — Direct copy of the repository root [`INSTALL.md`](../../INSTALL.md)
- `install.json` and `.well-known/agent-install.json` — Machine-readable JSON install manifest
- `.nojekyll`, `robots.txt`, `sitemap.xml` — GitHub Pages static serving and crawler metadata

## GitHub Pages Setup

In the GitHub repository settings under **Settings -> Pages**, set **Build and deployment -> Source** to **GitHub Actions**. The workflow at [`.github/workflows/deploy-pages.yml`](../../.github/workflows/deploy-pages.yml) builds `@free-read/website` and deploys `packages/website/dist/`.
