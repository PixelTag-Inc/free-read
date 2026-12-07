export interface LocalMePayload {
  authenticated: boolean;
  mode: 'local';
  csrfToken?: string;
  user?: { userId: string; username: string; orgId: string; role: 'admin' };
  activeOrg?: {
    orgId: string;
    orgName: string;
    instanceUrl: string;
    status: string;
    syncSchedule: string;
    syncHourUtc: number;
    syncMode: string;
    lastSyncedAt?: string | null;
    syncConfig: {
      objectAllowlist: string[];
      fieldDenylist: Record<string, string[]>;
      customObjectHierarchyOverrides: Record<string, boolean>;
    };
  } | null;
  preflightStatus?: string;
  orgs?: Array<{ orgId: string; orgName: string; role: string; status: string }>;
}
