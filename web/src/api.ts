import type {
  BucketFile,
  BucketListing,
  ConnectionTestResult,
  LifecycleInfo,
  PgTargetInput,
  RestoreDefaults,
  RestoreJob,
  RuleImpact,
  WsConfigInfo,
  WsTestResult,
} from "./types.js";

export async function fetchWsConfig(): Promise<WsConfigInfo> {
  const res = await fetch("/api/ws-config");
  if (!res.ok) throw new Error(`Falha ao carregar a configuração (${res.status})`);
  return res.json();
}

export async function saveWsConfig(input: { url: string; token: string; cnpj: string }): Promise<void> {
  const res = await fetch("/api/ws-config", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Falha ao salvar (${res.status})`);
}

export async function testWsConnection(): Promise<WsTestResult> {
  const res = await fetch("/api/ws-config/test", { method: "POST" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Falha ao testar (${res.status})`);
  return data;
}

export async function fetchBuckets(refresh = false): Promise<BucketListing> {
  const res = await fetch(`/api/buckets${refresh ? "?refresh=true" : ""}`);
  if (!res.ok) {
    throw new Error(`Failed to fetch buckets: ${res.status}`);
  }
  return res.json();
}

export async function fetchBucketFiles(bucketId: string, refresh = false): Promise<BucketFile[]> {
  const res = await fetch(`/api/buckets/${encodeURIComponent(bucketId)}/files${refresh ? "?refresh=true" : ""}`);
  if (!res.ok) {
    throw new Error(`Failed to fetch files: ${res.status}`);
  }
  const data = await res.json();
  return data.files;
}

export async function fetchDownloadUrl(bucketId: string, fileName: string): Promise<string> {
  const res = await fetch(
    `/api/buckets/${encodeURIComponent(bucketId)}/download?fileName=${encodeURIComponent(fileName)}`,
  );
  if (!res.ok) {
    throw new Error(`Failed to create download link: ${res.status}`);
  }
  const data = await res.json();
  return data.url;
}

export async function fetchRestoreDefaults(): Promise<RestoreDefaults> {
  const res = await fetch("/api/restore-defaults");
  if (!res.ok) throw new Error(`Failed to fetch defaults: ${res.status}`);
  return res.json();
}

export async function testConnection(target: PgTargetInput): Promise<ConnectionTestResult> {
  const res = await fetch("/api/restore/test-connection", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(target),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Falha ao testar conexão (${res.status})`);
  return data;
}

export class DatabaseExistsError extends Error {}

export async function startRestore(params: {
  bucketId: string;
  fileName: string;
  sizeBytes: number;
  target: PgTargetInput;
  dropExisting: boolean;
}): Promise<RestoreJob> {
  const res = await fetch("/api/restore", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...params.target,
      bucketId: params.bucketId,
      fileName: params.fileName,
      sizeBytes: params.sizeBytes,
      dropExisting: params.dropExisting,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 409 && data.code === "database_exists") {
    throw new DatabaseExistsError(data.error);
  }
  if (!res.ok) throw new Error(data.error || `Falha ao iniciar a restauração (${res.status})`);
  return data.job;
}

export async function fetchRestoreJob(jobId: string): Promise<RestoreJob> {
  const res = await fetch(`/api/restore/${encodeURIComponent(jobId)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Falha ao consultar o job (${res.status})`);
  return data.job;
}

export async function sendTestEmail(toEmail: string, subject: string, htmlContent: string): Promise<{ success: boolean; messageId: string }> {
  const res = await fetch("/api/email/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ toEmail, subject, htmlContent }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Falha ao enviar email (${res.status})`);
  return data;
}

/** The change would wipe every file of a folder; resend with force after the operator confirms. */
export class LifecycleWipeError extends Error {
  constructor(
    message: string,
    public readonly impact: RuleImpact[],
  ) {
    super(message);
  }
}

async function lifecycleRequest(path: string, method: string, body?: unknown): Promise<LifecycleInfo> {
  const res = await fetch(path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 409 && data.code === "would_wipe") throw new LifecycleWipeError(data.error, data.impact);
  if (!res.ok) throw new Error(data.error || `Falha na operação (${res.status})`);
  return data.lifecycle;
}

const lifecyclePath = (bucketId: string) => `/api/buckets/${encodeURIComponent(bucketId)}/lifecycle`;

export function fetchLifecycle(bucketId: string): Promise<LifecycleInfo> {
  return lifecycleRequest(lifecyclePath(bucketId), "GET");
}

export function updateLifecycleDays(
  bucketId: string,
  days: Record<string, number | null>,
  force = false,
): Promise<LifecycleInfo> {
  return lifecycleRequest(lifecyclePath(bucketId), "PUT", { days, force });
}

export function pauseLifecycle(
  bucketId: string,
  input: { reason: string; expectedReturn: string | null },
): Promise<LifecycleInfo> {
  return lifecycleRequest(`${lifecyclePath(bucketId)}/pause`, "POST", input);
}

export function resumeLifecycle(bucketId: string, force = false): Promise<LifecycleInfo> {
  return lifecycleRequest(`${lifecyclePath(bucketId)}/resume`, "POST", { force });
}
