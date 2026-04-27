const fs = require("fs");

const PRIORITY_LEVELS = {
  "human-ui-save": 1,
  "human-ui-structured-edit": 2,
  "watcher-ingest-claude": 3,
  "watcher-queue-bookkeeping": 3,
  "browser-ai-edit": 4,
  "browser-ai-create-followup": 5,
  "background-auto-summarize": 6,
  "reconcile-maintenance": 7,
};

class WriteCoordinator {
  constructor({ statPath = defaultStatPath, logger = () => {} } = {}) {
    this.statPath = statPath;
    this.logger = logger;
    this.pending = [];
    this.lockedPaths = new Set();
    this.sequence = 0;
    this.drainScheduled = false;
  }

  submit(request) {
    const targetPaths = normalizeTargetPaths(request?.targetPaths || []);
    if (!targetPaths.length) {
      throw new Error("WriteCoordinator requires at least one target path");
    }
    if (typeof request?.execute !== "function") {
      throw new Error("WriteCoordinator requires an execute function");
    }

    return new Promise((resolve, reject) => {
      this.pending.push({
        ...request,
        targetPaths,
        expectedMtimes: normalizeExpectedMtimes(request?.expectedMtimes || {}),
        priorityLevel: getPriorityLevel(request?.priority),
        sequence: this.sequence++,
        resolve,
        reject,
      });
      this.scheduleDrain();
    });
  }

  scheduleDrain() {
    if (this.drainScheduled) {
      return;
    }
    this.drainScheduled = true;
    queueMicrotask(() => {
      this.drainScheduled = false;
      this.drain();
    });
  }

  drain() {
    while (true) {
      const job = this.nextRunnableJob();
      if (!job) {
        return;
      }
      this.pending.splice(this.pending.indexOf(job), 1);
      for (const targetPath of job.targetPaths) {
        this.lockedPaths.add(targetPath);
      }
      void this.runJob(job);
    }
  }

  nextRunnableJob() {
    const runnable = this.pending
      .filter((job) => job.targetPaths.every((targetPath) => !this.lockedPaths.has(targetPath)))
      .sort(compareJobs);
    return runnable[0] || null;
  }

  async runJob(job) {
    try {
      const stalePaths = job.targetPaths.filter((targetPath) => {
        if (!Object.prototype.hasOwnProperty.call(job.expectedMtimes, targetPath)) {
          return false;
        }
        const currentMtime = this.statPath(targetPath);
        if (!Number.isFinite(currentMtime)) {
          return false;
        }
        return currentMtime > job.expectedMtimes[targetPath] + 1;
      });

      if (stalePaths.length) {
        const result = {
          ok: false,
          outcome: "rejected-stale",
          stalePaths,
        };
        this.logger({
          project: job.project || "",
          source: job.source || "",
          priority: job.priority || "",
          outcome: result.outcome,
          targetPaths: job.targetPaths,
          stalePaths,
        });
        job.resolve(result);
        return;
      }

      const value = await job.execute();
      const result = {
        ok: true,
        outcome: value?.outcome || "applied",
        ...value,
      };
      this.logger({
        project: job.project || "",
        source: job.source || "",
        priority: job.priority || "",
        outcome: result.outcome,
        targetPaths: job.targetPaths,
      });
      job.resolve(result);
    } catch (error) {
      job.reject(error);
    } finally {
      for (const targetPath of job.targetPaths) {
        this.lockedPaths.delete(targetPath);
      }
      this.scheduleDrain();
    }
  }
}

function compareJobs(left, right) {
  if (left.priorityLevel !== right.priorityLevel) {
    return left.priorityLevel - right.priorityLevel;
  }
  return left.sequence - right.sequence;
}

function getPriorityLevel(priority) {
  return PRIORITY_LEVELS[String(priority || "").trim()] || 999;
}

function normalizeTargetPaths(targetPaths) {
  return Array.from(new Set(
    targetPaths
      .map((targetPath) => String(targetPath || "").trim())
      .filter(Boolean)
  )).sort();
}

function normalizeExpectedMtimes(expectedMtimes) {
  const normalized = {};
  for (const [targetPath, value] of Object.entries(expectedMtimes)) {
    const normalizedPath = String(targetPath || "").trim();
    const normalizedValue = Number(value);
    if (!normalizedPath || !Number.isFinite(normalizedValue)) {
      continue;
    }
    normalized[normalizedPath] = normalizedValue;
  }
  return normalized;
}

function defaultStatPath(targetPath) {
  try {
    return fs.statSync(targetPath).mtimeMs;
  } catch (_error) {
    return NaN;
  }
}

module.exports = {
  PRIORITY_LEVELS,
  WriteCoordinator,
};
