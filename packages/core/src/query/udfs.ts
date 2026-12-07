import type { DatabaseSync } from 'node:sqlite';

/**
 * Registers the 3 targeted deterministic JS UDFs from FR-011:
 *  - SF_ADDMONTHS(dateStr, months): end-of-month snapping
 *  - SF_VALUE(val): strict numeric parsing returning null on non-numeric strings
 *  - SF_ROUND(val, digits): exact decimal half-up rounding
 */
export function registerFormulaUdfs(db: DatabaseSync): void {
  db.function('SF_ADDMONTHS', { deterministic: true }, (dateVal, monthsVal) => {
    if (dateVal === null || dateVal === undefined || monthsVal === null || monthsVal === undefined) {
      return null;
    }
    const raw = String(dateVal).trim();
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const delta = Math.trunc(Number(monthsVal));
    if (!Number.isFinite(delta)) return null;

    const srcLastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const isSrcEom = day === srcLastDay;

    const zeroBasedMonth = year * 12 + (month - 1) + delta;
    const targetYear = Math.floor(zeroBasedMonth / 12);
    const targetMonth = ((zeroBasedMonth % 12) + 12) % 12 + 1;
    const targetLastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();

    const targetDay = isSrcEom ? targetLastDay : Math.min(day, targetLastDay);
    const mm = String(targetMonth).padStart(2, '0');
    const dd = String(targetDay).padStart(2, '0');
    return `${String(targetYear).padStart(4, '0')}-${mm}-${dd}`;
  });

  db.function('SF_VALUE', { deterministic: true }, (val) => {
    if (val === null || val === undefined) return null;
    if (typeof val === 'number') return Number.isFinite(val) ? val : null;
    const s = String(val).trim();
    if (!s || !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)) {
      return null;
    }
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  });

  db.function('SF_ROUND', { deterministic: true }, (val, digitsVal) => {
    if (val === null || val === undefined) return null;
    const num = Number(val);
    const digits = digitsVal === null || digitsVal === undefined ? 0 : Math.trunc(Number(digitsVal));
    if (!Number.isFinite(num) || !Number.isFinite(digits)) return null;
    if (Math.abs(digits) > 100) return num;
    const factor = 10 ** digits;
    if (!Number.isFinite(factor) || factor === 0) return num;
    const sign = num < 0 ? -1 : 1;
    const absScaled = Math.abs(num) * factor;
    if (!Number.isFinite(absScaled)) return num;
    const corrected = Number(absScaled.toPrecision(15));
    const rounded = Math.floor(corrected + 0.5);
    return (sign * rounded) / factor;
  });
}
