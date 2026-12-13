/**
 * MYRAA — PlanStore (Phase 5)
 *
 * Atomic, BOM-safe persistence of task plans in DATA_DIR/agent_plans.json.
 *
 * Write pattern: write to .tmp → rename (atomic replacement).
 * On load: strips UTF-8 BOM and leading/trailing whitespace.
 * Plans in status `waiting_for_approval` are loaded with that status preserved —
 * they do NOT auto-resume; the coordinator must wait for explicit user confirmation.
 */

import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { dataFile } from "../server_paths.ts";
import type { TaskPlan, PlanStatus } from "./PlannerTypes.ts";

function getPlansFile(): string {
  return dataFile("agent_plans.json");
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

async function readPlans(): Promise<Map<string, TaskPlan>> {
  const plansFile = getPlansFile();
  try {
    let raw = await fs.readFile(plansFile, "utf-8");
    // Strip BOM and whitespace (same defence as MemoryStore / server_memory.ts)
    raw = raw.replace(/^\uFEFF/, "").trim();
    if (!raw) return new Map();
    const arr: TaskPlan[] = JSON.parse(raw);
    if (!Array.isArray(arr)) return new Map();
    return new Map(arr.map((p) => [p.id, p]));
  } catch (err: any) {
    if (err.code === "ENOENT") return new Map();
    console.error("[PlanStore] Error reading agent_plans.json:", err);
    return new Map();
  }
}

async function writePlans(plans: Map<string, TaskPlan>): Promise<void> {
  const plansFile = getPlansFile();
  const arr = Array.from(plans.values());
  const json = JSON.stringify(arr, null, 2);
  const tmpFile = `${plansFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fs.writeFile(tmpFile, json, "utf-8");
    let renamed = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await fs.rename(tmpFile, plansFile);
        renamed = true;
        break;
      } catch (err: any) {
        if ((err.code === "EPERM" || err.code === "EBUSY") && attempt < 4) {
          await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
    if (!renamed) {
      await fs.rename(tmpFile, plansFile);
    }
  } catch (err) {
    console.error("[PlanStore] Error writing agent_plans.json:", err);
    // Attempt cleanup of orphaned tmp file
    try { await fs.unlink(tmpFile); } catch { /* ignore */ }
    throw err;
  }
}


// ---------------------------------------------------------------------------
// PlanStore
// ---------------------------------------------------------------------------

const _fileLocks = new Map<string, Promise<void>>();

/**
 * Serialize all read-modify-write operations on a plans JSON file within
 * the Node process so concurrent updates to distinct or same plans never
 * overwrite each other via interleaved readPlans() -> writePlans().
 */
async function withPlansFileLock<T>(plansFile: string, fn: () => Promise<T>): Promise<T> {
  const prev = _fileLocks.get(plansFile) || Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  _fileLocks.set(plansFile, prev.then(() => next, () => next));
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (_fileLocks.get(plansFile) === next) {
      _fileLocks.delete(plansFile);
    }
  }
}

export class PlanStore {
  /** Save (create or replace) a plan. */
  async savePlan(plan: TaskPlan): Promise<void> {
    const plansFile = getPlansFile();
    await withPlansFileLock(plansFile, async () => {
      const plans = await readPlans();
      const existing = plans.get(plan.id);
      const nextVersion =
        typeof plan.version === "number" && Number.isFinite(plan.version)
          ? plan.version
          : typeof existing?.version === "number"
            ? existing.version
            : 1;
      plan.version = nextVersion;
      plans.set(plan.id, { ...plan, version: nextVersion, updatedAt: new Date().toISOString() });
      await writePlans(plans);
    });
  }

  /** Return a single plan by ID, or undefined if not found. */
  async getPlan(id: string): Promise<TaskPlan | undefined> {
    const plans = await readPlans();
    return plans.get(id);
  }

  /** Return all stored plans ordered by createdAt descending. */
  async listPlans(): Promise<TaskPlan[]> {
    const plans = await readPlans();
    return Array.from(plans.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
  }

  /**
   * Return only plans explicitly associated with the given projectId, ordered by createdAt descending.
   * Plans without a matching projectId are strictly excluded (no global fallback).
   */
  async listPlansByProject(projectId: string): Promise<TaskPlan[]> {
    if (!projectId || typeof projectId !== "string" || !projectId.trim()) {
      return [];
    }
    const all = await this.listPlans();
    return all.filter(
      (p) => typeof p.projectId === "string" && p.projectId.trim() !== "" && p.projectId === projectId,
    );
  }

  /**
   * Partially update a plan. Only the supplied fields are overwritten.
   * Returns the updated plan, or undefined if the plan was not found.
   *
   * IMPORTANT: status `waiting_for_approval` is never auto-cleared here.
   * Only `PlannerCoordinator._resolveCheckpoint()` may advance that status.
   */
  async updatePlan(id: string, patch: Partial<TaskPlan>): Promise<TaskPlan | undefined> {
    const plansFile = getPlansFile();
    return withPlansFileLock(plansFile, async () => {
      const plans = await readPlans();
      const existing = plans.get(id);
      if (!existing) return undefined;
      const baseVersion = existing.version ?? 0;
      const updatedVersion =
        typeof patch.version === "number" && patch.version > baseVersion
          ? patch.version
          : baseVersion + 1;
      const updated: TaskPlan = {
        ...existing,
        ...patch,
        id,
        version: updatedVersion,
        updatedAt: new Date().toISOString(),
      };
      plans.set(id, updated);
      await writePlans(plans);
      return updated;
    });
  }

  /** Delete a plan by ID. Returns true if it existed, false otherwise. */
  async deletePlan(id: string): Promise<boolean> {
    const plansFile = getPlansFile();
    return withPlansFileLock(plansFile, async () => {
      const plans = await readPlans();
      const existed = plans.has(id);
      if (existed) {
        plans.delete(id);
        await writePlans(plans);
      }
      return existed;
    });
  }

  /**
   * Save a plan with optimistic concurrency control / version check.
   * If expectedVersion is specified and does not match existing plan version
   * (or plan was deleted concurrently), rejects with STALE_UPDATE_DETECTED
   * error to prevent stale overwrite. Automatically advances `plan.version`
   * when the caller has not already incremented it.
   */
  async savePlanAtomic(plan: TaskPlan, expectedVersion?: number): Promise<TaskPlan> {
    const plansFile = getPlansFile();
    return withPlansFileLock(plansFile, async () => {
      const plans = await readPlans();
      const existing = plans.get(plan.id);
      if (expectedVersion !== undefined) {
        if (!existing) {
          if (expectedVersion > 0) {
            throw new Error(
              `STALE_UPDATE_DETECTED: Plan '${plan.id}' was deleted concurrently (expected version ${expectedVersion}).`,
            );
          }
        } else {
          const currentVersion = existing.version;
          if (currentVersion !== undefined && currentVersion !== expectedVersion) {
            throw new Error(
              `STALE_UPDATE_DETECTED: Plan '${plan.id}' version mismatch. Expected ${expectedVersion}, but store has ${currentVersion}.`,
            );
          }
        }
      }

      const baseline = existing?.version ?? 0;
      const nextVersion =
        typeof plan.version === "number" && plan.version > baseline
          ? plan.version
          : Math.max(baseline, expectedVersion ?? 0, plan.version ?? 0) + 1;
      plan.version = nextVersion;

      const persisted: TaskPlan = {
        ...plan,
        version: nextVersion,
        updatedAt: new Date().toISOString(),
      };
      plans.set(plan.id, persisted);
      await writePlans(plans);
      return persisted;
    });
  }

  /**
   * Return a single plan by ID, verifying that if projectId is supplied,
   * the plan strictly matches that canonical project ID.
   */
  async getPlanWithProjectIsolation(id: string, projectId?: string): Promise<TaskPlan | undefined> {
    const plan = await this.getPlan(id);
    if (!plan) return undefined;
    if (projectId !== undefined && projectId !== null) {
      if (plan.projectId !== projectId) {
        return undefined; // Strictly isolated — invisible to other projects
      }
    }
    return plan;
  }

  /**
   * Return all plans whose status matches any of the given values.
   * Useful for the coordinator to locate orphaned `waiting_for_approval` plans
   * after a restart (to present them to the user rather than auto-resuming).
   */
  async findByStatus(...statuses: PlanStatus[]): Promise<TaskPlan[]> {
    const all = await this.listPlans();
    const set = new Set<PlanStatus>(statuses);
    return all.filter((p) => set.has(p.status));
  }
}

/** Module-level singleton. Tests may instantiate their own PlanStore. */
export const planStore = new PlanStore();
