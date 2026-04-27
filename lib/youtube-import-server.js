"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

function resolveTmpRoot(env = process.env) {
  return path.resolve(String(env.YOUTUBE_IMPORT_TMP_ROOT || os.tmpdir()));
}

function sanitizeRunId(value) {
  const text = String(value || "").trim().toLowerCase();
  if (!text) {
    throw new Error("runId is required");
  }
  if (!/^[a-z0-9_-]+$/.test(text)) {
    throw new Error("runId must be slug-like");
  }
  return text;
}

function buildRunRoot(runId, tmpRoot = resolveTmpRoot()) {
  return path.join(tmpRoot, `youtube-import-${sanitizeRunId(runId)}`);
}

function safeReadJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (_error) {
    return null;
  }
}

function tailLog(filePath, maxChars = 4000) {
  try {
    const text = fs.readFileSync(filePath, "utf8");
    return text.length > maxChars ? text.slice(-maxChars) : text;
  } catch (_error) {
    return "";
  }
}

function isPidAlive(pid) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    return false;
  }
  try {
    process.kill(numeric, 0);
    return true;
  } catch (_error) {
    return false;
  }
}

function readRunSnapshot({ runId, tmpRoot = resolveTmpRoot() }) {
  const root = buildRunRoot(runId, tmpRoot);
  const statePath = path.join(root, "state.json");
  const receiptPath = path.join(root, "receipt.json");
  const progressPath = path.join(root, "progress.log");
  const state = safeReadJson(statePath);
  const receipt = safeReadJson(receiptPath);
  const pid = state?.pid || state?.lock?.pid || null;
  return {
    runId: sanitizeRunId(runId),
    runRoot: root,
    exists: fs.existsSync(root),
    statePath,
    receiptPath,
    progressPath,
    state,
    receipt,
    progressTail: tailLog(progressPath),
    active: isPidAlive(pid),
  };
}

function listYoutubeImportRuns({ tmpRoot = resolveTmpRoot() } = {}) {
  let entries = [];
  try {
    entries = fs.readdirSync(tmpRoot, { withFileTypes: true });
  } catch (_error) {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("youtube-import-"))
    .map((entry) => entry.name.replace(/^youtube-import-/, ""))
    .filter(Boolean)
    .map((runId) => readRunSnapshot({ runId, tmpRoot }))
    .filter((snapshot) => snapshot.exists && snapshot.state)
    .sort((left, right) => {
      const leftTime = Date.parse(left.state?.lastUpdatedAt || left.state?.startedAt || "") || 0;
      const rightTime = Date.parse(right.state?.lastUpdatedAt || right.state?.startedAt || "") || 0;
      return rightTime - leftTime;
    });
}

function shouldLaunchRunner(snapshot) {
  const step = String(snapshot?.state?.currentStep || "").trim().toLowerCase();
  if (!snapshot?.exists) {
    return true;
  }
  if (snapshot.active && step && step !== "failed" && step !== "finalized") {
    return false;
  }
  return true;
}

function startYoutubeImportRun({
  vaultRoot,
  runId,
  url,
  project = "",
  category = "",
  titleHint = "",
  instructions = "",
  serverBaseUrl,
  spawnImpl = spawn,
  tmpRoot = resolveTmpRoot(),
  scriptPath = path.join(
    vaultRoot,
    "plugins",
    "agent-workbench",
    "skills",
    "youtube-url-import-orchestrator",
    "scripts",
    "run_youtube_import_orchestrator.py"
  ),
}) {
  if (!vaultRoot) {
    throw new Error("vaultRoot is required");
  }
  if (!url) {
    throw new Error("url is required");
  }
  const snapshot = readRunSnapshot({ runId, tmpRoot });
  if (!shouldLaunchRunner(snapshot)) {
    return {
      ok: true,
      started: false,
      runId: snapshot.runId,
      runRoot: snapshot.runRoot,
      state: snapshot.state || null,
    };
  }

  const args = [scriptPath, url, "--run-id", sanitizeRunId(runId)];
  if (project) {
    args.push("--project", project);
  }
  if (category) {
    args.push("--category", category);
  }
  if (titleHint) {
    args.push("--title-hint", titleHint);
  }
  if (instructions) {
    args.push("--instructions", instructions);
  }
  if (serverBaseUrl) {
    args.push("--server-base-url", serverBaseUrl);
  }

  const child = spawnImpl("python3", args, {
    cwd: vaultRoot,
    env: process.env,
    detached: true,
    stdio: "ignore",
  });
  if (typeof child.unref === "function") {
    child.unref();
  }

  return {
    ok: true,
    started: true,
    runId: sanitizeRunId(runId),
    runRoot: buildRunRoot(runId, tmpRoot),
    pid: child.pid || null,
  };
}

module.exports = {
  buildRunRoot,
  isPidAlive,
  listYoutubeImportRuns,
  readRunSnapshot,
  resolveTmpRoot,
  sanitizeRunId,
  shouldLaunchRunner,
  startYoutubeImportRun,
};
