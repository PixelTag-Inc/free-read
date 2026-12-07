export class MetricsRegistry {
  private readonly counters = new Map<string, number>();
  private readonly gauges = new Map<string, number>();

  private key(name: string, labels?: Record<string, string>): string {
    if (!labels || Object.keys(labels).length === 0) return name;
    const parts = Object.entries(labels)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}="${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`);
    return `${name}{${parts.join(',')}}`;
  }

  incCounter(name: string, labels?: Record<string, string>, delta = 1): void {
    const k = this.key(name, labels);
    this.counters.set(k, (this.counters.get(k) ?? 0) + delta);
  }

  setGauge(name: string, value: number, labels?: Record<string, string>): void {
    const k = this.key(name, labels);
    this.gauges.set(k, value);
  }

  renderPrometheus(): string {
    const lines: string[] = [];
    for (const [k, v] of [...this.counters.entries()].sort()) {
      lines.push(`${k} ${v}`);
    }
    for (const [k, v] of [...this.gauges.entries()].sort()) {
      lines.push(`${k} ${v}`);
    }
    return lines.join('\n') + (lines.length ? '\n' : '');
  }
}
