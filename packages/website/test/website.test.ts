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
    const prevSiteUrl = process.env.SITE_URL;
    const prevRepo = process.env.GITHUB_REPOSITORY;
    delete process.env.SITE_URL;
    delete process.env.GITHUB_REPOSITORY;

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
        requirements: { node: string };
        mcp: { tools: string[] };
        platforms: { supported: string[]; planned: string[] };
        links: Record<string, string>;
      };
      assert.equal(manifest.package, 'free-read');
      assert.equal(manifest.requirements.node, '>=26.0.0');
      assert.deepEqual(manifest.mcp.tools, ['describe', 'query']);
      assert.equal(manifest.platforms.supported.includes('salesforce'), true);
      assert.equal(manifest.platforms.planned.includes('hubspot'), true);
      assert.equal(manifest.platforms.planned.includes('airtable'), true);
      assert.equal(manifest.links.commercial, 'https://www.getpixeltag.com');

      const llmsTxt = fs.readFileSync(path.join(outDir, 'llms.txt'), 'utf8');
      assert.match(llmsTxt, /https:\/\/www\.getpixeltag\.com/);
    } finally {
      if (prevSiteUrl !== undefined) process.env.SITE_URL = prevSiteUrl;
      if (prevRepo !== undefined) process.env.GITHUB_REPOSITORY = prevRepo;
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
});
