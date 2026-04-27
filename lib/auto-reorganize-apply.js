const fs = require("fs");
const path = require("path");

function isAutoReorganizeMoveCandidateEligibleForApply(candidate = {}) {
  const confidence = String(candidate?.confidence || "").trim().toLowerCase();
  const currentCategory = normalizeCategory(candidate?.currentCategory);
  const suggestedCategory = normalizeCategory(candidate?.suggestedCategory);
  const matchedLabelCount = getMatchedLabelCount(candidate);
  const lowConfidenceWithCorroboration = confidence === "low" && matchedLabelCount >= 2;
  const rootMoveAllowed = currentCategory === "root" && confidence === "high";
  const nonRootMoveAllowed = (
    !isReservedCategory(currentCategory)
    && (confidence === "high" || confidence === "medium" || lowConfidenceWithCorroboration)
  );

  return (
    (rootMoveAllowed || nonRootMoveAllowed)
    && currentCategory
    && suggestedCategory
    && !isReservedCategory(suggestedCategory)
    && !String(candidate?.applyBlockedReason || "").trim()
  );
}

function buildAutoReorganizeApplyPlan({ project, index, proposal, approvedPageIds = [] } = {}) {
  const pageMoveCandidates = Array.isArray(proposal?.pageMoveCandidates) ? proposal.pageMoveCandidates : [];
  const approvedIdSet = new Set(
    Array.from(approvedPageIds)
      .map((value) => String(value || "").trim())
      .filter(Boolean)
  );

  const approvedMovePlans = pageMoveCandidates
    .filter((candidate) => {
      const pageId = String(candidate?.pageId || "").trim();
      return pageId && approvedIdSet.has(pageId);
    })
    .map((candidate) => buildAutoReorganizeMovePlan({ project, index, candidate }))
    .filter(Boolean);

  return {
    generatedAt: new Date().toISOString(),
    project: {
      name: String(project?.name || ""),
      path: String(project?.path || ""),
      description: String(project?.description || ""),
    },
    proposal: {
      generatedAt: String(proposal?.generatedAt || ""),
      summary: {
        pageCount: Number(proposal?.summary?.pageCount || 0),
        moveCandidateCount: Number(proposal?.summary?.moveCandidateCount || 0),
      },
    },
    approvedPageIds: Array.from(approvedIdSet),
    approvedMoveCount: approvedMovePlans.length,
    approvedMovePlans,
  };
}

function buildAutoReorganizeMovePlan({ project, index, candidate } = {}) {
  const pageId = String(candidate?.pageId || "").trim();
  if (!pageId) {
    return null;
  }

  const page = index?.byId?.get(pageId);
  if (!page) {
    return {
      operation: "move-page",
      pageId,
      blocked: true,
      blockedReason: "Page not found in the current project index",
    };
  }

  const nextCategory = normalizeCategory(candidate?.suggestedCategory);
  if (!nextCategory || isReservedCategory(nextCategory)) {
    return {
      operation: "move-page",
      pageId,
      blocked: true,
      blockedReason: "Suggested category is invalid or reserved",
    };
  }

  const nextSlug = String(page.slug || "").trim();
  if (!nextSlug) {
    return {
      operation: "move-page",
      pageId,
      blocked: true,
      blockedReason: "Page slug is missing",
    };
  }

  const nextId = `${nextCategory}/${nextSlug}`;
  const nextFilePath = path.join(project.path, "wiki", nextCategory, `${nextSlug}.md`);
  if (nextId !== page.id && index?.byId?.has(nextId)) {
    return {
      operation: "move-page",
      pageId,
      blocked: true,
      blockedReason: `Destination page id ${nextId} already exists`,
      conflictPath: nextFilePath,
    };
  }

  if (nextFilePath !== page.filePath && fs.existsSync(nextFilePath)) {
    return {
      operation: "move-page",
      pageId,
      blocked: true,
      blockedReason: `Destination file already exists at ${nextFilePath}`,
      conflictPath: nextFilePath,
    };
  }

  const plannedWrites = [];
  const wikiRoot = path.join(project.path, "wiki");
  const markdownFiles = walkMarkdownFiles(wikiRoot);
  const normalizedOldTarget = getWikiTargetForPage(page);
  const normalizedNewTarget = `${nextCategory}/${nextSlug}`;

  for (const filePath of markdownFiles) {
    const original = fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
    const updated = replaceWikiLinks(original, normalizedOldTarget, normalizedNewTarget);
    if (updated !== original) {
      plannedWrites.push({
        filePath,
        content: updated,
      });
    }
  }

  const targetPaths = normalizeTargetPaths([
    page.filePath,
    nextFilePath,
    ...plannedWrites.map((entry) => entry.filePath),
  ]);
  const expectedMtimes = buildExpectedMtimes([
    [page.filePath, page.mtimeMs],
    ...plannedWrites
      .map((entry) => [entry.filePath, readMtimeMs(entry.filePath)])
      .filter(([_filePath, mtimeMs]) => Number.isFinite(mtimeMs)),
  ]);

  return {
    operation: "move-page",
    pageId: page.id,
    previousId: page.id,
    previousTitle: page.title,
    previousCategory: page.category,
    nextId,
    nextTitle: page.title,
    nextSlug,
    nextCategory,
    sourceFilePath: page.filePath,
    destinationFilePath: nextFilePath,
    targetPaths,
    expectedMtimes,
    plannedWrites,
    changedFiles: plannedWrites
      .map((entry) => slashify(path.relative(project.path, entry.filePath)))
      .sort(),
    blocked: false,
  };
}

function createAutoReorganizeWriteBundle(project, movePlan) {
  if (!movePlan || movePlan.blocked) {
    return null;
  }

  return {
    project: String(project?.name || ""),
    source: "project-auto-reorganize",
    priority: "reconcile-maintenance",
    targetPaths: movePlan.targetPaths,
    expectedMtimes: movePlan.expectedMtimes,
    execute: async () => {
      if (
        movePlan.sourceFilePath !== movePlan.destinationFilePath
        && fs.existsSync(movePlan.destinationFilePath)
      ) {
        throw new Error(`Destination file already exists at ${movePlan.destinationFilePath}`);
      }
      fs.mkdirSync(path.dirname(movePlan.destinationFilePath), { recursive: true });
      for (const entry of movePlan.plannedWrites) {
        fs.mkdirSync(path.dirname(entry.filePath), { recursive: true });
        fs.writeFileSync(entry.filePath, entry.content, "utf8");
      }
      if (movePlan.sourceFilePath !== movePlan.destinationFilePath) {
        fs.renameSync(movePlan.sourceFilePath, movePlan.destinationFilePath);
      }

      return {
        pageId: movePlan.nextId,
        previousId: movePlan.previousId,
        changedFiles: movePlan.changedFiles.concat(
          movePlan.sourceFilePath !== movePlan.destinationFilePath
            ? [slashify(path.relative(String(project?.path || ""), movePlan.destinationFilePath))]
            : []
        ),
        path: movePlan.destinationFilePath,
      };
    },
  };
}

function normalizeTargetPaths(targetPaths) {
  return Array.from(
    new Set(
      targetPaths
        .map((targetPath) => String(targetPath || "").trim())
        .filter(Boolean)
    )
  ).sort();
}

function buildExpectedMtimes(entries = []) {
  return Object.fromEntries(
    entries
      .map(([filePath, value]) => [String(filePath || "").trim(), Number(value)])
      .filter(([filePath, value]) => filePath && Number.isFinite(value))
  );
}

function readMtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch (_error) {
    return NaN;
  }
}

function walkMarkdownFiles(root) {
  const results = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkMarkdownFiles(entryPath));
      continue;
    }
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      results.push(entryPath);
    }
  }
  return results;
}

function replaceWikiLinks(content, oldTarget, newTarget) {
  const pattern = new RegExp(`\\[\\[${escapeRegExp(oldTarget)}(?=([\\]|#]))`, "g");
  return String(content || "").replace(pattern, `[[${newTarget}`);
}

function getWikiTargetForPage(page = {}) {
  const category = normalizeCategory(page?.category);
  const slug = String(page?.slug || "").trim();
  if (!slug) {
    return "";
  }
  if (category === "root") {
    return String(page?.id || "").trim() || slug;
  }
  return `${category}/${slug}`;
}

function normalizeCategory(value) {
  return String(value || "").trim().toLowerCase();
}

function getMatchedLabelCount(candidate = {}) {
  const explicitCount = Number(candidate?.matchedLabelCount);
  if (Number.isFinite(explicitCount) && explicitCount >= 0) {
    return explicitCount;
  }
  return Array.isArray(candidate?.matchedLabels) ? candidate.matchedLabels.length : 0;
}

function isReservedCategory(category) {
  return ["root", "assets"].includes(normalizeCategory(category));
}

function escapeRegExp(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function slashify(value) {
  return String(value || "").split(path.sep).join("/");
}

module.exports = {
  buildAutoReorganizeApplyPlan,
  buildAutoReorganizeMovePlan,
  createAutoReorganizeWriteBundle,
  isAutoReorganizeMoveCandidateEligibleForApply,
};
