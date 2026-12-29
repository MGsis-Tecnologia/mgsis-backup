import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getAuthorizedB2 } from "./b2Client.js";
import { invalidateBucketFiles, listBucketFiles } from "./bucketService.js";

// Ciclo de vida = regras do próprio bucket no B2 ("esconder N dias após o envio,
// apagar 1 dia depois de escondido"). O B2 é a fonte da verdade das regras; aqui
// só guardamos as pausas (as regras originais, para religar como estavam).

export interface LifecycleRule {
  fileNamePrefix: string;
  daysFromUploadingToHiding: number | null;
  daysFromHidingToDeleting: number | null;
  daysFromStartingToCancelingUnfinishedLargeFiles?: number | null;
}

export interface PauseRecord {
  bucketId: string;
  bucketName: string;
  pausedAt: string;
  reason: string;
  expectedReturn: string | null; // YYYY-MM-DD
  originalRules: LifecycleRule[];
}

/** What a set of rules would do to the files that are in the bucket right now. */
export interface RuleImpact {
  fileNamePrefix: string;
  days: number;
  totalFiles: number;
  filesToHide: number;
  newestUploadAt: string | null;
}

export interface LifecycleInfo {
  bucketId: string;
  bucketName: string;
  rules: LifecycleRule[];
  pause: PauseRecord | null;
  /** When paused: what turning the original rules back on would hide right away. */
  resumeImpact: RuleImpact[] | null;
}

/** Profiles whose files are backups that a pause must keep. Verificação stays as is. */
const PAUSABLE_PROFILES = new Set(["diario", "fotos", "logs", "fisico"]);
const HIDE_TO_DELETE_DAYS = 1;
const MAX_DAYS = 3650;

export class LifecycleConflictError extends Error {
  constructor(
    message: string,
    public readonly impact: RuleImpact[],
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------- pause store

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(currentDir, "../../data");
const PAUSES_FILE = path.join(DATA_DIR, "lifecycle-pauses.json");

export async function readPauses(): Promise<Record<string, PauseRecord>> {
  try {
    return JSON.parse(await fs.readFile(PAUSES_FILE, "utf8")) as Record<string, PauseRecord>;
  } catch {
    return {};
  }
}

async function writePauses(pauses: Record<string, PauseRecord>): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(PAUSES_FILE, JSON.stringify(pauses, null, 2), "utf8");
}

// ---------------------------------------------------------------- B2 access

interface B2BucketWithRules {
  bucketId: string;
  bucketName: string;
  bucketType: string;
  revision: number;
  lifecycleRules: LifecycleRule[];
}

async function getBucket(bucketId: string): Promise<B2BucketWithRules> {
  const b2 = await getAuthorizedB2();
  // The typings demand bucketName, but the library (and B2) accept bucketId alone.
  const { data } = await b2.getBucket({ bucketId } as never);
  const bucket = (data.buckets as B2BucketWithRules[])[0];
  if (!bucket) throw new Error(`Bucket não encontrado: ${bucketId}`);
  return bucket;
}

async function setRules(bucket: B2BucketWithRules, rules: LifecycleRule[]): Promise<void> {
  const b2 = await getAuthorizedB2();
  // backblaze-b2's updateBucket only sends bucketId/bucketType and silently drops
  // lifecycleRules, so the whole body goes in axiosOverride. ifRevisionIs makes B2
  // refuse the write if someone changed the bucket since we read it.
  await b2.updateBucket({
    bucketId: bucket.bucketId,
    bucketType: bucket.bucketType,
    axiosOverride: {
      data: {
        accountId: (b2 as unknown as { accountId: string }).accountId,
        bucketId: bucket.bucketId,
        bucketType: bucket.bucketType,
        lifecycleRules: rules,
        ifRevisionIs: bucket.revision,
      },
    },
  } as never);
  const check = await getBucket(bucket.bucketId);
  if (JSON.stringify(normalizeRules(check.lifecycleRules)) !== JSON.stringify(normalizeRules(rules))) {
    throw new Error("O B2 não aplicou as regras novas");
  }
  invalidateBucketFiles(bucket.bucketId);
}

function normalizeRules(rules: LifecycleRule[]) {
  return rules
    .map((r) => [r.fileNamePrefix, r.daysFromUploadingToHiding ?? null, r.daysFromHidingToDeleting ?? null])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
}

export function profileOfPrefix(prefix: string): string {
  return prefix.replace(/\/+$/, "").split("/").pop() ?? "";
}

// ---------------------------------------------------------------- impact

async function computeImpact(bucketId: string, rules: LifecycleRule[]): Promise<RuleImpact[]> {
  const files = await listBucketFiles(bucketId, true);
  const now = Date.now();
  return rules
    .filter((r) => r.daysFromUploadingToHiding)
    .map((rule) => {
      const days = rule.daysFromUploadingToHiding as number;
      const matching = files.filter((f) => f.fileName.startsWith(rule.fileNamePrefix));
      const cutoff = now - days * 24 * 60 * 60 * 1000;
      return {
        fileNamePrefix: rule.fileNamePrefix,
        days,
        totalFiles: matching.length,
        filesToHide: matching.filter((f) => Date.parse(f.uploadedAt) < cutoff).length,
        newestUploadAt: matching[0]?.uploadedAt ?? null, // listBucketFiles is newest-first
      };
    });
}

/** Rules that would wipe every file of a folder that still has backups. */
function wipesAFolder(impact: RuleImpact[]): RuleImpact[] {
  return impact.filter((i) => i.totalFiles > 0 && i.filesToHide === i.totalFiles);
}

function describeWipe(wiped: RuleImpact[]): string {
  const folders = wiped.map((i) => `${profileOfPrefix(i.fileNamePrefix)} (${i.totalFiles} arquivo(s))`).join(", ");
  return `Todos os arquivos destas pastas têm mais dias que o limite e seriam apagados: ${folders}`;
}

// ---------------------------------------------------------------- operations

export async function getLifecycle(bucketId: string): Promise<LifecycleInfo> {
  const bucket = await getBucket(bucketId);
  const pause = (await readPauses())[bucketId] ?? null;
  return {
    bucketId,
    bucketName: bucket.bucketName,
    rules: bucket.lifecycleRules,
    pause,
    resumeImpact: pause ? await computeImpact(bucketId, pause.originalRules) : null,
  };
}

/**
 * Sets how many days each folder keeps its files. `days` maps a rule prefix to a
 * number of days, or null to stop cleaning that folder. Rules not mentioned are kept.
 */
export async function updateLifecycle(
  bucketId: string,
  days: Record<string, number | null>,
  force: boolean,
): Promise<LifecycleInfo> {
  if ((await readPauses())[bucketId]) {
    throw new Error("A limpeza deste bucket está pausada. Retome antes de mudar os dias.");
  }
  const bucket = await getBucket(bucketId);
  const byPrefix = new Map(bucket.lifecycleRules.map((r) => [r.fileNamePrefix, r]));

  for (const [prefix, value] of Object.entries(days)) {
    if (!prefix.trim()) throw new Error("Prefixo vazio");
    if (value === null) {
      byPrefix.delete(prefix);
      continue;
    }
    if (!Number.isInteger(value) || value < 1 || value > MAX_DAYS) {
      throw new Error(`Dias inválidos para ${prefix}: use um número inteiro de 1 a ${MAX_DAYS}`);
    }
    const existing = byPrefix.get(prefix);
    byPrefix.set(prefix, {
      fileNamePrefix: prefix,
      daysFromUploadingToHiding: value,
      daysFromHidingToDeleting: existing?.daysFromHidingToDeleting ?? HIDE_TO_DELETE_DAYS,
      daysFromStartingToCancelingUnfinishedLargeFiles:
        existing?.daysFromStartingToCancelingUnfinishedLargeFiles ?? null,
    });
  }

  const rules = [...byPrefix.values()];
  const changed = rules.filter((r) => days[r.fileNamePrefix] !== undefined);
  const wiped = wipesAFolder(await computeImpact(bucketId, changed));
  if (wiped.length && !force) throw new LifecycleConflictError(describeWipe(wiped), wiped);

  await setRules(bucket, rules);
  return getLifecycle(bucketId);
}

/** Stops the cleanup of the backup folders, keeping the current rules to turn back on later. */
export async function pauseLifecycle(
  bucketId: string,
  input: { reason: string; expectedReturn: string | null },
): Promise<LifecycleInfo> {
  const pauses = await readPauses();
  if (pauses[bucketId]) throw new Error("A limpeza deste bucket já está pausada");
  if (input.expectedReturn && !/^\d{4}-\d{2}-\d{2}$/.test(input.expectedReturn)) {
    throw new Error("Data de retorno inválida");
  }

  const bucket = await getBucket(bucketId);
  const kept = bucket.lifecycleRules.filter((r) => !PAUSABLE_PROFILES.has(profileOfPrefix(r.fileNamePrefix)));

  // Save first: if the B2 call fails after this, the original rules are not lost.
  pauses[bucketId] = {
    bucketId,
    bucketName: bucket.bucketName,
    pausedAt: new Date().toISOString(),
    reason: input.reason.trim(),
    expectedReturn: input.expectedReturn || null,
    originalRules: bucket.lifecycleRules,
  };
  await writePauses(pauses);

  try {
    await setRules(bucket, kept);
  } catch (err) {
    delete pauses[bucketId];
    await writePauses(pauses);
    throw err;
  }
  await unhideFiles(bucketId);
  return getLifecycle(bucketId);
}

/**
 * Brings back files B2 already hid but has not deleted yet (hidden files are
 * deleted 1 day later). Deleting the "hide" marker makes the file visible again.
 */
async function unhideFiles(bucketId: string): Promise<number> {
  const b2 = await getAuthorizedB2();
  let restored = 0;
  let startFileName: string | null = "";
  let startFileId: string | null = null;
  do {
    const { data } = await b2.listFileVersions({
      bucketId,
      startFileName: startFileName ?? "",
      startFileId: startFileId ?? undefined,
      maxFileCount: 1000,
    } as never);
    for (const f of data.files as { action: string; fileId: string; fileName: string }[]) {
      if (f.action !== "hide") continue;
      if (!PAUSABLE_PROFILES.has(profileOfPrefix(f.fileName.slice(0, f.fileName.lastIndexOf("/"))))) continue;
      await b2.deleteFileVersion({ fileId: f.fileId, fileName: f.fileName });
      restored += 1;
    }
    startFileName = data.nextFileName;
    startFileId = data.nextFileId;
  } while (startFileName);
  if (restored) invalidateBucketFiles(bucketId);
  return restored;
}

/** Turns the saved rules back on. */
export async function resumeLifecycle(bucketId: string, force: boolean): Promise<LifecycleInfo> {
  const pauses = await readPauses();
  const pause = pauses[bucketId];
  if (!pause) throw new Error("A limpeza deste bucket não está pausada");

  const bucket = await getBucket(bucketId);
  const wiped = wipesAFolder(await computeImpact(bucketId, pause.originalRules));
  if (wiped.length && !force) throw new LifecycleConflictError(describeWipe(wiped), wiped);

  // Rules changed in the meantime (e.g. verificação) win over the saved copy.
  const current = new Map(bucket.lifecycleRules.map((r) => [r.fileNamePrefix, r]));
  for (const rule of pause.originalRules) {
    if (!current.has(rule.fileNamePrefix)) current.set(rule.fileNamePrefix, rule);
  }
  await setRules(bucket, [...current.values()]);

  delete pauses[bucketId];
  await writePauses(pauses);
  return getLifecycle(bucketId);
}
