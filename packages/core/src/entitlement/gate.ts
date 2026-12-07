export interface QueryEntitlementGate {
  checkOrgAllowed(orgId: string, isSandbox: boolean): Promise<void>;
  checkQueryAllowed(orgId: string, now?: Date): Promise<void>;
  recordExecutedQuery(orgId: string, now?: Date): Promise<void>;
  getWarningHeaders(orgId: string, now?: Date): Record<string, string>;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export type BillingAndLicenseGate = QueryEntitlementGate;

export class NoopQueryGate implements QueryEntitlementGate {
  async checkOrgAllowed(): Promise<void> {}
  async checkQueryAllowed(): Promise<void> {}
  async recordExecutedQuery(): Promise<void> {}
  getWarningHeaders(): Record<string, string> {
    return {};
  }
  async flush(): Promise<void> {}
  async close(): Promise<void> {}
}

export const NoopBillingGate = NoopQueryGate;
