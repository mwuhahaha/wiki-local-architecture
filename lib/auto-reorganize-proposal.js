const fs = require("fs");
const path = require("path");

function buildAutoReorganizeProposal(project, index, options = {}) {
  const pages = Array.isArray(index?.pages) ? index.pages.slice() : [];
  const pagesById = index?.byId instanceof Map ? index.byId : buildPageIdLookup(pages);
  const configuredCategories = uniqueStrings(Array.isArray(project?.categories) ? project.categories : []);
  const indexedCategories = uniqueStrings(Array.isArray(index?.categories) ? index.categories : []);
  const proposalCategories = uniqueStrings([
    ...configuredCategories,
    ...indexedCategories,
  ]).filter((category) => !isReservedCategory(category));

  const categoryStats = buildCategoryStats(pages, proposalCategories);
  const landingPages = collectLandingPages(pages);
  const rootPages = pages
    .filter((page) => normalizeCategory(page?.category) === "root")
    .filter((page) => !isLandingPage(page))
    .sort(comparePagesByRecencyThenTitle);
  const duplicateTitleGroups = collectDuplicateTitleGroups(pages);
  const pageMoveCandidates = collectPageMoveCandidates(project, pagesById, pages, proposalCategories);
  const moveCandidateGroups = groupPageMoveCandidates(pageMoveCandidates);
  const categoryChangeCandidates = collectCategoryChangeCandidates(categoryStats, pageMoveCandidates);
  const projectExperienceReview = buildProjectExperienceReview({
    project,
    categoryStats,
    landingPages,
    rootPages,
    duplicateTitleGroups,
    pageMoveCandidates,
    categoryChangeCandidates,
  });

  return {
    generatedAt: new Date().toISOString(),
    project: {
      name: String(project?.name || ""),
      description: String(project?.description || ""),
      path: String(project?.path || ""),
      configuredCategories,
      indexedCategories,
      proposalCategories,
    },
    summary: {
      pageCount: pages.length,
      rootPageCount: rootPages.length,
      categoryCount: categoryStats.length,
      duplicateTitleGroupCount: duplicateTitleGroups.length,
      moveCandidateCount: pageMoveCandidates.length,
      sparseCategoryCount: categoryChangeCandidates.filter((item) => item.action === "merge-review").length,
      denseCategoryCount: categoryChangeCandidates.filter((item) => item.action === "split-review").length,
    },
    landingCleanup: {
      landingPages: landingPages.map((page) => buildPageSummary(page)),
      rootPages: rootPages.slice(0, 12).map((page) => buildPageSummary(page)),
      signals: buildLandingCleanupSignals(landingPages, rootPages),
    },
    projectExperienceReview,
    categoryReview: categoryStats,
    suggestedCategoryChanges: categoryChangeCandidates,
    pageMoveCandidates,
    moveCandidateGroups,
    duplicateTitleGroups,
  };
}

function buildCategoryStats(pages, categories) {
  const counts = new Map();
  const samples = new Map();

  for (const page of pages) {
    const category = normalizeCategory(page?.category);
    if (!category) {
      continue;
    }
    counts.set(category, (counts.get(category) || 0) + 1);
    const currentSamples = samples.get(category) || [];
    if (currentSamples.length < 3) {
      currentSamples.push(page);
      samples.set(category, currentSamples);
    }
  }

  return categories
    .map((category) => {
      const pageCount = counts.get(category) || 0;
      const status = pageCount >= 20 ? "dense" : pageCount <= 2 ? "sparse" : "balanced";
      const action = status === "dense"
        ? "split-review"
        : status === "sparse"
          ? "merge-review"
          : "review";
      const reason = status === "dense"
        ? `${pageCount} pages live here; review whether this category should be split into smaller buckets.`
        : status === "sparse"
          ? `Only ${pageCount} page(s) live here; review whether this should stay separate or merge into a neighboring category.`
          : `${pageCount} page(s) live here; no pressure signal yet, but keep an eye on drift.`;
      return {
        category,
        pageCount,
        status,
        action,
        reason,
        samplePages: (samples.get(category) || []).map((page) => buildPageSummary(page)),
      };
    })
    .sort((left, right) => {
      if (categoryStatusRank(left.status) !== categoryStatusRank(right.status)) {
        return categoryStatusRank(right.status) - categoryStatusRank(left.status);
      }
      if (right.pageCount !== left.pageCount) {
        return right.pageCount - left.pageCount;
      }
      return left.category.localeCompare(right.category);
    });
}

function collectLandingPages(pages) {
  return pages
    .filter((page) => isLandingPage(page))
    .sort(comparePagesByRecencyThenTitle);
}

function isLandingPage(page) {
  const category = normalizeCategory(page?.category);
  if (category !== "root") {
    return false;
  }
  return ["index", "overview"].includes(String(page?.id || "").trim().toLowerCase());
}

function buildLandingCleanupSignals(landingPages, rootPages) {
  const signals = [];
  const landingIds = new Set(landingPages.map((page) => String(page?.id || "").trim().toLowerCase()));

  if (landingIds.has("index") && landingIds.has("overview")) {
    signals.push("Both index.md and overview.md exist; review whether both should remain landing pages.");
  } else if (landingIds.has("index")) {
    signals.push("index.md exists as the current landing page.");
  } else if (landingIds.has("overview")) {
    signals.push("overview.md exists as the current landing page.");
  } else {
    signals.push("No dedicated root landing page was detected.");
  }

  if (rootPages.length) {
    signals.push(`${rootPages.length} other root page(s) should be reviewed for landing cleanup or category placement.`);
  }

  return signals;
}

function buildProjectExperienceReview({
  project,
  categoryStats,
  landingPages,
  rootPages,
  duplicateTitleGroups,
  pageMoveCandidates,
  categoryChangeCandidates,
}) {
  const denseCategories = categoryStats.filter((item) => item.status === "dense");
  const sparseCategories = categoryStats.filter((item) => item.status === "sparse");
  const populatedCategories = categoryStats.filter((item) => Number(item?.pageCount || 0) > 0);
  const topCategories = populatedCategories.slice().sort((left, right) => {
    if (right.pageCount !== left.pageCount) {
      return right.pageCount - left.pageCount;
    }
    return left.category.localeCompare(right.category);
  });
  const topCategory = topCategories[0] || null;
  const topTwoCategories = topCategories.slice(0, 2);
  const primaryLandingPage = choosePrimaryLandingPage(landingPages);
  const highConfidenceMoves = pageMoveCandidates.filter((item) => String(item?.confidence || "").toLowerCase() === "high");
  const blockedMoves = pageMoveCandidates.filter((item) => String(item?.applyBlockedReason || "").trim());
  const mergeReviews = categoryChangeCandidates.filter((item) => item.action === "merge-review");
  const splitReviews = categoryChangeCandidates.filter((item) => item.action === "split-review");

  const homePriorities = [];
  if (primaryLandingPage) {
    homePriorities.push({
      title: `Lead Home with ${primaryLandingPage.title || primaryLandingPage.id || "the main overview"}`,
      recommendation: "Make the clearest orientation page the first thing users see on Home.",
      rationale: "A strong top-level orientation page helps people understand what this project is before they browse categories.",
      evidence: [
        `${landingPages.length} landing page(s) detected`,
        landingPages.length > 1
          ? `${primaryLandingPage.title || primaryLandingPage.id || "Landing page"} is the current default landing candidate`
          : `${primaryLandingPage.title || primaryLandingPage.id || "Landing page"} is the current landing page`,
      ],
    });
  } else {
    homePriorities.push({
      title: "Add a single clear Home orientation block",
      recommendation: "Use Home to explain what this project is, where to start, and which sections matter most.",
      rationale: "Without a dedicated landing page, Home has to do more orientation work for first-time users.",
      evidence: [
        "No dedicated landing page was detected in root",
      ],
    });
  }
  if (topCategory) {
    homePriorities.push({
      title: `Feature ${humanizeSlug(topCategory.category)} early on Home`,
      recommendation: "Surface the most active category as a primary Home section instead of making users hunt through the full tree.",
      rationale: "The busiest area of the project is usually where repeat visitors expect to start.",
      evidence: [
        `${topCategory.pageCount} page(s) currently live in ${topCategory.category}`,
        topTwoCategories.length > 1
          ? `Top categories: ${topTwoCategories.map((item) => `${item.category} (${item.pageCount})`).join(", ")}`
          : `${topCategory.category} is currently the largest category`,
      ],
    });
  }
  if (rootPages.length) {
    homePriorities.push({
      title: "Add a visible inbox or cleanup strip for loose root pages",
      recommendation: "Treat uncategorized root pages as items needing triage rather than as part of the main Home story.",
      rationale: "Loose root pages usually create noise for navigation and weaken the sense of a curated product surface.",
      evidence: [
        `${rootPages.length} non-landing root page(s) detected`,
        rootPages[0] ? `Most recent loose root page: ${rootPages[0].title || rootPages[0].id}` : "",
      ].filter(Boolean),
    });
  }

  const landingEmphasis = [];
  if (landingPages.length > 1) {
    landingEmphasis.push({
      title: "Clarify the primary landing page",
      recommendation: "Make one page the public-facing start page and let the other act as a secondary overview or operator page.",
      rationale: "Multiple root landing pages dilute the entry point and make the project feel less intentional.",
      evidence: landingPages.slice(0, 3).map((page) => `${page.title || page.id} (${page.id})`),
    });
  } else if (landingPages.length === 1) {
    landingEmphasis.push({
      title: "Use the landing page as the project map",
      recommendation: "Let the landing page orient the user, then hand off quickly to the most important categories and overview links.",
      rationale: "A single landing page gives the project a stable front door; it should explain the shape of the project, not just exist.",
      evidence: [
        `${landingPages[0].title || landingPages[0].id} is the current landing page`,
      ],
    });
  } else {
    landingEmphasis.push({
      title: "Create one overview-style front door",
      recommendation: "Add one obvious overview page that explains purpose, top sections, and where to start.",
      rationale: "Projects without a clear front door feel like raw folders instead of a usable product.",
      evidence: [
        "No index.md or overview.md landing page detected",
      ],
    });
  }
  if (denseCategories.length) {
    landingEmphasis.push({
      title: "Use landing copy to point into the busiest category surfaces",
      recommendation: "Make the landing area explicitly route people into the largest content buckets instead of giving every category equal weight.",
      rationale: "When one or two categories dominate the content, the front door should reflect that reality.",
      evidence: denseCategories.slice(0, 2).map((item) => `${item.category} (${item.pageCount} pages)`),
    });
  }

  const surfaceFirst = [];
  if (topTwoCategories.length) {
    surfaceFirst.push({
      title: "Surface the highest-signal categories first",
      recommendation: "Put the most active categories at the top of Home, sidebar shortcuts, and overview links.",
      rationale: "Users usually want the most populated or maintained sections before secondary material.",
      evidence: topTwoCategories.map((item) => `${item.category} (${item.pageCount} pages)`),
    });
  }
  if (highConfidenceMoves.length) {
    surfaceFirst.push({
      title: "Show likely misfiled content as secondary cleanup guidance",
      recommendation: "Expose likely misplaced pages as editorial cleanup cues, but keep them out of the main first-view path.",
      rationale: "High-confidence moves are useful signals about project drift, but they should not dominate the first-user experience.",
      evidence: [
        `${highConfidenceMoves.length} high-confidence move candidate(s) found`,
        highConfidenceMoves[0] ? `${highConfidenceMoves[0].title || highConfidenceMoves[0].pageId} points toward ${highConfidenceMoves[0].suggestedCategory}` : "",
      ].filter(Boolean),
    });
  }
  if (sparseCategories.length) {
    surfaceFirst.push({
      title: "Do not over-promote thin categories",
      recommendation: "Keep sparse categories available, but avoid giving them equal first-screen emphasis until they have a clearer role.",
      rationale: "Thin sections can make the project feel more fragmented than it really is.",
      evidence: sparseCategories.slice(0, 3).map((item) => `${item.category} (${item.pageCount} pages)`),
    });
  }

  const structureDisplayChanges = [];
  if (mergeReviews.length) {
    structureDisplayChanges.push({
      title: "Demote merge-review categories from primary navigation",
      recommendation: "Treat tiny categories as secondary links or subsection callouts until their role is clearer.",
      rationale: "Primary navigation should represent stable surfaces, not every small bucket in the filesystem.",
      evidence: mergeReviews.slice(0, 3).map((item) => (
        item.suggestedTargetCategory
          ? `${item.category} could fold toward ${item.suggestedTargetCategory}`
          : `${item.category} is still sparse`
      )),
    });
  }
  if (splitReviews.length) {
    structureDisplayChanges.push({
      title: "Consider sub-navigation inside crowded categories",
      recommendation: "Use overview pages, subsection headings, or landing cards inside dense categories before reaching for broad structural rewrites.",
      rationale: "Presentation fixes can make a large category easier to use without forcing immediate folder churn.",
      evidence: splitReviews.slice(0, 2).map((item) => `${item.category} (${item.pageCount} pages)`),
    });
  }
  if (duplicateTitleGroups.length) {
    structureDisplayChanges.push({
      title: "Clarify duplicate-looking pages in listings",
      recommendation: "Show category or context labels near similar titles so users can distinguish pages before clicking.",
      rationale: "Repeated or near-repeated titles make browse surfaces feel ambiguous even when the content is valid.",
      evidence: [
        `${duplicateTitleGroups.length} duplicate-title group(s) detected`,
        duplicateTitleGroups[0] ? `${duplicateTitleGroups[0].canonicalTitle} appears ${duplicateTitleGroups[0].pageCount} times` : "",
      ].filter(Boolean),
    });
  }
  if (blockedMoves.length) {
    structureDisplayChanges.push({
      title: "Show conflicts as review notes, not as primary actions",
      recommendation: "Keep blocked reorganization items visible in admin review, but do not let them leak into the main user-facing navigation surfaces.",
      rationale: "Conflict-heavy cleanup signals are useful for operators and distracting for readers.",
      evidence: [
        `${blockedMoves.length} move candidate(s) are already blocked before apply`,
      ],
    });
  }

  const signals = [
    `${landingPages.length} landing page(s)`,
    `${rootPages.length} extra root page(s)`,
    `${denseCategories.length} dense categor${denseCategories.length === 1 ? "y" : "ies"}`,
    `${sparseCategories.length} sparse categor${sparseCategories.length === 1 ? "y" : "ies"}`,
    `${duplicateTitleGroups.length} duplicate-title group(s)`,
    `${pageMoveCandidates.length} move signal(s)`,
  ];

  return {
    summary: buildProjectExperienceSummary({
      project,
      topCategory,
      landingPages,
      rootPages,
      duplicateTitleGroups,
    }),
    signals,
    homePriorities: homePriorities.slice(0, 3),
    landingEmphasis: landingEmphasis.slice(0, 3),
    surfaceFirst: surfaceFirst.slice(0, 3),
    structureDisplayChanges: structureDisplayChanges.slice(0, 4),
  };
}

function buildProjectExperienceSummary({ project, topCategory, landingPages, rootPages, duplicateTitleGroups }) {
  const projectName = String(project?.name || "This project").trim() || "This project";
  const topCategoryLine = topCategory
    ? `Its strongest visible surface is currently ${humanizeSlug(topCategory.category)}`
    : "It does not yet have one clearly dominant category surface";
  const landingLine = landingPages.length
    ? `${landingPages.length === 1 ? "a single landing page" : "multiple landing pages"}`
    : "no dedicated landing page";
  const cleanupLine = rootPages.length
    ? `${rootPages.length} loose root page(s)`
    : "little loose-root clutter";
  const duplicateLine = duplicateTitleGroups.length
    ? `${duplicateTitleGroups.length} duplicate-title signal(s)`
    : "no duplicate-title pressure";
  return `${projectName} should be reviewed like a usable product, not just a folder tree. ${topCategoryLine}, with ${landingLine}, ${cleanupLine}, and ${duplicateLine}.`;
}

function choosePrimaryLandingPage(landingPages = []) {
  if (!Array.isArray(landingPages) || !landingPages.length) {
    return null;
  }
  const landingPageById = new Map(
    landingPages.map((page) => [String(page?.id || "").trim().toLowerCase(), page])
  );
  return landingPageById.get("index")
    || landingPageById.get("overview")
    || landingPages[0]
    || null;
}

function collectDuplicateTitleGroups(pages) {
  const groups = new Map();
  for (const page of pages) {
    const key = normalizeProposalKey(page?.title || page?.slug || page?.id || "");
    if (!key) {
      continue;
    }
    const current = groups.get(key) || [];
    current.push(page);
    groups.set(key, current);
  }

  return Array.from(groups.entries())
    .filter(([_key, groupPages]) => groupPages.length > 1)
    .map(([normalizedTitle, groupPages]) => ({
      normalizedTitle,
      canonicalTitle: groupPages[0]?.title || groupPages[0]?.slug || normalizedTitle,
      pageCount: groupPages.length,
      pages: groupPages
        .slice()
        .sort(comparePagesByRecencyThenTitle)
        .map((page) => buildPageSummary(page)),
    }))
    .sort((left, right) => {
      if (right.pageCount !== left.pageCount) {
        return right.pageCount - left.pageCount;
      }
      return left.canonicalTitle.localeCompare(right.canonicalTitle);
    });
}

function collectPageMoveCandidates(project, pagesById, pages, categories) {
  const categoryLookup = buildCategoryLookup(categories);
  const candidates = [];

  for (const page of pages) {
    const pageCategory = normalizeCategory(page?.category);
    const pageLabels = collectPageLabels(page);
    if (!pageLabels.length) {
      continue;
    }

    const matches = [];
    for (const [targetCategory, labelSet] of categoryLookup.entries()) {
      if (targetCategory === pageCategory) {
        continue;
      }

      const matchedLabels = [];
      for (const label of pageLabels) {
        if (!label) {
          continue;
        }
        if (labelSet.normalized.has(label.normalized)) {
          matchedLabels.push(label);
        }
      }

      if (matchedLabels.length) {
        const exactLabelCount = matchedLabels.filter((label) => String(label.value || "").trim().toLowerCase() === targetCategory).length;
        const confidence = pageCategory === "root"
          ? (exactLabelCount ? "high" : "medium")
          : (exactLabelCount ? "medium" : "low");
        const labelSummary = summarizeMatchedLabels(matchedLabels);
        const destinationConflict = buildDestinationConflictHint(project, pagesById, page, targetCategory);
        matches.push({
          pageId: page.id,
          title: page.title,
          currentCategory: pageCategory,
          suggestedCategory: targetCategory,
          confidence,
          matchedLabelCount: matchedLabels.length,
          matchedLabels: matchedLabels.map((label) => ({
            source: label.source,
            value: label.value,
          })),
          reason: `page ${labelSummary} matches category "${targetCategory}"${matchedLabels.length > 1 ? " through multiple labels" : ""}`,
          applyBlockedReason: destinationConflict?.blockedReason || "",
          applyConflictPath: destinationConflict?.conflictPath || "",
        });
      }
    }

    matches.sort((left, right) => {
      if (left.confidence !== right.confidence) {
        return confidenceRank(right.confidence) - confidenceRank(left.confidence);
      }
      return left.suggestedCategory.localeCompare(right.suggestedCategory);
    });

    if (matches.length) {
      const selectedMatch = matches[0];
      if (matches.length > 1 && confidenceRank(matches[1].confidence) === confidenceRank(selectedMatch.confidence)) {
        Object.defineProperty(selectedMatch, "mergeEvidenceEligible", {
          value: false,
          enumerable: false,
        });
      }
      candidates.push(selectedMatch);
      continue;
    }

    const todoTaskHeuristicCandidate = buildTodoListTaskMoveCandidate(project, pagesById, page, categories);
    if (todoTaskHeuristicCandidate) {
      candidates.push(todoTaskHeuristicCandidate);
    }
  }

  return candidates.sort((left, right) => {
    if (confidenceRank(right.confidence) !== confidenceRank(left.confidence)) {
      return confidenceRank(right.confidence) - confidenceRank(left.confidence);
    }
    if (left.currentCategory !== right.currentCategory) {
      return left.currentCategory.localeCompare(right.currentCategory);
    }
    return left.title.localeCompare(right.title);
  });
}

function buildTodoListTaskMoveCandidate(project, pagesById, page, categories) {
  if (!isTodoListProject(project)) {
    return null;
  }

  const availableCategories = new Set(uniqueStrings(Array.isArray(categories) ? categories : []));
  if (!availableCategories.has("tasks")) {
    return null;
  }

  const pageCategory = normalizeCategory(page?.category);
  if (pageCategory === "tasks" || pageCategory !== "entries") {
    return null;
  }

  if (!looksLikeTodoTask(page)) {
    return null;
  }

  const destinationConflict = buildDestinationConflictHint(project, pagesById, page, "tasks");
  return {
    pageId: page.id,
    title: page.title,
    currentCategory: pageCategory,
    suggestedCategory: "tasks",
    confidence: "medium",
    matchedLabelCount: 1,
    matchedLabels: [
      {
        source: "genre-default",
        value: "to-do-list entry looks actionable",
      },
    ],
    reason: "to-do-list projects treat actionable legacy entry capture as probably belonging in tasks",
    applyBlockedReason: destinationConflict?.blockedReason || "",
    applyConflictPath: destinationConflict?.conflictPath || "",
  };
}

function buildDestinationConflictHint(project, pagesById, page, nextCategory) {
  const nextSlug = String(page?.slug || "").trim();
  if (!nextSlug) {
    return null;
  }

  const nextId = `${nextCategory}/${nextSlug}`;
  const nextFilePath = path.join(String(project?.path || ""), "wiki", nextCategory, `${nextSlug}.md`);
  if (nextId !== page.id && pagesById?.has(nextId)) {
    return {
      blockedReason: `Destination page id ${nextId} already exists`,
      conflictPath: nextFilePath,
    };
  }

  if (nextFilePath && fs.existsSync(nextFilePath)) {
    return {
      blockedReason: `Destination file already exists at ${nextFilePath}`,
      conflictPath: nextFilePath,
    };
  }

  return null;
}

function buildCategoryLookup(categories) {
  const lookup = new Map();
  for (const category of categories) {
    const normalizedCategory = normalizeCategory(category);
    if (!normalizedCategory || isReservedCategory(normalizedCategory)) {
      continue;
    }
    const labels = new Set([
      normalizedCategory,
      normalizeProposalKey(humanizeSlug(category)),
    ].filter(Boolean));
    lookup.set(normalizedCategory, {
      normalized: new Set(Array.from(labels).map((label) => normalizeProposalKey(label)).filter(Boolean)),
    });
  }
  return lookup;
}

function collectPageLabels(page) {
  const labels = [];
  const seen = new Set();

  for (const [source, values] of [
    ["title", [page?.title]],
    ["slug", [page?.slug]],
    ["alias", Array.isArray(page?.aliases) ? page.aliases : []],
  ]) {
    for (const value of values) {
      const normalized = normalizeProposalKey(value);
      if (!normalized) {
        continue;
      }
      const key = `${source}:${normalized}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      labels.push({
        source,
        value: String(value || ""),
        normalized,
      });
    }
  }

  return labels;
}

function isTodoListProject(project) {
  return normalizeCategory(project?.genre) === "to-do-list";
}

function looksLikeTodoTask(page) {
  const title = String(page?.title || "").trim();
  const slug = String(page?.slug || "").trim();
  const combined = normalizeProposalKey(`${title} ${slug}`);
  if (!combined) {
    return false;
  }

  if (/\b(need to|needs to|todo|to do|asap|by tomorrow|follow up|set up)\b/.test(combined)) {
    return true;
  }

  if (/^(ask|book|buy|call|cancel|clean|confirm|create|draft|email|figure out|file|finish|fix|follow up|get|go|make|move|order|pay|plan|prepare|renew|replace|review|schedule|send|set up|ship|submit|update|write)\b/.test(combined)) {
    return true;
  }

  return /^(still need to)\b/.test(combined);
}

function describePageLabelMatch(label) {
  return label ? `"${label}"` : "an existing page label";
}

function collectCategoryChangeCandidates(categoryStats, pageMoveCandidates = []) {
  const suggestions = [];
  for (const item of categoryStats) {
    if (item.status === "sparse") {
      const mergeTarget = chooseSparseCategoryMergeTarget(item, pageMoveCandidates);
      suggestions.push({
        category: item.category,
        action: "merge-review",
        pageCount: item.pageCount,
        reason: mergeTarget
          ? `Only ${item.pageCount} page(s) live here; current move evidence points toward merging into "${mergeTarget.suggestedTargetCategory}".`
          : `Only ${item.pageCount} page(s) live here; review whether this should stay separate or merge into a neighboring category.`,
        suggestedTargetCategory: mergeTarget?.suggestedTargetCategory || "",
        targetEvidenceCount: mergeTarget?.targetEvidenceCount || 0,
        targetEvidence: mergeTarget?.targetEvidence || [],
        samplePages: item.samplePages,
      });
      continue;
    }

    if (item.status === "dense") {
      suggestions.push({
        category: item.category,
        action: "split-review",
        pageCount: item.pageCount,
        reason: `${item.pageCount} pages live here; review whether this category should be split or introduced into smaller buckets.`,
        samplePages: item.samplePages,
      });
    }
  }

  return suggestions.sort((left, right) => {
    if (left.action !== right.action) {
      return left.action.localeCompare(right.action);
    }
    if (right.pageCount !== left.pageCount) {
      return right.pageCount - left.pageCount;
    }
    return left.category.localeCompare(right.category);
  });
}

function chooseSparseCategoryMergeTarget(categoryStat, pageMoveCandidates = []) {
  const currentCategory = normalizeCategory(categoryStat?.category);
  if (!currentCategory) {
    return null;
  }

  const matchingCandidates = pageMoveCandidates.filter((candidate) => (
    normalizeCategory(candidate?.currentCategory) === currentCategory
    && normalizeCategory(candidate?.suggestedCategory)
    && normalizeCategory(candidate?.suggestedCategory) !== currentCategory
    && isStrongMoveConfidence(candidate?.confidence)
    && !String(candidate?.applyBlockedReason || "").trim()
    && candidate?.mergeEvidenceEligible !== false
  ));
  if (!matchingCandidates.length) {
    return null;
  }

  const grouped = new Map();
  for (const candidate of matchingCandidates) {
    const suggestedTargetCategory = normalizeCategory(candidate?.suggestedCategory);
    const current = grouped.get(suggestedTargetCategory) || {
      suggestedTargetCategory,
      targetEvidenceCount: 0,
      confidenceScore: 0,
      targetEvidence: [],
    };
    current.targetEvidenceCount += 1;
    current.confidenceScore += confidenceRank(candidate?.confidence);
    current.targetEvidence.push(describeSparseMergeEvidence(candidate));
    grouped.set(suggestedTargetCategory, current);
  }

  const rankedTargets = Array.from(grouped.values()).sort((left, right) => {
    if (right.targetEvidenceCount !== left.targetEvidenceCount) {
      return right.targetEvidenceCount - left.targetEvidenceCount;
    }
    if (right.confidenceScore !== left.confidenceScore) {
      return right.confidenceScore - left.confidenceScore;
    }
    return left.suggestedTargetCategory.localeCompare(right.suggestedTargetCategory);
  });

  const strongestTarget = rankedTargets[0];
  const requiredEvidenceCount = Math.max(1, Number(categoryStat?.pageCount || 0));
  if (!strongestTarget || strongestTarget.targetEvidenceCount < requiredEvidenceCount) {
    return null;
  }

  if (strongestTarget.targetEvidenceCount !== matchingCandidates.length) {
    return null;
  }

  const runnerUpTarget = rankedTargets[1];
  if (runnerUpTarget && runnerUpTarget.targetEvidenceCount === strongestTarget.targetEvidenceCount) {
    return null;
  }

  return {
    suggestedTargetCategory: strongestTarget.suggestedTargetCategory,
    targetEvidenceCount: strongestTarget.targetEvidenceCount,
    targetEvidence: strongestTarget.targetEvidence.slice(0, 3),
  };
}

function isStrongMoveConfidence(confidence) {
  return confidenceRank(confidence) >= confidenceRank("medium");
}

function describeSparseMergeEvidence(candidate) {
  const pageLabel = candidate?.title || candidate?.pageId || "Untitled";
  const matchedLabels = Array.isArray(candidate?.matchedLabels) ? candidate.matchedLabels : [];
  const evidenceSummary = matchedLabels.length
    ? matchedLabels.map((label) => `${label.source}: ${label.value}`).join(" · ")
    : "no matched labels captured";
  return `${pageLabel} → ${candidate?.suggestedCategory || "unknown"} (${candidate?.confidence || "unknown"}; ${evidenceSummary})`;
}

function groupPageMoveCandidates(pageMoveCandidates) {
  const groups = new Map();

  for (const candidate of pageMoveCandidates) {
    const key = candidate.suggestedCategory;
    const current = groups.get(key) || {
      suggestedCategory: key,
      candidateCount: 0,
      highConfidenceCount: 0,
      mediumConfidenceCount: 0,
      lowConfidenceCount: 0,
      candidates: [],
    };
    current.candidateCount += 1;
    current[`${candidate.confidence}ConfidenceCount`] += 1;
    current.candidates.push(candidate);
    groups.set(key, current);
  }

  return Array.from(groups.values())
    .map((group) => ({
      ...group,
      confidence: group.highConfidenceCount
        ? "high"
        : group.mediumConfidenceCount
          ? "medium"
          : "low",
      candidates: group.candidates.slice().sort((left, right) => {
        if (confidenceRank(right.confidence) !== confidenceRank(left.confidence)) {
          return confidenceRank(right.confidence) - confidenceRank(left.confidence);
        }
        return left.title.localeCompare(right.title);
      }),
    }))
    .sort((left, right) => {
      if (confidenceRank(right.confidence) !== confidenceRank(left.confidence)) {
        return confidenceRank(right.confidence) - confidenceRank(left.confidence);
      }
      if (right.candidateCount !== left.candidateCount) {
        return right.candidateCount - left.candidateCount;
      }
      return left.suggestedCategory.localeCompare(right.suggestedCategory);
    });
}

function summarizeMatchedLabels(matchedLabels) {
  const parts = matchedLabels.map((label) => `${label.source}:${describePageLabelMatch(label.value)}`);
  if (parts.length === 1) {
    return parts[0];
  }
  return `${parts.slice(0, 2).join(", ")}${parts.length > 2 ? `, +${parts.length - 2} more` : ""}`;
}

function buildPageSummary(page) {
  return {
    id: String(page?.id || ""),
    title: String(page?.title || ""),
    slug: String(page?.slug || ""),
    category: normalizeCategory(page?.category),
    mtimeMs: Number(page?.mtimeMs || 0),
  };
}

function comparePagesByRecencyThenTitle(left, right) {
  const leftMtime = Number(left?.mtimeMs || 0);
  const rightMtime = Number(right?.mtimeMs || 0);
  if (leftMtime !== rightMtime) {
    return rightMtime - leftMtime;
  }
  return String(left?.title || "").localeCompare(String(right?.title || ""));
}

function normalizeCategory(value) {
  return String(value || "").trim().toLowerCase();
}

function normalizeProposalKey(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[_/]+/g, " ")
    .replace(/[^a-z0-9\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function uniqueStrings(values) {
  return Array.from(new Set(values.map((value) => normalizeCategory(value)).filter(Boolean)));
}

function isReservedCategory(category) {
  return ["root", "assets"].includes(normalizeCategory(category));
}

function humanizeSlug(slug) {
  return String(slug || "")
    .split(/[-_/\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function confidenceRank(value) {
  switch (String(value || "").toLowerCase()) {
    case "high":
      return 3;
    case "medium":
      return 2;
    case "low":
    default:
      return 1;
  }
}

function buildPageIdLookup(pages) {
  const lookup = new Map();
  for (const page of pages) {
    const pageId = String(page?.id || "").trim();
    if (pageId && !lookup.has(pageId)) {
      lookup.set(pageId, page);
    }
  }
  return lookup;
}

function categoryStatusRank(value) {
  switch (String(value || "").toLowerCase()) {
    case "dense":
      return 3;
    case "sparse":
      return 2;
    case "balanced":
    default:
      return 1;
  }
}

module.exports = {
  buildAutoReorganizeProposal,
};
