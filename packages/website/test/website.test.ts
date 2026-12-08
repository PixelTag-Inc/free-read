import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildWebsite } from '../scripts/build.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const EXPECTED_FILES = [
  'index.html',
  'styles.css',
  'site.js',
  'favicon.svg',
  '.nojekyll',
  'llms.txt',
  'llms-full.txt',
  'install.md',
  'install.json',
  '.well-known/agent-install.json',
  'robots.txt',
  'sitemap.xml',
];

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'free-read-website-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('@free-read/website build', () => {
  it('emits all expected static and agentic discovery files when SITE_URL is unset', () => {
    const outDir = makeTempDir();
    const envKeys = [
      'SITE_URL',
      'GITHUB_REPOSITORY',
      'VERCEL_ENV',
      'VERCEL_PROJECT_PRODUCTION_URL',
      'VERCEL_URL',
      'VERCEL_GIT_REPO_OWNER',
      'VERCEL_GIT_REPO_SLUG',
    ] as const;
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    for (const k of envKeys) {
      delete process.env[k];
    }

    try {
      const result = buildWebsite({ outDir });
      assert.equal(result.siteUrl, null);
      assert.equal(result.githubRepository, null);

      for (const relPath of EXPECTED_FILES) {
        const fullPath = path.join(outDir, relPath);
        assert.equal(fs.existsSync(fullPath), true, `Missing emitted file: ${relPath}`);
      }

      const html = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
      assert.equal(/\{\{[A-Z0-9_]+\}\}/.test(html), false, 'Found unresolved template tokens');
      assert.match(html, /rel="alternate"\s+href="\.\/llms\.txt"/);
      assert.match(html, /rel="alternate"\s+href="\.\/llms-full\.txt"/);
      assert.match(html, /rel="alternate"\s+href="\.\/install\.md"/);
      assert.match(html, /rel="alternate"\s+href="\.\/install\.json"/);
      assert.doesNotMatch(html, /rel="canonical"/);

      assert.match(html, /Salesforce's updated API pricing for AI agents/i);
      assert.match(html, /read operations/i);
      assert.match(html, /HubSpot/i);
      assert.match(html, /Airtable/i);
      assert.match(html, /https:\/\/www\.getpixeltag\.com/);
      assert.match(html, /AI was used in building this product\./i);

      const jsonLdMatch = html.match(
        /<script type="application\/ld\+json">\s*([\s\S]*?)\s*<\/script>/,
      );
      assert.ok(jsonLdMatch, 'Missing JSON-LD script block');
      const jsonLd = JSON.parse(jsonLdMatch[1]) as Record<string, unknown>;
      assert.equal(jsonLd['@type'], 'SoftwareApplication');
      assert.equal(jsonLd.name, 'free-read');
      assert.equal(jsonLd.softwareRequirements, 'Node.js >=26.0.0');
      assert.equal(jsonLd.installUrl, 'https://www.npmjs.com/package/@free-read/cli');

      const rootInstallMd = fs.readFileSync(path.join(REPO_ROOT, 'INSTALL.md'), 'utf8');
      const builtInstallMd = fs.readFileSync(path.join(outDir, 'install.md'), 'utf8');
      assert.equal(builtInstallMd, rootInstallMd);

      const llmsFull = fs.readFileSync(path.join(outDir, 'llms-full.txt'), 'utf8');
      assert.equal(llmsFull.includes(rootInstallMd.trimEnd()), true);

      const installJsonRaw = fs.readFileSync(path.join(outDir, 'install.json'), 'utf8');
      const wellKnownRaw = fs.readFileSync(
        path.join(outDir, '.well-known', 'agent-install.json'),
        'utf8',
      );
      assert.equal(installJsonRaw, wellKnownRaw);

      const manifest = JSON.parse(installJsonRaw) as {
        package: string;
        install: { global: string; npx: string };
        requirements: { node: string };
        mcp: { tools: string[] };
        platforms: { supported: string[]; planned: string[] };
        links: Record<string, string>;
      };
      assert.equal(manifest.package, '@free-read/cli');
      assert.equal(manifest.install.global, 'npm install -g @free-read/cli');
      assert.equal(manifest.install.npx, 'npx @free-read/cli');
      assert.equal(manifest.requirements.node, '>=26.0.0');
      assert.deepEqual(manifest.mcp.tools, ['describe', 'query']);
      assert.equal(manifest.platforms.supported.includes('salesforce'), true);
      assert.equal(manifest.platforms.planned.includes('hubspot'), true);
      assert.equal(manifest.platforms.planned.includes('airtable'), true);
      assert.equal(manifest.links.commercial, 'https://www.getpixeltag.com');

      const llmsTxt = fs.readFileSync(path.join(outDir, 'llms.txt'), 'utf8');
      assert.match(llmsTxt, /https:\/\/www\.getpixeltag\.com/);
    } finally {
      for (const [k, val] of Object.entries(savedEnv)) {
        if (val !== undefined) {
          process.env[k] = val;
        } else {
          delete process.env[k];
        }
      }
    }
  });

  it('normalizes subpath GitHub Pages SITE_URL without double slashes', () => {
    const outDir = makeTempDir();
    const result = buildWebsite({
      outDir,
      siteUrl: 'https://example.github.io/free-read/',
      githubRepository: 'example/free-read',
    });

    assert.equal(result.siteUrl, 'https://example.github.io/free-read');
    assert.equal(result.githubRepository, 'example/free-read');

    const html = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    assert.match(html, /<link rel="canonical" href="https:\/\/example\.github\.io\/free-read\/" \/>/);
    assert.match(html, /href="https:\/\/github\.com\/example\/free-read"/);
    assert.match(
      html,
      /Read https:\/\/example\.github\.io\/free-read\/install\.md and walk me through setting up free-read locally\./,
    );

    const llmsTxt = fs.readFileSync(path.join(outDir, 'llms.txt'), 'utf8');
    assert.match(llmsTxt, /https:\/\/example\.github\.io\/free-read\/install\.md/);
    assert.match(llmsTxt, /https:\/\/example\.github\.io\/free-read\/llms-full\.txt/);
    assert.match(llmsTxt, /https:\/\/example\.github\.io\/free-read\/install\.json/);
    assert.equal(llmsTxt.includes('free-read//'), false);

    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'install.json'), 'utf8')) as {
      links: Record<string, string>;
    };
    assert.equal(manifest.links.home, 'https://example.github.io/free-read/');
    assert.equal(manifest.links.llmsTxt, 'https://example.github.io/free-read/llms.txt');
    assert.equal(manifest.links.repository, 'https://github.com/example/free-read');

    const robots = fs.readFileSync(path.join(outDir, 'robots.txt'), 'utf8');
    assert.match(robots, /Sitemap: https:\/\/example\.github\.io\/free-read\/sitemap\.xml/);

    const sitemap = fs.readFileSync(path.join(outDir, 'sitemap.xml'), 'utf8');
    assert.match(sitemap, /<loc>https:\/\/example\.github\.io\/free-read\/<\/loc>/);
    assert.match(sitemap, /<loc>https:\/\/example\.github\.io\/free-read\/install\.json<\/loc>/);
    assert.equal(sitemap.includes('free-read//'), false);
  });

  it('normalizes custom domain SITE_URL cleanly', () => {
    const outDir = makeTempDir();
    buildWebsite({
      outDir,
      siteUrl: 'https://freeread.dev/',
    });

    const html = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    assert.match(html, /<link rel="canonical" href="https:\/\/freeread\.dev\/" \/>/);

    const sitemap = fs.readFileSync(path.join(outDir, 'sitemap.xml'), 'utf8');
    assert.match(sitemap, /<loc>https:\/\/freeread\.dev\/llms\.txt<\/loc>/);
    assert.equal(sitemap.includes('dev//'), false);
  });

  it('auto-detects Vercel production and preview environment variables and ships valid vercel.json configs', () => {
    const rootVercel = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'vercel.json'), 'utf8'),
    ) as { buildCommand: string; outputDirectory: string };
    assert.equal(rootVercel.buildCommand, 'npm run build -w @free-read/website');
    assert.equal(rootVercel.outputDirectory, 'packages/website/dist');

    const pkgVercel = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'packages', 'website', 'vercel.json'), 'utf8'),
    ) as { buildCommand: string; outputDirectory: string };
    assert.equal(pkgVercel.buildCommand, 'npm run build');
    assert.equal(pkgVercel.outputDirectory, 'dist');

    const envKeys = [
      'SITE_URL',
      'GITHUB_REPOSITORY',
      'VERCEL_ENV',
      'VERCEL_PROJECT_PRODUCTION_URL',
      'VERCEL_URL',
      'VERCEL_GIT_REPO_OWNER',
      'VERCEL_GIT_REPO_SLUG',
    ] as const;
    const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

    try {
      for (const k of envKeys) delete process.env[k];
      process.env.VERCEL_ENV = 'production';
      process.env.VERCEL_PROJECT_PRODUCTION_URL = 'www.freeread.ai';
      process.env.VERCEL_URL = 'free-read-abc123.vercel.app';
      process.env.VERCEL_GIT_REPO_OWNER = 'pixeltag-inc';
      process.env.VERCEL_GIT_REPO_SLUG = 'free-read';

      const prodDir = makeTempDir();
      const prodResult = buildWebsite({ outDir: prodDir });
      assert.equal(prodResult.siteUrl, 'https://www.freeread.ai');
      assert.equal(prodResult.githubRepository, 'pixeltag-inc/free-read');

      const prodHtml = fs.readFileSync(path.join(prodDir, 'index.html'), 'utf8');
      assert.match(prodHtml, /<link rel="canonical" href="https:\/\/www\.freeread\.ai\/" \/>/);
      assert.match(prodHtml, /href="https:\/\/github\.com\/pixeltag-inc\/free-read"/);

      process.env.VERCEL_ENV = 'preview';
      const previewDir = makeTempDir();
      const previewResult = buildWebsite({ outDir: previewDir });
      assert.equal(previewResult.siteUrl, 'https://free-read-abc123.vercel.app');
    } finally {
      for (const [k, val] of Object.entries(savedEnv)) {
        if (val !== undefined) {
          process.env[k] = val;
        } else {
          delete process.env[k];
        }
      }
    }
  });
});
