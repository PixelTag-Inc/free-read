import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface BuildWebsiteOptions {
  outDir?: string;
  siteUrl?: string;
  githubRepository?: string;
}

export interface BuildWebsiteResult {
  outDir: string;
  siteUrl: string | null;
  githubRepository: string | null;
  files: string[];
}

interface CliPackageMetadata {
  name: string;
  version: string;
  license: string;
  engines: {
    node: string;
  };
}

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(PACKAGE_DIR, '..', '..');
const SRC_DIR = path.join(PACKAGE_DIR, 'src');
const DEFAULT_OUT_DIR = path.join(PACKAGE_DIR, 'dist');

const WHY_RATIONALE =
  "Salesforce's updated API pricing for AI agents made routine read operations untenable. " +
  'Agents naturally inspect schemas, sample records, refine filters, and iterate across dozens of queries per task—paying metered agent API surcharges on every read breaks the economics of letting AI work with your own data. ' +
  'free-read syncs a personal, read-only SQLite snapshot locally once and serves describe and SOQL query tools over local stdio MCP at zero per-read API cost.';

const SUPPORTED_CLIENTS = [
  'workspace',
  'claude-code',
  'cursor',
  'cursor-global',
  'copilot',
  'copilot-global',
  'codex',
  'codex-global',
  'claude-desktop',
  'antigravity',
] as const;

function normalizeSiteUrl(raw?: string): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return withScheme.replace(/\/+$/, '');
}

function resolveEnvSiteUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.SITE_URL?.trim()) {
    return normalizeSiteUrl(env.SITE_URL);
  }
  const isProdOrUnset = !env.VERCEL_ENV || env.VERCEL_ENV === 'production';
  if (isProdOrUnset && env.VERCEL_PROJECT_PRODUCTION_URL?.trim()) {
    return normalizeSiteUrl(env.VERCEL_PROJECT_PRODUCTION_URL);
  }
  if (env.VERCEL_URL?.trim()) {
    return normalizeSiteUrl(env.VERCEL_URL);
  }
  return null;
}

function resolveEnvRepo(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.GITHUB_REPOSITORY?.trim()) {
    return normalizeRepo(env.GITHUB_REPOSITORY);
  }
  const owner = env.VERCEL_GIT_REPO_OWNER?.trim();
  const slug = env.VERCEL_GIT_REPO_SLUG?.trim();
  if (owner && slug) {
    return normalizeRepo(`${owner}/${slug}`);
  }
  return null;
}

function normalizeRepo(raw?: string): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  return trimmed.replace(/^\/+|\/+$/g, '');
}

function resolveHref(siteUrl: string | null, relPath: string): string {
  const cleanRel = relPath.replace(/^\.?\//, '');
  if (!siteUrl) return `./${cleanRel}`;
  return cleanRel ? `${siteUrl}/${cleanRel}` : `${siteUrl}/`;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function renderTemplate(template: string, tokens: Record<string, string>): string {
  let output = template;
  for (const [key, value] of Object.entries(tokens)) {
    output = output.replaceAll(`{{${key}}}`, value);
  }
  const leftover = output.match(/\{\{[A-Z0-9_]+\}\}/g);
  if (leftover) {
    throw new Error(`Unresolved template placeholders: ${leftover.join(', ')}`);
  }
  return output;
}

function buildInstallManifest(
  pkg: CliPackageMetadata,
  siteUrl: string | null,
  repoUrl: string | null,
) {
  const links: Record<string, string> = {
    home: resolveHref(siteUrl, ''),
    llmsTxt: resolveHref(siteUrl, 'llms.txt'),
    llmsFullTxt: resolveHref(siteUrl, 'llms-full.txt'),
    installRunbook: resolveHref(siteUrl, 'install.md'),
    npm: `https://www.npmjs.com/package/${pkg.name}`,
    commercial: 'https://www.getpixeltag.com',
  };
  if (repoUrl) {
    links.repository = repoUrl;
  }

  return {
    schemaVersion: '1.0',
    name: 'free-read',
    package: pkg.name,
    version: pkg.version,
    license: pkg.license,
    description:
      'Local read-only SQLite snapshot and stdio MCP query service for AI agents.',
    why: WHY_RATIONALE,
    requirements: {
      node: pkg.engines.node,
      notes: 'Uses Node.js built-in node:sqlite; no external database server required.',
    },
    install: {
      global: `npm install -g ${pkg.name}`,
      npx: `npx ${pkg.name}`,
      fromSource: 'npm ci && npm run build && npm link',
    },
    quickstart: [
      {
        step: 1,
        command: 'free-read init',
        optional: true,
        description:
          'Create an isolated ./.free-read/ store in the current workspace (auto-added to .gitignore).',
      },
      {
        step: 2,
        command: 'free-read login',
        optional: false,
        description:
          'Connect a Salesforce org via existing sf CLI auth (--sf-org) or browser OAuth PKCE.',
      },
      {
        step: 3,
        command: 'free-read sync',
        optional: false,
        description:
          'Download a personal, read-only SQLite snapshot (Salesforce CRUD/FLS/sharing enforced at export).',
      },
      {
        step: 4,
        command: 'free-read install-mcp',
        optional: false,
        description:
          'Register the stdio MCP server (freeread) for Claude Code, Cursor, Copilot, Codex, Claude Desktop, or Antigravity.',
      },
    ],
    mcp: {
      serverName: 'freeread',
      transport: 'stdio',
      command: 'free-read',
      args: ['mcp'],
      tools: ['describe', 'query'],
      installCommand: 'free-read install-mcp --client <client>',
      supportedClients: [...SUPPORTED_CLIENTS],
    },
    agentGuidelines: [
      'Run inspection commands (free-read status --json, free-read orgs --json, free-read objects list --json) silently first.',
      'Always pause and confirm storage scope (./.free-read/ vs ~/.free-read/), Salesforce org, and target object allowlist with the user.',
      'Never print raw Salesforce access tokens or .local-token / .master-key contents.',
    ],
    platforms: {
      supported: ['salesforce'],
      planned: ['hubspot', 'airtable'],
      roadmapNote:
        'Additional SaaS platforms (HubSpot, Airtable, and others) are planned on top of the pluggable SnapshotSource seam in @free-read/core.',
    },
    links,
  };
}

function buildLlmsTxt(
  pkg: CliPackageMetadata,
  siteUrl: string | null,
  repoUrl: string | null,
): string {
  const installMdUrl = resolveHref(siteUrl, 'install.md');
  const llmsFullUrl = resolveHref(siteUrl, 'llms-full.txt');
  const installJsonUrl = resolveHref(siteUrl, 'install.json');

  const lines = [
    '# free-read',
    '',
    `> Local read-only SQLite snapshot & stdio MCP query service for AI agents (${pkg.license} license).`,
    '',
    '## Why free-read exists',
    '',
    "Salesforce's updated API pricing for AI agents made routine read operations untenable. " +
      'Agents naturally inspect schemas, sample rows, refine filters, and run dozens of exploratory queries per task. ' +
      'free-read syncs a personal read-only SQLite snapshot locally once so agents can describe schemas and run SOQL queries at millisecond local latency with zero per-read Salesforce API cost.',
    '',
    '## Prerequisites & Install',
    '',
    `- Node.js ${pkg.engines.node} (uses built-in \`node:sqlite\`)`,
    `- Install globally: \`npm install -g ${pkg.name}\` (or run via \`npx ${pkg.name}\`)`,
    '- Connect & sync:',
    '  - `free-read init` (optional: isolate `./.free-read/` in the current workspace)',
    '  - `free-read login` (reuse `sf` CLI org via `--sf-org` or browser OAuth PKCE)',
    '  - `free-read sync` (download personal read-only snapshot)',
    '  - `free-read install-mcp` (auto-register `stdio` MCP server `freeread`)',
    '',
    '## MCP Tools & Supported Clients',
    '',
    '- Tools exposed by `free-read mcp`: `describe`, `query` (SOQL against local SQLite)',
    `- Supported \`--client\` values: ${SUPPORTED_CLIENTS.map((c) => `\`${c}\``).join(', ')}`,
    '',
    '## Platforms',
    '',
    '- **Salesforce**: Supported now (Bulk API 2.0 + REST personal snapshots, SOQL-to-SQLite compiler, query-time formula recalculation).',
    '- **HubSpot, Airtable, and more**: Planned on top of `@free-read/core`\'s pluggable `SnapshotSource` seam.',
    '',
    '## Machine-Readable Docs & Runbooks',
    '',
    `- [Interactive Agent Install Runbook](${installMdUrl}): Step-by-step setup instructions and decision prompts for coding agents.`,
    `- [Full Single-Fetch Reference](${llmsFullUrl}): Complete CLI reference, MCP contracts, and embedded install runbook.`,
    `- [Install Manifest JSON](${installJsonUrl}): Structured JSON metadata for automated agent discovery.`,
    `- [npm Package](https://www.npmjs.com/package/${pkg.name}): Published CLI package.`,
    `- [Commercial & Enterprise Editions](https://www.getpixeltag.com): Hosted SaaS and Enterprise self-hosted deployments with multi-user Role/Sharing/FLS enforcement at www.getpixeltag.com.`,
  ];

  if (repoUrl) {
    lines.push(`- [Source Repository](${repoUrl}): GitHub source and issues.`);
  }

  return `${lines.join('\n')}\n`;
}

function buildLlmsFullTxt(
  pkg: CliPackageMetadata,
  siteUrl: string | null,
  repoUrl: string | null,
  installMdContent: string,
): string {
  const llmsTxt = buildLlmsTxt(pkg, siteUrl, repoUrl).trimEnd();
  return `${llmsTxt}

---

## CLI Command Reference

\`\`\`text
free-read init        [--dir <path>] [--no-gitignore]
free-read orgs        [--json]
free-read login       [--sf-org <alias>] [--sandbox] [--instance-url <url>] [--client-id <id>] [--objects Account,Contact,...]
free-read objects     <list|set|add|remove> [...]
free-read sync        [--org <orgIdOrName>] [--mode full|incremental] [--objects Account,Contact,...]
free-read mcp         [--org <orgIdOrName>]
free-read install-mcp [--client workspace|claude-code|cursor|cursor-global|claude-desktop|antigravity|copilot|copilot-global|codex|codex-global] [--file <path>] [--org <orgIdOrName>] [--name freeread] [--npx]
free-read serve       [--port 8080] [--open] [--no-scheduler]
free-read query       "<SOQL>" [--org <orgIdOrName>] [--page-size 200] [--json]
free-read describe    [sObject] [--org <orgIdOrName>] [--picklists]
free-read status      [--json]
free-read token       [--rotate]
free-read purge       --org <orgIdOrName> --yes
\`\`\`

Data directory precedence: \`--data-dir <path>\` > \`$DATA_DIR\` > \`./.free-read/\` (walks up to workspace root) > \`~/.free-read/\`.

## Local Security Guarantees

- Read-only local SQLite snapshots: agents cannot mutate remote org records through \`free-read\`.
- Personal snapshots honor the authenticated user's own Salesforce CRUD, FLS, and sharing at export time; zero Salesforce admin setup required.
- Credentials and encryption keys remain strictly local in \`./.free-read/\` or \`~/.free-read/\` (encrypted via AES-256-GCM \`EnvelopeCrypto\`).
- Never echo raw Salesforce access tokens, \`.local-token\`, or \`.master-key\` files to stdout or logs.

---

${installMdContent.trimEnd()}
`;
}

function buildRobotsTxt(siteUrl: string | null): string {
  const lines = [
    'User-agent: *',
    'Allow: /',
    '',
    `# Agent discovery: ${resolveHref(siteUrl, 'llms.txt')}`,
  ];
  if (siteUrl) {
    lines.push(`Sitemap: ${siteUrl}/sitemap.xml`);
  }
  return `${lines.join('\n')}\n`;
}

function buildSitemapXml(siteUrl: string | null): string {
  const baseUrl = siteUrl ?? 'http://127.0.0.1:4173';
  const paths = ['', 'llms.txt', 'llms-full.txt', 'install.md', 'install.json'];
  const urls = paths
    .map((p) => {
      const loc = p ? `${baseUrl}/${p}` : `${baseUrl}/`;
      return `  <url>\n    <loc>${escapeXml(loc)}</loc>\n  </url>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
}

export function buildWebsite(options: BuildWebsiteOptions = {}): BuildWebsiteResult {
  const outDir = path.resolve(options.outDir ?? DEFAULT_OUT_DIR);
  const siteUrl = options.siteUrl !== undefined ? normalizeSiteUrl(options.siteUrl) : resolveEnvSiteUrl();
  const githubRepository =
    options.githubRepository !== undefined
      ? normalizeRepo(options.githubRepository)
      : resolveEnvRepo();
  const repoUrl = githubRepository ? `https://github.com/${githubRepository}` : null;

  const pkg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'packages', 'cli', 'package.json'), 'utf8'),
  ) as CliPackageMetadata;
  const installMdContent = fs.readFileSync(path.join(REPO_ROOT, 'INSTALL.md'), 'utf8');
  const htmlTemplate = fs.readFileSync(path.join(SRC_DIR, 'index.html'), 'utf8');
  const stylesCss = fs.readFileSync(path.join(SRC_DIR, 'styles.css'), 'utf8');
  const siteJs = fs.readFileSync(path.join(SRC_DIR, 'site.js'), 'utf8');
  const faviconSvg = fs.readFileSync(path.join(SRC_DIR, 'favicon.svg'), 'utf8');

  const manifest = buildInstallManifest(pkg, siteUrl, repoUrl);
  const canonicalUrl = siteUrl ? `${siteUrl}/` : null;
  const canonicalTags = canonicalUrl
    ? `<link rel="canonical" href="${escapeHtmlAttr(canonicalUrl)}" />\n    <meta property="og:url" content="${escapeHtmlAttr(canonicalUrl)}" />`
    : '';
  const repoLink = repoUrl
    ? `<a href="${escapeHtmlAttr(repoUrl)}">GitHub</a>`
    : '';
  const agentPrompt = `Read ${resolveHref(siteUrl, 'install.md')} and walk me through setting up free-read locally.`;

  const jsonLdObj: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'free-read',
    applicationCategory: 'DeveloperApplication',
    operatingSystem: 'macOS, Linux, Windows',
    softwareRequirements: `Node.js ${pkg.engines.node}`,
    license: 'https://opensource.org/license/mit',
    description: manifest.description,
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'USD',
    },
    softwareHelp: resolveHref(siteUrl, 'install.md'),
    installUrl: `https://www.npmjs.com/package/${pkg.name}`,
  };
  if (canonicalUrl) {
    jsonLdObj.url = canonicalUrl;
  }
  if (repoUrl) {
    jsonLdObj.codeRepository = repoUrl;
  }
  const jsonLd = JSON.stringify(jsonLdObj, null, 2)
    .replaceAll('<', '\\u003c')
    .split('\n')
    .map((line) => `      ${line}`)
    .join('\n');

  const renderedHtml = renderTemplate(htmlTemplate, {
    CANONICAL_TAGS: canonicalTags,
    JSON_LD: jsonLd,
    REPO_LINK: repoLink,
    AGENT_PROMPT: escapeHtmlAttr(agentPrompt),
  });

  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const llmsTxt = buildLlmsTxt(pkg, siteUrl, repoUrl);
  const llmsFullTxt = buildLlmsFullTxt(pkg, siteUrl, repoUrl, installMdContent);
  const robotsTxt = buildRobotsTxt(siteUrl);
  const sitemapXml = buildSitemapXml(siteUrl);

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, '.well-known'), { recursive: true });

  const outputs: Array<[string, string]> = [
    ['index.html', renderedHtml],
    ['styles.css', stylesCss],
    ['site.js', siteJs],
    ['favicon.svg', faviconSvg],
    ['.nojekyll', ''],
    ['install.md', installMdContent],
    ['llms.txt', llmsTxt],
    ['llms-full.txt', llmsFullTxt],
    ['install.json', manifestJson],
    ['.well-known/agent-install.json', manifestJson],
    ['robots.txt', robotsTxt],
    ['sitemap.xml', sitemapXml],
  ];

  for (const [relPath, content] of outputs) {
    fs.writeFileSync(path.join(outDir, relPath), content, 'utf8');
  }

  return {
    outDir,
    siteUrl,
    githubRepository,
    files: outputs.map(([relPath]) => relPath),
  };
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  const result = buildWebsite();
  process.stdout.write(
    `Built @free-read/website (${result.files.length} files) -> ${result.outDir}\n`,
  );
}
