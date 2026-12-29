import { Router } from "express";
import type { Response } from "express";
import { getFileDownloadUrl, listBucketFiles, listBucketsWithStats } from "../services/bucketService.js";
import {
  LifecycleConflictError,
  getLifecycle,
  pauseLifecycle,
  resumeLifecycle,
  updateLifecycle,
} from "../services/lifecycleService.js";

export const bucketsRouter = Router();

async function sendLifecycle(res: Response, action: () => Promise<unknown>): Promise<void> {
  try {
    res.json({ lifecycle: await action() });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof LifecycleConflictError) {
      // Would wipe a folder: the portal asks the operator to confirm and resends with force.
      res.status(409).json({ error: message, code: "would_wipe", impact: err.impact });
      return;
    }
    console.error("Lifecycle operation failed:", message);
    res.status(400).json({ error: message });
  }
}

bucketsRouter.get("/:bucketId/lifecycle", (req, res) => sendLifecycle(res, () => getLifecycle(req.params.bucketId)));

bucketsRouter.put("/:bucketId/lifecycle", (req, res) =>
  sendLifecycle(res, () => {
    const days = req.body?.days;
    if (!days || typeof days !== "object") throw new Error("Informe os dias por pasta");
    return updateLifecycle(req.params.bucketId, days, req.body?.force === true);
  }),
);

bucketsRouter.post("/:bucketId/lifecycle/pause", (req, res) =>
  sendLifecycle(res, () =>
    pauseLifecycle(req.params.bucketId, {
      reason: String(req.body?.reason ?? ""),
      expectedReturn: req.body?.expectedReturn ? String(req.body.expectedReturn) : null,
    }),
  ),
);

bucketsRouter.post("/:bucketId/lifecycle/resume", (req, res) =>
  sendLifecycle(res, () => resumeLifecycle(req.params.bucketId, req.body?.force === true)),
);

bucketsRouter.get("/", async (req, res) => {
  try {
    const forceRefresh = req.query.refresh === "true";
    const listing = await listBucketsWithStats(forceRefresh);
    res.json(listing);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("Failed to list buckets:", message);
    res.status(502).json({ error: "Failed to fetch data from Backblaze B2" });
  }
});

bucketsRouter.get("/:bucketId/download", async (req, res) => {
  try {
    const fileName = req.query.fileName;
    if (typeof fileName !== "string" || !fileName) {
      res.status(400).json({ error: "Missing fileName query parameter" });
      return;
    }
    const url = await getFileDownloadUrl(req.params.bucketId, fileName);
    res.json({ url });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("Failed to create download URL:", message);
    res.status(502).json({ error: "Failed to fetch data from Backblaze B2" });
  }
});

bucketsRouter.get("/:bucketId/files", async (req, res) => {
  try {
    const forceRefresh = req.query.refresh === "true";
    const files = await listBucketFiles(req.params.bucketId, forceRefresh);
    res.json({ files });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("Failed to list files:", message);
    res.status(502).json({ error: "Failed to fetch data from Backblaze B2" });
  }
});
