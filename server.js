const express = require("express");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { performance } = require("perf_hooks");
const matter = require("gray-matter");
const MarkdownIt = require("markdown-it");
const Anthropic = require("@anthropic-ai/sdk");
const { parseMatterWithNormalizedInput } = require("./lib/matter-utils");
const {
  extractAiCreateSecondaryPageIntents,
  parseAiCreatePayload,
  parseAiEditContentBlock,
  parseAiWriteBundle,
} = require("./lib/ai-edit-parser");
const {
  buildQuestionPageRaw,
  collectQuestionEvidenceMatches,
} = require("./lib/question-page-sync");
const { applyQuoteAttribution } = require("./lib/quote-attribution");
const {
  buildCategoryIconMeta,
  loadCategoryIconCatalog,
  lookupCategoryIcon,
} = require("./lib/category-icon-catalog");
const { findExplicitCategoryIntent } = require("./lib/ai-create-category-intent");
const { buildAiCreateCategoryPreview } = require("./lib/ai-create-category-preview");
const {
  buildAutoReorganizeMovePlan,
  createAutoReorganizeWriteBundle,
  isAutoReorganizeMoveCandidateEligibleForApply,
} = require("./lib/auto-reorganize-apply");
const { buildAutoReorganizeProposal } = require("./lib/auto-reorganize-proposal");
const { describeCodexRuntime, resolveCodexRuntime } = require("./lib/codex-runtime");
const { WriteCoordinator } = require("./lib/write-coordinator");
const { listYoutubeImportRuns, readRunSnapshot, startYoutubeImportRun } = require("./lib/youtube-import-server");

const app = express();
const PORT = process.env.PORT || 3080;
const VAULT_ROOT = __dirname;
const PROJECTS_FILE = path.join(VAULT_ROOT, "scripts", "projects.json");
const WATCHER_QUEUE_FILE = path.join(VAULT_ROOT, "raw", "queue.md");
const WATCHER_TRANSCRIPT_SOURCES_DIR = path.join(VAULT_ROOT, "raw", "sources");
const YOUTUBE_TRANSCRIPT_SCRIPT = path.join(VAULT_ROOT, "scripts", "fetch-youtube-transcript.py");
const YOUTUBE_TRANSCRIPT_SKILL_SCRIPT = path.join(
  VAULT_ROOT,
  "plugins",
  "agent-workbench",
  "skills",
  "youtube-audio-transcript",
  "scripts",
  "fetch_youtube_transcript_bundle.py"
);
const LOCATION_OVERRIDES_FILE = path.join(VAULT_ROOT, "location-overrides.json");
const CATEGORY_ICON_CATALOG_FILE = path.join(VAULT_ROOT, "scripts", "category-icon-catalog.json");
const RUNTIME_DIR = path.join(VAULT_ROOT, ".runtime");
const AI_CREATE_JOBS_FILE = path.join(RUNTIME_DIR, "ai-create-jobs.json");
const PROJECT_TRASH_DIR = path.join(VAULT_ROOT, ".trash", "projects");
const CODEX_RUNTIME = resolveCodexRuntime(process.env);
const markdown = new MarkdownIt({
  html: true,
  linkify: true,
  breaks: true,
});
const RENAMABLE_CATEGORIES = new Set(["people", "topics", "tools", "companies"]);
const RESERVED_PROJECT_CATEGORIES = new Set(["assets", "root"]);
// Categories that have prose summary sections worth keeping fresh.
// Excludes: resources, entries, chapters, apartments, hikes, log/index/overview root files.
const AUTO_SUMMARIZE_CATEGORIES = new Set([
  "people", "topics", "places", "companies", "tools", "talks",
  "conversations", "events", "harnesses", "playbooks", "evaluations",
  "foods", "animals", "music",
]);
const AUTO_SUMMARIZE_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const AUTO_SUMMARIZE_MAX_PER_PASS = 8; // cap per project per hour to avoid API overload
const GEOCODE_REQUEST_MIN_INTERVAL_MS = 1200;
const PLACE_GEOCODE_BACKFILL_BATCH_SIZE = 6;
const aiEditJobs = new Map();
const aiCreateJobs = new Map();
const geocodeCache = new Map();
const primarySourceCache = new Map();
const primarySourceInflight = new Map();
const placeGeocodeBackfillInflight = new Map();
const writeCoordinator = new WriteCoordinator();
let aiCreateJobsPersistTimer = null;
let anthropicClient = null;
let geocodeRequestQueue = Promise.resolve();
let nextGeocodeRequestAt = 0;
function getAnthropicClient() {
  if (!anthropicClient) {
    anthropicClient = new Anthropic();
  }
  return anthropicClient;
}

loadPersistedAiCreateJobs();
console.log(`[codex-runtime] ${describeCodexRuntime(CODEX_RUNTIME)} (${CODEX_RUNTIME.mode})`);

app.use(express.json({ limit: "25mb" }));

app.use("/static", express.static(path.join(VAULT_ROOT, "public")));
app.use("/vendor/d3", express.static(path.join(VAULT_ROOT, "node_modules", "d3", "dist")));
app.use("/vault", express.static(VAULT_ROOT));

app.get("/", (_req, res) => {
  res.sendFile(path.join(VAULT_ROOT, "public", "index.html"));
});

app.get("/api/projects", (_req, res) => {
  const projects = loadProjects().map((project) => {
    const index = buildProjectIndex(project);
    const effectiveCategories = getEffectiveProjectCategories(project, index.categories);
    const categoryMeta = getCategoryMeta(effectiveCategories);
    const categoryConsistency = buildProjectCategoryConsistency(project, index.categories);
    return {
      name: project.name,
      displayName: project.displayName || "",
      description: project.description,
      brandSubtitle: project.brandSubtitle || "",
      genre: project.genre || "",
      pageCount: index.pages.length,
      categories: effectiveCategories,
      categoryMeta,
      wikiPath: path.join(project.path, "wiki"),
      obsidianVaultUrl: buildObsidianUrl(path.join(project.path, "wiki")),
      instructionsFilename: getProjectInstructionsFilename(project),
      primaryUrl: project.primaryUrl || "",
      primaryLabel: project.primaryLabel || "",
      primarySummary: project.primarySummary || "",
      filingGuidance: project.filingGuidance || "",
      knowledgePriority: project.knowledgePriority || "",
      resourceRecencyBias: normalizeProjectRecencyBias(project.resourceRecencyBias || ""),
      resourceRecencyWindowDays: normalizeProjectRecencyWindowDays(project.resourceRecencyWindowDays),
      configuredCategories: Array.isArray(project.categories) ? project.categories : [],
      categoryConsistency,
      path: project.path,
      readOnly: Boolean(project.readOnly),
      publicShare: Boolean(project.publicShare),
      hideCalendar: Boolean(project.hideCalendar),
    };
  });
  res.json({
    projects,
    projectsMtimeMs: getProjectsFileMtimeMs(),
  });
});

app.get("/api/project-templates", (_req, res) => {
  res.json({ templates: getProjectTemplates() });
});

app.post("/api/projects", async (req, res) => {
  try {
    const result = await createProjectConfig(req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Project create failed" });
  }
});

app.post("/api/projects/import-spec", async (req, res) => {
  try {
    const result = await importProjectSpec(req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Project import failed" });
  }
});

app.post("/api/projects/:project/config", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      throw httpError(404, "Project not found");
    }
    assertProjectWritable(project);
    const result = await updateProjectConfig(req.params.project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Project update failed" });
  }
});

app.post("/api/projects/:project/config/sync-discovered-categories", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      throw httpError(404, "Project not found");
    }
    assertProjectWritable(project);
    const result = await syncProjectDiscoveredCategories(req.params.project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Project category sync failed" });
  }
});

app.post("/api/projects/:project/config/ai-fill", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      throw httpError(404, "Project not found");
    }
    assertProjectWritable(project);
    const result = await generateProjectConfigAiFill(req.params.project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Project AI fill failed" });
  }
});

app.post("/api/projects/:project/categories", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      throw httpError(404, "Project not found");
    }
    assertProjectWritable(project);
    const result = await addProjectCategory(req.params.project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Project category add failed" });
  }
});

app.post("/api/projects/:project/fork", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      throw httpError(404, "Project not found");
    }
    assertProjectWritable(project);
    const result = await forkProjectConfig(req.params.project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Project fork failed" });
  }
});

app.post("/api/projects/:project/delete", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      throw httpError(404, "Project not found");
    }
    assertProjectWritable(project);
    const result = await deleteProjectConfig(req.params.project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Project delete failed" });
  }
});

app.post("/api/projects/:project/watcher-ingest-apply", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    assertProjectWritable(project);

    const result = await applyWatcherIngestWriteBundle(project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({
      error: error.message || "Watcher ingest apply failed",
      outcome: error.outcome || "",
      stalePaths: error.stalePaths || [],
    });
  }
});

app.post("/api/watcher/queue", async (req, res) => {
  try {
    const result = await applyWatcherQueueMutation(req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({
      error: error.message || "Watcher queue update failed",
    });
  }
});

app.post("/api/watcher/transcript-status", async (req, res) => {
  try {
    const result = await applyWatcherTranscriptFrontmatterMutation(req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({
      error: error.message || "Watcher transcript update failed",
      outcome: error.outcome || "",
      stalePaths: error.stalePaths || [],
    });
  }
});

app.post("/api/projects/:project/todo-complete-from-transcript", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    assertProjectWritable(project);
    const result = await applyTodoTaskCompletionFromTranscript(project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({
      error: error.message || "Transcript task completion failed",
    });
  }
});

app.get("/api/quotes", (_req, res) => {
  res.json({ quotes: collectRootQuotes() });
});

let autoSummarizeRunning = false;
app.post("/api/auto-summarize/run", async (_req, res) => {
  if (autoSummarizeRunning) {
    res.json({ ok: false, message: "A pass is already running" });
    return;
  }
  autoSummarizeRunning = true;
  res.json({ ok: true, message: "Auto-summarize pass started" });
  try {
    await runAutoSummarizePass();
  } finally {
    autoSummarizeRunning = false;
  }
});

app.get("/api/calendar", (_req, res) => {
  res.json({ calendar: collectCalendar() });
});

app.get("/api/projects/:project/quotes", (req, res) => {
  const project = getProject(req.params.project);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  res.json({
    project: {
      name: project.name,
      description: project.description,
    },
    quotes: collectProjectQuotes(project.name),
    rootQuoteBookUrl: project.readOnly || project.publicShare ? "" : buildObsidianUrl(path.join(VAULT_ROOT, "quotes.md")),
  });
});

app.get("/api/projects/:project/pages", (req, res) => {
  const project = getProject(req.params.project);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const index = buildProjectIndex(project);
  const effectiveCategories = getEffectiveProjectCategories(project, index.categories);
  res.json({
    project: {
      name: project.name,
      displayName: project.displayName || "",
      description: project.description,
      brandSubtitle: project.brandSubtitle || "",
      genre: project.genre || "",
      categories: Array.isArray(project.categories) ? project.categories : [],
      configuredCategories: Array.isArray(project.categories) ? project.categories : [],
      categoryMeta: getCategoryMeta(effectiveCategories),
      wikiPath: path.join(project.path, "wiki"),
      obsidianVaultUrl: buildObsidianUrl(path.join(project.path, "wiki")),
      claudePath: getProjectInstructionsPath(project),
      instructionsFilename: getProjectInstructionsFilename(project),
      primaryUrl: project.primaryUrl || "",
      primaryLabel: project.primaryLabel || "",
      primarySummary: project.primarySummary || "",
      categoryConsistency: buildProjectCategoryConsistency(project, index.categories),
      readOnly: Boolean(project.readOnly),
      publicShare: Boolean(project.publicShare),
      hideCalendar: Boolean(project.hideCalendar),
    },
    pages: index.pages.map((page) => pageListItem(page)),
    sections: buildSections(index.pages),
  });
});

app.get("/api/projects/:project/home-context", async (req, res) => {
  try {
    const homeContextStartedAt = performance.now();
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    const index = buildProjectIndex(project);
    const landingPage = findProjectHomePage(index);
    const sourceContext = getHomePrimarySourceContext(project);
    const diary = project.name === "voice-diary" ? collectProjectChapters(project) : null;
    if (project.name === "voice-diary" && diary?.locations?.length) {
      void scheduleProjectPlaceGeocodeBackfill(project).catch((error) => {
        console.warn(`[home-context] place geocode warmup skipped for ${project.name}: ${error.message}`);
      });
    }

    res.setHeader("Server-Timing", `home-context;dur=${(performance.now() - homeContextStartedAt).toFixed(1)}`);

    res.json({
      project: {
        name: project.name,
        description: project.description,
        genre: project.genre || "",
        obsidianVaultUrl: buildObsidianUrl(path.join(project.path, "wiki")),
      },
      landingPage: landingPage ? pageListItem(landingPage) : null,
      sourceContext,
      diary,
    });
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Home context failed" });
  }
});

app.get("/api/projects/:project/chapters", (req, res) => {
  const project = getProject(req.params.project);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  res.json({
    project: {
      name: project.name,
      description: project.description,
      obsidianVaultUrl: buildObsidianUrl(path.join(project.path, "wiki")),
    },
    chapters: collectProjectChapters(project),
  });
});

app.get("/api/projects/:project/places-by-country", (req, res) => {
  const project = getProject(req.params.project);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const country = String(req.query.country || "").trim();
  if (!country) {
    res.status(400).json({ error: "Country is required" });
    return;
  }

  const index = buildProjectIndex(project);
  const places = findPlacePagesByCountry(index, country).map((page) => linkedPageItem(project, page, index));

  res.json({
    project: {
      name: project.name,
      description: project.description,
      obsidianVaultUrl: buildObsidianUrl(path.join(project.path, "wiki")),
    },
    country,
    places,
  });
});

app.get("/api/projects/:project/page", (req, res) => {
  const project = getProject(req.params.project);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const id = String(req.query.id || "");
  const index = buildProjectIndex(project);
  const page = index.byId.get(id);
  if (!page) {
    res.status(404).json({ error: "Page not found" });
    return;
  }

  const backlinks = index.backlinks.get(page.id) || [];
  const rendered = renderPage(page, project, index);
  const sourceBundle = resolveSourceBundle(project, page);
  const chapterBundle = page.category === "chapters" ? collectProjectChapters(project) : null;
  const chapterInfo = chapterBundle?.chapters?.find((chapter) => chapter.pageId === page.id) || null;
  const matchedPerson = matchPersonPage(index, page);
  const personEvidence = page.category === "people" ? collectPersonEvidence(project, page, index) : null;
  const autoSummaryStale = pageNeedsAutoSummarize(page, index);

  res.json({
    project: {
      name: project.name,
      displayName: project.displayName || "",
      description: project.description,
      brandSubtitle: project.brandSubtitle || "",
      obsidianVaultUrl: buildObsidianUrl(path.join(project.path, "wiki")),
      readOnly: Boolean(project.readOnly),
      publicShare: Boolean(project.publicShare),
      hideCalendar: Boolean(project.hideCalendar),
    },
    page: {
      ...pageDetailItem(page),
      html: rendered,
      rawContent: fs.readFileSync(page.filePath, "utf8"),
      backlinks: backlinks.map((linkId) => linkedPageItem(project, index.byId.get(linkId), index)).filter(Boolean),
      outgoing: page.links
        .map((targetId) => index.byId.get(targetId))
        .filter(Boolean)
        .map((linkedPage) => linkedPageItem(project, linkedPage, index)),
      semanticPeers: collectSemanticPeers(project, page, index),
      matchedPerson: matchedPerson && matchedPerson.id !== page.id ? linkedPageItem(project, matchedPerson, index) : null,
      researchLinks: collectResearchLinks(page),
      sourceRefs: collectPageSourceReferences(page),
      source: sourceBundle,
      image: resolvePageImage(project, page, index),
      chapterInfo,
      personEvidence,
      autoSummaryStale,
      obsidianPageUrl: buildObsidianUrl(page.filePath),
    },
  });
});

app.get("/api/projects/:project/graph", (req, res) => {
  const project = getProject(req.params.project);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const index = buildProjectIndex(project);
  res.json({
    project: {
      name: project.name,
      description: project.description,
    },
    nodes: index.pages.map((page) => ({
      id: page.id,
      label: page.title,
      category: page.category,
      path: page.wikiPath,
    })),
    links: index.pages.flatMap((page) =>
      page.links
        .filter((targetId) => index.byId.has(targetId))
        .map((targetId) => ({
          source: page.id,
          target: targetId,
        }))
    ),
  });
});

app.get("/api/projects/:project/auto-reorganize/proposal", (req, res) => {
  const project = getProject(req.params.project);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const index = buildProjectIndex(project);
  res.json({
    project: {
      name: project.name,
      description: project.description,
      genre: project.genre || "",
      categories: Array.isArray(project.categories) ? project.categories : [],
      configuredCategories: Array.isArray(project.categories) ? project.categories : [],
      pageCount: index.pages.length,
    },
    proposal: buildAutoReorganizeProposal(project, index),
  });
});

app.post("/api/projects/:project/auto-reorganize/apply", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      throw httpError(404, "Project not found");
    }
    assertProjectWritable(project);

    const result = await applyAutoReorganizeApprovedMoves(project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Auto reorganize apply failed" });
  }
});

app.get("/api/geocode", async (req, res) => {
  try {
    const query = String(req.query.query || "").trim();
    const projectName = String(req.query.project || "").trim();
    if (!query) {
      res.status(400).json({ error: "Query is required" });
      return;
    }

    const result = await geocodePlace(query, projectName);
    res.json({ query, result });
  } catch (error) {
    res.status(500).json({ error: error.message || "Geocoding failed" });
  }
});

app.get("/api/projects/:project/audio", (req, res) => {
  const project = getProject(req.params.project);
  if (!project) {
    res.status(404).end();
    return;
  }

  const id = String(req.query.id || "");
  const index = buildProjectIndex(project);
  const page = index.byId.get(id);
  if (!page) {
    res.status(404).end();
    return;
  }

  const sourceBundle = resolveSourceBundle(project, page);
  if (!sourceBundle.audioPath) {
    res.status(404).end();
    return;
  }

  res.sendFile(sourceBundle.audioPath);
});

app.get("/api/projects/:project/claude", (req, res) => {
  const project = getProject(req.params.project);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const claudePath = getProjectInstructionsPath(project);
  const stats = fs.existsSync(claudePath) ? fs.statSync(claudePath) : null;
  res.json({
    project: project.name,
    filename: getProjectInstructionsFilename(project),
    readOnly: Boolean(project.readOnly),
    path: claudePath,
    content: fs.existsSync(claudePath) ? fs.readFileSync(claudePath, "utf8") : "",
    mtimeMs: stats?.mtimeMs || null,
    obsidianUrl: buildObsidianUrl(claudePath),
  });
});

app.post("/api/projects/:project/claude", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    assertProjectWritable(project);
    const result = await saveClaudeInstructions(project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Unable to save CLAUDE.md" });
  }
});

app.post("/api/projects/:project/page", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    assertProjectWritable(project);
    const result = await savePage(project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Save failed" });
  }
});

app.post("/api/projects/:project/page-delete", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    assertProjectWritable(project);
    const result = await deletePage(project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Delete failed" });
  }
});

app.post("/api/projects/:project/person-profile", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    assertProjectWritable(project);
    const result = await updatePersonProfile(project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Profile save failed" });
  }
});

app.post("/api/projects/:project/person-profile/fetch-website", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    const result = await enrichPersonProfileFromWebsite(project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Website fetch failed" });
  }
});

app.post("/api/projects/:project/page-aliases", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    assertProjectWritable(project);
    const result = await updatePageAliases(project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Alias save failed" });
  }
});

app.post("/api/projects/:project/page-link", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    assertProjectWritable(project);
    const result = await addPageSectionLink(project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Relationship save failed" });
  }
});

app.post("/api/projects/:project/ai-edit", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    assertProjectWritable(project);
    const result = runAiEdit(project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "AI Edit failed" });
  }
});

app.post("/api/projects/:project/auto-summarize-page", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    assertProjectWritable(project);
    const result = await runAutoSummarizePageNow(project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Auto-summarize failed" });
  }
});

app.post("/api/projects/:project/materialize-question-pages", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    assertProjectWritable(project);
    const result = await materializeQuestionPagesFromSource(project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Question page materialization failed" });
  }
});

app.get("/api/ai-edit/:jobId", (req, res) => {
  const job = aiEditJobs.get(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: "AI Edit job not found" });
    return;
  }

  res.json({
    id: job.id,
    status: job.status,
    output: job.output,
    targetType: job.targetType,
    pageId: job.pageId,
    error: job.error,
  });
});

app.get("/api/projects/:project/ai-edit/:jobId", (req, res) => {
  const project = getProject(req.params.project);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const job = aiEditJobs.get(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: "AI Edit job not found" });
    return;
  }

  res.json({
    id: job.id,
    status: job.status,
    output: job.output,
    targetType: job.targetType,
    pageId: job.pageId,
    error: job.error,
  });
});

app.get("/api/ai-edit", (_req, res) => {
  const jobs = Array.from(aiEditJobs.values())
    .map((job) => ({
      id: job.id,
      status: job.status,
      targetType: job.targetType,
      pageId: job.pageId,
      error: job.error,
      outputPreview: String(job.output || "").slice(0, 4000),
    }))
    .sort((left, right) => String(right.id).localeCompare(String(left.id)));

  res.json({ jobs });
});

app.post("/api/projects/:project/create", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    assertProjectWritable(project);
    const result = await createPage(project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Create failed" });
  }
});

app.post("/api/projects/:project/create-from-image", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    assertProjectWritable(project);
    const result = await createPageFromImage(project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "AI image create failed" });
  }
});

app.post("/api/projects/:project/create-with-ai", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    assertProjectWritable(project);
    const result = await startCreatePageWithAiJob(project, req.body || {});
    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "AI draft create failed" });
  }
});

app.post("/api/youtube-imports", async (req, res) => {
  try {
    const url = String(req.body?.url || "").trim();
    if (!url) {
      throw httpError(400, "YouTube URL is required");
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch (_error) {
      throw httpError(400, "Invalid YouTube URL");
    }
    const runId = extractYouTubeVideoId(parsed);
    if (!runId) {
      throw httpError(400, "Could not extract YouTube video id");
    }
    const serverBaseUrl = `${req.protocol}://${req.get("host")}`;
    const result = startYoutubeImportRun({
      vaultRoot: VAULT_ROOT,
      runId,
      url,
      project: String(req.body?.project || "").trim(),
      category: String(req.body?.category || "").trim(),
      titleHint: String(req.body?.titleHint || "").trim(),
      instructions: String(req.body?.instructions || "").trim(),
      serverBaseUrl,
    });
    const snapshot = readRunSnapshot({ runId });
    res.json({
      ok: true,
      runId,
      started: Boolean(result.started),
      runRoot: result.runRoot,
      pid: result.pid || snapshot.state?.pid || null,
      state: snapshot.state || null,
      progressTail: snapshot.progressTail || "",
    });
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "YouTube import start failed" });
  }
});

app.get("/api/youtube-imports", (_req, res) => {
  try {
    const runs = listYoutubeImportRuns().map((snapshot) => ({
      runId: snapshot.runId,
      runRoot: snapshot.runRoot,
      active: snapshot.active,
      state: snapshot.state || null,
      receipt: snapshot.receipt || null,
      progressTail: snapshot.progressTail || "",
      statePath: snapshot.statePath,
      receiptPath: snapshot.receiptPath,
      progressPath: snapshot.progressPath,
    }));
    res.json({
      ok: true,
      runs,
    });
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "YouTube import list failed" });
  }
});

app.get("/api/youtube-imports/:runId", (req, res) => {
  try {
    const snapshot = readRunSnapshot({ runId: req.params.runId });
    if (!snapshot.exists) {
      res.status(404).json({ error: "YouTube import run not found" });
      return;
    }
    res.json({
      ok: true,
      runId: snapshot.runId,
      runRoot: snapshot.runRoot,
      active: snapshot.active,
      state: snapshot.state || null,
      receipt: snapshot.receipt || null,
      progressTail: snapshot.progressTail || "",
      statePath: snapshot.statePath,
      receiptPath: snapshot.receiptPath,
      progressPath: snapshot.progressPath,
    });
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "YouTube import status failed" });
  }
});

app.post("/api/projects/:project/create-with-ai/category-preview", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    assertProjectWritable(project);

    const index = buildProjectIndex(project);
    const allowedCategories = getEffectiveProjectCategories(project, index.categories);
    const importUrl = String(req.body?.url || req.body?.aiUrl || "").trim();
    const previewImportFileText = extractCategoryPreviewImportFileText(req.body || {});
    const previewImportUrlText = importUrl ? (await buildImportedUrlBundle(importUrl)).text : "";
    const result = buildAiCreateCategoryPreview({
      submittedCategory: req.body?.category || "",
      allowedCategories,
      textInputs: [
        String(req.body?.instructions || "").trim(),
        previewImportUrlText,
        previewImportFileText,
      ],
    });
    res.json({
      ok: true,
      ...result,
    });
  } catch (error) {
    const status = error.statusCode || 400;
    res.status(status).json({ error: error.message || "Category preview failed" });
  }
});

app.get("/api/projects/:project/create-with-ai/:jobId", (req, res) => {
  const project = getProject(req.params.project);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  const job = aiCreateJobs.get(req.params.jobId);
  if (!job || job.project !== project.name) {
    res.status(404).json({ error: "AI create job not found" });
    return;
  }

  res.json({
    id: job.id,
    status: job.status,
    output: job.output,
    error: job.error,
    pageId: job.pageId,
    title: job.title,
    submittedCategory: job.submittedCategory || "",
    effectiveCategory: job.effectiveCategory || "",
    routingEvidence: job.routingEvidence || "",
    routingReason: job.routingReason || "",
    startedAt: job.startedAt,
    updatedAt: job.updatedAt || job.startedAt,
  });
});

app.get("/api/projects/:project/create-with-ai", (req, res) => {
  const project = getProject(req.params.project);
  if (!project) {
    res.status(404).json({ error: "Project not found" });
    return;
  }

  res.json({
    jobs: serializeAiCreateJobs()
      .filter((job) => job.project === project.name)
      .sort((a, b) => Number(b.startedAt || 0) - Number(a.startedAt || 0)),
  });
});

app.get("/api/ai-create-jobs", (_req, res) => {
  res.json({
    jobs: serializeAiCreateJobs().sort((a, b) => Number(b.startedAt || 0) - Number(a.startedAt || 0)),
  });
});

app.get("/api/projects/:project/source-context", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    const sourceContext = await buildPrimarySourceContext(project);
    res.json({
      project: {
        name: project.name,
        description: project.description,
        genre: project.genre || "",
        primaryUrl: project.primaryUrl || "",
      },
      sourceContext,
    });
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Source context failed" });
  }
});

app.post("/api/projects/:project/rename", async (req, res) => {
  try {
    const project = getProject(req.params.project);
    if (!project) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    assertProjectWritable(project);
    const { id, category, title, slug, replacePlainText, replaceTextFrom, replaceTextTo } = req.body || {};
    const result = await renamePage(project, {
      id: String(id || ""),
      category: String(category || "").trim(),
      title: String(title || "").trim(),
      slug: String(slug || "").trim(),
      expectedMtimeMs: Number(req.body?.expectedMtimeMs),
      replacePlainText: Boolean(replacePlainText),
      replaceTextFrom: String(replaceTextFrom || "").trim(),
      replaceTextTo: String(replaceTextTo || "").trim(),
    });

    res.json(result);
  } catch (error) {
    const status = error.statusCode || 500;
    res.status(status).json({ error: error.message || "Rename failed" });
  }
});

app.listen(PORT, () => {
  console.log(`Obsidian browser wiki listening on http://localhost:${PORT}`);
  scheduleAutoSummarize();
});

app.use((error, _req, res, next) => {
  if (!error) {
    next();
    return;
  }

  if (error.type === "entity.too.large") {
    res.status(413).json({ error: "Uploaded image is too large. Try a smaller image or compressed screenshot." });
    return;
  }

  if (error instanceof SyntaxError && "body" in error) {
    res.status(400).json({ error: "Invalid JSON request body." });
    return;
  }

  next(error);
});

function loadProjects() {
  return JSON.parse(fs.readFileSync(PROJECTS_FILE, "utf8")).map((project) => ({
    ...project,
    genre: project.genre || "",
    primaryUrl: project.primaryUrl || "",
    primaryLabel: project.primaryLabel || "",
    primarySummary: project.primarySummary || "",
    filingGuidance: project.filingGuidance || "",
    categories: Array.isArray(project.categories) ? project.categories : [],
  }));
}

function getProjectsFileMtimeMs() {
  try {
    return fs.statSync(PROJECTS_FILE).mtimeMs;
  } catch (_error) {
    return NaN;
  }
}

function saveProjects(projects) {
  fs.writeFileSync(PROJECTS_FILE, JSON.stringify(projects, null, 2) + "\n");
}

async function submitProjectRegistryWrite({
  source = "human-ui-structured-edit",
  priority = "human-ui-structured-edit",
  expectedProjectsMtimeMs,
  targetPaths = [],
  execute,
}) {
  const dedupedTargetPaths = Array.from(new Set([PROJECTS_FILE, ...targetPaths].filter(Boolean)));
  const result = await writeCoordinator.submit({
    project: "",
    source,
    priority,
    targetPaths: dedupedTargetPaths,
    expectedMtimes: buildExpectedMtimes([[PROJECTS_FILE, expectedProjectsMtimeMs ?? getProjectsFileMtimeMs()]]),
    execute,
  });
  assertWriteApplied(result);
  return result;
}

function getProjectTemplates() {
  return [
    {
      id: "general",
      label: "General Knowledge Base",
      description: "Flexible project for notes, people, topics, tools, and resources.",
      categories: ["topics", "people", "resources", "tools", "companies", "events", "harnesses", "playbooks", "evaluations"],
      filingGuidance: "Use this project for general notes, research, references, and recordings that do not belong to a more specific event or personal diary vault.",
      knowledgePriority: "Prefer firsthand notes, canonical project sources, and clearly dated primary materials over undated summaries or recycled commentary.",
      resourceRecencyBias: "neutral",
      resourceRecencyWindowDays: 60,
    },
    {
      id: "event",
      label: "Event / Conference",
      description: "Pre/during/post event intelligence with talks, speakers, resources, and companies.",
      categories: ["people", "talks", "topics", "resources", "events", "companies", "tools", "harnesses", "playbooks", "evaluations"],
      filingGuidance: "Use this project for event talks, speaker notes, hallway conversations, resources, and event-related planning before, during, and after the event.",
      knowledgePriority: "For supporting resources, opinionated summaries, and pre-conference research, prefer the newest credible dated source. A source even 30 days newer may supersede an older framing. When two dated resources conflict, treat the newer one as the current baseline unless the older one is firsthand conference attendance or the canonical project source.",
      resourceRecencyBias: "strongly-prefer-newer",
      resourceRecencyWindowDays: 30,
    },
    {
      id: "personal-journal",
      label: "Personal Journal",
      description: "Diary-style vault with entries, people, places, chapters, and travel structure.",
      categories: ["entries", "people", "places", "events", "chapters", "topics", "tasks", "ideas", "apartments"],
      filingGuidance: "Use this project for personal recordings, diary entries, relationship notes, travel logs, apartments, people, places, chapter-based life periods, actionable tasks, and idea capture.",
      knowledgePriority: "Prefer firsthand entries and direct lived context over later reconstruction or outside interpretation.",
      resourceRecencyBias: "neutral",
      resourceRecencyWindowDays: 0,
    },
    {
      id: "to-do-list",
      label: "To-do List",
      description: "Project-management workspace centered on actionable tasks, supporting notes, and execution context.",
      categories: ["tasks", "projects", "areas", "notes", "resources", "people", "events", "ideas"],
      filingGuidance: "Use this project for actionable tasks, active project plans, areas of responsibility, supporting notes, reference material, and capture that helps you decide what to do next.",
      knowledgePriority: "Prefer current actionable state, concrete next steps, and firsthand project context over aspirational notes or stale summaries.",
      resourceRecencyBias: "prefer-newer",
      resourceRecencyWindowDays: 14,
    },
    {
      id: "research",
      label: "Research Program",
      description: "Focused research workspace for ideas, references, companies, and experiments.",
      categories: ["topics", "resources", "people", "companies", "tools", "events", "harnesses", "playbooks", "evaluations"],
      filingGuidance: "Use this project for research notes, source materials, experiments, company profiles, tools, and working hypotheses tied to the same research thread.",
      knowledgePriority: "Prefer primary sources, newer experiments, and directly comparable evidence over older secondhand takes.",
      resourceRecencyBias: "prefer-newer",
      resourceRecencyWindowDays: 45,
    },
  ];
}

async function createProjectConfig(payload) {
  const projects = loadProjects();
  const template = getProjectTemplates().find((item) => item.id === String(payload.genre || "").trim()) || null;
  const name = toSlug(payload.name || "");
  if (!name) {
    throw httpError(400, "Project name is required");
  }
  if (projects.some((project) => project.name === name)) {
    throw httpError(409, "A project with that name already exists");
  }

  const pathValue = String(payload.path || path.join(VAULT_ROOT, name)).trim();
  if (!pathValue) {
    throw httpError(400, "Project path is required");
  }
  if (fs.existsSync(pathValue)) {
    throw httpError(409, "That project path already exists");
  }

  const categories = normalizeProjectCategories(payload.categories, template?.categories || []);
  const project = {
    name,
    path: pathValue,
    description: String(payload.description || "").trim(),
    genre: String(payload.genre || "").trim(),
    filingGuidance: String(payload.filingGuidance || template?.filingGuidance || "").trim(),
    knowledgePriority: String(payload.knowledgePriority || template?.knowledgePriority || "").trim(),
    resourceRecencyBias: normalizeProjectRecencyBias(payload.resourceRecencyBias || template?.resourceRecencyBias || ""),
    resourceRecencyWindowDays: normalizeProjectRecencyWindowDays(payload.resourceRecencyWindowDays, template?.resourceRecencyWindowDays),
    categories,
    primaryUrl: String(payload.primaryUrl || "").trim(),
    primaryLabel: String(payload.primaryLabel || "").trim(),
    primarySummary: String(payload.primarySummary || "").trim(),
  };

  await submitProjectRegistryWrite({
    source: "human-ui-structured-edit",
    priority: "human-ui-structured-edit",
    expectedProjectsMtimeMs: payload.expectedProjectsMtimeMs,
    targetPaths: [pathValue],
    execute: async () => {
      if (fs.existsSync(pathValue)) {
        throw httpError(409, "That project path already exists");
      }
      const latestProjects = loadProjects();
      if (latestProjects.some((candidate) => candidate.name === name)) {
        throw httpError(409, "A project with that name already exists");
      }
      scaffoldProject(project, template);
      latestProjects.push(project);
      saveProjects(latestProjects);
      return { project };
    },
  });

  return {
    ok: true,
    project,
  };
}

async function importProjectSpec(payload) {
  const markdown = String(payload.markdown || "").trim();
  if (!markdown) {
    throw httpError(400, "Markdown input is required");
  }

  const templates = getProjectTemplates().map((template) => ({
    id: template.id,
    label: template.label,
    description: template.description,
    categories: template.categories,
    filingGuidance: template.filingGuidance,
    knowledgePriority: template.knowledgePriority,
    resourceRecencyBias: template.resourceRecencyBias,
    resourceRecencyWindowDays: template.resourceRecencyWindowDays,
  }));

  const prompt = [
    `You are converting loose markdown notes into a structured project spec for a local wiki app.`,
    `Return JSON only. No markdown, no explanation.`,
    `Allowed keys exactly: name,genre,description,filingGuidance,knowledgePriority,resourceRecencyBias,resourceRecencyWindowDays,categories,primaryUrl,primaryLabel,primarySummary.`,
    `Use one of these genre ids exactly when possible: ${templates.map((template) => template.id).join(", ")}.`,
    `categories must be an array of lowercase slug-like category names.`,
    `resourceRecencyBias must be one of: neutral, prefer-newer, strongly-prefer-newer.`,
    `resourceRecencyWindowDays should be an integer number of days.`,
    `If the notes are loose or incomplete, infer the most reasonable values but stay concise.`,
    `If primary source info is not present, use empty strings for those fields.`,
    `Templates:\n${JSON.stringify(templates, null, 2)}`,
    ``,
    `Markdown notes:\n${markdown.slice(0, 18000)}`,
  ].join("\n");

  const output = await runCodexTask(VAULT_ROOT, [
    "exec",
    "--skip-git-repo-check",
    "--full-auto",
    "-C",
    VAULT_ROOT,
    "--",
    prompt,
  ]);
  const parsed = parseJsonObjectFromText(output);
  const template = getProjectTemplates().find((item) => item.id === String(parsed.genre || "").trim()) || null;
  const name = toSlug(parsed.name || "");
  return {
    ok: true,
    spec: {
      name,
      genre: String(parsed.genre || template?.id || "general").trim(),
      description: String(parsed.description || template?.description || "").trim(),
      filingGuidance: String(parsed.filingGuidance || template?.filingGuidance || "").trim(),
      knowledgePriority: String(parsed.knowledgePriority || template?.knowledgePriority || "").trim(),
      resourceRecencyBias: normalizeProjectRecencyBias(parsed.resourceRecencyBias || template?.resourceRecencyBias || ""),
      resourceRecencyWindowDays: normalizeProjectRecencyWindowDays(parsed.resourceRecencyWindowDays, template?.resourceRecencyWindowDays),
      categories: normalizeProjectCategories(parsed.categories, template?.categories || []),
      primaryUrl: String(parsed.primaryUrl || "").trim(),
      primaryLabel: String(parsed.primaryLabel || "").trim(),
      primarySummary: String(parsed.primarySummary || "").trim(),
    },
  };
}

function buildProjectConfigAiFillMarkdown(project, payload, field) {
  const template = getProjectTemplates().find((item) => item.id === String(payload.genre || project.genre || "").trim()) || null;
  const index = buildProjectIndex(project);
  const countsByCategory = index.pages.reduce((map, page) => {
    map.set(page.category, (map.get(page.category) || 0) + 1);
    return map;
  }, new Map());
  const categoryCounts = Array.from(countsByCategory.entries())
    .map(([category, count]) => `- ${category}: ${count} pages`)
    .sort((left, right) => left.localeCompare(right));
  const categories = normalizeProjectCategories(payload.categories, project.categories || template?.categories || []);
  const labels = {
    description: "Project Description",
    filingGuidance: "AI Filing Guidance",
    knowledgePriority: "Knowledge Priority Rules",
    primarySummary: "Primary Summary",
  };
  const fieldLabel = labels[field];
  const currentValue = String(payload[field] ?? project[field] ?? "").trim();
  const fallbackValue = currentValue || "(none yet; infer a concise best-effort value from the project context)";

  return [
    `You are filling one project configuration field for a local wiki app.`,
    `Return exactly one JSON object and nothing else.`,
    `Allowed keys exactly: field, value.`,
    `The "field" value must be "${field}".`,
    `The "value" value must be a non-empty string.`,
    `Do not return markdown, code fences, commentary, or any second JSON object.`,
    `Keep the value concise, specific, and suitable for manual review before saving.`,
    `Always make a best-effort fill from the provided context.`,
    `If the current ${fieldLabel} is already the best available wording, return it unchanged instead of an empty string.`,
    `If the current ${fieldLabel} is empty, infer the most useful concise value you can from the project context.`,
    `Do not copy generic scaffold text such as "Concise ${fieldLabel.toLowerCase()} for manual review." into the output.`,
    ``,
    `Context:`,
    `- Target field: ${fieldLabel}`,
    `- Project name: ${project.name}`,
    `- Genre: ${String(payload.genre || project.genre || template?.id || "general").trim()}`,
    `- Project path: ${project.path}`,
    `- Current ${fieldLabel}: ${currentValue || "(empty)"}`,
    `- Non-empty fallback if you are unsure: ${fallbackValue}`,
    `- Project Description: ${String(payload.description ?? project.description ?? template?.description ?? "").trim() || "(empty)"}`,
    `- AI Filing Guidance: ${String(payload.filingGuidance ?? project.filingGuidance ?? template?.filingGuidance ?? "").trim() || "(empty)"}`,
    `- Knowledge Priority Rules: ${String(payload.knowledgePriority ?? project.knowledgePriority ?? template?.knowledgePriority ?? "").trim() || "(empty)"}`,
    `- Primary URL: ${String(payload.primaryUrl ?? project.primaryUrl ?? "").trim() || "(empty)"}`,
    `- Primary Label: ${String(payload.primaryLabel ?? project.primaryLabel ?? "").trim() || "(empty)"}`,
    `- Primary Summary: ${String(payload.primarySummary ?? project.primarySummary ?? "").trim() || "(empty)"}`,
    `- Resource recency bias: ${normalizeProjectRecencyBias(payload.resourceRecencyBias ?? project.resourceRecencyBias ?? template?.resourceRecencyBias ?? "")}`,
    `- Resource recency window days: ${normalizeProjectRecencyWindowDays(payload.resourceRecencyWindowDays ?? project.resourceRecencyWindowDays, template?.resourceRecencyWindowDays)}`,
    `- Configured categories: ${categories.join(", ") || "(none)"}`,
    `- Local project structure summary:`,
    categoryCounts.length ? categoryCounts.join("\n") : "- No indexed wiki pages found yet",
    ``,
  ].join("\n");
}

function isProjectConfigAiFillPlaceholderValue(value) {
  const text = String(value || "").trim();
  if (!text) {
    return true;
  }

  if (/^<[^>]+>$/.test(text)) {
    return true;
  }
  if (/^concise .+ for manual review\.?$/i.test(text)) {
    return true;
  }
  if (/placeholder/i.test(text)) {
    return true;
  }

  return false;
}

async function generateProjectConfigAiFill(projectName, payload) {
  const project = getProject(projectName);
  if (!project) {
    throw httpError(404, "Project not found");
  }

  const field = String(payload.field || "").trim();
  const allowedFields = new Set(["description", "filingGuidance", "knowledgePriority", "primarySummary"]);
  if (!allowedFields.has(field)) {
    throw httpError(400, "Unsupported AI fill field");
  }

  const output = await runCodexTask(VAULT_ROOT, [
    "exec",
    "--skip-git-repo-check",
    "--full-auto",
    "-C",
    VAULT_ROOT,
    "--",
    buildProjectConfigAiFillMarkdown(project, payload, field),
  ]);
  const value = parseProjectConfigAiFillResponse(output, field);
  if (isProjectConfigAiFillPlaceholderValue(value)) {
    throw httpError(502, `AI fill returned placeholder text for ${field}`);
  }
  if (!value) {
    throw httpError(502, `AI fill returned an empty ${field}`);
  }

  return {
    ok: true,
    field,
    value,
  };
}

async function updateProjectConfig(projectName, payload) {
  const projects = loadProjects();
  const index = projects.findIndex((project) => project.name === projectName);
  if (index === -1) {
    throw httpError(404, "Project not found");
  }

  const existing = projects[index];
  const template = getProjectTemplates().find((item) => item.id === String(payload.genre || existing.genre || "").trim()) || null;
  const next = {
    ...existing,
    description: String(payload.description ?? existing.description ?? "").trim(),
    genre: String(payload.genre ?? existing.genre ?? "").trim(),
    filingGuidance: String(payload.filingGuidance ?? existing.filingGuidance ?? "").trim(),
    knowledgePriority: String(payload.knowledgePriority ?? existing.knowledgePriority ?? template?.knowledgePriority ?? "").trim(),
    resourceRecencyBias: normalizeProjectRecencyBias(payload.resourceRecencyBias ?? existing.resourceRecencyBias ?? template?.resourceRecencyBias ?? ""),
    resourceRecencyWindowDays: normalizeProjectRecencyWindowDays(payload.resourceRecencyWindowDays ?? existing.resourceRecencyWindowDays, template?.resourceRecencyWindowDays),
    categories: normalizeProjectCategories(payload.categories, existing.categories || template?.categories || []),
    primaryUrl: String(payload.primaryUrl ?? existing.primaryUrl ?? "").trim(),
    primaryLabel: String(payload.primaryLabel ?? existing.primaryLabel ?? "").trim(),
    primarySummary: String(payload.primarySummary ?? existing.primarySummary ?? "").trim(),
  };

  await submitProjectRegistryWrite({
    source: "human-ui-structured-edit",
    priority: "human-ui-structured-edit",
    expectedProjectsMtimeMs: payload.expectedProjectsMtimeMs,
    targetPaths: [existing.path],
    execute: async () => {
      const latestProjects = loadProjects();
      const latestIndex = latestProjects.findIndex((project) => project.name === projectName);
      if (latestIndex === -1) {
        throw httpError(404, "Project not found");
      }
      latestProjects[latestIndex] = next;
      saveProjects(latestProjects);
      return { project: next };
    },
  });

  return {
    ok: true,
    project: next,
  };
}

async function syncProjectDiscoveredCategories(projectName, payload) {
  const projects = loadProjects();
  const index = projects.findIndex((project) => project.name === projectName);
  if (index === -1) {
    throw httpError(404, "Project not found");
  }

  const existing = projects[index];
  const projectIndex = buildProjectIndex(existing);
  const categoryConsistency = buildProjectCategoryConsistency(existing, projectIndex.categories);
  const addedCategories = categoryConsistency.missingFromConfig;
  const next = {
    ...existing,
    categories: normalizeProjectCategories([...(existing.categories || []), ...addedCategories], existing.categories || []),
  };

  await submitProjectRegistryWrite({
    source: "human-ui-structured-edit",
    priority: "human-ui-structured-edit",
    expectedProjectsMtimeMs: payload.expectedProjectsMtimeMs,
    targetPaths: [existing.path],
    execute: async () => {
      const latestProjects = loadProjects();
      const latestIndex = latestProjects.findIndex((project) => project.name === projectName);
      if (latestIndex === -1) {
        throw httpError(404, "Project not found");
      }
      latestProjects[latestIndex] = next;
      saveProjects(latestProjects);
      return { project: next };
    },
  });

  return {
    ok: true,
    addedCategories,
    project: next,
    categoryConsistency: buildProjectCategoryConsistency(next, projectIndex.categories),
  };
}

async function addProjectCategory(projectName, payload) {
  const projects = loadProjects();
  const index = projects.findIndex((project) => project.name === projectName);
  if (index === -1) {
    throw httpError(404, "Project not found");
  }

  const rawName = String(payload.name || payload.category || "").trim();
  const category = toSlug(rawName);
  if (!category) {
    throw httpError(400, "Category name is required");
  }
  if (RESERVED_PROJECT_CATEGORIES.has(category)) {
    throw httpError(400, `Category "${category}" is reserved`);
  }

  const existing = projects[index];
  const alreadyPresent = (existing.categories || []).includes(category);
  const next = {
    ...existing,
    categories: normalizeProjectCategories([...(existing.categories || []), category], existing.categories || []),
  };

  await submitProjectRegistryWrite({
    source: "human-ui-structured-edit",
    priority: "human-ui-structured-edit",
    expectedProjectsMtimeMs: payload.expectedProjectsMtimeMs,
    targetPaths: [existing.path, path.join(existing.path, "wiki", "index.md")],
    execute: async () => {
      const latestProjects = loadProjects();
      const latestIndex = latestProjects.findIndex((project) => project.name === projectName);
      if (latestIndex === -1) {
        throw httpError(404, "Project not found");
      }
      latestProjects[latestIndex] = next;
      saveProjects(latestProjects);
      ensureProjectDirectories(next);
      ensureProjectIndexHeading(next, category);
      return { project: next };
    },
  });

  return {
    ok: true,
    created: !alreadyPresent,
    category,
    categoryMeta: lookupCategoryIcon(category, getCategoryIconCatalog()),
    project: next,
  };
}

function getCategoryIconCatalog() {
  return loadCategoryIconCatalog(CATEGORY_ICON_CATALOG_FILE);
}

function getCategoryMeta(categories = []) {
  return buildCategoryIconMeta(categories, getCategoryIconCatalog());
}

function normalizeIndexedProjectCategories(indexedCategories = []) {
  return normalizeProjectCategories(indexedCategories).filter((category) => !RESERVED_PROJECT_CATEGORIES.has(category));
}

function getEffectiveProjectCategories(project, indexedCategories = []) {
  return Array.from(new Set([
    ...(Array.isArray(project?.categories) ? project.categories : []),
    ...(Array.isArray(indexedCategories) ? indexedCategories : []),
  ]));
}

function buildProjectCategoryConsistency(project, indexedCategories = []) {
  const configuredCategories = normalizeProjectCategories(Array.isArray(project?.categories) ? project.categories : []);
  const discoveredCategories = normalizeIndexedProjectCategories(indexedCategories);
  const configuredSet = new Set(configuredCategories);
  const discoveredSet = new Set(discoveredCategories);
  const missingFromConfig = discoveredCategories.filter((category) => !configuredSet.has(category));
  const configuredOnly = configuredCategories.filter((category) => !discoveredSet.has(category));
  return {
    configuredCategories,
    discoveredCategories,
    missingFromConfig,
    configuredOnly,
    syncableCategories: normalizeProjectCategories([...configuredCategories, ...missingFromConfig]),
    hasDrift: missingFromConfig.length > 0 || configuredOnly.length > 0,
  };
}

function getConfiguredProjectCategories(project) {
  return new Set(normalizeProjectCategories(Array.isArray(project?.categories) ? project.categories : []));
}

function normalizeProjectRecencyBias(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (["neutral", "prefer-newer", "strongly-prefer-newer"].includes(normalized)) {
    return normalized;
  }
  return "neutral";
}

function normalizeProjectRecencyWindowDays(value, fallback = 30) {
  const numeric = Number.parseInt(String(value ?? "").trim(), 10);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return numeric;
  }
  const fallbackNumeric = Number.parseInt(String(fallback ?? "").trim(), 10);
  if (Number.isFinite(fallbackNumeric) && fallbackNumeric >= 0) {
    return fallbackNumeric;
  }
  return 30;
}

async function forkProjectConfig(projectName, payload) {
  const projects = loadProjects();
  const source = projects.find((project) => project.name === projectName);
  if (!source) {
    throw httpError(404, "Project not found");
  }

  const name = toSlug(payload.name || "");
  if (!name) {
    throw httpError(400, "Fork project name is required");
  }
  if (projects.some((project) => project.name === name)) {
    throw httpError(409, "A project with that name already exists");
  }

  const pathValue = String(payload.path || path.join(VAULT_ROOT, name)).trim();
  if (!pathValue) {
    throw httpError(400, "Fork path is required");
  }
  if (fs.existsSync(pathValue)) {
    throw httpError(409, "That fork path already exists");
  }

  const keepCanonicalSource = Boolean(payload.keepCanonicalSource);
  const forked = {
    ...source,
    name,
    path: pathValue,
    description: String(payload.description || source.description || "").trim(),
    primaryUrl: keepCanonicalSource ? String(source.primaryUrl || "").trim() : "",
    primaryLabel: keepCanonicalSource ? String(source.primaryLabel || "").trim() : "",
    primarySummary: keepCanonicalSource ? String(source.primarySummary || "").trim() : "",
  };

  await submitProjectRegistryWrite({
    source: "human-ui-structured-edit",
    priority: "human-ui-structured-edit",
    expectedProjectsMtimeMs: payload.expectedProjectsMtimeMs,
    targetPaths: [source.path, pathValue],
    execute: async () => {
      if (fs.existsSync(pathValue)) {
        throw httpError(409, "That fork path already exists");
      }
      const latestProjects = loadProjects();
      if (latestProjects.some((project) => project.name === name)) {
        throw httpError(409, "A project with that name already exists");
      }
      fs.mkdirSync(pathValue, { recursive: true });
      fs.cpSync(path.join(source.path, "wiki"), path.join(pathValue, "wiki"), { recursive: true });
      const sourceClaude = path.join(source.path, "CLAUDE.md");
      if (fs.existsSync(sourceClaude)) {
        fs.copyFileSync(sourceClaude, path.join(pathValue, "CLAUDE.md"));
      }
      latestProjects.push(forked);
      saveProjects(latestProjects);
      return { project: forked };
    },
  });

  return {
    ok: true,
    project: forked,
  };
}

async function deleteProjectConfig(projectName, payload) {
  const mode = String(payload.mode || "soft").trim().toLowerCase();
  if (!["soft", "full"].includes(mode)) {
    throw httpError(400, "Delete mode must be soft or full");
  }

  const projects = loadProjects();
  const index = projects.findIndex((project) => project.name === projectName);
  if (index === -1) {
    throw httpError(404, "Project not found");
  }

  const project = projects[index];
  const projectPath = path.resolve(project.path);
  const rootPath = path.resolve(VAULT_ROOT);
  if (!projectPath.startsWith(`${rootPath}${path.sep}`)) {
    throw httpError(400, "Project path must be inside the workspace for delete operations");
  }

  let trashedTo = "";
  await submitProjectRegistryWrite({
    source: "human-ui-structured-edit",
    priority: "human-ui-structured-edit",
    expectedProjectsMtimeMs: payload.expectedProjectsMtimeMs,
    targetPaths: [projectPath, PROJECT_TRASH_DIR],
    execute: async () => {
      if (fs.existsSync(projectPath)) {
        if (mode === "soft") {
          fs.mkdirSync(PROJECT_TRASH_DIR, { recursive: true });
          trashedTo = path.join(PROJECT_TRASH_DIR, `${Date.now()}-${path.basename(projectPath)}`);
          fs.renameSync(projectPath, trashedTo);
        } else {
          fs.rmSync(projectPath, { recursive: true, force: true });
        }
      }

      const latestProjects = loadProjects();
      const latestIndex = latestProjects.findIndex((candidate) => candidate.name === projectName);
      if (latestIndex === -1) {
        throw httpError(404, "Project not found");
      }
      latestProjects.splice(latestIndex, 1);
      saveProjects(latestProjects);
      return { deletedProject: projectName, mode, trashedTo };
    },
  });

  return {
    ok: true,
    deletedProject: projectName,
    mode,
    trashedTo,
  };
}

function normalizeProjectCategories(value, fallback = []) {
  const source = Array.isArray(value)
    ? value
    : String(value || "")
      .split(/[\n,]/)
      .map((item) => item.trim())
      .filter(Boolean);
  const resolved = source.length ? source : fallback;
  return Array.from(new Set(resolved.map((item) => toSlug(item)).filter(Boolean)));
}

function scaffoldProject(project, template) {
  ensureProjectDirectories(project);
  writeProjectStarterFiles(project, template);
}

function ensureProjectDirectories(project) {
  fs.mkdirSync(project.path, { recursive: true });
  fs.mkdirSync(path.join(project.path, "wiki"), { recursive: true });
  fs.mkdirSync(path.join(project.path, "wiki", "assets"), { recursive: true });
  for (const category of project.categories || []) {
    fs.mkdirSync(path.join(project.path, "wiki", category), { recursive: true });
  }
  if ((project.categories || []).includes("chapters")) {
    fs.mkdirSync(path.join(project.path, "wiki", "chapters"), { recursive: true });
    const chaptersRegistryPath = path.join(project.path, "wiki", "chapters", "chapters.json");
    if (!fs.existsSync(chaptersRegistryPath)) {
      fs.writeFileSync(chaptersRegistryPath, "[]\n");
    }
  }
}

function writeProjectStarterFiles(project, template) {
  const overviewPath = path.join(project.path, "wiki", "overview.md");
  const indexPath = path.join(project.path, "wiki", "index.md");
  const claudePath = path.join(project.path, "CLAUDE.md");

  if (!fs.existsSync(overviewPath)) {
    fs.writeFileSync(overviewPath, buildProjectOverviewTemplate(project, template));
  }
  if (!fs.existsSync(indexPath)) {
    fs.writeFileSync(indexPath, buildProjectIndexTemplate(project));
  }
  if (!fs.existsSync(claudePath)) {
    fs.writeFileSync(claudePath, buildProjectClaudeTemplate(project, template));
  }
}

function ensureProjectIndexHeading(project, category) {
  const indexPath = path.join(project.path, "wiki", "index.md");
  if (!fs.existsSync(indexPath)) {
    return;
  }

  const heading = `## ${humanizeSlug(category)}`;
  const raw = fs.readFileSync(indexPath, "utf8").replace(/\r\n/g, "\n");
  if (raw.includes(`\n${heading}\n`) || raw.startsWith(`${heading}\n`)) {
    return;
  }

  const separator = raw.trimEnd() ? "\n\n" : "";
  fs.writeFileSync(indexPath, `${raw.trimEnd()}${separator}${heading}\n`, "utf8");
}

function buildProjectOverviewTemplate(project, template) {
  const title = formatProjectLabel(project.name);
  return [
    `# ${title}`,
    "",
    project.description || template?.description || "Project overview.",
    "",
    "## Purpose",
    project.filingGuidance || template?.filingGuidance || "Describe what belongs in this vault and how it should be used.",
    "",
    "## Categories",
    ...(project.categories || []).map((category) => `- ${humanizeSlug(category)}`),
    "",
  ].join("\n").replace(/\n{3,}/g, "\n\n");
}

function buildProjectIndexTemplate(project) {
  const title = formatProjectLabel(project.name);
  const sections = (project.categories || []).map((category) => `## ${humanizeSlug(category)}\n`);
  return [
    `# ${title} Index`,
    "",
    "Reference index for this project.",
    "",
    ...sections,
  ].join("\n");
}

function buildProjectClaudeTemplate(project, template) {
  return [
    `# ${formatProjectLabel(project.name)} Vault Guidance`,
    "",
    `Genre: ${project.genre || template?.label || "general"}`,
    "",
    "What belongs here:",
    project.filingGuidance || template?.filingGuidance || "Add project-specific filing rules here.",
    "",
    "Knowledge priority:",
    project.knowledgePriority || template?.knowledgePriority || "Add source-priority rules here.",
    "",
    `Resource recency bias: ${normalizeProjectRecencyBias(project.resourceRecencyBias || template?.resourceRecencyBias || "")}`,
    `Recency window: ${normalizeProjectRecencyWindowDays(project.resourceRecencyWindowDays, template?.resourceRecencyWindowDays)} days`,
    "",
    `Categories: ${(project.categories || []).join(", ") || "none configured"}`,
    "",
  ].join("\n");
}

function formatProjectLabel(value) {
  const acronyms = new Set(["ai", "api", "ml", "ui", "ux"]);
  return String(value || "")
    .split(/[-_/\s]+/)
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (acronyms.has(lower)) {
        return lower.toUpperCase();
      }
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(" ");
}

function loadPersistedAiCreateJobs() {
  try {
    if (!fs.existsSync(AI_CREATE_JOBS_FILE)) {
      return;
    }
    const raw = JSON.parse(fs.readFileSync(AI_CREATE_JOBS_FILE, "utf8"));
    for (const job of Array.isArray(raw) ? raw : []) {
      aiCreateJobs.set(job.id, {
        id: String(job.id || ""),
        project: String(job.project || ""),
        status: String(job.status || "failed"),
        output: String(job.output || ""),
        error: String(job.error || ""),
        pageId: String(job.pageId || ""),
        title: String(job.title || ""),
        submittedCategory: String(job.submittedCategory || ""),
        effectiveCategory: String(job.effectiveCategory || ""),
        routingEvidence: String(job.routingEvidence || ""),
        routingReason: String(job.routingReason || ""),
        startedAt: Number(job.startedAt || Date.now()),
        updatedAt: Number(job.updatedAt || Date.now()),
      });
    }
  } catch (error) {
    console.error("Failed to load persisted AI create jobs:", error.message);
  }
}

function serializeAiCreateJobs() {
  return Array.from(aiCreateJobs.values()).map((job) => ({
    id: job.id,
    project: job.project,
    status: job.status,
    output: job.output,
    error: job.error,
    pageId: job.pageId,
    title: job.title,
    submittedCategory: job.submittedCategory || "",
    effectiveCategory: job.effectiveCategory || "",
    routingEvidence: job.routingEvidence || "",
    routingReason: job.routingReason || "",
    startedAt: job.startedAt,
    updatedAt: job.updatedAt || job.startedAt,
  }));
}

function schedulePersistAiCreateJobs() {
  if (aiCreateJobsPersistTimer) {
    clearTimeout(aiCreateJobsPersistTimer);
  }
  aiCreateJobsPersistTimer = setTimeout(() => {
    aiCreateJobsPersistTimer = null;
    try {
      fs.mkdirSync(RUNTIME_DIR, { recursive: true });
      fs.writeFileSync(AI_CREATE_JOBS_FILE, JSON.stringify(serializeAiCreateJobs(), null, 2));
    } catch (error) {
      console.error("Failed to persist AI create jobs:", error.message);
    }
  }, 120);
}

function touchAiCreateJob(job) {
  if (!job) {
    return;
  }
  job.updatedAt = Date.now();
  schedulePersistAiCreateJobs();
}

function getProject(name) {
  return loadProjects().find((project) => project.name === name);
}

function getProjectInstructionsFilename(project) {
  return project?.instructionsFile || (project?.readOnly && fs.existsSync(path.join(project.path, "AGENT.md")) ? "AGENT.md" : "CLAUDE.md");
}

function getProjectInstructionsPath(project) {
  return path.join(project.path, getProjectInstructionsFilename(project));
}

function assertProjectWritable(project) {
  if (project?.readOnly) {
    throw httpError(403, `${project.displayName || project.name} is read-only`);
  }
}

function findProjectHomePage(index) {
  const preferredIds = ["overview", "index"];
  for (const id of preferredIds) {
    const page = index.byId.get(id);
    if (page) {
      return page;
    }
  }
  return index.pages.find((page) => page.category === "root") || index.pages[0] || null;
}

function buildProjectIndex(project) {
  const wikiRoot = path.join(project.path, "wiki");
  const files = walkMarkdownFiles(wikiRoot);
  const pages = files
    .map((filePath) => parsePage(project, wikiRoot, filePath))
    .filter(Boolean);
  const byId = new Map(pages.map((page) => [page.id, page]));
  const slugToIds = new Map();
  const aliasToIds = new Map();

  for (const page of pages) {
    const current = slugToIds.get(page.slug) || [];
    current.push(page.id);
    slugToIds.set(page.slug, current);
    for (const alias of page.aliases) {
      registerLookupValue(aliasToIds, alias, page.id);
    }
  }

  for (const page of pages) {
    page.links = Array.from(new Set(extractWikiTargets(page.body)
      .map((target) => resolveLinkTarget(target, byId, slugToIds, aliasToIds))
      .filter(Boolean)));
  }

  const backlinks = new Map();
  for (const page of pages) {
    for (const targetId of page.links) {
      const current = backlinks.get(targetId) || [];
      if (!current.includes(page.id)) {
        current.push(page.id);
      }
      backlinks.set(targetId, current);
    }
  }

  const categories = Array.from(new Set([
    ...pages.map((page) => page.category),
    ...discoverWikiCategories(project),
  ])).sort();
  return { pages, byId, backlinks, categories, slugToIds, aliasToIds };
}

function discoverWikiCategories(project) {
  const wikiRoot = path.join(project.path, "wiki");
  if (!fs.existsSync(wikiRoot)) {
    return [];
  }

  return fs.readdirSync(wikiRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "assets")
    .map((entry) => entry.name)
    .sort();
}

function walkMarkdownFiles(root) {
  const results = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkMarkdownFiles(entryPath));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".md")) {
      results.push(entryPath);
    }
  }
  return results.sort();
}

function registerLookupValue(map, value, pageId) {
  const key = normalizeAliasLookupKey(value);
  if (!key) {
    return;
  }
  const current = map.get(key) || [];
  if (!current.includes(pageId)) {
    current.push(pageId);
    map.set(key, current);
  }
}

function parsePage(project, wikiRoot, filePath) {
  let raw = "";
  let stats = null;
  try {
    raw = fs.readFileSync(filePath, "utf8");
    stats = fs.statSync(filePath);
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  const parsed = parseMatterWithNormalizedInput(raw);
  const wikiPath = slashify(path.relative(wikiRoot, filePath));
  const id = wikiPath.replace(/\.md$/i, "");
  const segments = id.split("/");
  const slug = segments[segments.length - 1];
  const heading = parsed.content.match(/^#\s+(.+)$/m);
  const title = heading ? heading[1].trim() : humanizeSlug(slug);
  const category = segments.length > 1 ? segments[0] : "root";
  const body = parsed.content.trim();
  const frontmatter = normalizeFrontmatter(parsed.data);
  const aliases = extractPageAliases(frontmatter, { title, slug, id });
  const page = {
    id,
    slug,
    title,
    aliases,
    category,
    filePath,
    wikiPath,
    frontmatter,
    body,
    excerpt: "",
    projectName: project.name,
    mtimeMs: stats.mtimeMs,
    createdAt: Number.isFinite(stats.birthtimeMs) && stats.birthtimeMs > 0
      ? new Date(stats.birthtimeMs).toISOString()
      : new Date(stats.mtimeMs).toISOString(),
    links: [],
  };
  page.excerpt = buildPageExcerpt(page);

  return page;
}

function extractPageAliases(frontmatter, { title, slug, id }) {
  const excluded = new Set([
    normalizeAliasLookupKey(title),
    normalizeAliasLookupKey(slug),
    normalizeAliasLookupKey(id),
  ].filter(Boolean));

  return normalizeAliasesValue(frontmatter?.aliases)
    .filter((alias) => !excluded.has(normalizeAliasLookupKey(alias)));
}

function extractWikiTargets(content) {
  const matches = content.matchAll(/\[\[([^[\]]+)\]\]/g);
  return Array.from(matches, (match) => {
    const [target] = match[1].split("|");
    return target.split("#")[0].trim();
  }).filter(Boolean);
}

function normalizeAliasLookupKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[_/]+/g, " ")
    .replace(/[^a-z0-9\u00c0-\u024f\s-]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeAliasesValue(value) {
  const candidates = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      candidates.push(...normalizeAliasesValue(item));
    }
  } else if (typeof value === "string") {
    for (const item of value.split(/\r?\n|,/)) {
      const alias = String(item || "").trim();
      if (alias) {
        candidates.push(alias);
      }
    }
  } else if (value !== undefined && value !== null) {
    const alias = String(value).trim();
    if (alias) {
      candidates.push(alias);
    }
  }

  const seen = new Set();
  return candidates.filter((alias) => {
    const key = normalizeAliasLookupKey(alias);
    if (!key || seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function resolveLinkTarget(target, byId, slugToIds, aliasToIds = new Map()) {
  const normalized = slashify(target).replace(/\.md$/i, "");
  if (byId.has(normalized)) {
    return normalized;
  }
  const slug = normalized.split("/").pop();
  const matches = slugToIds.get(slug) || [];
  if (matches.length === 1) {
    return matches[0];
  }
  const aliasMatches = Array.from(new Set([
    ...(aliasToIds.get(normalizeAliasLookupKey(normalized)) || []),
    ...(aliasToIds.get(normalizeAliasLookupKey(slug)) || []),
  ]));
  if (aliasMatches.length === 1) {
    return aliasMatches[0];
  }
  return null;
}

function renderPage(page, project, index) {
  const syncedBody = syncRenderedPageSections(page);
  const content = rewriteLocalMarkdownAssets(
    page,
    syncedBody.replace(/\[\[([^[\]]+)\]\]/g, (_match, inner) => {
      const [targetPart, aliasPart] = inner.split("|");
      const target = targetPart.split("#")[0].trim();
      const alias = aliasPart ? aliasPart.trim() : target.split("/").pop().trim();
      const resolvedId = resolveLinkTarget(target, index.byId, index.slugToIds, index.aliasToIds);

      if (!resolvedId) {
        return `<span class="wikilink unresolved">${escapeHtml(alias)}</span>`;
      }

      const href = `#/project/${encodeURIComponent(project.name)}/page/${encodeURIComponent(resolvedId)}`;
      return `[${escapeMarkdownLabel(alias)}](${href})`;
    })
  );

  return markdown.render(content);
}

function syncRenderedPageSections(page) {
  let content = page.body;
  if (page.category === "people") {
    content = syncPersonBackgroundSection(page, content, { includeNote: true });
  }
  return content;
}

function syncPersonBackgroundSection(page, content, options = {}) {
  const generated = buildPersonBackgroundSection(page, options);
  if (!generated) {
    return content;
  }

  const sectionPattern = /##\s+Background\b[\s\S]*?(?=\n##\s+|\s*$)/i;
  if (sectionPattern.test(content)) {
    return content.replace(sectionPattern, generated.trimEnd());
  }

  const whoTheyArePattern = /(##\s+Who They Are\b[\s\S]*?)(?=\n##\s+|\s*$)/i;
  if (whoTheyArePattern.test(content)) {
    return content.replace(whoTheyArePattern, (match) => `${match.trimEnd()}\n\n${generated.trimEnd()}`);
  }

  return `${generated.trimEnd()}\n\n${content}`;
}

function buildPersonBackgroundSection(page, options = {}) {
  const frontmatter = page.frontmatter || {};
  const rows = [];
  const statusParts = [
    String(frontmatter.status || "").trim(),
    [String(frontmatter.first_met || frontmatter.first_heard || "").trim(), String(frontmatter.where_met || "").trim()]
      .filter(Boolean)
      .join(", "),
  ].filter(Boolean);
  if (statusParts.length) {
    rows.push(["Status", statusParts.join(" — ")]);
  }

  const fields = [
    ["Relationship", frontmatter.relationship],
    ["Nationality", frontmatter.nationality],
    ["Languages", formatFrontmatterList(frontmatter.languages)],
    ["Birthday", formatPersonBirthday(frontmatter.birthday)],
    ["Profession", frontmatter.profession],
    ["Website", frontmatter.website],
    ["Source", frontmatter.data_source],
  ];

  for (const [label, rawValue] of fields) {
    const value = normalizeDisplayValue(rawValue);
    if (!value) {
      continue;
    }
    rows.push([label, value]);
  }

  if (!rows.length) {
    return "";
  }

  return [
    "## Background",
    ...(options.includeNote ? ['<p class="generated-section-note">Synced from the profile metadata above.</p>'] : []),
    ...rows.map(([label, value]) => `- **${label}:** ${escapeMarkdownBulletValue(value)}`),
  ].join("\n");
}

function normalizeDisplayValue(value) {
  const text = String(value || "").trim();
  if (!text || text.toLowerCase() === "unknown") {
    return "";
  }
  return text;
}

function formatFrontmatterList(value) {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeDisplayValue(item)).filter(Boolean).join(", ");
  }
  return normalizeDisplayValue(value);
}

function formatPersonBirthday(value) {
  const text = normalizeDisplayValue(value);
  if (!text) {
    return "";
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const date = new Date(`${text}T00:00:00Z`);
    if (!Number.isNaN(date.getTime())) {
      return new Intl.DateTimeFormat("en-US", {
        month: "long",
        day: "numeric",
        year: "numeric",
        timeZone: "UTC",
      }).format(date);
    }
  }
  return text;
}

function escapeMarkdownBulletValue(value) {
  return String(value || "").replace(/\n+/g, " ").trim();
}

function rewriteLocalMarkdownAssets(page, content) {
  return content
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (match, alt, rawTarget) => {
      const resolved = resolvePageAssetUrl(page, rawTarget);
      if (!resolved) {
        return match;
      }
      return `![${alt}](${resolved})`;
    })
    .replace(/(<img\b[^>]*src=["'])([^"']+)(["'][^>]*>)/gi, (match, prefix, rawTarget, suffix) => {
      const resolved = resolvePageAssetUrl(page, rawTarget);
      if (!resolved) {
        return match;
      }
      return `${prefix}${resolved}${suffix}`;
    });
}

function resolveSourceBundle(project, page) {
  const sourceRef = page.frontmatter.source;
  if (!sourceRef) {
    return null;
  }

  const transcriptPath = resolveExistingPath([
    path.join(project.path, sourceRef),
    path.join(VAULT_ROOT, sourceRef),
  ]);

  if (!transcriptPath) {
    return {
      sourceRef,
      transcriptFound: false,
    };
  }

  const transcriptRaw = fs.readFileSync(transcriptPath, "utf8");
  const transcript = matter(transcriptRaw);
  const audioName = transcript.data.source_audio;
  const audioPath = audioName
    ? resolveExistingPath([
        path.join(VAULT_ROOT, "incoming", audioName),
        path.join(project.path, "raw", "incoming", audioName),
      ])
    : null;

  return {
    sourceRef,
    transcriptFound: true,
    transcriptPath: slashify(path.relative(VAULT_ROOT, transcriptPath)),
    transcriptFrontmatter: normalizeFrontmatter(transcript.data),
    transcriptBody: transcript.content.trim(),
    audioName: audioName || null,
    audioFound: Boolean(audioPath),
    audioPath: audioPath || null,
    audioUrl: audioPath
      ? `/api/projects/${encodeURIComponent(project.name)}/audio?id=${encodeURIComponent(page.id)}`
      : null,
  };
}

function resolvePageImage(project, page, index = null) {
  const imageCandidates = [];
  if (page.frontmatter.image) {
    imageCandidates.push(String(page.frontmatter.image));
  }

  const inlineImage = extractFirstMarkdownImageTarget(page.body);
  if (inlineImage) {
    imageCandidates.push(inlineImage);
  }

  let absolute = null;
  for (const candidate of imageCandidates) {
    absolute = resolvePageAssetPath(project, page, candidate);
    if (absolute) {
      break;
    }
  }

  if (!absolute) {
    const derived = resolveDerivedPageImage(project, page, index);
    if (!derived) {
      return null;
    }
    absolute = derived.absolute;
    return {
      path: slashify(path.relative(VAULT_ROOT, absolute)),
      url: `/vault/${slashify(path.relative(VAULT_ROOT, absolute))}`,
      label: derived.label || "",
      sourcePageId: derived.sourcePageId || "",
    };
  }

  return {
    path: slashify(path.relative(VAULT_ROOT, absolute)),
    url: `/vault/${slashify(path.relative(VAULT_ROOT, absolute))}`,
    label: "",
    sourcePageId: "",
  };
}

function resolveExistingPath(candidates) {
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function resolveDerivedPageImage(project, page, index) {
  if (!index) {
    return null;
  }

  if (page.category === "places") {
    const linkedApartment = findApartmentImageForPlacePage(project, page, index);
    if (linkedApartment) {
      return {
        absolute: linkedApartment.absolute,
        label: `Photo from ${linkedApartment.title}`,
        sourcePageId: linkedApartment.id,
      };
    }
  }

  return null;
}

function findApartmentImageForPlacePage(project, page, index) {
  const linkedApartment = page.links
    .map((targetId) => index.byId.get(targetId))
    .find((candidate) => candidate?.category === "apartments" && resolvePageImage(project, candidate, index)?.path);

  if (linkedApartment) {
    const image = resolvePageImage(project, linkedApartment, index);
    return image
      ? {
          id: linkedApartment.id,
          title: linkedApartment.title,
          absolute: path.join(VAULT_ROOT, image.path),
        }
      : null;
  }

  const placeName = page.title.trim();
  const matchingApartment = index.pages.find((candidate) => {
    if (candidate.category !== "apartments") {
      return false;
    }
    const apartmentLocation = String(candidate.frontmatter.location || "").trim();
    return normalizeLocationName(apartmentLocation) === normalizeLocationName(placeName);
  });

  if (!matchingApartment) {
    return null;
  }

  const image = resolvePageImage(project, matchingApartment, index);
  if (!image) {
    return null;
  }

  return {
    id: matchingApartment.id,
    title: matchingApartment.title,
    absolute: path.join(VAULT_ROOT, image.path),
  };
}

async function geocodePlace(query, projectName = "") {
  const override = getLocationOverride(projectName, query);
  if (override) {
    return {
      lat: override.lat,
      lon: override.lon,
      label: query,
    };
  }

  const cacheKey = query.toLowerCase();
  if (geocodeCache.has(cacheKey)) {
    return geocodeCache.get(cacheKey);
  }

  const response = await queueGeocodeRequest(() => fetch(
    `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(query)}`,
    {
      headers: {
        "User-Agent": "DylansWiki/1.0 (local wiki browser)",
        "Accept-Language": "en",
      },
    }
  ));

  if (!response.ok) {
    throw new Error(`Geocoder returned ${response.status}`);
  }

  const results = await response.json();
  const result = results.length
    ? {
        lat: Number(results[0].lat),
        lon: Number(results[0].lon),
        label: results[0].display_name || query,
      }
    : null;

  geocodeCache.set(cacheKey, result);
  return result;
}

async function queueGeocodeRequest(runRequest) {
  const task = geocodeRequestQueue.then(async () => {
    const now = Date.now();
    const waitMs = Math.max(0, nextGeocodeRequestAt - now);
    if (waitMs) {
      await delay(waitMs);
    }
    const response = await runRequest();
    nextGeocodeRequestAt = Date.now() + GEOCODE_REQUEST_MIN_INTERVAL_MS;
    return response;
  });
  geocodeRequestQueue = task.catch(() => {});
  return task;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getLocationOverride(projectName, query) {
  if (!fs.existsSync(LOCATION_OVERRIDES_FILE)) {
    return null;
  }

  const allOverrides = JSON.parse(fs.readFileSync(LOCATION_OVERRIDES_FILE, "utf8"));
  const projectOverrides = allOverrides[projectName] || {};
  const candidates = buildLocationOverrideCandidates(query);
  for (const candidate of candidates) {
    if (projectOverrides[candidate]) {
      return projectOverrides[candidate];
    }
  }

  const normalizedCandidates = candidates.map((candidate) => normalizeLocationName(candidate)).filter(Boolean);
  for (const [key, value] of Object.entries(projectOverrides)) {
    if (normalizedCandidates.includes(normalizeLocationName(key))) {
      return value;
    }
  }

  return null;
}

function buildLocationOverrideCandidates(query) {
  const raw = String(query || "").trim();
  if (!raw) {
    return [];
  }

  const beforeComma = raw.split(",")[0]?.trim() || "";
  return Array.from(new Set([raw, beforeComma].filter(Boolean)));
}

function extractFirstMarkdownImageTarget(content) {
  const match = content.match(/!\[[^\]]*\]\(([^)]+)\)/);
  return match ? match[1].trim() : "";
}

function resolvePageAssetUrl(page, rawTarget) {
  const absolute = resolvePageAssetPath(null, page, rawTarget);
  if (!absolute) {
    return null;
  }

  return `/vault/${slashify(path.relative(VAULT_ROOT, absolute))}`;
}

function resolvePageAssetPath(project, page, rawTarget) {
  const target = String(rawTarget || "").trim().replace(/^<|>$/g, "");
  if (!target || /^(https?:|data:|#|\/vault\/|\/api\/)/i.test(target)) {
    return null;
  }

  const pageDir = path.dirname(page.filePath);
  return resolveExistingPath([
    path.resolve(pageDir, target),
    project ? path.join(project.path, target) : null,
    project ? path.join(project.path, "wiki", target) : null,
    path.join(VAULT_ROOT, target),
  ].filter(Boolean));
}

function buildSections(pages) {
  const sectionMap = new Map();
  for (const page of pages) {
    const current = sectionMap.get(page.category) || [];
    current.push(pageListItem(page));
    sectionMap.set(page.category, current);
  }

  return Array.from(sectionMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, sectionPages]) => ({
      name,
      pages: sectionPages.sort((a, b) => a.title.localeCompare(b.title)),
    }));
}

function pageListItem(page) {
  return {
    id: page.id,
    slug: page.slug,
    title: page.title,
    aliases: page.aliases || [],
    category: page.category,
    entityType: humanizeCategory(page.category),
    byline: buildPageByline(page),
    excerpt: page.excerpt,
    wikiPath: page.wikiPath,
    createdAt: page.createdAt || "",
  };
}

function linkedPageItem(project, page, index) {
  if (!page) {
    return null;
  }

  const image = resolvePageImage(project, page, index);
  return {
    ...pageListItem(page),
    image: image
      ? {
          url: image.url,
          label: image.label || "",
        }
      : null,
  };
}

function pageDetailItem(page) {
  return {
    id: page.id,
    slug: page.slug,
    title: page.title,
    aliases: page.aliases || [],
    category: page.category,
    entityType: humanizeCategory(page.category),
    byline: buildPageByline(page),
    excerpt: page.excerpt,
    wikiPath: page.wikiPath,
    frontmatter: page.frontmatter,
    mtimeMs: page.mtimeMs,
    renamable: RENAMABLE_CATEGORIES.has(page.category),
    renameBase: inferRenameBase(page.title),
  };
}

function humanizeCategory(category) {
  const value = String(category || "").trim();
  if (!value) {
    return "Page";
  }
  if (value === "people") {
    return "Person";
  }
  if (value === "resources") {
    return "Resource";
  }
  if (value === "talks") {
    return "Talk";
  }
  if (value === "places") {
    return "Place";
  }
  if (value === "events") {
    return "Event";
  }
  if (value === "companies") {
    return "Company";
  }
  if (value === "topics") {
    return "Topic";
  }
  if (value === "tools") {
    return "Tool";
  }
  if (value === "chapters") {
    return "Chapter";
  }
  if (value === "entries") {
    return "Entry";
  }
  return humanizeSlug(value);
}

function buildPageByline(page) {
  const bits = [];
  const frontmatter = page.frontmatter || {};
  const speaker = String(frontmatter.speaker || frontmatter.author || "").trim();
  const affiliation = String(frontmatter.affiliation || "").trim();
  const date = String(frontmatter.date || frontmatter.created || "").trim();

  if (speaker) {
    bits.push(speaker);
  }
  if (affiliation) {
    bits.push(affiliation);
  }
  if (date) {
    bits.push(date);
  }

  return bits.join(" · ");
}

function collectResearchLinks(page) {
  const candidates = [
    ["Website", page.frontmatter?.website],
    ["Source URL", page.frontmatter?.url],
    ["Reference Video", page.frontmatter?.reference_video],
    ["Supporting Source", page.frontmatter?.supporting_source_url || page.frontmatter?.supporting_source],
    ["Canonical Source", page.frontmatter?.canonical_url || page.frontmatter?.canonical_source_url || page.frontmatter?.canonical_source],
    ["Clipped From", page.frontmatter?.clipped_from],
  ];

  return candidates
    .map(([label, url]) => ({
      label,
      url: String(url || "").trim(),
    }))
    .filter((item) => /^https?:\/\//i.test(item.url));
}

function collectPageReferenceUrls(page) {
  return [
    page.frontmatter?.url,
    page.frontmatter?.website,
    page.frontmatter?.reference_video,
    page.frontmatter?.supporting_source_url,
    page.frontmatter?.supporting_source,
    page.frontmatter?.canonical_url,
    page.frontmatter?.canonical_source_url,
    page.frontmatter?.canonical_source,
    page.frontmatter?.clipped_from,
  ]
    .map((value) => normalizeExternalUrl(value))
    .filter(Boolean);
}

function collectPageSourceReferences(page) {
  const refs = [];
  const seen = new Set();
  const urlFields = [
    ["source-url", "Source URL", page.frontmatter?.url],
    ["website", "Website", page.frontmatter?.website],
    ["reference-video", "Reference Video", page.frontmatter?.reference_video],
    ["supporting-source", "Supporting Source", page.frontmatter?.supporting_source_url || page.frontmatter?.supporting_source],
    ["canonical-source", "Canonical Source", page.frontmatter?.canonical_url || page.frontmatter?.canonical_source_url || page.frontmatter?.canonical_source],
    ["clipped-from", "Clipped From", page.frontmatter?.clipped_from],
  ];

  for (const [kind, label, rawValue] of urlFields) {
    const rawUrl = String(rawValue || "").trim();
    const url = normalizeExternalUrl(rawUrl);
    if (!url) {
      continue;
    }
    const key = `url:${url}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    refs.push({
      key,
      kind,
      label,
      url,
      rawValue: rawUrl,
      domain: sourceDomainLabel(url),
    });
  }

  const transcriptSource = String(page.frontmatter?.source || "").trim();
  if (transcriptSource) {
    const key = `transcript:${transcriptSource}`;
    if (!seen.has(key)) {
      refs.push({
        key,
        kind: "transcript",
        label: "Transcript Source",
        sourceRef: transcriptSource,
        rawValue: transcriptSource,
        domain: "Local recording",
      });
    }
  }

  return refs;
}

function normalizeExternalUrl(value) {
  const url = String(value || "").trim();
  if (!/^https?:\/\//i.test(url)) {
    return "";
  }

  try {
    const parsed = new URL(url);
    const youtubeId = extractYouTubeVideoId(parsed);
    if (youtubeId) {
      return `https://www.youtube.com/watch?v=${youtubeId}`;
    }
    parsed.hash = "";
    if ((parsed.protocol === "https:" && parsed.port === "443") || (parsed.protocol === "http:" && parsed.port === "80")) {
      parsed.port = "";
    }
    if (parsed.pathname.endsWith("/")) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    }
    return parsed.toString();
  } catch (_error) {
    return url;
  }
}

function extractYouTubeVideoId(parsed) {
  const hostname = String(parsed?.hostname || "").toLowerCase().replace(/^www\./, "");
  if (hostname === "youtube.com" || hostname === "m.youtube.com") {
    if (parsed.pathname === "/watch") {
      return String(parsed.searchParams.get("v") || "").trim();
    }
    const shortsMatch = parsed.pathname.match(/^\/shorts\/([^/?#]+)/);
    if (shortsMatch) {
      return shortsMatch[1];
    }
    const liveMatch = parsed.pathname.match(/^\/live\/([^/?#]+)/);
    if (liveMatch) {
      return liveMatch[1];
    }
  }
  if (hostname === "youtu.be") {
    return String(parsed.pathname || "").replace(/^\/+/, "").split("/")[0].trim();
  }
  return "";
}

function sourceDomainLabel(url) {
  try {
    const parsed = new URL(url);
    const hostname = String(parsed.hostname || "").toLowerCase().replace(/^www\./, "");
    if (hostname.includes("youtube.com") || hostname === "youtu.be") {
      return "YouTube";
    }
    if (hostname.includes("luma")) {
      return "Luma";
    }
    return hostname;
  } catch (_error) {
    return "";
  }
}

function normalizePersonName(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function personPageNames(personPage) {
  return [personPage?.title, ...(Array.isArray(personPage?.aliases) ? personPage.aliases : [])]
    .map((value) => String(value || "").trim())
    .filter(Boolean);
}

function flattenPersonReferenceValues(value) {
  if (Array.isArray(value)) {
    return value.flatMap((item) => flattenPersonReferenceValues(item));
  }
  const text = String(value || "").trim();
  return text ? [text] : [];
}

function collectPersonReferenceCandidates(page) {
  const frontmatter = page?.frontmatter || {};
  return [
    ...flattenPersonReferenceValues(frontmatter.speaker),
    ...flattenPersonReferenceValues(frontmatter.author),
    ...flattenPersonReferenceValues(frontmatter.person),
    ...flattenPersonReferenceValues(frontmatter.people),
    ...flattenPersonReferenceValues(frontmatter.host),
    ...flattenPersonReferenceValues(frontmatter.hosts),
    ...flattenPersonReferenceValues(frontmatter.guest),
    ...flattenPersonReferenceValues(frontmatter.guests),
  ];
}

function personNameTokens(value) {
  return normalizePersonName(value).split(" ").filter(Boolean);
}

function personNamesEquivalent(left, right) {
  const a = normalizePersonName(left);
  const b = normalizePersonName(right);
  if (!a || !b) {
    return false;
  }
  if (a === b) {
    return true;
  }

  const aTokens = personNameTokens(a);
  const bTokens = personNameTokens(b);
  if (aTokens.length < 2 || bTokens.length < 2) {
    return false;
  }

  const aFirst = aTokens[0];
  const bFirst = bTokens[0];
  const aLast = aTokens[aTokens.length - 1];
  const bLast = bTokens[bTokens.length - 1];

  return aLast === bLast && (
    aFirst === bFirst ||
    aFirst.startsWith(bFirst) ||
    bFirst.startsWith(aFirst)
  );
}

function pageMentionsPerson(page, personPage) {
  if (!page || !personPage || personPage.category !== "people") {
    return false;
  }

  if (page.id === personPage.id) {
    return false;
  }

  const knownNames = personPageNames(personPage);
  return collectPersonReferenceCandidates(page).some((value) =>
    knownNames.some((name) => personNamesEquivalent(value, name))
  );
}

function matchPersonPage(index, page) {
  if (!page || page.category === "people") {
    return page?.category === "people" ? page : null;
  }

  const peoplePages = index.pages.filter((candidate) => candidate.category === "people");
  const targets = collectPersonReferenceCandidates(page);

  if (!targets.length) {
    return null;
  }

  return peoplePages.find((personPage) =>
    targets.some((target) =>
      personPageNames(personPage).some((name) => personNamesEquivalent(target, name))
    )
  ) || null;
}

function compareEvidencePages(left, right) {
  const leftDate = String(left.frontmatter?.date || left.frontmatter?.published || left.frontmatter?.created || "").trim();
  const rightDate = String(right.frontmatter?.date || right.frontmatter?.published || right.frontmatter?.created || "").trim();
  if (leftDate || rightDate) {
    const compare = rightDate.localeCompare(leftDate);
    if (compare !== 0) {
      return compare;
    }
  }
  return left.title.localeCompare(right.title);
}

function buildEvidenceLinkedPage(project, candidate, index, relationReasons) {
  return {
    ...linkedPageItem(project, candidate, index),
    relationReasons: Array.from(new Set(relationReasons.filter(Boolean))),
    evidenceType: classifyEvidenceType(candidate),
    sourceRefs: collectPageSourceReferences(candidate),
    sourceDate: String(candidate.frontmatter?.date || candidate.frontmatter?.published || candidate.frontmatter?.created || "").trim(),
  };
}

function classifyEvidenceType(page) {
  const refs = collectPageSourceReferences(page);
  if (refs.some((ref) => ref.kind === "transcript")) {
    return "recording";
  }
  if (refs.some((ref) => ref.url)) {
    return "external";
  }
  return "note";
}

function collectPersonRelationReasons(candidate, personPage, index) {
  const reasons = new Set();
  if (candidate.links.includes(personPage.id)) {
    reasons.add("linked person page");
  }
  if (pageMentionsPerson(candidate, personPage)) {
    reasons.add("frontmatter person match");
  }
  if (matchPersonPage(index, candidate)?.id === personPage.id) {
    reasons.add("matched person");
  }
  return Array.from(reasons);
}

function collectPersonEvidence(project, personPage, index) {
  if (!personPage || personPage.category !== "people") {
    return null;
  }

  const evidencePages = [];
  const sourceGroups = new Map();
  const recordings = [];
  const resources = [];
  const notes = [];

  for (const candidate of index.pages.slice().sort(compareEvidencePages)) {
    if (candidate.id === personPage.id || candidate.category === "people") {
      continue;
    }

    const relationReasons = collectPersonRelationReasons(candidate, personPage, index);
    if (!relationReasons.length) {
      continue;
    }

    const evidencePage = buildEvidenceLinkedPage(project, candidate, index, relationReasons);
    evidencePages.push(evidencePage);

    const sourceRefs = evidencePage.sourceRefs || [];
    const hasTranscriptSource = sourceRefs.some((ref) => ref.kind === "transcript");
    const hasExternalSource = sourceRefs.some((ref) => ref.url);
    if (hasTranscriptSource) {
      recordings.push(evidencePage);
    } else if (candidate.category === "resources" || candidate.category === "talks" || hasExternalSource) {
      resources.push(evidencePage);
    } else {
      notes.push(evidencePage);
    }

    for (const ref of sourceRefs) {
      const current = sourceGroups.get(ref.key) || {
        key: ref.key,
        kind: ref.kind,
        label: ref.label,
        url: ref.url || "",
        sourceRef: ref.sourceRef || "",
        domain: ref.domain || "",
        pages: [],
        pageIds: new Set(),
        categories: new Set(),
      };
      if (!current.pageIds.has(candidate.id)) {
        current.pages.push(evidencePage);
        current.pageIds.add(candidate.id);
        current.categories.add(candidate.category);
      }
      sourceGroups.set(ref.key, current);
    }
  }

  return {
    counts: {
      totalEvidencePages: evidencePages.length,
      sourceBackedPages: evidencePages.filter((item) => (item.sourceRefs || []).length).length,
      sourceGroups: sourceGroups.size,
      recordings: recordings.length,
      resources: resources.length,
      notes: notes.length,
    },
    sourceGroups: Array.from(sourceGroups.values())
      .sort((left, right) => {
        if (right.pages.length !== left.pages.length) {
          return right.pages.length - left.pages.length;
        }
        return String(left.url || left.sourceRef || "").localeCompare(String(right.url || right.sourceRef || ""));
      })
      .map((group) => ({
        key: group.key,
        kind: group.kind,
        label: group.label,
        url: group.url,
        sourceRef: group.sourceRef,
        domain: group.domain,
        categories: Array.from(group.categories).sort(),
        pages: group.pages.sort((left, right) => String(right.sourceDate || "").localeCompare(String(left.sourceDate || "")) || left.title.localeCompare(right.title)),
      })),
    recordings,
    resources: resources.filter((item, index, array) => array.findIndex((candidate) => candidate.id === item.id) === index),
    notes: notes.filter((item, index, array) => array.findIndex((candidate) => candidate.id === item.id) === index),
  };
}

function collectSemanticPeers(project, page, index) {
  const peers = new Map();
  const ownUrls = new Set(collectPageReferenceUrls(page));
  const ownSource = String(page.frontmatter?.source || "").trim();
  const matchedPerson = matchPersonPage(index, page);

  for (const candidate of index.pages) {
    if (candidate.id === page.id) {
      continue;
    }

    const reasons = new Set();
    const candidateUrls = collectPageReferenceUrls(candidate);

    if (ownSource && ownSource === String(candidate.frontmatter?.source || "").trim()) {
      reasons.add("same transcript source");
    }

    if (candidateUrls.some((url) => ownUrls.has(url))) {
      reasons.add("same source URL");
    }

    if (matchedPerson && candidate.id === matchedPerson.id) {
      reasons.add("Person");
    }

    if (page.category === "people" && pageMentionsPerson(candidate, page)) {
      reasons.add("mentions this person");
    }

    if (candidate.category === "people" && pageMentionsPerson(page, candidate)) {
      reasons.add("Person");
    }

    if (!reasons.size) {
      continue;
    }

    peers.set(candidate.id, {
      ...linkedPageItem(project, candidate, index),
      relationReasons: Array.from(reasons),
    });
  }

  return Array.from(peers.values()).sort((a, b) => {
    if (b.relationReasons.length !== a.relationReasons.length) {
      return b.relationReasons.length - a.relationReasons.length;
    }
    return a.title.localeCompare(b.title);
  });
}

function collectRootQuotes() {
  const rootQuotesPath = path.join(VAULT_ROOT, "quotes.md");
  if (!fs.existsSync(rootQuotesPath)) {
    return [];
  }

  return dedupeQuotes(parseQuotesFile(rootQuotesPath, "all-projects")).map((quote) => {
    const resolved = resolveProjectPageReference(quote.pageId);
    return {
      ...applyQuoteAttribution(quote, resolved.page),
      contextProject: resolved.projectName,
      pageId: resolved.pageId || quote.pageId,
    };
  });
}

function resolveQuoteReference(target) {
  const resolved = resolveProjectPageReference(target);
  return { projectName: resolved.projectName, pageId: resolved.pageId };
}

function resolveProjectPageReference(target, preferredProjectName = "") {
  if (!target || target === "quotes") {
    return { projectName: "", pageId: "", page: null };
  }

  if (preferredProjectName) {
    const preferredProject = getProject(preferredProjectName);
    const preferredResolved = preferredProject ? resolveQuoteReferenceInProject(preferredProject, target) : null;
    if (preferredResolved) {
      return preferredResolved;
    }
  }

  for (const project of loadProjects()) {
    if (project.name === preferredProjectName) {
      continue;
    }
    const resolved = resolveQuoteReferenceInProject(project, target);
    if (resolved) {
      return resolved;
    }
  }

  return { projectName: "", pageId: "", page: null };
}

function resolveQuoteReferenceInProject(project, target) {
  const index = buildProjectIndex(project);
  if (index.byId.has(target)) {
    return { projectName: project.name, pageId: target, page: index.byId.get(target) };
  }

  const resolvedId = resolveLinkTarget(target, index.byId, index.slugToIds, index.aliasToIds);
  if (resolvedId) {
    return { projectName: project.name, pageId: resolvedId, page: index.byId.get(resolvedId) };
  }

  return null;
}

function collectProjectQuotes(projectName) {
  const project = getProject(projectName);
  if (!project) {
    return [];
  }

  const quotesPath = path.join(project.path, "wiki", "quotes.md");
  if (!fs.existsSync(quotesPath)) {
    return [];
  }

  return dedupeQuotes(parseQuotesFile(quotesPath, project.name)).map((quote) =>
    applyQuoteAttribution(quote, resolveProjectPageReference(quote.pageId, project.name).page)
  );
}

function collectProjectChapters(project) {
  const registryPath = path.join(project.path, "wiki", "chapters", "chapters.json");
  if (!fs.existsSync(registryPath)) {
    return {
      chapters: [],
      locations: [],
      featuredPeople: [],
      featuredPlaces: [],
      stats: buildDiaryStats([], [], buildProjectIndex(project)),
    };
  }

  const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
  const index = buildProjectIndex(project);
  const entryPages = index.pages.filter((page) => page.category === "entries");

  const chapters = registry.map((chapter) => {
    const chapterPage = index.byId.get(`chapters/${chapter.slug}`);
    const entries = entryPages
      .filter((page) => page.frontmatter.chapter === chapter.slug)
      .sort((a, b) => String(b.frontmatter.date || "").localeCompare(String(a.frontmatter.date || "")))
      .map((page) => pageListItem(page));

    const locationDetails = (chapter.locations || []).map((locationName) =>
      enrichLocation(
        {
          name: locationName,
          mentions: chapterPage ? [{ chapterSlug: chapter.slug, chapterTitle: chapter.title, pageId: chapterPage.id }] : [],
        },
        index,
        project
      )
    );

    return {
      ...chapter,
      pageId: chapterPage ? chapterPage.id : null,
      pageTitle: chapterPage ? chapterPage.title : chapter.title,
      narrative: chapterPage ? extractNarrativeParagraph(chapterPage.body) : chapter.description,
      entries,
      locationDetails,
    };
  });

  const locationMentions = collectProjectLocations(chapters, entryPages, index, project);
  return {
    chapters,
    locations: locationMentions,
    featuredPeople: buildFeaturedDiaryPeople(index),
    featuredPlaces: buildFeaturedDiaryPlaces(index, locationMentions),
    stats: buildDiaryStats(chapters, locationMentions, index),
  };
}

function buildFeaturedDiaryPeople(index) {
  return index.pages
    .filter((page) => page.category === "people")
    .map((page) => ({
      ...pageListItem(page),
      backlinkCount: (index.backlinks.get(page.id) || []).length,
    }))
    .sort((a, b) => {
      if (b.backlinkCount !== a.backlinkCount) {
        return b.backlinkCount - a.backlinkCount;
      }
      return a.title.localeCompare(b.title);
    })
    .slice(0, 6);
}

function buildFeaturedDiaryPlaces(index, locations) {
  const locationByPageId = new Map();
  for (const location of locations) {
    const key = location.placePageId || location.pageId || "";
    if (key) {
      locationByPageId.set(key, location);
    }
  }

  return index.pages
    .filter((page) => page.category === "places")
    .map((page) => {
      const location = locationByPageId.get(page.id);
      const visitCount = countPlaceVisits(page.body);
      return {
        ...pageListItem(page),
        backlinkCount: (index.backlinks.get(page.id) || []).length,
        visitCount,
        apartmentCount: location?.apartmentPageId ? 1 : 0,
      };
    })
    .sort((a, b) => {
      if (b.visitCount !== a.visitCount) {
        return b.visitCount - a.visitCount;
      }
      if (b.backlinkCount !== a.backlinkCount) {
        return b.backlinkCount - a.backlinkCount;
      }
      return a.title.localeCompare(b.title);
    })
    .slice(0, 6);
}

function countPlaceVisits(body) {
  return Array.from(String(body || "").matchAll(/^\s*-\s+.*\[\[[^[\]]+\]\]/gm)).length;
}

function buildDiaryStats(chapters, locations, index) {
  const chapterStarts = chapters
    .map((chapter) => String(chapter?.date_range?.start || "").trim())
    .filter(Boolean)
    .sort();
  const chapterEnds = chapters
    .map((chapter) => String(chapter?.date_range?.end || "").trim())
    .filter(Boolean)
    .sort();
  const start = chapterStarts[0] || "";
  const end = chapterEnds[chapterEnds.length - 1] || "";
  const apartmentCount = index.pages.filter((page) => page.category === "apartments").length;
  const eventCount = index.pages.filter((page) => page.category === "events").length;
  const peopleCount = index.pages.filter((page) => page.category === "people").length;
  const placesCount = index.pages.filter((page) => page.category === "places").length;
  const entryCount = index.pages.filter((page) => page.category === "entries").length;
  const countries = new Set(
    index.pages
      .filter((page) => page.category === "places")
      .map((page) => String(page.frontmatter?.country || "").trim())
      .filter(Boolean)
  );

  return {
    chapterCount: chapters.length,
    entryCount,
    eventCount,
    peopleCount,
    placesCount,
    apartmentCount,
    mappedPlaceCount: locations.length,
    countryCount: countries.size,
    start,
    end,
    spanLabel: buildDiarySpanLabel(start, end),
  };
}

function buildDiarySpanLabel(start, end) {
  if (!start && !end) {
    return "";
  }
  if (start && end && start !== end) {
    return `${start} to ${end}`;
  }
  return start || end;
}

function collectCalendar() {
  const calendarPath = path.join(VAULT_ROOT, "calendar.md");
  if (!fs.existsSync(calendarPath)) {
    return {
      path: calendarPath,
      updated: "",
      intro: "",
      months: [],
    };
  }

  const content = fs.readFileSync(calendarPath, "utf8");
  const lines = content.split(/\r?\n/);
  const updated = (lines.find((line) => line.startsWith("_Last updated")) || "").replace(/^_+|_+$/g, "");
  const months = [];
  const monthMap = new Map();
  let currentYear = null;
  let currentMonthName = null;
  let currentSection = "";

  for (const line of lines) {
    const yearMatch = line.match(/^##\s+(\d{4})$/);
    if (yearMatch) {
      currentYear = Number(yearMatch[1]);
      currentMonthName = null;
      currentSection = "year";
      continue;
    }

    const monthHeaderMatch = line.match(/^###\s+([A-Za-z]+)$/);
    if (monthHeaderMatch && currentYear) {
      currentMonthName = monthHeaderMatch[1];
      currentSection = "month";
      continue;
    }

    const topSectionMatch = line.match(/^##\s+(.+)$/);
    if (topSectionMatch) {
      currentSection = topSectionMatch[1].trim().toLowerCase();
      currentYear = null;
      currentMonthName = null;
      continue;
    }

    const upcomingMatch = line.match(/^- .*?`([^`]+)` \[\[([^[\]]+)\]\](?: · .+)?$/);
    if (upcomingMatch && currentSection.startsWith("upcoming")) {
      const kind = upcomingMatch[1];
      const target = upcomingMatch[2];
      const resolved = resolveCalendarReference("", target);
      const isoDate = resolved.date || inferIsoDateFromTarget(target);
      if (!isoDate) {
        continue;
      }
      addCalendarEntry(monthMap, months, isoDate, {
        kind,
        target,
        pageId: resolved.pageId || target,
        title: resolved.title || humanizeSlug(target),
        project: resolved.projectName || "",
      });
      continue;
    }

    const birthdayMatch = line.match(/^- .*?\[\[([^[\]]+)\]\] — ([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})/);
    if (birthdayMatch && currentSection.startsWith("birthdays")) {
      const target = birthdayMatch[1];
      const monthName = birthdayMatch[2];
      const dayNumber = Number(birthdayMatch[3]);
      const resolved = resolveCalendarReference("", target);
      const isoDate = nextOccurrenceIso(monthName, dayNumber);
      if (!isoDate) {
        continue;
      }
      addCalendarEntry(monthMap, months, isoDate, {
        kind: "birthday",
        target,
        pageId: resolved.pageId || target,
        title: resolved.title || humanizeSlug(target),
        project: resolved.projectName || "",
      });
      continue;
    }

    const datedEntryMatch = line.match(/^- \*\*(\d{1,2})\*\* .*?`([^`]+)` \[\[([^[\]]+)\]\](?: · .+)?$/);
    if (datedEntryMatch && currentYear && currentMonthName) {
      const dayNumber = Number(datedEntryMatch[1]);
      const kind = datedEntryMatch[2];
      const target = datedEntryMatch[3];
      const monthNumber = monthNameToNumber(currentMonthName);
      if (!monthNumber) {
        continue;
      }
      const isoDate = `${currentYear}-${String(monthNumber).padStart(2, "0")}-${String(dayNumber).padStart(2, "0")}`;
      const resolved = resolveCalendarReference("", target);
      addCalendarEntry(monthMap, months, isoDate, {
        kind,
        target,
        pageId: resolved.pageId || target,
        title: resolved.title || humanizeSlug(target),
        project: resolved.projectName || "",
      });
    }
  }

  months.sort((a, b) => String(b.name).localeCompare(String(a.name)));
  for (const month of months) {
    month.days.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  }

  return {
    path: calendarPath,
    updated,
    intro: "Timeline of notes and diary entries across all projects.",
    months,
  };
}

function resolveCalendarReference(projectName, target) {
  const project = getProject(projectName);
  if (project) {
    const index = buildProjectIndex(project);
    if (index.byId.has(target)) {
      const page = index.byId.get(target);
      return { projectName, pageId: target, title: page.title, date: extractCalendarDateFromPage(page) };
    }

    const resolvedId = resolveLinkTarget(target, index.byId, index.slugToIds, index.aliasToIds);
    if (resolvedId) {
      const page = index.byId.get(resolvedId);
      return { projectName, pageId: resolvedId, title: page.title, date: extractCalendarDateFromPage(page) };
    }
  }

  const fallback = resolveQuoteReference(target);
  if (fallback.projectName && fallback.pageId) {
    const resolvedProject = getProject(fallback.projectName);
    const index = resolvedProject ? buildProjectIndex(resolvedProject) : null;
    const page = index?.byId.get(fallback.pageId);
    return {
      projectName: fallback.projectName,
      pageId: fallback.pageId,
      title: page?.title || target,
      date: extractCalendarDateFromPage(page),
    };
  }

  return { projectName, pageId: target, title: target, date: inferIsoDateFromTarget(target) };
}

function addCalendarEntry(monthMap, months, isoDate, entry) {
  if (!isoDate) {
    return;
  }

  const monthName = isoDate.slice(0, 7);
  let month = monthMap.get(monthName);
  if (!month) {
    month = { name: monthName, days: [] };
    monthMap.set(monthName, month);
    months.push(month);
  }

  let day = month.days.find((candidate) => candidate.date === isoDate);
  if (!day) {
    day = { date: isoDate, entries: [] };
    month.days.push(day);
  }

  day.entries.push(entry);
}

function extractCalendarDateFromPage(page) {
  if (!page) {
    return "";
  }

  const frontmatterDate = String(page.frontmatter?.date || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(frontmatterDate)) {
    return frontmatterDate;
  }

  return inferIsoDateFromTarget(page.id || "");
}

function inferIsoDateFromTarget(target) {
  const match = String(target || "").match(/(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : "";
}

function monthNameToNumber(name) {
  const months = {
    january: 1,
    february: 2,
    march: 3,
    april: 4,
    may: 5,
    june: 6,
    july: 7,
    august: 8,
    september: 9,
    october: 10,
    november: 11,
    december: 12,
  };
  return months[String(name || "").trim().toLowerCase()] || 0;
}

function nextOccurrenceIso(monthName, dayNumber) {
  const monthNumber = monthNameToNumber(monthName);
  if (!monthNumber || !dayNumber) {
    return "";
  }

  const now = new Date();
  let year = now.getFullYear();
  const candidate = new Date(year, monthNumber - 1, dayNumber);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (candidate < today) {
    year += 1;
  }
  return `${year}-${String(monthNumber).padStart(2, "0")}-${String(dayNumber).padStart(2, "0")}`;
}

function extractNarrativeParagraph(body) {
  return body
    .split(/\n##\s+/)[0]
    .replace(/^#.*$/m, "")
    .trim();
}

function parseQuotesFile(filePath, projectName) {
  const content = fs.readFileSync(filePath, "utf8");
  const blocks = content.split(/\n---+\n/g);
  const results = [];

  for (const block of blocks) {
    const quoteMatch = block.match(/>\s*"([^"]+)"/);
    if (!quoteMatch) {
      continue;
    }

    const metaLine = block.split("\n").find((line) => line.includes("**")) || "";
    const speakerMatch = metaLine.match(/\*\*(.+?)\*\*/);
    const tags = Array.from(block.matchAll(/`([^`]+)`/g), (match) => match[1]);
    const wikilink = block.match(/\[\[([^[\]]+)\]\]/);

    results.push({
      text: quoteMatch[1],
      speaker: speakerMatch ? speakerMatch[1] : "",
      meta: metaLine.replace(/\*\*/g, "").trim(),
      tags,
      project: projectName,
      pageId: wikilink ? wikilink[1] : "quotes",
      sourcePath: slashify(path.relative(VAULT_ROOT, filePath)),
    });
  }

  return results;
}

function dedupeQuotes(quotes) {
  const seen = new Set();
  return quotes.filter((quote) => {
    const key = [
      quote.project,
      quote.pageId,
      quote.speaker.toLowerCase(),
      quote.text.toLowerCase(),
    ].join("::");
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function collectProjectLocations(chapters, entryPages, index, project) {
  const locationMap = new Map();
  const apartmentPages = index.pages.filter((page) => page.category === "apartments");

  for (const chapter of chapters) {
    for (const location of chapter.locations || []) {
      addLocationMention(locationMap, location, {
        chapterSlug: chapter.slug,
        chapterTitle: chapter.title,
        pageId: chapter.pageId,
      });
    }
  }

  for (const entry of entryPages) {
    const raw = String(entry.frontmatter.location || "").trim();
    if (!raw) {
      continue;
    }

    for (const location of splitLocationField(raw)) {
      addLocationMention(locationMap, location, {
        entryId: entry.id,
        entryTitle: entry.title,
        chapterSlug: String(entry.frontmatter.chapter || ""),
      });
    }
  }

  for (const apartment of apartmentPages) {
    const raw = String(apartment.frontmatter.location || "").trim();
    if (!raw) {
      continue;
    }

    for (const location of splitLocationField(raw)) {
      addLocationMention(locationMap, location, {
        apartmentId: apartment.id,
        apartmentTitle: apartment.title,
      });
    }
  }

  return Array.from(locationMap.values())
    .map((location) => enrichLocation(location, index, project))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function splitLocationField(raw) {
  return raw
    .split(/\s*\/\s*|\s*→\s*|\s*;\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function addLocationMention(locationMap, name, context) {
  const key = name.toLowerCase();
  const current = locationMap.get(key) || {
    name,
    mentions: [],
  };

  current.mentions.push(context);
  locationMap.set(key, current);
}

function enrichLocation(location, index, project) {
  const placePage = findPlacePageForLocation(index, location.name);
  const apartmentPage = findApartmentPageForLocation(index, location.name, placePage);
  const countryPlaces = !placePage ? findPlacePagesByCountry(index, location.name) : [];
  const apartmentImage = apartmentPage ? resolvePageImage(project, apartmentPage, index) : null;
  const persistedGeocode = readPersistedPlaceGeocode(placePage);

  return {
    ...location,
    pageId: placePage?.id || apartmentPage?.id || "",
    placePageId: placePage?.id || "",
    fallbackCountry: !placePage && countryPlaces.length ? location.name : "",
    fallbackPlacesCount: countryPlaces.length,
    pageTitle: placePage?.title || apartmentPage?.title || location.name,
    apartmentPageId: apartmentPage?.id || "",
    apartmentTitle: apartmentPage?.title || "",
    visitDates: apartmentPage?.frontmatter?.dates ? String(apartmentPage.frontmatter.dates) : "",
    lat: persistedGeocode?.lat ?? null,
    lon: persistedGeocode?.lon ?? null,
    geocodeLabel: persistedGeocode?.label || "",
    fallbackPlaces: !placePage && countryPlaces.length
      ? countryPlaces.map((page) => buildFallbackPlaceLocation(page, index, project, location))
      : [],
    image: apartmentImage
      ? {
          url: apartmentImage.url,
          label: `Photo from ${apartmentPage.title}`,
        }
      : null,
  };
}

function findPlacePageForLocation(index, name) {
  const normalized = normalizeLocationName(name);
  const placePages = index.pages.filter((page) => page.category === "places");
  return placePages.find((page) => locationMatchesPageName(name, page.title)) ||
    placePages.find((page) => normalizeLocationName(page.title) === normalized) ||
    null;
}

function findPlacePagesByCountry(index, countryName) {
  const normalized = normalizeLocationName(countryName);
  return index.pages
    .filter((page) => page.category === "places")
    .filter((page) => {
      const country = String(page.frontmatter?.country || "");
      return normalizeLocationName(country) === normalized;
    })
    .sort((a, b) => a.title.localeCompare(b.title));
}

function buildFallbackPlaceLocation(placePage, index, project, sourceLocation) {
  const apartmentPage = findApartmentPageForLocation(index, placePage.title, placePage);
  const apartmentImage = apartmentPage ? resolvePageImage(project, apartmentPage, index) : null;
  const persistedGeocode = readPersistedPlaceGeocode(placePage);
  return {
    name: placePage.title,
    mentions: sourceLocation.mentions || [],
    sourceCountry: sourceLocation.name,
    pageId: placePage.id,
    placePageId: placePage.id,
    pageTitle: placePage.title,
    apartmentPageId: apartmentPage?.id || "",
    apartmentTitle: apartmentPage?.title || "",
    visitDates: apartmentPage?.frontmatter?.dates ? String(apartmentPage.frontmatter.dates) : "",
    geocodeQuery: [placePage.title, placePage.frontmatter?.country].filter(Boolean).join(", "),
    lat: persistedGeocode?.lat ?? null,
    lon: persistedGeocode?.lon ?? null,
    geocodeLabel: persistedGeocode?.label || "",
    image: apartmentImage
      ? {
          url: apartmentImage.url,
          label: `Photo from ${apartmentPage.title}`,
        }
      : null,
    fallbackCountry: "",
    fallbackPlacesCount: 0,
    fallbackPlaces: [],
  };
}

function findApartmentPageForLocation(index, name, placePage) {
  if (placePage) {
    const linkedApartment = placePage.links
      .map((targetId) => index.byId.get(targetId))
      .find((page) => page?.category === "apartments");
    if (linkedApartment) {
      return linkedApartment;
    }
  }

  const normalized = normalizeLocationName(name);
  return index.pages.find((page) => {
    if (page.category !== "apartments") {
      return false;
    }
    return locationMatchesPageName(name, String(page.frontmatter.location || ""));
  }) || null;
}

function readPersistedPlaceGeocode(page) {
  if (!page || page.category !== "places") {
    return null;
  }

  const lat = Number(page.frontmatter?.lat);
  const lon = Number(page.frontmatter?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return null;
  }

  return {
    lat,
    lon,
    label: String(page.frontmatter?.geocode_label || "").trim(),
  };
}

function buildPlaceGeocodeQuery(page) {
  if (!page || page.category !== "places") {
    return "";
  }
  return [page.title, page.frontmatter?.country].filter(Boolean).join(", ");
}

async function scheduleProjectPlaceGeocodeBackfill(project) {
  const cacheKey = String(project?.name || "").trim();
  if (!cacheKey) {
    return null;
  }

  const inflight = placeGeocodeBackfillInflight.get(cacheKey);
  if (inflight) {
    return inflight;
  }

  const task = (async () => {
    try {
      await backfillProjectPlaceGeocodes(project);
    } finally {
      placeGeocodeBackfillInflight.delete(cacheKey);
    }
  })();
  placeGeocodeBackfillInflight.set(cacheKey, task);
  return task;
}

async function backfillProjectPlaceGeocodes(project) {
  const index = buildProjectIndex(project);
  const placePages = index.pages.filter((page) => page.category === "places");
  let processed = 0;

  for (const page of placePages) {
    if (readPersistedPlaceGeocode(page)) {
      continue;
    }
    if (processed >= PLACE_GEOCODE_BACKFILL_BATCH_SIZE) {
      break;
    }

    const query = buildPlaceGeocodeQuery(page);
    if (!query) {
      continue;
    }

    let result = null;
    try {
      result = await geocodePlace(query, project.name);
    } catch (error) {
      console.warn(`[place-geocode] ${project.name}:${page.id} skipped: ${error.message}`);
      continue;
    }
    if (!result) {
      continue;
    }

    try {
      await persistPlaceGeocode(project, page, result);
      processed += 1;
    } catch (error) {
      console.warn(`[place-geocode] ${project.name}:${page.id} write skipped: ${error.message}`);
    }
  }
}

async function persistPlaceGeocode(project, page, geocode) {
  const raw = fs.readFileSync(page.filePath, "utf8").replace(/\r\n/g, "\n");
  const parsed = matter(raw);
  const currentLat = Number(parsed.data?.lat);
  const currentLon = Number(parsed.data?.lon);
  const nextLat = Number(geocode.lat);
  const nextLon = Number(geocode.lon);
  const nextLabel = String(geocode.label || page.title || "").trim();

  if (
    Number.isFinite(currentLat)
    && Number.isFinite(currentLon)
    && Math.abs(currentLat - nextLat) < 1e-9
    && Math.abs(currentLon - nextLon) < 1e-9
    && String(parsed.data?.geocode_label || "").trim() === nextLabel
  ) {
    return;
  }

  const nextData = {
    ...parsed.data,
    lat: nextLat,
    lon: nextLon,
    geocode_label: nextLabel,
  };
  const nextRaw = matter.stringify(parsed.content.trimEnd() ? `${parsed.content.trimEnd()}\n` : "", nextData).replace(/\r\n/g, "\n");
  const result = await writeCoordinator.submit({
    project: project.name,
    source: "reconcile-maintenance",
    priority: "reconcile-maintenance",
    targetPaths: [page.filePath],
    expectedMtimes: buildExpectedMtimes([[page.filePath, page.mtimeMs]]),
    execute: async () => {
      fs.writeFileSync(page.filePath, nextRaw, "utf8");
      return { pageId: page.id, path: page.filePath };
    },
  });
  if (result?.outcome === "rejected-stale") {
    return;
  }
  assertWriteApplied(result);
}

function locationMatchesPageName(locationName, pageName) {
  const locationVariants = buildLocationVariants(locationName);
  const pageVariants = buildLocationVariants(pageName);
  return locationVariants.some((locationVariant) => pageVariants.includes(locationVariant));
}

function buildLocationVariants(value) {
  const raw = String(value || "").trim();
  const parts = raw
    .split(/,|\/|→/)
    .map((part) => normalizeLocationName(part))
    .filter(Boolean);
  const normalizedFull = normalizeLocationName(raw);
  return Array.from(new Set([normalizedFull, ...parts]));
}

function buildExcerpt(content) {
  return content
    .replace(/^#.*$/gm, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`>#-]+/g, " ")
    .replace(/\[\[([^[\]]+)\]\]/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
}

function buildPageExcerpt(page) {
  const special = buildSpecialPageExcerpt(page);
  if (special) {
    return special;
  }
  if (page.category === "people") {
    return buildPersonExcerpt(page);
  }
  return buildExcerpt(page.body);
}

function buildPersonExcerpt(page) {
  const whoTheyAre = extractMarkdownSection(page.body, "Who They Are");
  const lead = buildExcerpt(whoTheyAre || page.body);
  const relationship = String(page.frontmatter?.relationship || "").trim();
  const status = String(page.frontmatter?.status || "").trim();
  const nationality = String(page.frontmatter?.nationality || "").trim();
  const contextBits = [relationship, status, nationality].filter(Boolean);

  if (!lead) {
    return contextBits.join(" · ");
  }

  if (!contextBits.length) {
    return lead;
  }

  const context = contextBits.join(" · ");
  return `${lead}${lead.endsWith(".") ? "" : "."} ${context}`.slice(0, 220);
}

function extractMarkdownSection(content, heading) {
  const escapedHeading = escapeRegExp(String(heading || "").trim());
  if (!escapedHeading) {
    return "";
  }
  const pattern = new RegExp(`^##\\s+${escapedHeading}\\s*$([\\s\\S]*?)(?=^##\\s+|\\Z)`, "im");
  const match = String(content || "").match(pattern);
  return match ? String(match[1] || "").trim() : "";
}

function buildSpecialPageExcerpt(page) {
  if (page.id === "index") {
    return "See a full breakdown of all resources in the wiki, including people, places, chapters, topics, and source notes.";
  }
  if (page.id === "overview") {
    return "Running synthesis across the vault, highlighting what matters most and how the pieces connect.";
  }
  if (page.id === "quotes") {
    return "Collected quotes and memorable lines from across the project.";
  }
  if (page.id === "log") {
    return "Append-only project log of ingests, edits, and maintenance updates.";
  }
  return "";
}

function normalizeFrontmatter(data) {
  return Object.fromEntries(
    Object.entries(data).map(([key, value]) => [key, normalizeValue(key, value)])
  );
}

function normalizeValue(key, value) {
  if (String(key || "").toLowerCase() === "aliases") {
    return normalizeAliasesValue(value);
  }

  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }

  if (
    typeof value === "number" &&
    key.toLowerCase() === "time" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value < 24 * 60
  ) {
    const hours = String(Math.floor(value / 60)).padStart(2, "0");
    const minutes = String(value % 60).padStart(2, "0");
    return `${hours}:${minutes}`;
  }

  if (Array.isArray(value)) {
    return value.map((item) => normalizeValue(key, item));
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, childValue]) => [childKey, normalizeValue(childKey, childValue)])
    );
  }

  return value;
}

function runAiEdit(project, payload) {
  const instructions = String(payload.instructions || "").trim();
  if (!instructions) {
    throw httpError(400, "Instructions are required");
  }

  const target = resolveAiEditTarget(project, payload);
  const expectedMtimeMs = Number(payload.expectedMtimeMs);

  const prompt = [
    `You are preparing a coordinated edit for ${target.targetDescription} in the Obsidian vault at ${project.path}.`,
    `Do not modify any files in the project directly.`,
    `You may read project files for context, but your only final output should be the complete revised contents for the target file.`,
    `Preserve existing structure, keep edits minimal and correct, and do not touch unrelated sections.`,
    `Return the final file contents between these exact markers:`,
    `<<<WIKI_EDIT_START`,
    `[full updated file contents here]`,
    `<<<WIKI_EDIT_END`,
    `Do not wrap the result in code fences.`,
    `Target file: ${target.targetPath}`,
    ``,
    `User request:`,
    instructions,
  ].join("\n");

  const jobId = `ai-edit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const job = {
    id: jobId,
    status: "running",
    output: [
      `Starting AI Edit job ${jobId}`,
      `Project: ${project.name}`,
      `Target: ${target.targetPath}`,
      `Command: ${describeCodexRuntime(CODEX_RUNTIME)} exec --skip-git-repo-check --full-auto -C ${project.path}`,
      ``,
      `User request:`,
      instructions,
      ``,
    ].join("\n"),
    error: "",
    targetType: target.targetType,
    pageId: target.pageId,
  };
  aiEditJobs.set(jobId, job);
  let childOutput = "";

  const child = spawn(
    CODEX_RUNTIME.command,
    [
      ...CODEX_RUNTIME.argsPrefix,
      "exec",
      "--skip-git-repo-check",
      "--full-auto",
      "-C",
      project.path,
      "--",
      prompt,
    ],
    {
      cwd: project.path,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  job.output += `[spawned pid ${child.pid || "unknown"}]\n\n`;

  child.stdout.on("data", (chunk) => {
    const text = chunk.toString();
    childOutput += text;
    job.output += text;
  });

  child.stderr.on("data", (chunk) => {
    const text = chunk.toString();
    childOutput += text;
    job.output += text;
  });

  child.on("error", (error) => {
    job.status = "failed";
    job.error = error.message;
    job.output += `\n[spawn error] ${error.message}\n`;
  });

  child.on("close", async (code) => {
    if (code === 0) {
      try {
        const proposedContent = normalizeAiEditContent(parseAiEditContentBlock(childOutput));
        job.output += "\n[apply] Routing final AI edit through WriteCoordinator...\n";
        const result = await writeCoordinator.submit({
          project: project.name,
          source: "browser-ai-edit",
          priority: "browser-ai-edit",
          targetPaths: [target.targetPath],
          expectedMtimes: buildExpectedMtimes([
            [target.targetPath, expectedMtimeMs || target.currentMtimeMs],
          ]),
          execute: async () => {
            if (proposedContent !== target.currentContent) {
              fs.writeFileSync(target.targetPath, proposedContent);
            }
            return {
              path: target.targetPath,
              pageId: target.pageId,
              changed: proposedContent !== target.currentContent,
            };
          },
        });
        assertWriteApplied(result);
        job.status = "completed";
        job.output += `[completed] Coordinated AI edit applied to ${target.targetPath}\n`;
        return;
      } catch (error) {
        job.status = "failed";
        job.error = error.message || "AI Edit apply failed";
        job.output += `\n[apply error] ${job.error}\n`;
        return;
      }
    }
    job.status = "failed";
    job.error = `Codex exited with status ${code}`;
    job.output += `\n[exit status ${code}]\n`;
  });

  return {
    ok: true,
    jobId,
    targetPath: target.targetPath,
  };
}

function resolveAiEditTarget(project, payload) {
  const targetType = String(payload.targetType || "").trim();
  if (targetType === "claude") {
    const targetPath = path.join(project.path, "CLAUDE.md");
    let currentContent = "";
    let currentMtimeMs = NaN;
    try {
      currentContent = fs.readFileSync(targetPath, "utf8");
      currentMtimeMs = fs.statSync(targetPath).mtimeMs;
    } catch (_error) {
      currentContent = "";
      currentMtimeMs = NaN;
    }
    return {
      targetType,
      targetPath,
      targetDescription: "the vault CLAUDE.md instructions file",
      currentContent: normalizeAiEditContent(currentContent),
      currentMtimeMs,
      pageId: "",
    };
  }

  if (targetType === "page") {
    const pageId = String(payload.pageId || "");
    const index = buildProjectIndex(project);
    const page = index.byId.get(pageId);
    if (!page) {
      throw httpError(404, "Page not found");
    }
    return {
      targetType,
      targetPath: page.filePath,
      targetDescription: `the wiki page ${page.wikiPath}`,
      currentContent: normalizeAiEditContent(fs.readFileSync(page.filePath, "utf8")),
      currentMtimeMs: page.mtimeMs,
      pageId,
    };
  }

  throw httpError(400, "Unsupported AI edit target");
}

function normalizeAiEditContent(content) {
  return String(content || "").replace(/\r\n/g, "\n");
}

async function buildAiCreateSecondaryQuestionWrites({ project, primaryPageId, primaryTitle, content }) {
  const intents = extractAiCreateSecondaryPageIntents(content);
  if (!intents.length) {
    return [];
  }

  const index = buildProjectIndex(project);
  const sourceParsed = matter(content);
  const sourcePage = {
    id: primaryPageId,
    title: primaryTitle,
    body: sourceParsed.content.trim(),
    links: Array.from(new Set(extractWikiTargets(sourceParsed.content))),
  };

  return buildQuestionMaterializationWrites({
    project,
    index,
    intents,
    sourcePage,
    existingPageResolver: (pageId) => index.byId.get(pageId) || null,
  });
}

function buildAiCreateFollowupWriteRequest({
  project,
  pageId,
  title,
  filePath,
  finalContent,
  assetWrites = [],
  secondaryCreates,
  logPath = "",
  logMtimeMs = NaN,
  questionPageLogEntry = "",
}) {
  const plannedAssetWrites = Array.isArray(assetWrites) ? assetWrites.filter(Boolean) : [];
  const secondaryWrites = Array.isArray(secondaryCreates) ? secondaryCreates : [];
  const existingSecondaryWrites = secondaryWrites.filter((item) => Number.isFinite(Number(item?.existingMtimeMs)));
  const targetPaths = [filePath, ...plannedAssetWrites.map((item) => item.absolutePath), ...secondaryWrites.map((item) => item.filePath)];
  if (logPath) {
    targetPaths.push(logPath);
  }

  return {
    project: project.name,
    source: "browser-ai-create-followup",
    priority: "browser-ai-create-followup",
    targetPaths,
    expectedMtimes: buildExpectedMtimes([
      ...existingSecondaryWrites.map((item) => [item.filePath, item.existingMtimeMs]),
      ...(logPath ? [[logPath, logMtimeMs]] : []),
    ]),
    execute: async () => {
      const conflictingPath = [filePath, ...secondaryWrites.filter((item) => !item.existed).map((item) => item.filePath)].find((targetPath) => fs.existsSync(targetPath));
      if (conflictingPath) {
        throw httpError(409, `A page already exists at ${conflictingPath}`);
      }
      assertPersistedAssetTargetsAvailable(plannedAssetWrites);
      applyPersistedAssetWrites(plannedAssetWrites);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, finalContent, "utf8");
      for (const secondary of secondaryWrites) {
        fs.mkdirSync(path.dirname(secondary.filePath), { recursive: true });
        fs.writeFileSync(secondary.filePath, secondary.content, "utf8");
      }
      if (logPath && questionPageLogEntry) {
        let existingLogRaw = "";
        try {
          existingLogRaw = fs.readFileSync(logPath, "utf8");
        } catch (_error) {}
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        fs.writeFileSync(logPath, prependProjectLogEntry(existingLogRaw, questionPageLogEntry), "utf8");
      }
      return {
        pageId,
        title,
        path: filePath,
        secondaryPageIds: secondaryWrites.map((item) => item.pageId),
      };
    },
  };
}

function describeAiCreateFailure(error) {
  const rawMessage = String(error?.message || "AI draft create failed").trim();
  const normalized = rawMessage.toLowerCase();
  if (
    normalized.includes("marked payload")
    || normalized.includes("placeholder content")
    || normalized.includes("did not return a title")
    || normalized.includes("did not return a slug")
    || normalized.includes("did not return page content")
    || normalized.includes("empty slug")
  ) {
    return {
      message: "AI draft returned malformed page output. Retry the draft or switch to manual create if it repeats.",
      detail: rawMessage,
    };
  }
  return {
    message: rawMessage || "AI draft create failed",
    detail: "",
  };
}

function normalizeWatcherWriteContent(content) {
  return normalizeAiEditContent(content).trimEnd() + "\n";
}

function buildWatcherIngestWritePlan(project, rawOutput) {
  const writes = parseAiWriteBundle(rawOutput);
  const wikiRoot = path.resolve(project.path, "wiki");
  const seenPaths = new Set();

  const projectPrefix = `${project.name}/wiki/`;

  return writes.map((write) => {
    let relativePath = String(write.relativePath || "").replace(/\\/g, "/").trim().replace(/^\/+/, "");
    if (relativePath.startsWith(projectPrefix)) {
      relativePath = relativePath.slice(project.name.length + 1);
    }
    if (!relativePath.startsWith("wiki/")) {
      throw httpError(400, `Watcher ingest may only write under wiki/: ${relativePath || "(empty path)"}`);
    }
    if (!/\.(md|json)$/i.test(relativePath)) {
      throw httpError(400, `Watcher ingest may only write markdown or json files: ${relativePath}`);
    }

    const targetPath = path.resolve(project.path, relativePath);
    if (!targetPath.startsWith(`${wikiRoot}${path.sep}`) && targetPath !== wikiRoot) {
      throw httpError(400, `Watcher ingest attempted to escape the wiki root: ${relativePath}`);
    }
    if (seenPaths.has(targetPath)) {
      throw httpError(400, `Watcher ingest returned duplicate writes for ${relativePath}`);
    }
    seenPaths.add(targetPath);

    let currentMtimeMs = NaN;
    try {
      currentMtimeMs = fs.statSync(targetPath).mtimeMs;
    } catch (_error) {
      currentMtimeMs = NaN;
    }

    return {
      relativePath,
      targetPath,
      content: normalizeWatcherWriteContent(write.content),
      currentMtimeMs,
    };
  });
}

function normalizeWatcherReceiptRelativePath(project, targetPath) {
  return String(path.relative(project.path, targetPath) || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
}

function getProjectOpsRoot(project) {
  return path.join(project.path, ".ops");
}

function getProjectStateRoot(project) {
  return path.join(getProjectOpsRoot(project), "state");
}

function getProjectStateCurrentPath(project) {
  return path.join(getProjectStateRoot(project), "current.md");
}

function getProjectStateRunsRoot(project) {
  return path.join(getProjectStateRoot(project), "runs");
}

function getProjectStateCacheRoot(project) {
  return path.join(getProjectStateRoot(project), "cache");
}

function buildWatcherReceiptStem(transcriptPath) {
  const rawName = String(transcriptPath || "").trim().split(/[\\/]/).pop() || "";
  const withoutExtension = rawName.replace(/\.[^.]+$/, "").trim();
  const sanitized = withoutExtension
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return sanitized || "";
}

function normalizeWatcherRepoRelativePath(targetPath) {
  return String(path.relative(VAULT_ROOT, targetPath) || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
}

function buildWatcherIngestPathBulletList(relativePaths) {
  return relativePaths.length
    ? relativePaths.map((relativePath) => `- \`${relativePath}\``).join("\n")
    : "- None.";
}

const WATCHER_INGEST_RUNTIME_WRITE_PILOT_PROJECT = "conference-ai-miami";
const WATCHER_INGEST_RUNTIME_WRITE_MARKER = "runtime-managed-by: watcher-ingest-pilot";

function isWatcherIngestRuntimeWritePilotProject(project) {
  return String(project?.name || "").trim() === WATCHER_INGEST_RUNTIME_WRITE_PILOT_PROJECT;
}

function readWatcherIngestRuntimeManagedCurrentState(targetPath) {
  try {
    return String(fs.readFileSync(targetPath, "utf8") || "");
  } catch (_error) {
    return "";
  }
}

function hasWatcherIngestRuntimeWriteMarker(targetPath) {
  return readWatcherIngestRuntimeManagedCurrentState(targetPath).includes(WATCHER_INGEST_RUNTIME_WRITE_MARKER);
}

function buildWatcherIngestReceiptContent(project, payload, writePlan, receiptRelativePath, options = {}) {
  const timestamp = String(options.timestamp || new Date().toISOString());
  const transcriptPath = String(payload?.transcriptPath || "").trim();
  const additionalOutputRelativePaths = Array.isArray(options.additionalOutputRelativePaths)
    ? options.additionalOutputRelativePaths.filter(Boolean)
    : [];
  const updatedPaths = buildWatcherIngestPathBulletList(writePlan.map((entry) => entry.relativePath));
  const outputPaths = buildWatcherIngestPathBulletList([
    ...writePlan.map((entry) => entry.relativePath),
    ...additionalOutputRelativePaths,
    receiptRelativePath,
  ]);

  return [
    "# Watcher Ingest Receipt",
    "",
    `- Timestamp: \`${timestamp}\``,
    "- Scope: `project-local`",
    `- Project: \`${project.name}\``,
    "- Source: `watcher-ingest-claude`",
    "",
    "## Sources Touched",
    transcriptPath ? `- \`${transcriptPath}\`` : "- Transcript path was not provided for this run.",
    "",
    "## Pages Updated",
    updatedPaths || "- None.",
    "",
    "## Outputs Written",
    outputPaths,
    "",
    "## Next Follow-Up",
    "- Review the updated project pages and handoff state before the next ingest.",
    "",
  ].join("\n");
}

function buildWatcherIngestReceiptPlan(project, payload, writePlan, options = {}) {
  if (!isWatcherIngestRuntimeWritePilotProject(project)) {
    return null;
  }

  const scaffoldPath = getProjectStateCurrentPath(project);
  if (!hasWatcherIngestRuntimeWriteMarker(scaffoldPath)) {
    return null;
  }

  const transcriptPath = String(payload?.transcriptPath || "").trim();
  const receiptStem = buildWatcherReceiptStem(transcriptPath);
  if (!receiptStem) {
    return null;
  }

  const targetPath = path.join(getProjectStateRunsRoot(project), `${receiptStem}.md`);
  const relativePath = normalizeWatcherReceiptRelativePath(project, targetPath);

  let currentMtimeMs = NaN;
  try {
    currentMtimeMs = fs.statSync(targetPath).mtimeMs;
  } catch (_error) {
    currentMtimeMs = NaN;
  }

  return {
    relativePath,
    targetPath,
    content: buildWatcherIngestReceiptContent(project, payload, writePlan, relativePath, options),
    currentMtimeMs,
  };
}

function buildWatcherIngestProjectCurrentStateContent(project, payload, writePlan, receiptPlan, timestamp) {
  const transcriptPath = String(payload?.transcriptPath || "").trim();
  const updatedDate = String(timestamp).slice(0, 10);

  return [
    "---",
    "type: orchestration-current",
    "scope: project-local",
    `project: ${project.name}`,
    "status: active",
    `updated: ${updatedDate}`,
    "source: watcher-ingest-claude",
    WATCHER_INGEST_RUNTIME_WRITE_MARKER,
    "---",
    "",
    `# ${project.name} Orchestration State`,
    "",
    "Latest watcher ingest completed successfully for this project.",
    "",
    "## Current Focus",
    transcriptPath ? `- Source transcript: \`${transcriptPath}\`` : "- Source transcript was not provided for this run.",
    `- Receipt: \`${receiptPlan.relativePath}\``,
    "",
    "## Pages Updated",
    buildWatcherIngestPathBulletList(writePlan.map((entry) => entry.relativePath)),
    "",
    "## Next Step",
    "- Review the updated project pages and confirm any follow-up edits before the next ingest.",
    "",
  ].join("\n");
}

function buildWatcherIngestRepoCurrentStateContent(project, payload, writePlan, receiptPlan, timestamp) {
  const transcriptPath = String(payload?.transcriptPath || "").trim();
  const updatedDate = String(timestamp).slice(0, 10);
  const repoRelativeReceiptPath = normalizeWatcherRepoRelativePath(receiptPlan.targetPath);
  const repoRelativeUpdatedPaths = writePlan
    .map((entry) => normalizeWatcherRepoRelativePath(entry.targetPath))
    .filter(Boolean);

  return [
    "---",
    "type: orchestration-current",
    "scope: repo-wide",
    "status: active",
    `updated: ${updatedDate}`,
    "source: watcher-ingest-claude",
    WATCHER_INGEST_RUNTIME_WRITE_MARKER,
    "---",
    "",
    "# Repo Orchestration State",
    "",
    `Latest watcher ingest completed for \`${project.name}\`.`,
    "",
    "## Current Focus",
    `- Project: \`${project.name}\``,
    transcriptPath ? `- Source transcript: \`${transcriptPath}\`` : "- Source transcript was not provided for this run.",
    `- Project receipt: \`${repoRelativeReceiptPath}\``,
    "",
    "## Project Pages Updated",
    buildWatcherIngestPathBulletList(repoRelativeUpdatedPaths),
    "",
    "## Next Step",
    `- Review \`${normalizeWatcherRepoRelativePath(getProjectStateCurrentPath(project))}\` before scheduling the next watcher ingest.`,
    "",
  ].join("\n");
}

function buildWatcherIngestCurrentStatePlans(project, payload, writePlan, receiptPlan, timestamp) {
  if (!receiptPlan) {
    return [];
  }

  if (!isWatcherIngestRuntimeWritePilotProject(project)) {
    return [];
  }

  const plans = [];
  const projectCurrentPath = getProjectStateCurrentPath(project);
  const projectCurrentRelativePath = normalizeWatcherReceiptRelativePath(project, projectCurrentPath);

  let projectCurrentMtimeMs = NaN;
  try {
    projectCurrentMtimeMs = fs.statSync(projectCurrentPath).mtimeMs;
  } catch (_error) {
    projectCurrentMtimeMs = NaN;
  }

  plans.push({
    relativePath: projectCurrentRelativePath,
    targetPath: projectCurrentPath,
    content: buildWatcherIngestProjectCurrentStateContent(project, payload, writePlan, receiptPlan, timestamp),
    currentMtimeMs: projectCurrentMtimeMs,
  });

  const repoCurrentPath = path.join(VAULT_ROOT, "state", "current.md");
  if (hasWatcherIngestRuntimeWriteMarker(repoCurrentPath)) {
    let repoCurrentMtimeMs = NaN;
    try {
      repoCurrentMtimeMs = fs.statSync(repoCurrentPath).mtimeMs;
    } catch (_error) {
      repoCurrentMtimeMs = NaN;
    }

    plans.push({
      relativePath: normalizeWatcherRepoRelativePath(repoCurrentPath),
      targetPath: repoCurrentPath,
      content: buildWatcherIngestRepoCurrentStateContent(project, payload, writePlan, receiptPlan, timestamp),
      currentMtimeMs: repoCurrentMtimeMs,
    });
  }

  return plans;
}

async function applyWatcherIngestWriteBundle(project, payload) {
  const rawOutput = String(payload.output || "");
  if (!rawOutput.trim()) {
    throw httpError(400, "Watcher ingest output is required");
  }

  const writePlan = buildWatcherIngestWritePlan(project, rawOutput);
  const timestamp = new Date().toISOString();
  const preliminaryReceiptPlan = buildWatcherIngestReceiptPlan(project, payload, writePlan, { timestamp });
  const currentStatePlans = buildWatcherIngestCurrentStatePlans(
    project,
    payload,
    writePlan,
    preliminaryReceiptPlan,
    timestamp
  );
  const receiptPlan = preliminaryReceiptPlan
    ? buildWatcherIngestReceiptPlan(project, payload, writePlan, {
      timestamp,
      additionalOutputRelativePaths: currentStatePlans.map((entry) => entry.relativePath),
    })
    : null;
  const coordinatedPlan = receiptPlan ? [...writePlan, ...currentStatePlans, receiptPlan] : writePlan;
  const expectedMtimes = buildExpectedMtimes(
    coordinatedPlan.map((entry) => [entry.targetPath, entry.currentMtimeMs]).filter(([, value]) => Number.isFinite(value))
  );
  const result = await writeCoordinator.submit({
    project: project.name,
    source: "watcher-ingest-claude",
    priority: "watcher-ingest-claude",
    targetPaths: coordinatedPlan.map((entry) => entry.targetPath),
    expectedMtimes,
    execute: async () => {
      for (const entry of coordinatedPlan) {
        fs.mkdirSync(path.dirname(entry.targetPath), { recursive: true });
        fs.writeFileSync(entry.targetPath, entry.content, "utf8");
      }
      return {
        appliedFiles: writePlan.map((entry) => ({
          relativePath: entry.relativePath,
          path: entry.targetPath,
        })),
      };
    },
  });
  assertWriteApplied(result);

  return {
    ok: true,
    outcome: result.outcome,
    appliedFiles: result.appliedFiles || [],
    ...(receiptPlan ? {
      receipt: {
        relativePath: receiptPlan.relativePath,
        path: receiptPlan.targetPath,
      },
    } : {}),
  };
}

// --- Auto-summarize project-local run receipts ---
//
// Integration with orchestration state (see PLAN_AGENT_ORCHESTRATION.md and
// WORKFLOW_STRATEGIES/README.md §2). After each per-project auto-summarize pass that
// actually updated pages, emit a project-local receipt to <project>/.ops/state/runs/.
// Silently skips when the project has no .ops/state scaffold. Not marker-gated — the
// scaffold's presence is the opt-in.

function projectHasStateScaffold(project) {
  if (!project || !project.path) return false;
  const currentPath = getProjectStateCurrentPath(project);
  try {
    return fs.statSync(currentPath).isFile();
  } catch (_error) {
    return false;
  }
}

function buildAutoSummarizeReceiptStem(timestamp) {
  const iso = String(timestamp || new Date().toISOString());
  const stem = iso
    .replace(/\.\d+Z?$/, "")
    .replace(/[:T]/g, "-")
    .replace(/[^0-9-]/g, "");
  return `auto-summarize-${stem || Date.now()}`;
}

function buildAutoSummarizeReceiptContent(project, summary, timestamp) {
  const iso = String(timestamp || new Date().toISOString());
  const applied = Array.isArray(summary?.applied) ? summary.applied : [];
  const failed = Array.isArray(summary?.failed) ? summary.failed : [];
  const appliedList = applied.length
    ? applied.map((entry) => `- \`${entry.pageId}\` — \`${entry.relativePath || entry.filePath || ""}\``).join("\n")
    : "- None.";
  const failedList = failed.length
    ? failed.map((entry) => `- \`${entry.pageId}\` — ${entry.reason || "unknown error"}`).join("\n")
    : "- None.";

  return [
    "# Auto-Summarize Receipt",
    "",
    `- Timestamp: \`${iso}\``,
    "- Scope: `project-local`",
    `- Project: \`${project.name}\``,
    "- Source: `background-auto-summarize`",
    "",
    "## Pages Refreshed",
    appliedList,
    "",
    "## Pages That Failed",
    failedList,
    "",
    "## Next Follow-Up",
    "- No action needed unless failed entries persist across future passes.",
    "",
  ].join("\n");
}

function buildAutoSummarizeReceiptPlan(project, summary, timestamp) {
  if (!projectHasStateScaffold(project)) return null;
  const applied = Array.isArray(summary?.applied) ? summary.applied : [];
  if (applied.length === 0) return null;

  const stem = buildAutoSummarizeReceiptStem(timestamp);
  const targetPath = path.join(getProjectStateRunsRoot(project), `${stem}.md`);
  const relativePath = normalizeWatcherReceiptRelativePath(project, targetPath);

  let currentMtimeMs = NaN;
  try {
    currentMtimeMs = fs.statSync(targetPath).mtimeMs;
  } catch (_error) {
    currentMtimeMs = NaN;
  }

  return {
    relativePath,
    targetPath,
    content: buildAutoSummarizeReceiptContent(project, summary, timestamp),
    currentMtimeMs,
  };
}

async function writeAutoSummarizeReceipt(project, summary) {
  const plan = buildAutoSummarizeReceiptPlan(project, summary, new Date().toISOString());
  if (!plan) return null;

  const expectedMtimes = Number.isFinite(plan.currentMtimeMs)
    ? buildExpectedMtimes([[plan.targetPath, plan.currentMtimeMs]])
    : buildExpectedMtimes([]);

  try {
    const result = await writeCoordinator.submit({
      project: project.name,
      source: "background-auto-summarize",
      priority: "background-auto-summarize",
      targetPaths: [plan.targetPath],
      expectedMtimes,
      execute: async () => {
        fs.mkdirSync(path.dirname(plan.targetPath), { recursive: true });
        fs.writeFileSync(plan.targetPath, plan.content, "utf8");
        return { receiptPath: plan.targetPath };
      },
    });
    assertWriteApplied(result);
    console.log(`[auto-summarize] receipt ${project.name}/${plan.relativePath}`);
    return plan;
  } catch (err) {
    // Receipts are best-effort: page writes are the main deliverable, so do not fail
    // the pass just because the receipt could not be written.
    console.error(`[auto-summarize] receipt failed for ${project.name}: ${err.message}`);
    return null;
  }
}

function getDefaultWatcherQueueContent() {
  return (
    "# Recording Queue\n\n"
    + "Recordings the librarian couldn't route with ≥80% confidence. "
    + "Work through these at the start of a Claude session.\n\n---\n\n"
  );
}

const TODO_COMPLETION_CONFIDENCE_THRESHOLD = 0.82;
const TODO_TASK_MATCH_STOPWORDS = new Set([
  "a", "an", "and", "as", "at", "check", "checked", "completed", "complete", "cross",
  "done", "finish", "finished", "for", "from", "in", "into", "is", "it", "list", "mark",
  "me", "my", "of", "off", "on", "out", "please", "project", "set", "task", "tasks",
  "that", "the", "this", "to", "todo", "todolist", "todolist", "with",
]);

function normalizeTodoTaskMatchText(value) {
  return String(value || "")
    .replace(/\[\[|\]\]/g, " ")
    .replace(/[`*_~]/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .toLowerCase()
    .replace(/[^a-z0-9\u00c0-\u024f\s-]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeTodoTaskMatchText(value) {
  return normalizeTodoTaskMatchText(value)
    .split(" ")
    .map((token) => token.trim())
    .filter((token) => token && !TODO_TASK_MATCH_STOPWORDS.has(token));
}

function stripTodoTaskCompletionNoise(value) {
  return String(value || "")
    .replace(/\b(?:on|in)\s+(?:the\s+)?(?:to do list|todo list|to-do list|things to do)\b/gi, " ")
    .replace(/\b(?:please|task|todo|to do|to-do|list|project)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractTodoTaskCompletionIntent(transcriptBody) {
  const condensed = String(transcriptBody || "").replace(/\s+/g, " ").trim();
  if (!condensed) {
    return "";
  }

  const patterns = [
    /\b(?:please\s+)?(?:mark|set|check|cross)(?:\s+off)?\s+(?:the\s+)?(.{1,160}?)(?:\s+task)?\s+(?:as\s+)?(?:done|complete|completed|finished)\b/i,
    /\b(?:please\s+)?(?:i\s+)?(?:finished|completed)\s+(?:the\s+)?(.{1,160}?)(?:\s+task)?\b/i,
    /\b(?:please\s+)?(.{1,160}?)(?:\s+task)?\s+(?:is\s+)?(?:done|complete|completed|finished)\b/i,
  ];

  for (const pattern of patterns) {
    const match = condensed.match(pattern);
    if (!match) {
      continue;
    }
    const phrase = stripTodoTaskCompletionNoise(match[1] || "");
    if (tokenizeTodoTaskMatchText(phrase).length) {
      return phrase;
    }
  }

  return "";
}

function collectOpenTodoTaskCandidates(project) {
  const index = buildProjectIndex(project);
  const candidates = [];

  for (const page of index.pages) {
    const raw = fs.readFileSync(page.filePath, "utf8").replace(/\r\n/g, "\n");
    const lines = raw.split("\n");
    lines.forEach((line, lineIndex) => {
      const match = line.match(/^\s*-\s+\[\s\]\s+(.+)$/);
      if (!match) {
        return;
      }
      const taskText = String(match[1] || "").trim();
      const normalizedTaskText = normalizeTodoTaskMatchText(taskText);
      if (!normalizedTaskText) {
        return;
      }
      candidates.push({
        pageId: page.id,
        pageTitle: page.title,
        filePath: page.filePath,
        pageMtimeMs: page.mtimeMs,
        lineIndex,
        taskText,
        normalizedTaskText,
      });
    });
  }

  return candidates;
}

function scoreTodoTaskCompletionCandidate(intentPhrase, candidate) {
  const targetTokens = tokenizeTodoTaskMatchText(intentPhrase);
  if (!targetTokens.length) {
    return 0;
  }

  const taskNorm = normalizeTodoTaskMatchText(candidate.taskText);
  const pageNorm = normalizeTodoTaskMatchText(candidate.pageTitle);
  const combinedNorm = normalizeTodoTaskMatchText(`${candidate.taskText} ${candidate.pageTitle} ${candidate.pageId}`);
  const combinedTokens = new Set(tokenizeTodoTaskMatchText(combinedNorm));
  const overlap = targetTokens.filter((token) => combinedTokens.has(token)).length;
  if (!overlap) {
    return 0;
  }

  let score = overlap / targetTokens.length;
  const normalizedIntent = normalizeTodoTaskMatchText(intentPhrase);
  if (taskNorm === normalizedIntent) {
    score += 0.7;
  } else if (taskNorm.includes(normalizedIntent)) {
    score += 0.55;
  } else if (combinedNorm.includes(normalizedIntent)) {
    score += 0.35;
  }
  if (pageNorm.includes(normalizedIntent)) {
    score += 0.25;
  }
  if (targetTokens.length === 1 && combinedNorm.includes(targetTokens[0])) {
    score += 0.15;
  }

  return score;
}

function findBestTodoTaskCompletionMatch(intentPhrase, candidates) {
  const ranked = (Array.isArray(candidates) ? candidates : [])
    .map((candidate) => ({
      ...candidate,
      score: scoreTodoTaskCompletionCandidate(intentPhrase, candidate),
    }))
    .filter((candidate) => candidate.score > 0)
    .sort((left, right) => right.score - left.score);

  const best = ranked[0] || null;
  const second = ranked[1] || null;
  if (!best) {
    return {
      best: null,
      second: null,
      confidence: 0,
      ranked,
    };
  }

  const baseConfidence = Math.max(0, Math.min(0.99, best.score / 1.6));
  const marginFactor = second
    ? Math.max(0, Math.min(1, (best.score - second.score) / 0.8))
    : 1;
  const confidence = Math.max(0, Math.min(0.99, baseConfidence * (0.5 + (0.5 * marginFactor))));

  return {
    best,
    second,
    confidence,
    ranked,
  };
}

function markTodoTaskLineDone(raw, candidate) {
  const normalizedRaw = String(raw || "").replace(/\r\n/g, "\n");
  const lines = normalizedRaw.split("\n");
  const checkboxPattern = /^(\s*-\s+\[)\s(\]\s+)(.*)$/;

  const replaceAt = (lineIndex) => {
    if (lineIndex < 0 || lineIndex >= lines.length) {
      return false;
    }
    const match = lines[lineIndex].match(checkboxPattern);
    if (!match) {
      return false;
    }
    const currentTaskText = String(match[3] || "").trim();
    if (normalizeTodoTaskMatchText(currentTaskText) !== candidate.normalizedTaskText) {
      return false;
    }
    lines[lineIndex] = `${match[1]}x${match[2]}${match[3]}`;
    return true;
  };

  let changed = replaceAt(candidate.lineIndex);
  if (!changed) {
    for (let index = 0; index < lines.length; index += 1) {
      if (replaceAt(index)) {
        changed = true;
        break;
      }
    }
  }

  return {
    changed,
    content: changed ? `${lines.join("\n").replace(/\s+$/u, "")}\n` : normalizedRaw,
  };
}

async function applyTodoTaskCompletionFromTranscript(project, payload) {
  const transcriptPath = resolveWatcherTranscriptPath(payload.transcriptPath);
  const transcriptRaw = fs.readFileSync(transcriptPath, "utf8");
  const transcript = parseMatterWithNormalizedInput(transcriptRaw);
  const intentPhrase = extractTodoTaskCompletionIntent(transcript.content || "");
  if (!intentPhrase) {
    return {
      ok: true,
      handled: false,
      reason: "no-completion-intent-detected",
    };
  }

  const candidates = collectOpenTodoTaskCandidates(project);
  if (!candidates.length) {
    return {
      ok: true,
      handled: false,
      reason: "no-open-tasks-found",
      intentPhrase,
    };
  }

  const match = findBestTodoTaskCompletionMatch(intentPhrase, candidates);
  if (!match.best || match.confidence < TODO_COMPLETION_CONFIDENCE_THRESHOLD) {
    return {
      ok: true,
      handled: false,
      reason: "low-confidence-task-match",
      intentPhrase,
      confidence: match.confidence,
      candidateCount: candidates.length,
      matchedTask: match.best
        ? {
          pageId: match.best.pageId,
          pageTitle: match.best.pageTitle,
          taskText: match.best.taskText,
        }
        : null,
    };
  }

  const result = await writeCoordinator.submit({
    project: project.name,
    source: "watcher-todo-task-completion",
    priority: "watcher-ingest-claude",
    targetPaths: [match.best.filePath],
    expectedMtimes: buildExpectedMtimes([[match.best.filePath, match.best.pageMtimeMs]]),
    execute: async () => {
      const latestRaw = fs.readFileSync(match.best.filePath, "utf8");
      const updated = markTodoTaskLineDone(latestRaw, match.best);
      if (!updated.changed) {
        return {
          ok: true,
          changed: false,
          skipped: true,
        };
      }
      fs.writeFileSync(match.best.filePath, updated.content, "utf8");
      return {
        ok: true,
        changed: true,
        pageId: match.best.pageId,
        path: match.best.filePath,
      };
    },
  });

  if (result?.outcome === "rejected-stale") {
    return {
      ok: true,
      handled: false,
      reason: "stale-task-file",
      intentPhrase,
      stalePaths: result.stalePaths || [],
    };
  }

  return {
    ok: true,
    handled: Boolean(result?.changed),
    skipped: Boolean(result?.skipped),
    intentPhrase,
    confidence: match.confidence,
    matchedTask: {
      pageId: match.best.pageId,
      pageTitle: match.best.pageTitle,
      taskText: match.best.taskText,
      path: match.best.filePath,
    },
  };
}

function buildWatcherQueueAppendEntry(payload) {
  const transcriptPath = String(payload.transcriptPath || "").trim();
  if (!transcriptPath) {
    throw httpError(400, "transcriptPath is required");
  }

  const project = String(payload.project || "").trim();
  if (!project) {
    throw httpError(400, "project is required");
  }

  const reason = String(payload.reason || "").trim();
  const confidence = Number(payload.confidence);
  const pct = Number.isFinite(confidence) ? Math.max(0, Math.floor(confidence * 100)) : 0;
  const extra = payload && typeof payload.extra === "object" && !Array.isArray(payload.extra)
    ? payload.extra
    : {};

  if (project === "new") {
    const suggestedName = String(extra.suggested_name || "unknown").trim() || "unknown";
    const suggestedDescription = String(extra.suggested_description || "").trim();
    const suggestedGenre = String(extra.suggested_genre || "unknown").trim() || "unknown";
    return `- [ ] \`${transcriptPath}\` | 🆕 new project suggested: **${suggestedName}** [${suggestedGenre}] (${pct}%) | "${reason}" | desc: "${suggestedDescription}"\n`;
  }

  return `- [ ] \`${transcriptPath}\` | best guess: **${project}** (${pct}%) | "${reason}"\n`;
}

async function applyWatcherQueueMutation(payload) {
  const action = String(payload.action || "").trim();
  if (action !== "append" && action !== "resolve") {
    throw httpError(400, "Watcher queue action must be append or resolve");
  }

  const transcriptPath = String(payload.transcriptPath || "").trim();
  if (!transcriptPath) {
    throw httpError(400, "transcriptPath is required");
  }

  const result = await writeCoordinator.submit({
    project: "",
    source: "watcher-queue-bookkeeping",
    priority: "watcher-queue-bookkeeping",
    targetPaths: [WATCHER_QUEUE_FILE],
    execute: async () => {
      const needle = `\`${transcriptPath}\``;
      let content = "";
      if (fs.existsSync(WATCHER_QUEUE_FILE)) {
        content = fs.readFileSync(WATCHER_QUEUE_FILE, "utf8");
      }

      if (action === "append") {
        if (content.includes(needle)) {
          return {
            ok: true,
            action,
            changed: false,
            duplicateSkipped: true,
          };
        }

        const nextContent = `${content || getDefaultWatcherQueueContent()}${buildWatcherQueueAppendEntry(payload)}`;
        fs.mkdirSync(path.dirname(WATCHER_QUEUE_FILE), { recursive: true });
        fs.writeFileSync(WATCHER_QUEUE_FILE, nextContent, "utf8");
        return {
          ok: true,
          action,
          changed: true,
          duplicateSkipped: false,
        };
      }

      if (!content) {
        return {
          ok: true,
          action,
          changed: false,
        };
      }

      const note = String(payload.note || "").trim();
      const updatedLines = [];
      let changed = false;
      for (const line of content.split(/\r?\n/)) {
        if (line.includes(needle) && line.startsWith("- [ ]")) {
          let nextLine = line.replace("- [ ]", "- [x]");
          if (note && !nextLine.includes(note)) {
            nextLine += ` | ${note}`;
          }
          updatedLines.push(nextLine);
          changed = true;
        } else {
          updatedLines.push(line);
        }
      }

      if (changed) {
        const nextContent = `${updatedLines.join("\n").replace(/\s+$/u, "")}\n`;
        fs.writeFileSync(WATCHER_QUEUE_FILE, nextContent, "utf8");
      }
      return {
        ok: true,
        action,
        changed,
      };
    },
  });
  assertWriteApplied(result);
  return result;
}

function resolveWatcherTranscriptPath(rawTranscriptPath) {
  const rawPath = String(rawTranscriptPath || "").trim();
  if (!rawPath) {
    throw httpError(400, "transcriptPath is required");
  }
  const transcriptPath = path.resolve(rawPath);
  const sourcesRoot = path.resolve(WATCHER_TRANSCRIPT_SOURCES_DIR);
  if (!transcriptPath.startsWith(`${sourcesRoot}${path.sep}`)) {
    throw httpError(400, "Watcher transcript updates are limited to raw/sources/*.md");
  }
  if (path.extname(transcriptPath).toLowerCase() !== ".md") {
    throw httpError(400, "Watcher transcript updates require a markdown file under raw/sources/");
  }
  return transcriptPath;
}

function applyWatcherTranscriptFrontmatterUpdates(rawContent, updates) {
  const content = String(rawContent || "");
  if (!content.startsWith("---\n")) {
    return content;
  }

  const closing = content.indexOf("\n---\n", 4);
  if (closing === -1) {
    return content;
  }

  const frontmatter = content.slice(4, closing).split(/\r?\n/);
  const body = content.slice(closing + 5);
  const seenKeys = new Set();
  const nextFrontmatter = [];

  for (const line of frontmatter) {
    if (!line.includes(":")) {
      nextFrontmatter.push(line);
      continue;
    }

    const [rawKey] = line.split(":", 1);
    const normalizedKey = String(rawKey || "").trim();
    if (Object.prototype.hasOwnProperty.call(updates, normalizedKey)) {
      nextFrontmatter.push(`${normalizedKey}: ${updates[normalizedKey]}`);
      seenKeys.add(normalizedKey);
    } else {
      nextFrontmatter.push(line);
    }
  }

  for (const [key, value] of Object.entries(updates)) {
    if (!seenKeys.has(key)) {
      nextFrontmatter.push(`${key}: ${value}`);
    }
  }

  return `---\n${nextFrontmatter.join("\n")}\n---\n${body}`;
}

function buildWatcherTranscriptFrontmatterUpdates(payload) {
  const status = String(payload.status || "").trim();
  if (!status) {
    throw httpError(400, "status is required");
  }

  const updates = { status };
  const routedProject = String(payload.routedProject || "").trim();
  if (routedProject) {
    updates.routed_project = routedProject;
  }
  if (payload.autoRetry !== undefined) {
    updates.auto_retry = payload.autoRetry ? "true" : "false";
  }
  const queueStage = String(payload.queueStage || "").trim();
  if (queueStage) {
    updates.queue_stage = queueStage;
  }
  if (payload.retryCount !== undefined && payload.retryCount !== null && payload.retryCount !== "") {
    const retryCount = Number(payload.retryCount);
    if (!Number.isFinite(retryCount)) {
      throw httpError(400, "retryCount must be numeric");
    }
    updates.retry_count = String(Math.trunc(retryCount));
  }
  const lastRetryAt = String(payload.lastRetryAt || "").trim();
  if (lastRetryAt) {
    updates.last_retry_at = lastRetryAt;
  }
  return updates;
}

async function applyWatcherTranscriptFrontmatterMutation(payload) {
  const transcriptPath = resolveWatcherTranscriptPath(payload.transcriptPath);
  const updates = buildWatcherTranscriptFrontmatterUpdates(payload);

  let currentContent = "";
  try {
    currentContent = fs.readFileSync(transcriptPath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      throw httpError(404, "Watcher transcript was not found");
    }
    throw error;
  }

  const nextContent = applyWatcherTranscriptFrontmatterUpdates(currentContent, updates);
  if (nextContent === currentContent) {
    return {
      ok: true,
      changed: false,
      skipped: true,
    };
  }

  let currentMtimeMs = NaN;
  try {
    currentMtimeMs = fs.statSync(transcriptPath).mtimeMs;
  } catch (_error) {
    currentMtimeMs = NaN;
  }

  const expectedMtimes = buildExpectedMtimes(
    Number.isFinite(currentMtimeMs) ? [[transcriptPath, currentMtimeMs]] : []
  );
  const result = await writeCoordinator.submit({
    project: "",
    source: "watcher-transcript-frontmatter",
    priority: "watcher-ingest-claude",
    targetPaths: [transcriptPath],
    expectedMtimes,
    execute: async () => {
      const latestContent = fs.readFileSync(transcriptPath, "utf8");
      const latestNextContent = applyWatcherTranscriptFrontmatterUpdates(latestContent, updates);
      if (latestNextContent === latestContent) {
        return {
          ok: true,
          changed: false,
          skipped: true,
        };
      }
      fs.writeFileSync(transcriptPath, latestNextContent, "utf8");
      return {
        ok: true,
        changed: true,
        path: transcriptPath,
      };
    },
  });
  assertWriteApplied(result);

  return {
    ok: true,
    changed: Boolean(result.changed),
    skipped: Boolean(result.skipped),
    path: result.path || transcriptPath,
    outcome: result.outcome,
  };
}

async function applyAutoReorganizeApprovedMoves(project, payload) {
  const approvedPageIds = Array.isArray(payload?.approvedPageIds)
    ? payload.approvedPageIds.map((value) => String(value || "").trim()).filter(Boolean)
    : [];
  if (!approvedPageIds.length) {
    throw httpError(400, "Select at least one eligible move candidate to apply");
  }

  const proposalIndex = buildProjectIndex(project);
  const proposal = buildAutoReorganizeProposal(project, proposalIndex);
  const candidateByPageId = new Map(
    (Array.isArray(proposal.pageMoveCandidates) ? proposal.pageMoveCandidates : [])
      .map((candidate) => [String(candidate?.pageId || "").trim(), candidate])
      .filter(([pageId]) => pageId)
  );

  const requestedPageIds = Array.from(new Set(approvedPageIds));
  const eligibleRequestedPageIds = [];
  const results = [];

  for (const pageId of requestedPageIds) {
    const candidate = candidateByPageId.get(pageId);
    if (!candidate) {
      results.push({
        pageId,
        status: "skipped",
        reason: "Candidate is no longer present in the current proposal",
      });
      continue;
    }
    if (!isAutoReorganizeMoveCandidateEligibleForApply(candidate)) {
      results.push({
        pageId,
        status: "skipped",
        reason: "This limited apply flow only supports high-confidence root page moves, medium-or-higher confidence non-root page moves, plus low-confidence non-root moves with at least two matching labels for the same target category",
        confidence: candidate.confidence || "",
        currentCategory: candidate.currentCategory || "",
        suggestedCategory: candidate.suggestedCategory || "",
      });
      continue;
    }
    eligibleRequestedPageIds.push(pageId);
  }

  if (!eligibleRequestedPageIds.length) {
    return {
      ok: true,
      project: {
        name: project.name,
        description: project.description || "",
      },
      apply: {
        requestedPageIds,
        eligibleRequestedPageIds,
        appliedCount: 0,
        blockedCount: 0,
        skippedCount: results.filter((item) => item.status === "skipped").length,
        results,
        limitedScope: "high-confidence root page moves, medium-or-higher confidence non-root page moves, plus low-confidence non-root moves with at least two matching labels for the same target category",
      },
    };
  }

  for (const pageId of eligibleRequestedPageIds) {
    const candidate = candidateByPageId.get(pageId);
    const currentIndex = buildProjectIndex(project);
    const movePlan = buildAutoReorganizeMovePlan({
      project,
      index: currentIndex,
      candidate,
    });

    if (!movePlan) {
      results.push({
        pageId,
        status: "blocked",
        reason: "Move plan could not be generated",
      });
      continue;
    }

    if (movePlan.blocked) {
      results.push({
        pageId,
        status: "blocked",
        reason: movePlan.blockedReason || "Move is blocked",
        conflictPath: movePlan.conflictPath || "",
        currentCategory: candidate.currentCategory || "",
        suggestedCategory: candidate.suggestedCategory || "",
      });
      continue;
    }

    const bundle = createAutoReorganizeWriteBundle(project, movePlan);
    if (!bundle) {
      results.push({
        pageId,
        status: "blocked",
        reason: "Move bundle could not be created",
      });
      continue;
    }

    try {
      const writeResult = await writeCoordinator.submit(bundle);
      if (writeResult?.outcome === "rejected-stale") {
        results.push({
          pageId,
          status: "blocked",
          reason: "File changed on disk. Reload first.",
          outcome: writeResult.outcome,
          stalePaths: writeResult.stalePaths || [],
        });
        continue;
      }

      results.push({
        pageId,
        status: "applied",
        outcome: writeResult?.outcome || "applied",
        previousId: writeResult?.previousId || movePlan.previousId,
        nextId: writeResult?.pageId || movePlan.nextId,
        destinationFilePath: movePlan.destinationFilePath,
        changedFiles: Array.isArray(writeResult?.changedFiles) ? writeResult.changedFiles : [],
        currentCategory: candidate.currentCategory || "",
        suggestedCategory: candidate.suggestedCategory || "",
      });
    } catch (error) {
      results.push({
        pageId,
        status: "blocked",
        reason: error.message || "Move apply failed",
      });
    }
  }

  return {
    ok: true,
    project: {
      name: project.name,
      description: project.description || "",
    },
    apply: {
      requestedPageIds,
      eligibleRequestedPageIds,
      appliedCount: results.filter((item) => item.status === "applied").length,
      blockedCount: results.filter((item) => item.status === "blocked").length,
      skippedCount: results.filter((item) => item.status === "skipped").length,
      results,
      limitedScope: "high-confidence root page moves, medium-or-higher confidence non-root page moves, plus low-confidence non-root moves with at least two matching labels for the same target category",
    },
  };
}

async function saveClaudeInstructions(project, payload) {
  const claudePath = getProjectInstructionsPath(project);
  const nextContent = String(payload.content || "");
  let currentMtime = NaN;
  try {
    currentMtime = fs.statSync(claudePath).mtimeMs;
  } catch (_error) {
    currentMtime = NaN;
  }

  const result = await writeCoordinator.submit({
    project: project.name,
    source: "human-ui-save",
    priority: "human-ui-save",
    targetPaths: [claudePath],
    expectedMtimes: buildExpectedMtimes([[claudePath, payload.expectedMtimeMs ?? currentMtime]]),
    execute: async () => {
      fs.writeFileSync(claudePath, nextContent);
      return {
        path: claudePath,
      };
    },
  });
  assertWriteApplied(result);

  return {
    ok: true,
    path: claudePath,
  };
}

async function createPage(project, payload) {
  const category = String(payload.category || "").trim();
  if (!category) {
    throw httpError(400, "Category is required");
  }

  const title = String(payload.title || "").trim();
  if (!title) {
    throw httpError(400, "Title is required");
  }

  const slug = toSlug(payload.slug || title);
  if (!slug) {
    throw httpError(400, "Slug is required");
  }

  const useRoot = category === "root";
  const targetDir = useRoot
    ? path.join(project.path, "wiki")
    : path.join(project.path, "wiki", category);
  fs.mkdirSync(targetDir, { recursive: true });

  const filePath = path.join(targetDir, `${slug}.md`);
  if (fs.existsSync(filePath)) {
    throw httpError(409, "A page with that slug already exists");
  }

  const assetWrites = [];
  let imageFrontmatter = "";
  if (payload.imageData && payload.imageName) {
    const plannedImage = buildPersistedProjectImageWrite(project, slug, String(payload.imageName), String(payload.imageData));
    assetWrites.push(plannedImage);
    imageFrontmatter = `image: ${plannedImage.relativePath}\n`;
  }

  let importedUrlSection = "";
  if (payload.url) {
    importedUrlSection = await buildImportedUrlSection(String(payload.url).trim());
  }

  let importedFileSection = "";
  let uploadedFile = null;
  if (payload.importFileData && payload.importFileName) {
    uploadedFile = buildPersistedUploadedSourceFileWrite(project, String(payload.importFileName), String(payload.importFileData));
    assetWrites.push(uploadedFile);
  }

  const importedFileText = uploadedFile
    ? extractUploadedFileTextFromBuffer(uploadedFile.name, uploadedFile.buffer, uploadedFile.relativePath)
    : String(payload.importFileContent || "").trim();

  if (uploadedFile || importedFileText) {
    importedFileSection =
      `\n## Imported File\n\n` +
      (uploadedFile ? `Saved file: ${uploadedFile.relativePath}\n\n` : "") +
      (importedFileText ? `${importedFileText}\n` : "");
  }

  const content = String(payload.content || "").trim();
  const document =
    `---\n` +
    `created: ${new Date().toISOString().slice(0, 10)}\n` +
    (payload.url ? `clipped_from: ${String(payload.url).trim()}\n` : "") +
    imageFrontmatter +
    `---\n\n` +
    `# ${title}\n\n` +
    (content ? `${content}\n` : "") +
    importedUrlSection +
    importedFileSection;

  const result = await writeCoordinator.submit({
    project: project.name,
    source: "human-ui-save",
    priority: "human-ui-save",
    targetPaths: [filePath, ...assetWrites.map((item) => item.absolutePath)],
    expectedMtimes: {},
    execute: async () => {
      if (fs.existsSync(filePath)) {
        throw httpError(409, "A page with that slug already exists");
      }
      assertPersistedAssetTargetsAvailable(assetWrites);
      applyPersistedAssetWrites(assetWrites);
      fs.writeFileSync(filePath, document.trimEnd() + "\n");
      return {
        pageId: useRoot ? slug : `${category}/${slug}`,
        path: filePath,
      };
    },
  });
  assertWriteApplied(result);

  return {
    ok: true,
    pageId: useRoot ? slug : `${category}/${slug}`,
    path: filePath,
  };
}

async function createPageFromImage(project, payload) {
  const category = String(payload.category || "").trim();
  if (!category) {
    throw httpError(400, "Category is required");
  }
  if (!payload.imageData || !payload.imageName) {
    throw httpError(400, "Image is required");
  }

  const plannedImage = buildPersistedProjectImageWrite(project, "ai-import", String(payload.imageName), String(payload.imageData));
  const tempImage = saveTempUploadedSourceFile(String(payload.imageName), String(payload.imageData));
  const savedImage = plannedImage.relativePath;
  const imagePath = tempImage.absolutePath;
  const useRoot = category === "root";
  const targetDir = useRoot ? path.join(project.path, "wiki") : path.join(project.path, "wiki", category);
  fs.mkdirSync(targetDir, { recursive: true });

  try {
    const prompt = [
      `You are preparing exactly one new markdown page for the Obsidian-style vault at ${project.path}.`,
      `Do not modify any files in the project directly.`,
      `The server will create the file after you return the proposed page payload.`,
      `Create the page in category "${category}" under ${targetDir}.`,
      `Use the attached image as the primary source.`,
      `Also add frontmatter line: image: ${savedImage}`,
      `Choose a concise descriptive title and slug.`,
      `Create a complete page with frontmatter and useful structured sections.`,
      `Return your final answer using these exact markers and nothing else after the content block:`,
      `<<<WIKI_CREATE_TITLE`,
      `[final title]`,
      `<<<WIKI_CREATE_SLUG`,
      `[final slug only]`,
      `<<<WIKI_CREATE_CONTENT`,
      `[full markdown file contents including frontmatter and heading]`,
      `<<<WIKI_CREATE_END`,
      `Do not use code fences.`,
      `If you are unsure, keep claims tentative.`,
      payload.instructions ? `Extra user guidance: ${String(payload.instructions).trim()}` : "",
    ].filter(Boolean).join("\n");

    const output = await runCodexTask(project.path, [
      "exec",
      "--skip-git-repo-check",
      "--full-auto",
      "-C",
      project.path,
      "-i",
      imagePath,
      "--",
      prompt,
    ]);
    const proposed = parseAiCreatePayload(output);
    const normalizedSlug = toSlug(proposed.slug);
    if (!normalizedSlug) {
      throw httpError(500, "AI image create returned an empty slug");
    }
    const pageId = useRoot ? normalizedSlug : `${category}/${normalizedSlug}`;
    const filePath = path.join(targetDir, `${normalizedSlug}.md`);
    const finalContent = normalizeAiEditContent(proposed.content).trimEnd() + "\n";
    const result = await writeCoordinator.submit({
      project: project.name,
      source: "browser-ai-create-followup",
      priority: "browser-ai-create-followup",
      targetPaths: [filePath, plannedImage.absolutePath],
      expectedMtimes: {},
      execute: async () => {
        if (fs.existsSync(filePath)) {
          throw httpError(409, "A page with that slug already exists");
        }
        assertPersistedAssetTargetsAvailable([plannedImage]);
        applyPersistedAssetWrites([plannedImage]);
        fs.mkdirSync(targetDir, { recursive: true });
        fs.writeFileSync(filePath, finalContent, "utf8");
        return {
          pageId,
          title: proposed.title,
          path: filePath,
        };
      },
    });
    assertWriteApplied(result);

    return {
      ok: true,
      pageId,
      title: proposed.title,
      path: filePath,
    };
  } finally {
    cleanupTempUploadedFile(tempImage);
  }
}

async function buildCreatePageWithAiPlan(project, payload) {
  const assetWrites = [];
  const tempPaths = [];
  try {
    const projectIndex = buildProjectIndex(project);
    const allowedCategories = getEffectiveProjectCategories(project, projectIndex.categories)
      .map((item) => String(item || "").trim().toLowerCase())
      .filter(Boolean);
    const categoryPreview = buildAiCreateCategoryPreview({
      submittedCategory: payload.category || "",
      allowedCategories,
      textInputs: [
        String(payload.instructions || "").trim(),
        String(payload.importFileContent || "").trim(),
      ],
    });
    const submittedCategory = categoryPreview.submittedCategory;
    const category = categoryPreview.effectiveCategory;
    const detectedCategoryIntent = categoryPreview.routingReason
      ? {
        category: categoryPreview.effectiveCategory,
        confidence: "high",
        reason: categoryPreview.routingReason,
        evidence: categoryPreview.routingEvidence,
      }
      : null;
    const titleHint = String(payload.titleHint || "").trim();

    const targetDir = category === "root" ? path.join(project.path, "wiki") : path.join(project.path, "wiki", category);
    fs.mkdirSync(targetDir, { recursive: true });

    let savedImage = "";
    let imagePath = "";
    if (payload.imageData && payload.imageName) {
      const plannedImage = buildPersistedProjectImageWrite(project, "ai-import", String(payload.imageName), String(payload.imageData));
      const tempImage = saveTempUploadedSourceFile(String(payload.imageName), String(payload.imageData));
      assetWrites.push(plannedImage);
      tempPaths.push(tempImage.absolutePath);
      savedImage = plannedImage.relativePath;
      imagePath = tempImage.absolutePath;
    }

    const sourceUrl = String(payload.sourceUrl || payload.url || "").trim();
    const importedUrlBundle = String(payload.prefetchedImportedUrlText || "").trim()
      ? {
        text: String(payload.prefetchedImportedUrlText || ""),
        metadata: payload.prefetchedImportedUrlMetadata && typeof payload.prefetchedImportedUrlMetadata === "object"
          ? payload.prefetchedImportedUrlMetadata
          : {},
      }
      : sourceUrl
        ? await buildImportedUrlBundle(sourceUrl)
        : { text: "", metadata: {} };
    const importedUrlSection = importedUrlBundle.text;
    const canonicalProjectUrlSection = project.primaryUrl && sourceUrl !== project.primaryUrl
      ? (await buildImportedUrlBundle(project.primaryUrl)).text
      : "";
    const uploadedFile = payload.importFileData && payload.importFileName
      ? buildPersistedUploadedSourceFileWrite(project, String(payload.importFileName), String(payload.importFileData))
      : null;
    if (uploadedFile) {
      assetWrites.push(uploadedFile);
    }
    const uploadedFileText = uploadedFile
      ? extractUploadedFileTextFromBuffer(uploadedFile.name, uploadedFile.buffer, uploadedFile.relativePath)
      : String(payload.importFileContent || "").trim();
    const extraNotes = String(payload.instructions || "").trim();

    if (!savedImage && !importedUrlSection && !uploadedFileText && !extraNotes) {
      throw httpError(400, "Provide notes, a URL, an uploaded file, an image, or some combination of those.");
    }

    const promptParts = [
      `You are preparing exactly one new markdown page for the Obsidian-style vault at ${project.path}.`,
      `Do not modify any files in the project directly.`,
      `The server will create the file after you return the proposed page payload.`,
      `Create the page in category "${category}" under ${targetDir}.`,
      titleHint
        ? `Use the exact page title "${titleHint}" unless the user input makes that clearly wrong. Base the slug on that title.`
        : `Choose a concise descriptive title and slug.`,
      `Create a complete page with frontmatter and useful structured sections.`,
      `Return your final answer using these exact markers and nothing else after the content block:`,
      `<<<WIKI_CREATE_TITLE`,
      `[final title]`,
      `<<<WIKI_CREATE_SLUG`,
      `[final slug only]`,
      `<<<WIKI_CREATE_CONTENT`,
      `[full markdown file contents including frontmatter and heading]`,
      `<<<WIKI_CREATE_END`,
      `Do not use code fences.`,
      `If unsure, keep claims tentative and explicitly label outside supporting material versus firsthand conference attendance.`,
    ];

    if (project.description) {
      promptParts.push(`Project description: ${project.description}`);
    }
    if (project.filingGuidance) {
      promptParts.push(`Project filing guidance: ${project.filingGuidance}`);
    }
    if (project.knowledgePriority) {
      promptParts.push(`Project knowledge priority: ${project.knowledgePriority}`);
    }
    promptParts.push(`Project resource recency bias: ${describeProjectRecencyPolicy(project)}`);

    if (project.primaryUrl) {
      promptParts.push(`Project-level canonical source: ${project.primaryUrl}`);
      if (project.primaryLabel) {
        promptParts.push(`Canonical source label: ${project.primaryLabel}`);
      }
      if (project.primarySummary) {
        promptParts.push(`Why this source matters: ${project.primarySummary}`);
      }
    }

    if (savedImage) {
      promptParts.push(`Add frontmatter line: image: ${savedImage}`);
      promptParts.push(`Use the attached image as one source of evidence.`);
    }
    if (sourceUrl) {
      promptParts.push(`Source URL provided by user: ${sourceUrl}`);
    }
    if (extraNotes) {
      promptParts.push(`User notes and desired framing:\n${extraNotes}`);
    }
    if (importedUrlSection) {
      promptParts.push(`Fetched URL content:\n${importedUrlSection}`);
    }
    if (canonicalProjectUrlSection) {
      promptParts.push(`Fetched canonical project source:\n${canonicalProjectUrlSection}`);
    }
    const inferredPeople = extractPeopleMentionMatches(
      projectIndex,
      [titleHint, importedUrlBundle.metadata?.title || "", importedUrlBundle.metadata?.description || "", extraNotes].filter(Boolean).join(" ")
    );
    if (inferredPeople.length) {
      promptParts.push(
        `Existing people pages likely relevant: ${inferredPeople.map((person) => `${person.title} (${person.id})`).join(", ")}. ` +
        `If this page is about one of them, add structured person fields like speaker/person/people/host as appropriate and include direct [[wikilinks]] so future evidence and sources stay attached to the person page.`
      );
    }
    const relatedKnowledgeCandidates = collectRelatedKnowledgeCandidates(project, projectIndex, {
      category,
      url: sourceUrl,
      titleHint,
      sourceTitle: importedUrlBundle.metadata?.title || "",
      sourceDescription: importedUrlBundle.metadata?.description || "",
      publishedAt: importedUrlBundle.metadata?.publishedAt || "",
    });
    const relatedKnowledgeContext = buildRelatedKnowledgeContextFromCandidates(relatedKnowledgeCandidates);
    if (relatedKnowledgeContext) {
      promptParts.push(relatedKnowledgeContext);
      promptParts.push(`Use this related-page context only to avoid duplication, contradictory framing, or stale sourcing in the new page you propose.`);
      if (relatedKnowledgeCandidates.some((item) => item.reason.includes("same source URL"))) {
        promptParts.push(`If the exact same source URL already exists in this vault, do not propose a duplicate page. Instead, choose a clearly distinct angle with a distinct slug, or fail by returning no duplicate proposal.`);
      }
    }
    if (uploadedFile) {
      promptParts.push(`Uploaded file saved at: ${uploadedFile.relativePath}`);
    }
    if (uploadedFileText) {
      promptParts.push(`Uploaded file extracted text:\n${uploadedFileText.slice(0, 12000)}`);
    }
    promptParts.push(`Configured project categories: ${allowedCategories.join(", ")}`);
    if (detectedCategoryIntent) {
      promptParts.push(
        `Deterministic category routing signal: the user explicitly requested category "${detectedCategoryIntent.category}" ` +
        `from this evidence: ${JSON.stringify(detectedCategoryIntent.evidence)}.`
      );
      promptParts.push(`Treat category routing as fixed unless the extracted instruction is plainly contradicted by the source material.`);
    }
    if (category === "conversations") {
      promptParts.push(
        `If this conversation surfaces follow-up conference questions that should become standalone question pages, add a final section exactly named "## Conference Questions To File Separately".`,
        `In that section, after one short intro sentence, list each follow-up item in this exact two-line format and do not add extra fields:`,
        `- Title: full question title`,
        `  Slug: question-page-slug`,
        `Only include items you want the server to materialize in \`wiki/questions/\`.`
      );
    }

    const args = [
      "exec",
      "--skip-git-repo-check",
      "--full-auto",
      "-C",
      project.path,
    ];

    if (imagePath) {
      args.push("-i", imagePath);
    }

    args.push("--", promptParts.join("\n\n"));
    return {
      category,
      submittedCategory,
      detectedCategoryIntent,
      allowedCategories,
      titleHint,
      targetDir,
      assetWrites,
      tempPaths,
      args,
    };
  } catch (error) {
    for (const tempPath of tempPaths) {
      cleanupTempUploadedFile({ absolutePath: tempPath });
    }
    throw error;
  }
}

async function startCreatePageWithAiJob(project, payload) {
  const plan = await buildCreatePageWithAiPlan(project, payload);
  const jobId = `ai-create-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const job = {
    id: jobId,
    project: project.name,
    status: "running",
    submittedCategory: plan.submittedCategory,
    effectiveCategory: plan.category,
    routingEvidence: plan.detectedCategoryIntent?.evidence || "",
    routingReason: plan.detectedCategoryIntent?.reason || "",
    startedAt: Date.now(),
    updatedAt: Date.now(),
    output: [
      `Starting AI draft job ${jobId}`,
      `Project: ${project.name}`,
      `Submitted category: ${plan.submittedCategory}`,
      `Effective category: ${plan.category}`,
      `Configured categories: ${plan.allowedCategories.join(", ") || "none"}`,
      plan.detectedCategoryIntent
        ? `Detected category intent: ${plan.detectedCategoryIntent.category} (${plan.detectedCategoryIntent.reason})`
        : "Detected category intent: none",
      plan.detectedCategoryIntent
        ? `Detected category evidence: ${plan.detectedCategoryIntent.evidence}`
        : null,
      `Title hint: ${plan.titleHint || "none"}`,
      `Command: ${describeCodexRuntime(CODEX_RUNTIME)} exec --skip-git-repo-check --full-auto -C ${project.path}`,
      `URL: ${String(payload.url || "").trim() || "none"}`,
      `Notes: ${String(payload.instructions || "").trim() ? "provided" : "none"}`,
      `Supporting file: ${payload.importFileName ? String(payload.importFileName) : "none"}`,
      `Image: ${payload.imageName ? String(payload.imageName) : "none"}`,
      "",
      "Preparing AI create task...",
    ].filter(Boolean).join("\n"),
    error: "",
    pageId: "",
    title: "",
  };
  aiCreateJobs.set(jobId, job);
  schedulePersistAiCreateJobs();
  let childOutput = "";

  const child = spawn(CODEX_RUNTIME.command, [...CODEX_RUNTIME.argsPrefix, ...plan.args], {
    cwd: project.path,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  job.output += `[spawned pid ${child.pid || "unknown"}]\n\n`;
  job.output += "[running] Waiting for Codex output...\n";
  touchAiCreateJob(job);

  const heartbeat = setInterval(() => {
    if (job.status !== "running") {
      return;
    }
    job.output += `[running] ${new Date().toLocaleTimeString("en-US", { hour12: false })} still working...\n`;
    touchAiCreateJob(job);
  }, 4000);

  child.stdout.on("data", (chunk) => {
    const text = chunk.toString();
    childOutput += text;
    job.output += text;
    touchAiCreateJob(job);
  });

  child.stderr.on("data", (chunk) => {
    const text = chunk.toString();
    childOutput += text;
    job.output += text;
    touchAiCreateJob(job);
  });

  child.on("error", (error) => {
    clearInterval(heartbeat);
    for (const tempPath of plan.tempPaths || []) {
      cleanupTempUploadedFile({ absolutePath: tempPath });
    }
    job.status = "failed";
    job.error = error.message;
    job.output += `\n[spawn error] ${error.message}\n`;
    touchAiCreateJob(job);
  });

  child.on("close", async (code) => {
    clearInterval(heartbeat);
    for (const tempPath of plan.tempPaths || []) {
      cleanupTempUploadedFile({ absolutePath: tempPath });
    }
    if (code !== 0) {
      job.status = "failed";
      job.error = `Codex exited with status ${code}`;
      job.output += `\n[exit status ${code}]\n`;
      touchAiCreateJob(job);
      return;
    }

    try {
      const proposed = parseAiCreatePayload(childOutput);
      const normalizedSlug = toSlug(proposed.slug);
      if (!normalizedSlug) {
        throw new Error("AI create returned an empty slug");
      }
      const pageId = plan.category === "root" ? normalizedSlug : `${plan.category}/${normalizedSlug}`;
      const filePath = path.join(plan.targetDir, `${normalizedSlug}.md`);
      const finalContent = normalizeAiEditContent(proposed.content).trimEnd() + "\n";
      const secondaryCreates = await buildAiCreateSecondaryQuestionWrites({
        project,
        primaryPageId: pageId,
        primaryTitle: proposed.title,
        content: finalContent,
      });
      const logPath = path.join(project.path, "wiki", "log.md");
      let logMtimeMs = NaN;
      let questionPageLogEntry = "";
      if (secondaryCreates.length) {
        questionPageLogEntry = buildQuestionPageWriteDecisionLogEntry({
          projectPath: project.path,
          flowLabel: "AI draft-create follow-up",
          sourcePath: filePath,
          sourceTitle: proposed.title,
          writes: secondaryCreates,
        });
        try {
          logMtimeMs = fs.statSync(logPath).mtimeMs;
        } catch (_error) {}
      }
      job.output += `\n[apply] Routing AI draft create through WriteCoordinator for ${filePath}\n`;
      if (secondaryCreates.length) {
        job.output += `[apply] Coordinated secondary question pages:\n`;
        for (const secondary of secondaryCreates) {
          job.output += `- ${secondary.pageId}\n`;
        }
      }
      const result = await writeCoordinator.submit(buildAiCreateFollowupWriteRequest({
        project,
        pageId,
        title: proposed.title,
        filePath,
        finalContent,
        assetWrites: plan.assetWrites,
        secondaryCreates,
        logPath,
        logMtimeMs,
        questionPageLogEntry,
      }));
      assertWriteApplied(result);
      job.status = "completed";
      job.pageId = pageId;
      job.title = proposed.title;
      job.output += `\n[completed] Created ${proposed.title} (${pageId})\n`;
      if (secondaryCreates.length) {
        job.output += `[completed] Created or refreshed ${secondaryCreates.length} linked question page(s): ${secondaryCreates.map((item) => item.pageId).join(", ")}\n`;
      }
      touchAiCreateJob(job);
    } catch (error) {
      const failure = describeAiCreateFailure(error);
      job.status = "failed";
      job.error = failure.message;
      job.output += `\n[apply error] ${failure.message}\n`;
      if (failure.detail && failure.detail !== failure.message) {
        job.output += `[apply detail] ${failure.detail}\n`;
      }
      touchAiCreateJob(job);
    }
  });

  return {
    ok: true,
    jobId,
  };
}

// ---------------------------------------------------------------------------
// Auto-summarize: hourly pass that refreshes prose summaries on entity pages
// when their connections have changed since the last summarization.
// ---------------------------------------------------------------------------

function getPageLastAutoSummarizedMs(page) {
  const val = page.frontmatter.last_auto_summarized;
  if (!val) return 0;
  const ts = Date.parse(String(val));
  return Number.isFinite(ts) ? ts : 0;
}

function getPageConnectionMtimeMs(page, index) {
  let maxMtime = 0;
  try { maxMtime = fs.statSync(page.filePath).mtimeMs; } catch {}

  const allIds = new Set([
    ...page.links,
    ...(index.backlinks.get(page.id) || []),
  ]);
  for (const id of allIds) {
    const conn = index.byId.get(id);
    if (!conn) continue;
    try {
      const mtime = fs.statSync(conn.filePath).mtimeMs;
      if (mtime > maxMtime) maxMtime = mtime;
    } catch {}
  }
  return maxMtime;
}

function pageNeedsAutoSummarize(page, index) {
  if (!AUTO_SUMMARIZE_CATEGORIES.has(page.category)) return false;
  const backlinks = index.backlinks.get(page.id) || [];
  if (page.links.length + backlinks.length === 0) return false;
  const lastSummarizedMs = getPageLastAutoSummarizedMs(page);
  const maxConnectionMtime = getPageConnectionMtimeMs(page, index);
  return maxConnectionMtime > lastSummarizedMs;
}

function parseAutoSummarizeBodyFromOutput(output) {
  const candidateObjects = extractJsonObjectsFromText(output);
  for (const candidate of candidateObjects) {
    try {
      const obj = JSON.parse(candidate);
      if (!obj || typeof obj !== "object" || typeof obj.body !== "string") {
        continue;
      }
      const body = String(obj.body || "").trim();
      if (!body || body.length < 50) {
        throw new Error("Auto-summarize returned empty or too-short body");
      }
      if (body === "<complete updated body markdown, no YAML frontmatter, no code fences>") {
        throw new Error("Auto-summarize returned the example placeholder body instead of page content");
      }
      return body;
    } catch (error) {
      if (error && /Auto-summarize returned/.test(String(error.message || ""))) {
        throw error;
      }
    }
  }
  throw new Error("Auto-summarize Codex output did not contain a parseable JSON object with a body field");
}

async function autoSummarizePage(project, page, index) {
  const raw = fs.readFileSync(page.filePath, "utf8");
  const parsed = matter(raw);

  // Build connected-page context (title + excerpt, capped to keep prompt size reasonable)
  const allIds = new Set([
    ...page.links,
    ...(index.backlinks.get(page.id) || []),
  ]);
  const connectedLines = [];
  for (const id of allIds) {
    const conn = index.byId.get(id);
    if (!conn) continue;
    const excerpt = conn.excerpt ? ` — ${conn.excerpt.slice(0, 180)}` : "";
    connectedLines.push(`[[${conn.id}]] (${conn.category}): ${conn.title}${excerpt}`);
    if (connectedLines.length >= 40) break;
  }

  const prompt = [
    `You are refreshing the prose summary sections of a wiki page because new content has been linked to it.`,
    ``,
    `Project: ${project.name}`,
    `Page category: ${page.category}`,
    `Page id: ${page.id}`,
    ``,
    `CURRENT PAGE BODY (no frontmatter):`,
    `---`,
    parsed.content.trim(),
    `---`,
    ``,
    connectedLines.length > 0
      ? `CONNECTED PAGES (title + excerpt):\n${connectedLines.join("\n")}`
      : `(no connected pages)`,
    ``,
    `INSTRUCTIONS:`,
    `- Rewrite ONLY the prose summary sections to be richer and more specific based on the connections above.`,
    `- For people pages: update the "Who They Are" paragraph and the intro text in "Background". Also update "Summary" if present.`,
    `- For topic/tool/place/food pages: update "Overview", "What It Is", "Notes", or "Why It Matters Here" sections.`,
    `- For talk/conversation pages: update the "Summary" section.`,
    `- For harness/playbook/evaluation pages: update the introductory paragraph.`,
    `- PRESERVE: all section headings (## ...), all bullet/link lists (Appearances, People, Experiences, Visits, etc.), all Follow Up checkboxes, all wikilinks, all frontmatter.`,
    `- Do NOT change frontmatter — return body only (no YAML block).`,
    `- Be specific and concrete. Use details from the connected pages. Avoid generic phrases.`,
    ``,
    `Return JSON only, exactly one object with one key: "body".`,
    `The "body" value must be the complete updated markdown body string for the page.`,
    `No prose, no commentary, no code fences around the JSON.`,
  ].join("\n");

  const output = await runCodexTask(project.path, [
    "exec",
    "--skip-git-repo-check",
    "--full-auto",
    "-C",
    project.path,
    "--",
    prompt,
  ]);
  const newBody = parseAutoSummarizeBodyFromOutput(output);

  // Update frontmatter with new timestamp, preserve all other fields
  const nextData = { ...parsed.data, last_auto_summarized: new Date().toISOString() };
  const nextRaw = matter.stringify(`${newBody}\n`, nextData).replace(/\r\n/g, "\n");
  return { nextRaw };
}

async function runAutoSummarizePageNow(project, payload) {
  const pageId = String(payload.pageId || "").trim();
  if (!pageId) {
    throw httpError(400, "Page id is required");
  }

  const index = buildProjectIndex(project);
  const page = index.byId.get(pageId);
  if (!page) {
    throw httpError(404, "Page not found");
  }
  if (!AUTO_SUMMARIZE_CATEGORIES.has(page.category)) {
    throw httpError(400, "This page type does not support auto-summarize");
  }

  const { nextRaw } = await autoSummarizePage(project, page, index);
  const result = await writeCoordinator.submit({
    project: project.name,
    source: "human-ui-structured-edit",
    priority: "human-ui-structured-edit",
    targetPaths: [page.filePath],
    expectedMtimes: buildExpectedMtimes([[page.filePath, payload.expectedMtimeMs ?? page.mtimeMs]]),
    execute: async () => {
      fs.writeFileSync(page.filePath, nextRaw, "utf8");
      console.log(`[auto-summarize] updated ${project.name}/${page.id}`);
      return {
        pageId,
        path: page.filePath,
        staleBeforeRun: pageNeedsAutoSummarize(page, index),
      };
    },
  });
  assertWriteApplied(result);
  return {
    ok: true,
    pageId,
    path: page.filePath,
    staleBeforeRun: pageNeedsAutoSummarize(page, index),
  };
}

async function materializeQuestionPagesFromSource(project, payload) {
  const sourcePageId = String(payload.sourcePageId || "").trim();
  if (!sourcePageId) {
    throw httpError(400, "Source page id is required");
  }

  const index = buildProjectIndex(project);
  const sourcePage = index.byId.get(sourcePageId);
  if (!sourcePage) {
    throw httpError(404, "Source page not found");
  }

  const intents = extractAiCreateSecondaryPageIntents(sourcePage.body);
  if (!intents.length) {
    throw httpError(400, "Source page does not contain any structured conference questions to materialize");
  }

  const writes = await buildQuestionMaterializationWrites({
    project,
    index,
    intents,
    sourcePage,
    existingPageResolver: (pageId) => index.byId.get(pageId) || null,
  });
  const sourcePath = String(sourcePage.filePath || "").trim();
  const logPath = path.join(project.path, "wiki", "log.md");
  let logMtimeMs = NaN;
  try {
    logMtimeMs = fs.statSync(logPath).mtimeMs;
  } catch (_error) {}
  const logEntry = buildQuestionPageWriteDecisionLogEntry({
    projectPath: project.path,
    flowLabel: "retroactive materialization",
    sourcePath,
    sourceTitle: sourcePage.title,
    writes,
  });

  const result = await writeCoordinator.submit({
    project: project.name,
    source: "human-ui-structured-edit",
    priority: "human-ui-structured-edit",
    targetPaths: [sourcePath, ...writes.map((item) => item.filePath), logPath],
    expectedMtimes: buildExpectedMtimes([
      [sourcePath, sourcePage.mtimeMs],
      ...writes
        .map((write) => [write.filePath, write.existingMtimeMs])
        .filter(([, mtimeMs]) => Number.isFinite(mtimeMs)),
      [logPath, logMtimeMs],
    ]),
    execute: async () => {
      for (const write of writes) {
        fs.mkdirSync(path.dirname(write.filePath), { recursive: true });
        fs.writeFileSync(write.filePath, write.content, "utf8");
      }
      let existingLogRaw = "";
      try {
        existingLogRaw = fs.readFileSync(logPath, "utf8");
      } catch (_error) {}
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.writeFileSync(logPath, prependProjectLogEntry(existingLogRaw, logEntry), "utf8");
      return {
        sourcePageId: sourcePage.id,
        materializedPageIds: writes.map((item) => item.pageId),
      };
    },
  });
  assertWriteApplied(result);

  return {
    ok: true,
    sourcePageId: sourcePage.id,
    sourcePageTitle: sourcePage.title,
    materializedCount: writes.length,
    pages: writes.map((write) => ({
      pageId: write.pageId,
      title: write.intent.title,
      path: write.filePath,
      existed: write.existed,
      evidenceCount: write.evidenceMatches.length,
      evidencePageIds: write.evidenceMatches.map((match) => match.id),
      answered: Boolean(write.generatedAnswer),
    })),
  };
}

async function buildQuestionMaterializationWrites({
  project,
  index,
  intents,
  sourcePage,
  existingPageResolver = () => null,
}) {
  const writes = [];
  for (const intent of intents) {
    const pageId = `${intent.category}/${intent.slug}`;
    const filePath = path.join(project.path, "wiki", intent.category, `${intent.slug}.md`);
    const existingPage = existingPageResolver(pageId);
    const existingRaw = existingPage ? fs.readFileSync(existingPage.filePath, "utf8") : "";
    const evidenceMatches = collectQuestionEvidenceMatches({
      questionTitle: intent.title,
      sourcePage,
      pages: index.pages,
    });
    const generatedAnswer = await generateQuestionPageAnswer({
      project,
      index,
      questionTitle: intent.title,
      questionPageId: pageId,
      sourcePage,
      evidenceMatches,
    });

    writes.push({
      intent,
      pageId,
      filePath,
      evidenceMatches,
      existed: Boolean(existingPage),
      generatedAnswer,
      content: buildQuestionPageRaw({
        existingRaw,
        questionTitle: intent.title,
        questionSlug: intent.slug,
        sourcePageId: sourcePage.id,
        sourcePageTitle: sourcePage.title,
        createdDate: new Date().toISOString().slice(0, 10),
        evidenceMatches,
        generatedAnswer,
      }),
      existingMtimeMs: Number(existingPage?.mtimeMs),
    });
  }
  return writes;
}

function buildQuestionPageWriteDecisionLogEntry({
  projectPath,
  flowLabel,
  sourcePath,
  sourceTitle,
  writes,
}) {
  const timestamp = new Date();
  const timestampText = [
    timestamp.getFullYear(),
    String(timestamp.getMonth() + 1).padStart(2, "0"),
    String(timestamp.getDate()).padStart(2, "0"),
  ].join("-") + ` ${String(timestamp.getHours()).padStart(2, "0")}:${String(timestamp.getMinutes()).padStart(2, "0")}`;

  const normalizeProjectPath = (filePath) => {
    const absolutePath = String(filePath || "").trim();
    if (!absolutePath) {
      return "";
    }

    const relativePath = String(path.relative(projectPath, absolutePath) || "").trim();
    if (!relativePath || relativePath.startsWith("..")) {
      return absolutePath.split(path.sep).join("/");
    }

    return relativePath.split(path.sep).join("/");
  };

  const created = [];
  const updated = [];
  let answerPassCount = 0;

  for (const write of Array.isArray(writes) ? writes : []) {
    if (!write || !write.filePath) {
      continue;
    }

    const relativePath = normalizeProjectPath(write.filePath);
    const answerDecision = write.existed ? "answer pass refreshed" : "answer pass seeded";
    if (write.existed) {
      updated.push(`${relativePath} (${answerDecision})`);
    } else {
      created.push(`${relativePath} (${answerDecision})`);
    }
    if (write.generatedAnswer) {
      answerPassCount += 1;
    }
  }

  return [
    `## [${timestampText}] question-page materialization | ${flowLabel}`,
    `Source: ${normalizeProjectPath(sourcePath)}${sourceTitle ? ` (${sourceTitle})` : ""}`,
    `Created: ${created.length ? created.join(", ") : "none"}`,
    `Updated: ${updated.length ? updated.join(", ") : "none"}`,
    `Answer pass: written for ${answerPassCount} page(s)`,
    `System changes: none`,
  ].join("\n");
}

function prependProjectLogEntry(existingRaw, entry) {
  const normalizedExisting = String(existingRaw || "").replace(/\r\n/g, "\n").trimEnd();
  const normalizedEntry = String(entry || "").trimEnd();

  if (!normalizedExisting) {
    return [
      "# Project Log",
      "",
      "Append-only record of question-page materialization and answer-pass write decisions.",
      "",
      "---",
      "",
      normalizedEntry,
      "",
    ].join("\n");
  }

  const separator = "\n---\n";
  const separatorIndex = normalizedExisting.indexOf(separator);
  if (separatorIndex >= 0) {
    const header = normalizedExisting.slice(0, separatorIndex + separator.length).trimEnd();
    const body = normalizedExisting.slice(separatorIndex + separator.length).trimStart();
    const parts = [header, "", normalizedEntry];
    if (body) {
      parts.push("", body);
    }
    return parts.join("\n");
  }

  return [
    normalizedEntry,
    "",
    normalizedExisting,
  ].join("\n");
}

async function generateQuestionPageAnswer({
  project,
  index,
  questionTitle,
  questionPageId,
  sourcePage,
  evidenceMatches,
}) {
  const sourceConversationBody = String(sourcePage?.body || "").trim();
  const sourceConversationExcerpt = sourceConversationBody
    ? sourceConversationBody.slice(0, 5000)
    : String(sourcePage?.excerpt || "").trim();
  const evidencePages = evidenceMatches
    .map((match) => index.byId.get(match.id))
    .filter(Boolean)
    .slice(0, 6);

  const evidenceContext = evidencePages.length
    ? evidencePages.map((page, indexInList) => {
        const match = evidenceMatches.find((item) => item.id === page.id);
        const excerpt = String(page.excerpt || "").trim();
        const bodySnippet = String(page.body || "").trim().slice(0, 1200);
        return [
          `Evidence ${indexInList + 1}`,
          `- id: ${page.id}`,
          `- title: ${page.title}`,
          `- category: ${page.category}`,
          `- why matched: ${(match?.reasons || []).join("; ") || "local relevance match"}`,
          excerpt ? `- excerpt: ${excerpt}` : "",
          bodySnippet ? `- body snippet:\n${bodySnippet}` : "",
        ].filter(Boolean).join("\n");
      }).join("\n\n")
    : "(no additional local evidence pages matched)";

  const prompt = [
    `You are generating a bounded answer block for a local wiki question page.`,
    `Use only the source conversation and the provided local evidence pages.`,
    `Do not use outside knowledge, web research, or unstated assumptions.`,
    ``,
    `Project: ${project.name}`,
    `Question page id: ${questionPageId}`,
    `Question: ${questionTitle}`,
    ``,
    `SOURCE CONVERSATION`,
    `- id: ${sourcePage.id}`,
    `- title: ${sourcePage.title}`,
    sourceConversationExcerpt ? `- body excerpt:\n${sourceConversationExcerpt}` : `- body excerpt: (empty)`,
    ``,
    `LOCAL EVIDENCE`,
    evidenceContext,
    ``,
    `Return markdown only. No code fences. No top-level heading.`,
    `Use exactly this structure:`,
    `### Provisional Answer`,
    `1-3 short paragraphs that answer the question only as far as the local evidence supports.`,
    `### Evidence Used`,
    `- one bullet per source actually used, using [[page/id]] when available`,
    `### Gaps / Uncertainty`,
    `- note what remains unclear or unverified`,
    `If evidence is weak, say so directly instead of filling gaps.`,
  ].join("\n");

  try {
    const response = await getAnthropicClient().messages.create({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 1400,
      messages: [{ role: "user", content: prompt }],
    });
    const answer = String(response.content[0]?.text || "").replace(/\r\n/g, "\n").trim();
    if (!answer || answer.length < 60) {
      throw new Error(`Question answer generation returned empty output for ${questionPageId}`);
    }
    validateGeneratedQuestionAnswer(answer, questionPageId);
    return answer;
  } catch (error) {
    console.warn(`[question-answer] fallback for ${project.name}/${questionPageId}: ${error.message}`);
    return buildFallbackQuestionAnswer({
      questionTitle,
      sourcePage,
      evidenceMatches,
      evidencePages,
    });
  }
}

function validateGeneratedQuestionAnswer(answer, questionPageId) {
  const normalized = String(answer || "").replace(/\r\n/g, "\n").trim();
  const requiredHeadings = [
    "### Provisional Answer",
    "### Evidence Used",
    "### Gaps / Uncertainty",
  ];

  if (!normalized) {
    throw new Error(`Question answer generation returned malformed output for ${questionPageId}: empty response`);
  }

  const lines = normalized.split("\n");
  const headingLines = lines.filter((line) => /^#{1,6}\s+/.test(line));
  const firstMeaningfulLine = lines.find((line) => line.trim());

  if (firstMeaningfulLine !== requiredHeadings[0]) {
    throw new Error(`Question answer generation returned malformed output for ${questionPageId}: missing provisional answer heading`);
  }

  if (headingLines.length !== requiredHeadings.length || !requiredHeadings.every((heading, index) => headingLines[index] === heading)) {
    throw new Error(`Question answer generation returned malformed output for ${questionPageId}: expected exactly the required section headings`);
  }

  const headingIndexes = requiredHeadings.map((heading) => lines.indexOf(heading));
  if (headingIndexes.some((index) => index < 0) || !(headingIndexes[0] < headingIndexes[1] && headingIndexes[1] < headingIndexes[2])) {
    throw new Error(`Question answer generation returned malformed output for ${questionPageId}: section order was invalid`);
  }

  const sectionBodies = [
    lines.slice(headingIndexes[0] + 1, headingIndexes[1]).join("\n").trim(),
    lines.slice(headingIndexes[1] + 1, headingIndexes[2]).join("\n").trim(),
    lines.slice(headingIndexes[2] + 1).join("\n").trim(),
  ];

  if (sectionBodies.some((section) => !section)) {
    throw new Error(`Question answer generation returned malformed output for ${questionPageId}: one or more sections were empty`);
  }
}

function buildFallbackQuestionAnswer({
  questionTitle,
  sourcePage,
  evidenceMatches,
  evidencePages,
}) {
  const sourceSummary = summarizeQuestionSourceConversation(sourcePage?.body || "");
  const topEvidence = evidencePages.slice(0, 3).map((page) => {
    const match = evidenceMatches.find((item) => item.id === page.id);
    return {
      id: page.id,
      title: page.title,
      category: page.category,
      reasons: match?.reasons || [],
    };
  });

  const answerParagraphs = [
    sourceSummary
      ? `The source conversation frames this as an open operational question: ${sourceSummary}`
      : `The source conversation raises this question directly, but the local material does not yet contain a full settled answer.`,
    topEvidence.length
      ? `The strongest local support currently comes from ${formatQuestionEvidenceList(topEvidence)}. Taken together, these pages suggest the answer should be grounded in explicit capability routing, repeatable handoff patterns, and evaluation criteria rather than a one-model default.`
      : `No strong local evidence pages were matched yet, so this answer should be treated as a placeholder until more linked material is added.`,
  ];

  const evidenceLines = topEvidence.length
    ? topEvidence.map((item) => `- [[${item.id}]] (${item.category})${item.reasons.length ? ` - ${item.reasons.join("; ")}` : ""}`)
    : [`- [[${sourcePage.id}]] - source conversation only; no stronger local evidence matches yet.`];

  const gapLines = [
    topEvidence.length < 2
      ? "- Evidence is still sparse; add more linked local notes or evaluation pages before treating this as settled."
      : "- The current evidence points in a direction, but it does not yet define one final canonical policy.",
    `- The question "${questionTitle}" may need a later refresh if new local pages are linked from the conversation.`,
  ];

  return [
    "### Provisional Answer",
    ...answerParagraphs,
    "",
    "### Evidence Used",
    ...evidenceLines,
    "",
    "### Gaps / Uncertainty",
    ...gapLines,
  ].join("\n");
}

function summarizeQuestionSourceConversation(body) {
  const summarySection = extractMarkdownSection(body, "Summary");
  const preferredText = summarySection || extractLeadingMarkdownParagraphs(body);
  const normalized = String(preferredText || "")
    .replace(/\r\n/g, "\n")
    .replace(/^#.*$/gm, "")
    .replace(/^\s*[-*]\s+/gm, "")
    .replace(/\[\[([^[\]]+)\]\]/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) {
    return "";
  }
  const sentences = normalized.match(/[^.!?]+[.!?]?/g) || [];
  return sentences
    .map((sentence) => sentence.trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(" ")
    .slice(0, 320);
}

function extractMarkdownSection(body, title) {
  const normalizedBody = String(body || "").replace(/\r\n/g, "\n");
  const sectionPattern = new RegExp(`^##\\s+${escapeRegExp(title)}\\s*$([\\s\\S]*?)(?=^##\\s+|\\Z)`, "mi");
  const match = sectionPattern.exec(normalizedBody);
  return match ? String(match[1] || "").trim() : "";
}

function extractLeadingMarkdownParagraphs(body) {
  const normalizedBody = String(body || "").replace(/\r\n/g, "\n");
  const lines = normalizedBody
    .split("\n")
    .map((line) => line.trimEnd());
  const kept = [];
  for (const line of lines) {
    if (!line.trim()) {
      if (kept.length) {
        kept.push("");
      }
      continue;
    }
    if (/^#/.test(line)) {
      continue;
    }
    if (/^##\s+/.test(line)) {
      break;
    }
    kept.push(line);
    if (kept.filter(Boolean).length >= 6) {
      break;
    }
  }
  return kept.join("\n").trim();
}

function formatQuestionEvidenceList(items) {
  const labels = items.map((item) => `[[${item.id}]]`);
  if (labels.length <= 1) {
    return labels[0] || "the source conversation alone";
  }
  if (labels.length === 2) {
    return `${labels[0]} and ${labels[1]}`;
  }
  return `${labels.slice(0, -1).join(", ")}, and ${labels[labels.length - 1]}`;
}

async function runAutoSummarizePass() {
  const projects = loadProjects();
  for (const project of projects) {
    try {
      const index = buildProjectIndex(project);
      const queue = index.pages
        .filter((page) => pageNeedsAutoSummarize(page, index))
        // prioritize most recently connected pages first
        .sort((a, b) => getPageConnectionMtimeMs(b, index) - getPageConnectionMtimeMs(a, index))
        .slice(0, AUTO_SUMMARIZE_MAX_PER_PASS);

      if (queue.length === 0) continue;
      console.log(`[auto-summarize] ${project.name}: ${queue.length} page(s) to refresh`);

      const summary = { applied: [], failed: [] };

      for (const page of queue) {
        try {
          const { nextRaw } = await autoSummarizePage(project, page, index);
          const result = await writeCoordinator.submit({
            project: project.name,
            source: "background-auto-summarize",
            priority: "background-auto-summarize",
            targetPaths: [page.filePath],
            expectedMtimes: buildExpectedMtimes([[page.filePath, page.mtimeMs]]),
            execute: async () => {
              fs.writeFileSync(page.filePath, nextRaw, "utf8");
              console.log(`[auto-summarize] updated ${project.name}/${page.id}`);
              return {
                pageId: page.id,
                path: page.filePath,
              };
            },
          });
          assertWriteApplied(result);
          summary.applied.push({
            pageId: page.id,
            filePath: page.filePath,
            relativePath: normalizeWatcherReceiptRelativePath(project, page.filePath),
          });
          // small pause between API calls
          await new Promise((resolve) => setTimeout(resolve, 1200));
        } catch (err) {
          console.error(`[auto-summarize] failed ${project.name}/${page.id}: ${err.message}`);
          summary.failed.push({ pageId: page.id, reason: err.message });
        }
      }

      if (summary.applied.length > 0) {
        await writeAutoSummarizeReceipt(project, summary);
      }
    } catch (err) {
      console.error(`[auto-summarize] project ${project.name} error: ${err.message}`);
    }
  }
}

function scheduleAutoSummarize() {
  // Run once shortly after startup (5 min delay to let server settle), then hourly
  setTimeout(async () => {
    await runAutoSummarizePass();
    setInterval(runAutoSummarizePass, AUTO_SUMMARIZE_INTERVAL_MS);
  }, 5 * 60 * 1000);
}

function runCodexTask(cwd, args) {
  return new Promise((resolve, reject) => {
    let output = "";
    const child = spawn(CODEX_RUNTIME.command, [...CODEX_RUNTIME.argsPrefix, ...args], {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });

    child.on("error", (error) => {
      reject(error);
    });

    child.on("close", (code) => {
      if (code === 0) {
        resolve(output);
        return;
      }
      reject(new Error(`Codex exited with status ${code}\n${output}`));
    });
  });
}

async function savePage(project, payload) {
  const pageId = String(payload.id || "");
  const content = String(payload.content || "");
  if (!pageId) {
    throw httpError(400, "Page id is required");
  }

  const index = buildProjectIndex(project);
  const page = index.byId.get(pageId);
  if (!page) {
    throw httpError(404, "Page not found");
  }

  const result = await writeCoordinator.submit({
    project: project.name,
    source: "human-ui-save",
    priority: "human-ui-save",
    targetPaths: [page.filePath],
    expectedMtimes: buildExpectedMtimes([[page.filePath, payload.expectedMtimeMs]]),
    execute: async () => {
      fs.writeFileSync(page.filePath, content.replace(/\r\n/g, "\n"));
      return {
        pageId,
        path: page.filePath,
      };
    },
  });
  assertWriteApplied(result);
  return {
    ok: true,
    pageId,
    path: page.filePath,
  };
}

async function deletePage(project, payload) {
  const pageId = String(payload.id || "");
  if (!pageId) {
    throw httpError(400, "Page id is required");
  }

  const index = buildProjectIndex(project);
  const page = index.byId.get(pageId);
  if (!page) {
    throw httpError(404, "Page not found");
  }

  const result = await writeCoordinator.submit({
    project: project.name,
    source: "human-ui-delete",
    priority: "human-ui-save",
    targetPaths: [page.filePath],
    expectedMtimes: buildExpectedMtimes([[page.filePath, payload.expectedMtimeMs]]),
    execute: async () => {
      fs.unlinkSync(page.filePath);
      return {
        pageId,
        path: page.filePath,
      };
    },
  });
  assertWriteApplied(result);
  return {
    ok: true,
    pageId,
    path: page.filePath,
  };
}

async function updatePersonProfile(project, payload) {
  const pageId = String(payload.id || "").trim();
  if (!pageId) {
    throw httpError(400, "Page id is required");
  }

  const index = buildProjectIndex(project);
  const page = index.byId.get(pageId);
  if (!page) {
    throw httpError(404, "Page not found");
  }
  if (page.category !== "people") {
    throw httpError(400, "Structured profile editing only applies to people pages");
  }

  const raw = fs.readFileSync(page.filePath, "utf8").replace(/\r\n/g, "\n");
  const parsed = matter(raw);
  const nextData = applyPersonProfilePayload(parsed.data, payload);

  const updatedPage = {
    ...page,
    frontmatter: normalizeFrontmatter(nextData),
  };
  const syncedContent = syncPersonBackgroundSection(updatedPage, parsed.content.trim(), { includeNote: false });
  const nextRaw = matter.stringify(`${syncedContent.trimEnd()}\n`, nextData).replace(/\r\n/g, "\n");
  const result = await writeCoordinator.submit({
    project: project.name,
    source: "human-ui-structured-edit",
    priority: "human-ui-structured-edit",
    targetPaths: [page.filePath],
    expectedMtimes: buildExpectedMtimes([[page.filePath, payload.expectedMtimeMs ?? page.mtimeMs]]),
    execute: async () => {
      fs.writeFileSync(page.filePath, nextRaw);
      return {
        pageId,
        path: page.filePath,
      };
    },
  });
  assertWriteApplied(result);

  return {
    ok: true,
    pageId,
    path: page.filePath,
  };
}

function applyPersonProfilePayload(existingData, payload) {
  const nextData = { ...existingData };
  const fieldEntries = [
    ["relationship", payload.relationship],
    ["status", payload.status],
    ["first_heard", payload.first_heard],
    ["how_heard", payload.how_heard],
    ["first_met", payload.first_met],
    ["where_met", payload.where_met],
    ["nationality", payload.nationality],
    ["birthday", payload.birthday],
    ["profession", payload.profession],
    ["website", payload.website],
    ["data_source", payload.data_source],
  ];

  for (const [key, rawValue] of fieldEntries) {
    const value = String(rawValue || "").trim();
    if (value) {
      nextData[key] = value;
    } else {
      delete nextData[key];
    }
  }

  const languages = parseProfileLanguages(payload.languages);
  if (languages.length) {
    nextData.languages = languages;
  } else {
    delete nextData.languages;
  }

  if (Object.prototype.hasOwnProperty.call(payload, "aliases")) {
    const aliases = parseAliasesInput(payload.aliases);
    if (aliases.length) {
      nextData.aliases = aliases;
    } else {
      delete nextData.aliases;
    }
  }

  return nextData;
}

async function updatePageAliases(project, payload) {
  const pageId = String(payload.id || "").trim();
  if (!pageId) {
    throw httpError(400, "Page id is required");
  }

  const index = buildProjectIndex(project);
  const page = index.byId.get(pageId);
  if (!page) {
    throw httpError(404, "Page not found");
  }

  const raw = fs.readFileSync(page.filePath, "utf8").replace(/\r\n/g, "\n");
  const parsed = matter(raw);
  const nextData = { ...parsed.data };
  const aliases = parseAliasesInput(payload.aliases, page);

  if (aliases.length) {
    nextData.aliases = aliases;
  } else {
    delete nextData.aliases;
  }

  const nextRaw = matter.stringify(parsed.content.trimEnd() ? `${parsed.content.trimEnd()}\n` : "", nextData).replace(/\r\n/g, "\n");
  const result = await writeCoordinator.submit({
    project: project.name,
    source: "human-ui-structured-edit",
    priority: "human-ui-structured-edit",
    targetPaths: [page.filePath],
    expectedMtimes: buildExpectedMtimes([[page.filePath, payload.expectedMtimeMs ?? page.mtimeMs]]),
    execute: async () => {
      fs.writeFileSync(page.filePath, nextRaw);
      return {
        pageId,
        aliases,
        path: page.filePath,
      };
    },
  });
  assertWriteApplied(result);

  return {
    ok: true,
    pageId,
    aliases,
    path: page.filePath,
  };
}

async function enrichPersonProfileFromWebsite(project, payload) {
  const pageId = String(payload.id || "").trim();
  const website = String(payload.website || "").trim();
  if (!pageId) {
    throw httpError(400, "Page id is required");
  }
  if (!website) {
    throw httpError(400, "Website is required");
  }
  if (!/^https?:\/\//i.test(website)) {
    throw httpError(400, "Website must start with http:// or https://");
  }

  const index = buildProjectIndex(project);
  const page = index.byId.get(pageId);
  if (!page) {
    throw httpError(404, "Page not found");
  }
  if (page.category !== "people") {
    throw httpError(400, "Website enrichment only applies to people pages");
  }

  const raw = fs.readFileSync(page.filePath, "utf8").replace(/\r\n/g, "\n");
  const parsed = matter(raw);
  const importedWebsite = await buildImportedUrlSection(website);
  const extracted = await extractProfileFieldsFromWebsite(project, page, website, importedWebsite);
  const mergedPayload = {
    relationship: String(extracted.relationship || parsed.data.relationship || "").trim(),
    status: String(extracted.status || parsed.data.status || "").trim(),
    first_heard: String(extracted.first_heard || parsed.data.first_heard || "").trim(),
    how_heard: String(extracted.how_heard || parsed.data.how_heard || "").trim(),
    first_met: String(extracted.first_met || parsed.data.first_met || "").trim(),
    where_met: String(extracted.where_met || parsed.data.where_met || "").trim(),
    nationality: String(extracted.nationality || parsed.data.nationality || "").trim(),
    birthday: String(extracted.birthday || parsed.data.birthday || "").trim(),
    profession: String(extracted.profession || parsed.data.profession || "").trim(),
    languages: Array.isArray(extracted.languages) && extracted.languages.length
      ? extracted.languages.join(", ")
      : Array.isArray(parsed.data.languages)
        ? parsed.data.languages.join(", ")
        : String(parsed.data.languages || "").trim(),
    website,
    data_source: String(extracted.data_source || parsed.data.data_source || "website import").trim(),
  };

  const nextData = applyPersonProfilePayload(parsed.data, mergedPayload);
  const updatedPage = {
    ...page,
    frontmatter: normalizeFrontmatter(nextData),
  };
  const syncedContent = syncPersonBackgroundSection(updatedPage, parsed.content.trim(), { includeNote: false });
  const nextRaw = matter.stringify(`${syncedContent.trimEnd()}\n`, nextData).replace(/\r\n/g, "\n");
  const result = await writeCoordinator.submit({
    project: project.name,
    source: "browser-ai-edit",
    priority: "browser-ai-edit",
    targetPaths: [page.filePath],
    expectedMtimes: buildExpectedMtimes([[page.filePath, payload.expectedMtimeMs ?? page.mtimeMs]]),
    execute: async () => {
      fs.writeFileSync(page.filePath, nextRaw);
      return {
        pageId,
        path: page.filePath,
        website,
        extracted,
      };
    },
  });
  assertWriteApplied(result);

  return {
    ok: true,
    pageId,
    path: page.filePath,
    website,
    extracted,
  };
}

async function extractProfileFieldsFromWebsite(project, page, website, importedWebsite) {
  const prompt = [
    `You are extracting structured profile facts for a person page in an Obsidian vault.`,
    `Return JSON only. No markdown, no explanation.`,
    `Person page title: ${page.title}`,
    `Website URL: ${website}`,
    `Extract only facts supported by the website content below.`,
    `If a field is unknown, use an empty string. Use an array for languages.`,
    `Allowed keys exactly: relationship,status,first_heard,how_heard,first_met,where_met,nationality,birthday,profession,languages,data_source.`,
    `For birthday, prefer YYYY-MM-DD when the exact date is clearly known; otherwise use a human-readable partial string or empty string.`,
    `For data_source, use a short label like "personal website" or "company bio".`,
    `Do not invent relationship, first_met, or where_met from thin air.`,
    ``,
    importedWebsite.slice(0, 14000),
  ].join("\n");

  const output = await runCodexTask(project.path, [
    "exec",
    "--skip-git-repo-check",
    "--full-auto",
    "-C",
    project.path,
    "--",
    prompt,
  ]);
  const parsed = parseJsonObjectFromText(output);
  return {
    relationship: String(parsed.relationship || "").trim(),
    status: String(parsed.status || "").trim(),
    first_heard: String(parsed.first_heard || "").trim(),
    how_heard: String(parsed.how_heard || "").trim(),
    first_met: String(parsed.first_met || "").trim(),
    where_met: String(parsed.where_met || "").trim(),
    nationality: String(parsed.nationality || "").trim(),
    birthday: String(parsed.birthday || "").trim(),
    profession: String(parsed.profession || "").trim(),
    languages: Array.isArray(parsed.languages)
      ? parsed.languages.map((item) => String(item || "").trim()).filter(Boolean)
      : [],
    data_source: String(parsed.data_source || "").trim(),
  };
}

function parseProfileLanguages(value) {
  const raw = String(value || "").trim();
  if (!raw) {
    return [];
  }
  return raw
    .split(/\r?\n|,/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseAliasesInput(value, page = null) {
  const aliases = normalizeAliasesValue(value);
  if (!page) {
    return aliases;
  }

  const excluded = new Set([
    normalizeAliasLookupKey(page.title),
    normalizeAliasLookupKey(page.slug),
    normalizeAliasLookupKey(page.id),
  ].filter(Boolean));

  return aliases.filter((alias) => !excluded.has(normalizeAliasLookupKey(alias)));
}

function parseJsonObjectFromText(text) {
  const raw = String(text || "").trim();
  if (!raw) {
    throw new Error("No JSON returned");
  }

  try {
    return JSON.parse(raw);
  } catch (_error) {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start !== -1 && end !== -1 && end > start) {
      return JSON.parse(raw.slice(start, end + 1));
    }
    throw new Error("Could not parse JSON from website enrichment output");
  }
}

function extractJsonObjectsFromText(text) {
  const raw = String(text || "");
  const objects = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];

    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char === "\"") {
        inString = false;
      }
      continue;
    }

    if (char === "\"") {
      inString = true;
      continue;
    }
    if (char === "{") {
      if (depth === 0) {
        start = index;
      }
      depth += 1;
      continue;
    }
    if (char === "}") {
      if (depth === 0) {
        continue;
      }
      depth -= 1;
      if (depth === 0 && start !== -1) {
        objects.push(raw.slice(start, index + 1));
        start = -1;
      }
    }
  }

  return objects;
}

function parseProjectConfigAiFillResponse(text, field) {
  const raw = String(text || "").trim();
  if (!raw) {
    throw new Error("No AI fill output returned");
  }

  const candidates = [raw, ...extractJsonObjectsFromText(raw)];
  for (const candidate of candidates) {
    let parsed = null;
    try {
      parsed = JSON.parse(candidate);
    } catch (_error) {
      continue;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      continue;
    }

    if (typeof parsed.value === "string" && String(parsed.field || "").trim() === field) {
      return parsed.value.trim();
    }
    if (typeof parsed[field] === "string") {
      return parsed[field].trim();
    }
  }

  throw new Error(`Could not parse AI fill JSON for ${field}`);
}

async function addPageSectionLink(project, payload) {
  const pageId = String(payload.id || "").trim();
  const section = String(payload.section || "").trim();
  const targetId = String(payload.targetId || "").trim();
  const note = String(payload.note || "").trim().replace(/\s+/g, " ");

  if (!pageId) {
    throw httpError(400, "Page id is required");
  }
  if (!section) {
    throw httpError(400, "Section is required");
  }
  if (!targetId) {
    throw httpError(400, "Target page is required");
  }

  const index = buildProjectIndex(project);
  const page = index.byId.get(pageId);
  if (!page) {
    throw httpError(404, "Page not found");
  }

  const targetPage = index.byId.get(targetId);
  if (!targetPage) {
    throw httpError(404, "Target page not found");
  }

  const storedTarget = buildStoredWikiTarget(index, targetPage);
  const bullet = `- [[${storedTarget}]]${note ? ` — ${note}` : ""}`;
  const original = fs.readFileSync(page.filePath, "utf8").replace(/\r\n/g, "\n");
  const updated = appendBulletToMarkdownSection(original, section, bullet, targetPage);

  const reciprocal = buildReciprocalSectionLink(project, index, page, section, targetPage);
  const result = await writeCoordinator.submit({
    project: project.name,
    source: "human-ui-structured-edit",
    priority: "human-ui-structured-edit",
    targetPaths: reciprocal ? [page.filePath, targetPage.filePath] : [page.filePath],
    expectedMtimes: buildExpectedMtimes([
      [page.filePath, payload.expectedMtimeMs ?? page.mtimeMs],
      [targetPage.filePath, targetPage.mtimeMs],
    ]),
    execute: async () => {
      if (updated.content !== original) {
        fs.writeFileSync(page.filePath, updated.content);
      }

      if (reciprocal) {
        const targetOriginal = fs.readFileSync(targetPage.filePath, "utf8").replace(/\r\n/g, "\n");
        const targetUpdated = appendBulletToMarkdownSection(
          targetOriginal,
          reciprocal.section,
          reciprocal.bullet,
          page
        );
        if (targetUpdated.content !== targetOriginal) {
          fs.writeFileSync(targetPage.filePath, targetUpdated.content);
        }
      }

      return {
        pageId,
        targetId,
        section: updated.section,
        alreadyExists: updated.alreadyExists,
        reciprocalApplied: Boolean(reciprocal),
        reciprocalSection: reciprocal?.section || "",
        path: page.filePath,
      };
    },
  });
  assertWriteApplied(result);

  return {
    ok: true,
    pageId,
    targetId,
    section: updated.section,
    alreadyExists: updated.alreadyExists,
    reciprocalApplied: Boolean(reciprocal),
    reciprocalSection: reciprocal?.section || "",
    path: page.filePath,
  };
}

async function buildImportedUrlSection(url) {
  const bundle = await buildImportedUrlBundle(url);
  return bundle.text;
}

function getImportedUrlFetchTarget(url) {
  const raw = String(url || "").trim();
  if (!raw) {
    return raw;
  }

  try {
    const parsed = new URL(raw);
    const hostname = String(parsed.hostname || "").toLowerCase().replace(/^www\./, "");
    const driveViewMatch = parsed.pathname.match(/^\/file\/d\/([^/?#]+)\/view$/i);
    if (hostname === "drive.google.com" && driveViewMatch) {
      return `https://drive.google.com/uc?export=download&id=${encodeURIComponent(driveViewMatch[1])}`;
    }
    return parsed.toString();
  } catch (_error) {
    return raw;
  }
}

function getImportedPdfResponseFileName(response, originalUrl, fetchTarget) {
  const contentDisposition = String(response?.headers?.get?.("content-disposition") || "").trim();
  const dispositionMatch =
    contentDisposition.match(/filename\*=UTF-8''([^;]+)/i) ||
    contentDisposition.match(/filename="?([^\";]+)"?/i);
  if (dispositionMatch) {
    const decoded = decodeURIComponent(String(dispositionMatch[1] || "").trim()).replace(/^["']|["']$/g, "");
    if (decoded) {
      return decoded.toLowerCase().endsWith(".pdf") ? decoded : `${decoded}.pdf`;
    }
  }

  try {
    const parsedOriginal = new URL(String(originalUrl || ""));
    const driveViewMatch = parsedOriginal.pathname.match(/^\/file\/d\/([^/?#]+)\/view$/i);
    if (String(parsedOriginal.hostname || "").toLowerCase().replace(/^www\./, "") === "drive.google.com" && driveViewMatch) {
      return `${driveViewMatch[1]}.pdf`;
    }
  } catch (_error) {
    // Ignore and continue to generic URL-derived names.
  }

  for (const candidate of [response?.url, fetchTarget, originalUrl]) {
    try {
      const parsed = new URL(String(candidate || ""));
      const base = path.basename(parsed.pathname || "");
      if (base && !["view", "uc"].includes(base.toLowerCase())) {
        return base.toLowerCase().endsWith(".pdf") ? base : `${base}.pdf`;
      }
    } catch (_error) {
      continue;
    }
  }

  return "imported.pdf";
}

function isImportedPdfResponse(response, originalUrl, fetchTarget) {
  const contentType = String(response?.headers?.get?.("content-type") || "").toLowerCase();
  if (contentType.includes("application/pdf")) {
    return true;
  }

  if (!contentType.includes("application/octet-stream")) {
    return false;
  }

  const contentDisposition = String(response?.headers?.get?.("content-disposition") || "").toLowerCase();
  if (contentDisposition.includes(".pdf")) {
    return true;
  }

  for (const candidate of [response?.url, fetchTarget, originalUrl]) {
    try {
      const parsed = new URL(String(candidate || ""));
      if ((parsed.pathname || "").toLowerCase().endsWith(".pdf")) {
        return true;
      }
    } catch (_error) {
      continue;
    }
  }

  return false;
}

async function buildImportedUrlBundle(url) {
  if (isYouTubeUrl(url)) {
    return buildImportedYouTubeBundle(url);
  }

  try {
    const fetchTarget = getImportedUrlFetchTarget(url);
    const response = await fetch(fetchTarget);
    if (!response.ok) {
      throw new Error(`${response.status} ${response.statusText}`);
    }

    if (isImportedPdfResponse(response, url, fetchTarget)) {
      const fileName = getImportedPdfResponseFileName(response, url, fetchTarget);
      const pdfText = extractUploadedFileTextFromBuffer(
        fileName,
        Buffer.from(await response.arrayBuffer()),
        url
      );
      return {
        text: `\n## Imported URL\n\nSource: ${url}\n\n${fileName ? `File: ${fileName}\n\n` : ""}${pdfText}\n`,
        metadata: {
          url,
          title: fileName.replace(/\.pdf$/i, ""),
          description: "",
          publishedAt: "",
        },
      };
    }

    const html = await response.text();
    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    const publishedAt =
      extractMetaProperty(html, "article:published_time") ||
      extractMetaProperty(html, "og:updated_time") ||
      extractMetaItemProp(html, "datePublished") ||
      "";
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 4000);

    return {
      text: `\n## Imported URL\n\nSource: ${url}\n\n${titleMatch ? `Title: ${titleMatch[1].trim()}\n\n` : ""}${publishedAt ? `Published: ${publishedAt}\n\n` : ""}${text}\n`,
      metadata: {
        url,
        title: titleMatch ? titleMatch[1].trim() : "",
        description: "",
        publishedAt: normalizeImportedDate(publishedAt),
      },
    };
  } catch (error) {
    return {
      text: `\n## Imported URL\n\nSource: ${url}\n\nImport failed: ${error.message}\n`,
      metadata: { url, title: "", description: "", publishedAt: "" },
    };
  }
}

async function buildImportedYouTubeBundle(url) {
  try {
    const metadata = await fetchYouTubeTranscriptBundle(url);
    const transcriptMetaBlock = metadata.transcript
      ? `Transcript status: fetched (${metadata.transcript.length} chars)\n\n`
      : "Transcript status: unavailable\n\n";
    const transcriptBlock = metadata.transcript
      ? `Transcript:\n${metadata.transcript.slice(0, 12000)}\n\n`
      : "";
    const summaryBlock = metadata.summary
      ? `Transcript Summary:\n${metadata.summary}\n\n`
      : "";

    return {
      text: (
        `\n## Imported YouTube\n\n` +
        `Source: ${url}\n\n` +
        (metadata.title ? `Title: ${metadata.title}\n\n` : "") +
        (metadata.channel ? `Channel: ${metadata.channel}\n\n` : "") +
        (metadata.publishedAt ? `Published: ${metadata.publishedAt}\n\n` : "") +
        (metadata.description ? `Description: ${metadata.description}\n\n` : "") +
        transcriptMetaBlock +
        summaryBlock +
        transcriptBlock +
        (!summaryBlock && !transcriptBlock ? "Transcript unavailable.\n" : "")
      ),
      metadata: {
        url,
        title: metadata.title || "",
        description: metadata.description || "",
        publishedAt: normalizeImportedDate(metadata.publishedAt),
      },
    };
  } catch (error) {
    return {
      text: `\n## Imported YouTube\n\nSource: ${url}\n\nImport failed: ${error.message}\n`,
      metadata: { url, title: "", description: "", publishedAt: "" },
    };
  }
}

async function buildPrimarySourceContext(project) {
  if (!project.primaryUrl) {
    return null;
  }

  const cacheKey = normalizeExternalUrl(project.primaryUrl) || project.primaryUrl;
  const cached = primarySourceCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < 30 * 60 * 1000) {
    return cached.data;
  }

  try {
    const data = await refreshPrimarySourceContext(project);
    primarySourceCache.set(cacheKey, {
      fetchedAt: Date.now(),
      data,
    });
    return data;
  } catch (error) {
    if (cached?.data) {
      return cached.data;
    }
    throw error;
  }
}

function getHomePrimarySourceContext(project) {
  if (!project.primaryUrl) {
    return null;
  }

  const cacheKey = normalizeExternalUrl(project.primaryUrl) || project.primaryUrl;
  const cached = primarySourceCache.get(cacheKey);
  if (cached) {
    if (Date.now() - cached.fetchedAt >= 30 * 60 * 1000) {
      void refreshPrimarySourceContext(project).catch((error) => {
        console.warn(`[home-context] canonical source refresh skipped for ${project.name}: ${error.message}`);
      });
    }
    return cached.data;
  }

  void refreshPrimarySourceContext(project).catch((error) => {
    console.warn(`[home-context] canonical source warmup skipped for ${project.name}: ${error.message}`);
  });
  return null;
}

async function refreshPrimarySourceContext(project) {
  const cacheKey = normalizeExternalUrl(project.primaryUrl) || project.primaryUrl;
  const inflight = primarySourceInflight.get(cacheKey);
  if (inflight) {
    return inflight;
  }

  const task = (async () => {
    const data = await fetchPrimarySourceContext(project);
    primarySourceCache.set(cacheKey, {
      fetchedAt: Date.now(),
      data,
    });
    return data;
  })();

  primarySourceInflight.set(cacheKey, task);
  try {
    return await task;
  } finally {
    primarySourceInflight.delete(cacheKey);
  }
}

async function fetchPrimarySourceContext(project) {
  const response = await fetch(project.primaryUrl, {
    signal: AbortSignal.timeout(3500),
    headers: {
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9",
    },
  });
  if (!response.ok) {
    throw new Error(`Canonical source returned ${response.status}`);
  }

  const html = await response.text();
  const index = buildProjectIndex(project);
  const schemaEvent = extractSchemaEvent(html);
  const description = extractMetaContent(html, "description") || project.primarySummary || "";
  const ogTitle = extractMetaProperty(html, "og:title");
  const ogImage = extractMetaProperty(html, "og:image");
  const venueName = extractFirstMatch(html, /<h2[^>]*>([^<]*Hyatt Regency Miami[^<]*)<\/h2>/i);
  const mapUrl = absolutizeUrl(project.primaryUrl, extractLabeledHref(html, "Map"));
  const venueUrl = absolutizeUrl(project.primaryUrl, extractLabeledHref(html, "Venue Website"));
  const speakerNames = extractConferenceSpeakerNames(html);
  const speakerMatches = speakerNames.map((speaker) => matchConferenceSpeaker(index, speaker));
  const matchedSpeakers = speakerMatches.filter((speaker) => speaker.localPeople.length || speaker.supportingPages.length);
  const unmatchedSpeakers = speakerMatches.filter((speaker) => !speaker.localPeople.length && !speaker.supportingPages.length);

  return {
    url: project.primaryUrl,
    title: ogTitle || extractHtmlTitle(html) || project.primaryLabel || "Canonical source",
    description,
    summary: schemaEvent?.description || description || project.primarySummary || "",
    imageUrl: ogImage || "",
    accent: project.genre === "event" ? "conference" : "default",
    startDate: schemaEvent?.startDate || "",
    endDate: schemaEvent?.endDate || "",
    dateLabel: buildDateLabel(schemaEvent?.startDate, schemaEvent?.endDate),
    locationLabel: buildLocationLabel(schemaEvent),
    venueName,
    venueUrl,
    mapUrl,
    speakerCount: speakerNames.length,
    speakerMatches,
    matchedSpeakers,
    unmatchedSpeakers,
  };
}

function extractSchemaEvent(html) {
  const matches = Array.from(html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi));
  for (const match of matches) {
    try {
      const parsed = JSON.parse(match[1]);
      if (parsed && (parsed["@type"] === "Event" || (Array.isArray(parsed["@type"]) && parsed["@type"].includes("Event")))) {
        return parsed;
      }
    } catch (_error) {
      continue;
    }
  }
  return null;
}

function extractHtmlTitle(html) {
  return extractFirstMatch(html, /<title[^>]*>([^<]+)<\/title>/i);
}

function isYouTubeUrl(value) {
  const url = String(value || "").trim();
  return /^https?:\/\/(?:www\.)?(?:youtube\.com|youtu\.be)\//i.test(url);
}

async function fetchYouTubeTranscriptBundle(url) {
  const response = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9",
    },
  });
  if (!response.ok) {
    throw new Error(`YouTube returned ${response.status}`);
  }

  const html = await response.text();
  const title = extractMetaProperty(html, "og:title") || extractHtmlTitle(html).replace(/\s+-\s+YouTube$/i, "");
  const description = extractMetaProperty(html, "og:description") || extractMetaContent(html, "description");
  const channel = extractMetaItemProp(html, "author") || extractMetaProperty(html, "og:site_name");
  const publishedAt =
    extractMetaItemProp(html, "datePublished") ||
    extractMetaProperty(html, "video:release_date") ||
    "";
  const helperTranscript = fetchYouTubeTranscriptViaPython(url);
  const captionTracks = helperTranscript ? [] : extractYouTubeCaptionTracks(html);
  let captionTranscript = helperTranscript;
  if (!captionTranscript && captionTracks.length) {
    try {
      captionTranscript = await fetchYouTubeTranscriptText(captionTracks);
    } catch (_error) {
      captionTranscript = "";
    }
  }
  const skillBundle = captionTranscript ? null : fetchYouTubeTranscriptViaSkill(url);
  const transcript = captionTranscript || String(skillBundle?.transcript || "").trim();
  const resolvedTitle = title || String(skillBundle?.title || "").trim();

  return {
    title: resolvedTitle,
    channel: channel || String(skillBundle?.channel || "").trim(),
    description: description || String(skillBundle?.description || "").trim(),
    publishedAt: publishedAt || String(skillBundle?.publishedAt || "").trim(),
    transcript,
    summary: buildTranscriptSummary(transcript, resolvedTitle),
  };
}

function fetchYouTubeTranscriptViaPython(url) {
  if (!fs.existsSync(YOUTUBE_TRANSCRIPT_SCRIPT)) {
    return "";
  }

  try {
    const result = spawnSyncOrThrow("python3", [YOUTUBE_TRANSCRIPT_SCRIPT, url]);
    const payload = JSON.parse(String(result.stdout || "{}"));
    return String(payload.transcript || "").trim();
  } catch (_error) {
    return "";
  }
}

function fetchYouTubeTranscriptViaSkill(url) {
  if (!fs.existsSync(YOUTUBE_TRANSCRIPT_SKILL_SCRIPT)) {
    return null;
  }

  try {
    const result = spawnSyncOrThrow("python3", [YOUTUBE_TRANSCRIPT_SKILL_SCRIPT, url]);
    const payload = JSON.parse(String(result.stdout || "{}"));
    return payload && typeof payload === "object" ? payload : null;
  } catch (_error) {
    return null;
  }
}

function extractMetaItemProp(html, itemprop) {
  const pattern = new RegExp(`<meta[^>]+itemprop=["']${escapeRegExp(itemprop)}["'][^>]+content=["']([^"']+)["']`, "i");
  return extractFirstMatch(html, pattern);
}

function extractYouTubeCaptionTracks(html) {
  const match = String(html || "").match(/"captionTracks":(\[[\s\S]*?\])/i);
  if (!match) {
    return [];
  }

  try {
    const tracks = JSON.parse(match[1]);
    return Array.isArray(tracks) ? tracks : [];
  } catch (_error) {
    return [];
  }
}

async function fetchYouTubeTranscriptText(captionTracks) {
  const preferredTrack =
    captionTracks.find((track) => String(track.languageCode || "").toLowerCase().startsWith("en")) ||
    captionTracks[0];
  const baseUrl = String(preferredTrack?.baseUrl || "").trim();
  if (!baseUrl) {
    return "";
  }

  const response = await fetch(baseUrl);
  if (!response.ok) {
    throw new Error(`Transcript returned ${response.status}`);
  }

  const xml = await response.text();
  return extractTimedTextTranscript(xml);
}

function extractTimedTextTranscript(xml) {
  const segments = Array.from(
    String(xml || "").matchAll(/<text\b[^>]*>([\s\S]*?)<\/text>/gi),
    (match) => decodeHtmlEntities(stripHtmlTags(match[1]))
  )
    .map((segment) => segment.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  return segments.join(" ").trim();
}

function stripHtmlTags(value) {
  return String(value || "").replace(/<[^>]+>/g, " ");
}

function decodeHtmlEntities(value) {
  return String(value || "")
    .replace(/&#(\d+);/g, (_match, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_match, code) => String.fromCharCode(parseInt(code, 16)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function buildTranscriptSummary(transcript, title = "") {
  const normalizedTitle = normalizePersonName(title);
  const candidates = String(transcript || "")
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= 55 && sentence.length <= 320)
    .filter((sentence) => !looksLikeTranscriptFiller(sentence, normalizedTitle));

  const scored = candidates
    .map((sentence, index) => ({
      sentence,
      score: scoreTranscriptSentence(sentence, index, normalizedTitle),
    }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score);

  const picked = [];
  const seen = new Set();
  for (const entry of scored) {
    const key = normalizePersonName(entry.sentence);
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    picked.push(entry.sentence);
    if (picked.length === 4) {
      break;
    }
  }

  if (!picked.length) {
    return candidates.slice(0, 3).join(" ");
  }

  return picked.join(" ");
}

function normalizeImportedDate(value) {
  const raw = String(value || "").trim();
  if (!raw) {
    return "";
  }
  const isoMatch = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoMatch) {
    return isoMatch[1];
  }
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }
  return raw;
}

function describeProjectRecencyPolicy(project) {
  const bias = normalizeProjectRecencyBias(project.resourceRecencyBias || "");
  const windowDays = normalizeProjectRecencyWindowDays(project.resourceRecencyWindowDays);
  if (bias === "strongly-prefer-newer") {
    return `strongly prefer newer dated resources; even ${windowDays} days can materially change priority`;
  }
  if (bias === "prefer-newer") {
    return `prefer newer dated resources within roughly ${windowDays} days when claims differ`;
  }
  return "neutral; recency matters, but not as a strong override by default";
}

function buildRelatedKnowledgeContext(project, index, options) {
  return buildRelatedKnowledgeContextFromCandidates(collectRelatedKnowledgeCandidates(project, index, options));
}

function buildRelatedKnowledgeContextFromCandidates(contextItems) {
  const items = contextItems.slice(0, 8);
  if (!items.length) {
    return "";
  }
  return [
    "Related existing pages to compare against:",
    ...items.map((item) => {
      const parts = [
        `${item.id} (${item.category})`,
        `title="${item.title}"`,
        item.date ? `date=${item.date}` : "",
        item.url ? `url=${item.url}` : "",
        item.recencyNote ? `recency=${item.recencyNote}` : "",
        item.reason ? `reason=${item.reason}` : "",
      ].filter(Boolean);
      return `- ${parts.join(" | ")}`;
    }),
  ].join("\n");
}

function collectRelatedKnowledgeCandidates(project, index, options = {}) {
  const desiredCategories = new Set(["resources", "talks"]);
  if (!desiredCategories.has(String(options.category || "").trim())) {
    return [];
  }

  const related = new Map();
  const normalizedUrl = normalizeExternalUrl(options.url || "");
  const descriptiveText = [
    options.titleHint,
    options.sourceTitle,
    options.sourceDescription,
  ].filter(Boolean).join(" ");
  const peopleMatches = extractPeopleMentionMatches(index, descriptiveText);

  for (const candidate of index.pages) {
    if (!desiredCategories.has(candidate.category)) {
      continue;
    }

    const reasons = [];
    const candidateUrl = normalizeExternalUrl(candidate.frontmatter?.url || candidate.frontmatter?.source_url || "");
    if (normalizedUrl && candidateUrl && normalizedUrl === candidateUrl) {
      reasons.push("same source URL");
    }

    if (peopleMatches.length && (candidate.links.some((id) => peopleMatches.some((person) => person.id === id)) || peopleMatches.some((person) => pageMentionsPerson(candidate, person)))) {
      reasons.push(`same person: ${peopleMatches.map((person) => person.title).join(", ")}`);
    }

    if (!reasons.length) {
      continue;
    }

    const date = String(candidate.frontmatter?.date || candidate.frontmatter?.published || candidate.frontmatter?.created || "").trim();
    related.set(candidate.id, {
      id: candidate.id,
      category: candidate.category,
      title: candidate.title,
      date,
      url: candidateUrl,
      reason: reasons.join("; "),
      recencyNote: describeRelativeRecency(options.publishedAt, date, project),
    });
  }

  return Array.from(related.values())
    .sort((left, right) => String(right.date || "").localeCompare(String(left.date || "")));
}

function extractPeopleMentionMatches(index, text) {
  const haystack = normalizePersonName(text);
  if (!haystack) {
    return [];
  }

  return index.pages
    .filter((page) => page.category === "people")
    .filter((page) => personPageNames(page).some((name) => {
      const normalized = normalizePersonName(name);
      return normalized && haystack.includes(normalized);
    }));
}

function describeRelativeRecency(importedDate, candidateDate, project) {
  const left = normalizeImportedDate(importedDate);
  const right = normalizeImportedDate(candidateDate);
  if (!left || !right || !/^\d{4}-\d{2}-\d{2}$/.test(left) || !/^\d{4}-\d{2}-\d{2}$/.test(right)) {
    return "";
  }
  if (left === right) {
    return "same date";
  }

  const leftTime = Date.parse(`${left}T00:00:00Z`);
  const rightTime = Date.parse(`${right}T00:00:00Z`);
  if (!Number.isFinite(leftTime) || !Number.isFinite(rightTime)) {
    return "";
  }

  const deltaDays = Math.round((leftTime - rightTime) / (24 * 60 * 60 * 1000));
  const windowDays = normalizeProjectRecencyWindowDays(project.resourceRecencyWindowDays);
  if (deltaDays > 0) {
    return deltaDays <= windowDays
      ? `imported source is ${deltaDays} days newer`
      : `imported source is materially newer by ${deltaDays} days`;
  }
  return Math.abs(deltaDays) <= windowDays
    ? `imported source is ${Math.abs(deltaDays)} days older`
    : `imported source is materially older by ${Math.abs(deltaDays)} days`;
}

function looksLikeTranscriptFiller(sentence, normalizedTitle = "") {
  const value = normalizePersonName(sentence);
  if (!value) {
    return true;
  }

  if (normalizedTitle && value === normalizedTitle) {
    return true;
  }

  const fillerPatterns = [
    /\bhow yall doing\b/,
    /\bcan you stand up\b/,
    /\bscan that qr code\b/,
    /\bthats awesome\b/,
    /\bwhats up everybody\b/,
    /\bthank you for having me\b/,
    /\bwere on the clock\b/,
    /\bmusic\b/,
    /\bcomputer history museum\b/,
  ];

  return fillerPatterns.some((pattern) => pattern.test(value));
}

function scoreTranscriptSentence(sentence, index, normalizedTitle = "") {
  const value = sentence.toLowerCase();
  let score = Math.max(0, 24 - index);

  const weightedTerms = [
    ["context engineering", 8],
    ["intentional compaction", 8],
    ["control flow", 7],
    ["no magic prompt", 7],
    ["stateless", 7],
    ["throughput", 6],
    ["slop", 6],
    ["review", 4],
    ["prompt", 3],
    ["workflow", 5],
    ["agent", 4],
    ["context window", 6],
    ["mcp", 5],
    ["rework", 5],
    ["brownfield", 5],
    ["read the code", 7],
    ["plan files", 5],
    ["smaller", 3],
    ["classify", 4],
    ["tokens", 4],
  ];

  for (const [term, weight] of weightedTerms) {
    if (value.includes(term)) {
      score += weight;
    }
  }

  if (normalizedTitle && value.includes(normalizedTitle)) {
    score -= 5;
  }
  if (/\bi\b/.test(value) && value.split(/\s+/).length < 18) {
    score -= 4;
  }

  return score;
}

function textMentionsPerson(text, speakerName) {
  const haystack = normalizePersonName(text);
  const target = normalizePersonName(speakerName);
  if (!haystack || !target) {
    return false;
  }

  if (haystack.includes(target)) {
    return true;
  }

  const targetTokens = personNameTokens(target);
  if (targetTokens.length < 2) {
    return false;
  }

  const first = targetTokens[0];
  const last = targetTokens[targetTokens.length - 1];
  const shortFirst = first.slice(0, Math.max(3, Math.min(first.length, 4)));
  const nicknamePattern = new RegExp(`\\b${escapeRegExp(shortFirst)}[a-z]*\\s+${escapeRegExp(last)}\\b`);
  return nicknamePattern.test(haystack);
}

function extractMetaContent(html, name) {
  const pattern = new RegExp(`<meta[^>]+name=["']${escapeRegExp(name)}["'][^>]+content=["']([^"']+)["']`, "i");
  return extractFirstMatch(html, pattern);
}

function extractMetaProperty(html, property) {
  const pattern = new RegExp(`<meta[^>]+property=["']${escapeRegExp(property)}["'][^>]+content=["']([^"']+)["']`, "i");
  return extractFirstMatch(html, pattern);
}

function extractLabeledHref(html, label) {
  const pattern = new RegExp(`<a[^>]+href=["']([^"']+)["'][^>]*>[\\s\\S]*?${escapeRegExp(label)}[\\s\\S]*?<\\/a>`, "i");
  return extractFirstMatch(html, pattern);
}

function absolutizeUrl(baseUrl, maybeRelative) {
  const value = String(maybeRelative || "").trim();
  if (!value) {
    return "";
  }
  try {
    return new URL(value, baseUrl).toString();
  } catch (_error) {
    return value;
  }
}

function extractConferenceSpeakerNames(html) {
  const names = Array.from(
    html.matchAll(/text-pink-400 text-sm font-medium">([^<]+)<\/span>/g),
    (match) => String(match[1] || "").trim()
  );
  return Array.from(new Set(names.filter(Boolean)));
}

function matchConferenceSpeaker(index, speakerName) {
  const localPeople = index.pages
    .filter((page) => page.category === "people" && personNamesEquivalent(page.title, speakerName))
    .map((page) => pageListItem(page));
  const supportingPages = index.pages
    .filter((page) => page.category !== "people")
    .filter((page) => page.id !== "index" && page.id !== "overview")
    .filter((page) => pageReferencesSpeaker(page, speakerName))
    .map((page) => pageListItem(page));
  const evidenceScore = supportingPages.reduce((total, page) => total + scoreSpeakerEvidencePage(page), 0);
  const autoCreateReady = !localPeople.length && evidenceScore >= 3;

  return {
    speaker: speakerName,
    localPeople,
    supportingPages,
    evidenceScore,
    autoCreateReady,
  };
}

function scoreSpeakerEvidencePage(page) {
  switch (page.category) {
    case "talks":
    case "events":
    case "conversations":
    case "personal-notes":
      return 2;
    case "resources":
      return 1.5;
    case "people":
      return 3;
    default:
      return 1;
  }
}

function isConferenceSessionPage(page) {
  const context = String(page.frontmatter?.event_context || "").toLowerCase();
  if (context.includes("not a live conference session") || context.includes("reference lecture")) {
    return false;
  }
  return true;
}

function pageReferencesSpeaker(page, speakerName) {
  if (!page || !speakerName) {
    return false;
  }

  const candidates = [
    page.frontmatter?.speaker,
    page.frontmatter?.author,
    page.frontmatter?.person,
    ...(Array.isArray(page.frontmatter?.host) ? page.frontmatter.host : [page.frontmatter?.host]),
    ...(Array.isArray(page.frontmatter?.people) ? page.frontmatter.people : []),
  ];

  if (candidates.some((value) => personNamesEquivalent(value, speakerName))) {
    return true;
  }

  return textMentionsPerson(page.title, speakerName) || textMentionsPerson(page.body, speakerName);
}

function buildDateLabel(startDate, endDate) {
  if (!startDate) {
    return "";
  }
  if (!endDate || endDate === startDate) {
    return startDate;
  }
  return `${startDate} to ${endDate}`;
}

function buildLocationLabel(schemaEvent) {
  const locality = schemaEvent?.location?.address?.addressLocality || "";
  const region = schemaEvent?.location?.address?.addressRegion || "";
  return [locality, region].filter(Boolean).join(", ");
}

function extractFirstMatch(value, pattern) {
  const match = String(value || "").match(pattern);
  return match ? String(match[1] || "").trim() : "";
}

function escapeRegExp(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function decodeBase64Upload(fileData) {
  return Buffer.from(String(fileData || "").replace(/^data:[^;]+;base64,/, ""), "base64");
}

function buildPersistedProjectImageWrite(project, slug, imageName, imageData) {
  const extension = path.extname(imageName) || guessExtensionFromDataUrl(imageData) || ".png";
  const assetsDir = path.join(project.path, "wiki", "assets");
  const fileName = `${slug}-${Date.now()}${extension}`;
  const absolutePath = path.join(assetsDir, fileName);
  const relativePath = `wiki/assets/${fileName}`;
  const buffer = decodeBase64Upload(imageData);
  return {
    absolutePath,
    relativePath,
    name: imageName,
    buffer,
    write() {
      fs.mkdirSync(assetsDir, { recursive: true });
      fs.writeFileSync(absolutePath, buffer);
    },
  };
}

function buildPersistedUploadedSourceFileWrite(project, fileName, fileData) {
  const safeBase = toSlug(path.basename(fileName, path.extname(fileName))) || "source";
  const extension = path.extname(fileName) || guessExtensionFromDataUrl(fileData) || ".bin";
  const assetsDir = path.join(project.path, "wiki", "assets");
  const savedName = `${safeBase}-${Date.now()}${extension}`;
  const absolutePath = path.join(assetsDir, savedName);
  const buffer = decodeBase64Upload(fileData);
  return {
    absolutePath,
    relativePath: `wiki/assets/${savedName}`,
    name: fileName,
    buffer,
    write() {
      fs.mkdirSync(assetsDir, { recursive: true });
      fs.writeFileSync(absolutePath, buffer);
    },
  };
}

function saveTempUploadedSourceFile(fileName, fileData) {
  const safeBase = toSlug(path.basename(fileName, path.extname(fileName))) || "source";
  const extension = path.extname(fileName) || guessExtensionFromDataUrl(fileData) || ".bin";
  const tempName = `obsidian-preview-${safeBase}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${extension}`;
  const absolutePath = path.join(os.tmpdir(), tempName);
  const payload = String(fileData || "").replace(/^data:[^;]+;base64,/, "");
  fs.writeFileSync(absolutePath, Buffer.from(payload, "base64"));
  return {
    absolutePath,
    name: fileName,
  };
}

function cleanupTempUploadedFile(tempFile) {
  if (!tempFile?.absolutePath) {
    return;
  }
  try {
    if (fs.existsSync(tempFile.absolutePath)) {
      fs.unlinkSync(tempFile.absolutePath);
    }
  } catch (_error) {
    // Best-effort cleanup for temp uploads.
  }
}

function isPdfFileName(fileName) {
  return path.extname(String(fileName || "")).toLowerCase() === ".pdf";
}

function extractCategoryPreviewImportFileText(payload) {
  const importFileContent = String(payload.importFileContent || "").trim();
  const importFileName = String(payload.importFileName || "").trim();
  const importFileData = String(payload.importFileData || "").trim();
  if (!importFileName || !importFileData || !isPdfFileName(importFileName)) {
    return importFileContent;
  }

  const tempFile = saveTempUploadedSourceFile(importFileName, importFileData);
  try {
    return extractUploadedFileText(tempFile.absolutePath, tempFile.name);
  } finally {
    cleanupTempUploadedFile(tempFile);
  }
}

function guessExtensionFromDataUrl(dataUrl) {
  const match = dataUrl.match(/^data:([a-zA-Z0-9/+.-]+);base64,/);
  if (!match) {
    return "";
  }
  const mime = match[1].toLowerCase();
  if (mime === "image/jpeg") {
    return ".jpg";
  }
  if (mime === "application/pdf") {
    return ".pdf";
  }
  if (mime === "text/plain") {
    return ".txt";
  }
  if (mime === "text/markdown") {
    return ".md";
  }
  if (mime === "text/html") {
    return ".html";
  }
  const subtype = mime.split("/")[1] || "";
  return subtype ? `.${subtype.replace(/\+xml$/, "")}` : "";
}

function extractUploadedFileText(filePath, fileName) {
  const extension = path.extname(fileName || filePath).toLowerCase();
  if ([".txt", ".md", ".markdown", ".html", ".json", ".csv"].includes(extension)) {
    return fs.readFileSync(filePath, "utf8").trim();
  }

  if (extension === ".pdf") {
    try {
      const outputPath = path.join(os.tmpdir(), `obsidian-pdf-${Date.now()}.txt`);
      spawnSyncOrThrow("/usr/bin/pdftotext", [filePath, outputPath]);
      const text = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8").trim() : "";
      if (fs.existsSync(outputPath)) {
        fs.unlinkSync(outputPath);
      }
      return text;
    } catch (error) {
      return `PDF uploaded at ${filePath} but text extraction failed: ${error.message}`;
    }
  }

  return `Uploaded file available at ${filePath} (${extension || "unknown type"}).`;
}

function extractUploadedFileTextFromBuffer(fileName, buffer, displayPath = "") {
  const extension = path.extname(fileName || "").toLowerCase();
  if ([".txt", ".md", ".markdown", ".html", ".json", ".csv"].includes(extension)) {
    return Buffer.from(buffer || []).toString("utf8").trim();
  }

  const tempFile = {
    absolutePath: path.join(
      os.tmpdir(),
      `obsidian-upload-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${extension || ".bin"}`
    ),
    name: fileName,
  };

  try {
    fs.writeFileSync(tempFile.absolutePath, buffer);
    const extracted = extractUploadedFileText(tempFile.absolutePath, fileName);
    if (extension === ".pdf") {
      return displayPath
        ? extracted.split(tempFile.absolutePath).join(displayPath)
        : extracted;
    }
    return displayPath
      ? `Uploaded file available at ${displayPath} (${extension || "unknown type"}).`
      : extracted;
  } finally {
    cleanupTempUploadedFile(tempFile);
  }
}

function assertPersistedAssetTargetsAvailable(assetWrites = []) {
  const conflictingAsset = assetWrites.find((assetWrite) => assetWrite?.absolutePath && fs.existsSync(assetWrite.absolutePath));
  if (conflictingAsset) {
    throw httpError(409, `An asset already exists at ${conflictingAsset.absolutePath}`);
  }
}

function applyPersistedAssetWrites(assetWrites = []) {
  for (const assetWrite of assetWrites) {
    assetWrite.write();
  }
}

function spawnSyncOrThrow(command, args, options = {}) {
  const { spawnSync } = require("child_process");
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error((result.stderr || result.stdout || `Exited ${result.status}`).trim());
  }
  return result;
}

async function renamePage(project, payload) {
  const index = buildProjectIndex(project);
  const page = index.byId.get(payload.id);
  if (!page) {
    throw httpError(404, "Page not found");
  }

  if (page.category === "root") {
    throw httpError(400, "Root pages cannot be moved or renamed here");
  }

  const nextCategory = String(payload.category || page.category).trim().toLowerCase();
  const normalizedNextCategory = toSlug(nextCategory);
  if (!normalizedNextCategory || RESERVED_PROJECT_CATEGORIES.has(normalizedNextCategory)) {
    throw httpError(400, "A valid destination category is required");
  }
  const nextSlug = toSlug(payload.slug || page.slug);
  if (!nextSlug) {
    throw httpError(400, "Slug is required");
  }

  const nextTitle = String(payload.title || page.title).trim();
  if (!nextTitle) {
    throw httpError(400, "Title is required");
  }

  const normalizedCurrentCategory = toSlug(String(page.category || "").trim());
  if (normalizedNextCategory !== normalizedCurrentCategory) {
    const configuredCategories = getConfiguredProjectCategories(project);
    if (!configuredCategories.has(normalizedNextCategory)) {
      throw httpError(400, `Destination category "${normalizedNextCategory}" is not configured for this project`);
    }
  }

  const identityChanging = nextSlug !== page.slug || nextTitle !== page.title;
  if (identityChanging && !RENAMABLE_CATEGORIES.has(page.category)) {
    throw httpError(400, `Pages in ${page.category} cannot change title or slug here`);
  }

  const nextId = `${normalizedNextCategory}/${nextSlug}`;
  const nextFilePath = path.join(project.path, "wiki", normalizedNextCategory, `${nextSlug}.md`);
  if (nextId !== page.id && fs.existsSync(nextFilePath)) {
    throw httpError(409, "A page with that slug already exists");
  }

  const plannedWrites = [];
  const changedFiles = [];
  const mdFiles = walkMarkdownFiles(path.join(project.path, "wiki"));
  for (const filePath of mdFiles) {
    let content = fs.readFileSync(filePath, "utf8");
    const original = content;

    if (filePath === page.filePath) {
      content = replaceFirstHeading(content, nextTitle);
    }

    content = replaceWikiLinks(content, page.slug, nextSlug);
    content = replaceWikiLinks(content, `${page.category}/${page.slug}`, `${page.category}/${nextSlug}`);
    if (normalizedNextCategory !== page.category) {
      content = replaceWikiLinks(content, `${page.category}/${nextSlug}`, `${normalizedNextCategory}/${nextSlug}`);
      content = replaceWikiLinks(content, `${page.category}/${page.slug}`, `${normalizedNextCategory}/${nextSlug}`);
    }

    if (payload.replacePlainText && payload.replaceTextFrom && payload.replaceTextTo) {
      content = replacePlainTextOccurrences(content, payload.replaceTextFrom, payload.replaceTextTo);
    }

    if (content !== original) {
      plannedWrites.push({ filePath, content });
      changedFiles.push(slashify(path.relative(project.path, filePath)));
    }
  }

  const targetPaths = new Set(plannedWrites.map((entry) => entry.filePath));
  targetPaths.add(page.filePath);
  if (nextFilePath !== page.filePath) {
    targetPaths.add(nextFilePath);
  }

  const pageMtimeByPath = new Map(index.pages.map((candidate) => [candidate.filePath, candidate.mtimeMs]));
  const expectedMtimeEntries = plannedWrites
    .map((entry) => [entry.filePath, pageMtimeByPath.get(entry.filePath)])
    .filter(([_filePath, mtimeMs]) => Number.isFinite(mtimeMs));
  expectedMtimeEntries.push([page.filePath, payload.expectedMtimeMs ?? page.mtimeMs]);

  const result = await writeCoordinator.submit({
    project: project.name,
    source: "human-ui-structured-edit",
    priority: "human-ui-structured-edit",
    targetPaths: Array.from(targetPaths),
    expectedMtimes: buildExpectedMtimes(expectedMtimeEntries),
    execute: async () => {
      fs.mkdirSync(path.dirname(nextFilePath), { recursive: true });
      for (const entry of plannedWrites) {
        fs.writeFileSync(entry.filePath, entry.content);
      }

      if (nextFilePath !== page.filePath) {
        fs.renameSync(page.filePath, nextFilePath);
      }

      return {
        previousId: page.id,
        pageId: nextId,
        title: nextTitle,
        slug: nextSlug,
        category: normalizedNextCategory,
        changedFiles: changedFiles.concat(
          nextFilePath !== page.filePath ? [slashify(path.relative(project.path, nextFilePath))] : []
        ),
      };
    },
  });
  assertWriteApplied(result);

  return {
    ok: true,
    previousId: page.id,
    pageId: nextId,
    title: nextTitle,
    slug: nextSlug,
    category: normalizedNextCategory,
    changedFiles: changedFiles.concat(
      nextFilePath !== page.filePath ? [slashify(path.relative(project.path, nextFilePath))] : []
    ),
  };
}

function buildStoredWikiTarget(index, page) {
  const matches = index.slugToIds.get(page.slug) || [];
  return matches.length === 1 ? page.slug : page.id;
}

function buildReciprocalSectionLink(project, index, sourcePage, sourceSection, targetPage) {
  const targetSection = inferReciprocalSection(sourcePage, sourceSection, targetPage);
  if (!targetSection) {
    return null;
  }

  const storedTarget = buildStoredWikiTarget(index, sourcePage);
  const note = buildReciprocalNote(project, sourcePage, sourceSection);
  return {
    section: targetSection,
    bullet: `- [[${storedTarget}]]${note ? ` — ${note}` : ""}`,
  };
}

function inferReciprocalSection(sourcePage, sourceSection, targetPage) {
  const normalizedSection = normalizeSectionLabel(sourceSection);
  const sourceCategory = String(sourcePage?.category || "").trim().toLowerCase();
  const targetCategory = String(targetPage?.category || "").trim().toLowerCase();

  const reciprocalCandidates = {
    people: {
      places: ["Places"],
      apartments: ["Places"],
      entries: ["Appearances"],
      events: ["Appearances"],
      talks: ["Appearances"],
      resources: ["Appearances"],
      topics: ["Appearances"],
      chapters: ["Appearances"],
    },
    places: {
      people: ["People"],
      apartments: ["Visits"],
      entries: ["Experiences"],
      events: ["Events", "Experiences", "Notes"],
      talks: ["Experiences", "Notes"],
      resources: ["Experiences", "Notes"],
      topics: ["Notes"],
      chapters: ["Chapters", "Notes"],
    },
    chapters: {
      entries: ["Entries"],
      places: ["Notes"],
      people: ["Notes"],
    },
    entries: {
      people: ["People"],
      places: ["Places & Threads", "Follow Up"],
      topics: ["Follow Up", "Places & Threads"],
      events: ["Follow Up"],
    },
    events: {
      people: ["People"],
      entries: ["Linked Entries"],
      places: ["Notes"],
      topics: ["Impressions", "Notes"],
    },
    topics: {
      entries: ["Appearances"],
      events: ["Appearances"],
      talks: ["Appearances"],
      resources: ["Appearances"],
      places: ["Appearances"],
      people: ["Appearances"],
    },
    talks: {
      people: ["People Mentioned", "People"],
      topics: ["Topics"],
      resources: ["Resources"],
    },
    resources: {
      people: ["People Mentioned", "People"],
      topics: ["Topics"],
      talks: ["Related Talks", "Talks"],
    },
  };

  const categoryCandidates = reciprocalCandidates[targetCategory]?.[sourceCategory] || [];
  if (!categoryCandidates.length) {
    if (targetCategory === "people" && normalizedSection === "people") {
      return "Appearances";
    }
    if (targetCategory === "places" && normalizedSection === "places") {
      return "Notes";
    }
    return "";
  }

  const targetContent = fs.readFileSync(targetPage.filePath, "utf8");
  const existingSections = collectMarkdownSectionTitles(targetContent);
  return categoryCandidates.find((candidate) => existingSections.has(normalizeSectionLabel(candidate))) || categoryCandidates[0];
}

function buildReciprocalNote(project, sourcePage, sourceSection) {
  const sourceCategory = String(sourcePage?.category || "").trim().toLowerCase();
  if (sourceCategory === "places") {
    return `linked from ${sourcePage.title}`;
  }
  if (sourceCategory === "entries" || sourceCategory === "events") {
    const date = String(sourcePage.frontmatter?.date || sourcePage.frontmatter?.created || "").trim();
    return date ? `${sourcePage.title} (${date})` : sourcePage.title;
  }
  if (sourceCategory === "chapters") {
    return `chapter link from ${sourcePage.title}`;
  }
  if (sourceCategory === "people") {
    return `linked from ${sourcePage.title}`;
  }
  if (sourceCategory === "topics") {
    return `topic: ${sourcePage.title}`;
  }
  return "";
}

function appendBulletToMarkdownSection(content, sectionTitle, bulletLine, targetPage) {
  const lines = content.split("\n");
  const normalizedSection = normalizeSectionLabel(sectionTitle);
  const headingPrefix = "## ";

  let startIndex = lines.findIndex((line) => normalizeSectionLabel(line.replace(/^##\s+/, "")) === normalizedSection);
  if (startIndex === -1) {
    if (lines.length && lines[lines.length - 1].trim() !== "") {
      lines.push("");
    }
    lines.push(`${headingPrefix}${sectionTitle}`);
    startIndex = lines.length - 1;
    lines.push(bulletLine);
    return {
      content: lines.join("\n"),
      section: sectionTitle,
      alreadyExists: false,
    };
  }

  let endIndex = lines.length;
  for (let index = startIndex + 1; index < lines.length; index += 1) {
    if (/^##\s+/.test(lines[index])) {
      endIndex = index;
      break;
    }
  }

  const existingSectionLines = lines.slice(startIndex + 1, endIndex);
  const existingTargets = new Set([
    targetPage.slug,
    targetPage.id,
    `${targetPage.category}/${targetPage.slug}`,
  ]);
  const alreadyExists = existingSectionLines.some((line) => {
    const matches = Array.from(line.matchAll(/\[\[([^[\]|#]+)(?:[|#][^[\]]*)?\]\]/g));
    return matches.some((match) => existingTargets.has(String(match[1] || "").trim()));
  });

  if (alreadyExists) {
    return {
      content,
      section: lines[startIndex].replace(/^##\s+/, "").trim() || sectionTitle,
      alreadyExists: true,
    };
  }

  let insertAt = endIndex;
  while (insertAt > startIndex + 1 && lines[insertAt - 1].trim() === "") {
    insertAt -= 1;
  }
  lines.splice(insertAt, 0, bulletLine);

  return {
    content: lines.join("\n"),
    section: lines[startIndex].replace(/^##\s+/, "").trim() || sectionTitle,
    alreadyExists: false,
  };
}

function normalizeSectionLabel(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ");
}

function collectMarkdownSectionTitles(content) {
  return new Set(
    String(content || "")
      .split("\n")
      .filter((line) => /^##\s+/.test(line))
      .map((line) => normalizeSectionLabel(line.replace(/^##\s+/, "")))
      .filter(Boolean)
  );
}

function replaceWikiLinks(content, oldTarget, newTarget) {
  const pattern = new RegExp(`\\[\\[${escapeRegExp(oldTarget)}(?=([\\]|#]))`, "g");
  return content.replace(pattern, `[[${newTarget}`);
}

function replaceFirstHeading(content, title) {
  return content.replace(/^(?:---[\s\S]*?---\n+)?#\s+.+$/m, (match) => {
    const frontmatterMatch = match.match(/^(---[\s\S]*?---\n+)?#\s+.+$/);
    if (!frontmatterMatch) {
      return match;
    }

    const frontmatter = frontmatterMatch[1] || "";
    return `${frontmatter}# ${title}`;
  });
}

function replacePlainTextOccurrences(content, from, to) {
  const pattern = new RegExp(`\\b${escapeRegExp(from)}\\b`, "g");
  return content.replace(pattern, to);
}

function inferRenameBase(title) {
  return title.split(/\s+\(/)[0].trim();
}

function normalizeLocationName(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim()
    .toLowerCase();
}

function toSlug(value) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function buildExpectedMtimes(entries = []) {
  return Object.fromEntries(
    entries
      .map(([filePath, value]) => [String(filePath || "").trim(), Number(value)])
      .filter(([filePath, value]) => filePath && Number.isFinite(value))
  );
}

function assertWriteApplied(result) {
  if (!result || result.outcome === "applied" || result.outcome === "merged") {
    return;
  }
  if (result.outcome === "rejected-stale") {
    throw staleWriteError(result.stalePaths || []);
  }
  throw httpError(500, "Write coordinator rejected the write");
}

function staleWriteError(stalePaths = []) {
  const error = httpError(409, "File changed on disk. Reload first.");
  error.outcome = "rejected-stale";
  error.stalePaths = stalePaths;
  return error;
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildObsidianUrl(targetPath) {
  return `obsidian://open?path=${encodeURIComponent(targetPath)}`;
}

function humanizeSlug(slug) {
  return slug
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function slashify(value) {
  return value.split(path.sep).join("/");
}

function escapeMarkdownLabel(value) {
  return value.replace(/([\[\]\(\)])/g, "\\$1");
}

function escapeHtml(value) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;");
}
