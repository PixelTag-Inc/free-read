import crypto from 'node:crypto';

export interface RedactedSoql {
  redactedTemplate: string;
  templateHash: string;
}

/**
 * Replaces SOQL string literals and numeric literals with `?` so raw query values
 * never appear in stdout audit logs (FR-019).
 */
export function redactSoqlLiterals(soql: string): RedactedSoql {
  let out = '';
  let i = 0;

  while (i < soql.length) {
    const ch = soql[i];
    // Single-quoted string literal (handles \' and '')
    if (ch === "'") {
      i++;
      while (i < soql.length) {
        if (soql[i] === '\\' && i + 1 < soql.length) {
          i += 2;
          continue;
        }
        if (soql[i] === "'" && soql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (soql[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      out += '?';
      continue;
    }

    // Standalone ISO date/datetime or numeric literal (not part of an identifier like Custom_1__c)
    const prev = i > 0 ? soql[i - 1] : ' ';
    if (!/[A-Za-z0-9_$]/.test(prev)) {
      if (/\d/.test(ch)) {
        const isoMatch = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?(?![A-Za-z0-9_$])/.exec(
          soql.slice(i),
        );
        if (isoMatch) {
          out += '?';
          i += isoMatch[0].length;
          continue;
        }
      }
      if (/\d/.test(ch) || (ch === '.' && /\d/.test(soql[i + 1] ?? ''))) {
        const numMatch = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?(?![A-Za-z_$])/.exec(soql.slice(i));
        if (numMatch) {
          out += '?';
          i += numMatch[0].length;
          continue;
        }
      }
    }

    out += ch;
    i++;
  }

  const normalized = out.replace(/\s+/g, ' ').trim();
  const templateHash = crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
  return { redactedTemplate: normalized, templateHash };
}
