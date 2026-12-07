import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { validateOutboundHttpsUrl } from '../../src/security/ssrf.ts';
import { redactSoqlLiterals } from '../../src/security/soql-redactor.ts';
import { SlidingWindowRateLimiter } from '../../src/security/rate-limiter.ts';
import { MetricsRegistry } from '../../src/security/metrics.ts';

describe('Security Hardening Helpers (Slice 5)', () => {
  it('blocks private CIDRs, loopback, link-local, and cloud metadata IPs in SSRF guard', async () => {
    const blockedUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'https://169.254.169.254/latest/meta-data/',
      'https://127.0.0.1/oauth',
      'https://10.0.0.5/oauth',
      'https://172.16.0.1/oauth',
      'https://192.168.1.10/oauth',
      'https://localhost/oauth',
      'https://[::1]/oauth',
      'https://[::ffff:127.0.0.1]/oauth',
      'https://[::ffff:169.254.169.254]/latest/meta-data/',
      'https://[64:ff9b::127.0.0.1]/oauth',
      'https://[fc00::1]/oauth',
      'https://[fe80::1]/oauth',
      'https://[ff02::1]/oauth',
      'https://[2002:7f00:0001::1]/oauth',
      'http://login.salesforce.com/', // non-HTTPS rejected
    ];
    for (const u of blockedUrls) {
      await assert.rejects(
        () => validateOutboundHttpsUrl(u, { lookupFn: async () => [{ address: '93.184.216.34', family: 4 }] }),
        `Expected SSRF rejection for ${u}`,
      );
    }

    // DNS rebinding to IPv4-mapped IPv6 or private IP -> rejected
    await assert.rejects(
      () =>
        validateOutboundHttpsUrl('https://evil.rebind.test/client.json', {
          lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
        }),
    );
    await assert.rejects(
      () =>
        validateOutboundHttpsUrl('https://evil6.rebind.test/client.json', {
          lookupFn: async () => [{ address: '::ffff:a9fe:a9fe', family: 6 }],
        }),
    );

    // Public IPv6 and legitimate public HTTPS hostname pass
    const valid6 = await validateOutboundHttpsUrl('https://[2606:4700:4700::1111]/', {
      lookupFn: async () => [{ address: '2606:4700:4700::1111', family: 6 }],
    });
    assert.equal(valid6.hostname, '[2606:4700:4700::1111]');

    // Legitimate public HTTPS hostname passes
    const valid = await validateOutboundHttpsUrl('https://acme.my.salesforce.com', {
      lookupFn: async () => [{ address: '13.108.238.10', family: 4 }],
    });
    assert.equal(valid.hostname, 'acme.my.salesforce.com');
  });

  it('redacts SOQL string and numeric literals while preserving template hash stability', () => {
    const r1 = redactSoqlLiterals(
      "SELECT Id, Name FROM Account WHERE Name = 'Secret Corp' AND AnnualRevenue > 50000 AND Id IN ('001_1', '001_2')",
    );
    const r2 = redactSoqlLiterals(
      "SELECT Id, Name FROM Account WHERE Name = 'Other Corp' AND AnnualRevenue > 99999 AND Id IN ('001_8', '001_9')",
    );
    assert.ok(!r1.redactedTemplate.includes('Secret Corp'));
    assert.ok(!r1.redactedTemplate.includes('50000'));
    assert.ok(r1.redactedTemplate.includes('?'));
    assert.equal(r1.templateHash, r2.templateHash);
    assert.equal(r1.templateHash.length, 64);

    // Redacts full ISO timestamps and scientific notation while keeping field names intact
    const iso1 = redactSoqlLiterals(
      'SELECT Custom_1__c FROM Account WHERE CreatedDate >= 2026-01-01T12:34:56.789Z AND AnnualRevenue > 1.5e6',
    );
    const iso2 = redactSoqlLiterals(
      'SELECT Custom_1__c FROM Account WHERE CreatedDate >= 2025-12-31T00:00:00Z AND AnnualRevenue > 2e3',
    );
    assert.equal(iso1.redactedTemplate, 'SELECT Custom_1__c FROM Account WHERE CreatedDate >= ? AND AnnualRevenue > ?');
    assert.equal(iso1.templateHash, iso2.templateHash);
  });

  it('enforces sliding-window rate limits with retryAfterSeconds and prunes expired keys', () => {
    let nowMs = 1_000_000;
    const limiter = new SlidingWindowRateLimiter(() => nowMs);
    assert.equal(limiter.check('ip:1.2.3.4', 2, 60_000).allowed, true);
    assert.equal(limiter.check('ip:1.2.3.4', 2, 60_000).allowed, true);
    const third = limiter.check('ip:1.2.3.4', 2, 60_000);
    assert.equal(third.allowed, false);
    assert.ok(third.retryAfterSeconds >= 1);

    nowMs += 60_001;
    assert.equal(limiter.check('ip:1.2.3.4', 2, 60_000).allowed, true);

    // Trigger periodic pruning after >1000 keys
    for (let i = 0; i < 1100; i++) {
      limiter.check(`temp:${i}`, 5, 1000);
    }
    nowMs += 2000;
    limiter.check('trigger_prune', 5, 1000);
    assert.ok(limiter.getTrackedKeyCount() < 100);
  });

  it('formats Prometheus metrics exposition text and escapes backslashes/newlines', () => {
    const reg = new MetricsRegistry();
    reg.incCounter('freeread_queries_total', { status: 'ok', note: 'line1\\line2\n"q"' });
    reg.setGauge('freeread_shard_disk_ratio', 0.42);
    const text = reg.renderPrometheus();
    assert.match(text, /freeread_queries_total\{note="line1\\\\line2\\n\\"q\\"",status="ok"\} 1/);
    assert.match(text, /freeread_shard_disk_ratio 0\.42/);
  });
});
