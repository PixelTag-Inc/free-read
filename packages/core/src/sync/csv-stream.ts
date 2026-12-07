export function parseCsvRecords(
  csvText: string,
  fieldTypes: Record<string, string>,
): Array<Record<string, unknown>> {
  const rows = parseCsvRows(csvText);
  if (rows.length <= 1) return [];
  const headers = rows[0];
  const out: Array<Record<string, unknown>> = [];
  for (let i = 1; i < rows.length; i++) {
    const vals = rows[i];
    if (vals.length === 1 && vals[0] === '') continue;
    const obj: Record<string, unknown> = {};
    for (let c = 0; c < headers.length; c++) {
      const col = headers[c];
      const raw = vals[c] ?? '';
      obj[col] = coerceCsvValue(raw, fieldTypes[col]);
    }
    out.push(obj);
  }
  return out;
}

export function coerceCsvValue(raw: string, sfType?: string): unknown {
  if (raw === '' || raw === undefined || raw === null) return null;
  if (sfType === 'boolean') {
    const low = raw.toLowerCase();
    if (low === 'true' || low === '1') return 1;
    if (low === 'false' || low === '0') return 0;
    return null;
  }
  if (sfType === 'int') {
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) ? n : null;
  }
  if (sfType === 'double' || sfType === 'currency' || sfType === 'percent') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
  return raw;
}

export function parseCsvRows(rawInput: string): string[][] {
  const input = rawInput.startsWith('\uFEFF') ? rawInput.slice(1) : rawInput;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}
