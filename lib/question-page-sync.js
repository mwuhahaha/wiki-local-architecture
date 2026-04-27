const matter = require("gray-matter");

const QUESTION_SYNC_NOTE = '<p class="generated-section-note">Synced from server-generated conference question extraction.</p>';
const QUESTION_ANSWER_NOTE = '<p class="generated-section-note">Server-generated answer attempt from the source conversation and bounded local vault evidence. Safe to refresh on rerun.</p>';
const QUESTION_ANSWER_START = "<!-- GENERATED_QUESTION_ANSWER_START -->";
const QUESTION_ANSWER_END = "<!-- GENERATED_QUESTION_ANSWER_END -->";
const QUESTION_EVIDENCE_LIMIT = 6;
const QUESTION_STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "best", "by", "can", "current", "do", "does",
  "for", "from", "how", "if", "in", "into", "is", "it", "live", "main", "of", "on", "or",
  "our", "outside", "over", "separate", "sessions", "should", "that", "the", "them", "these",
  "this", "to", "use", "we", "what", "when", "where", "which", "who", "without", "works",
]);

const QUESTION_CATEGORY_WEIGHTS = {
  harnesses: 4,
  playbooks: 4,
  evaluations: 4,
  topics: 3,
  talks: 3,
  resources: 3,
  tools: 2,
  people: 2,
  conversations: 2,
  "personal-notes": 1,
  events: 1,
};

function collectQuestionEvidenceMatches({ questionTitle, sourcePage, pages, maxItems = QUESTION_EVIDENCE_LIMIT }) {
  const normalizedQuestion = normalizeSearchText(questionTitle);
  const questionTokens = collectSearchTokens(questionTitle);
  const sourceLinkedIds = new Set(Array.isArray(sourcePage?.links) ? sourcePage.links : []);

  return pages
    .filter((page) => page && page.id !== sourcePage?.id && page.category !== "questions" && page.category !== "root")
    .map((page) => scoreQuestionEvidencePage(page, {
      normalizedQuestion,
      questionTokens,
      sourceLinkedIds,
    }))
    .filter((match) => match.score > 0)
    .sort(compareQuestionEvidenceMatches)
    .slice(0, maxItems);
}

function buildQuestionPageRaw({
  existingRaw = "",
  questionTitle,
  questionSlug,
  sourcePageId,
  sourcePageTitle,
  evidenceMatches = [],
  generatedAnswer = "",
  createdDate,
}) {
  const parsed = existingRaw ? matter(existingRaw) : { data: {}, content: "" };
  const nextData = {
    ...parsed.data,
    title: questionTitle,
    created: String(parsed.data?.created || createdDate || ""),
    question_status: String(parsed.data?.question_status || "open"),
    source_page: sourcePageId,
    source_title: sourcePageTitle,
  };

  const body = buildQuestionPageBody({
    existingBody: parsed.content.replace(/\r\n/g, "\n"),
    questionTitle,
    questionSlug,
    sourcePageId,
    sourcePageTitle,
    evidenceMatches,
    generatedAnswer,
  });

  return matter.stringify(body.endsWith("\n") ? body : `${body}\n`, nextData).replace(/\r\n/g, "\n");
}

function buildQuestionPageBody({
  existingBody,
  questionTitle,
  questionSlug,
  sourcePageId,
  sourcePageTitle,
  evidenceMatches,
  generatedAnswer,
}) {
  const baseBody = normalizeBody(existingBody);
  const withHeading = upsertTopHeading(baseBody, questionTitle);
  const withSource = upsertSection(withHeading, "Source Conversation", [
    QUESTION_SYNC_NOTE,
    `- [[${sourcePageId}]] - ${sourcePageTitle}`,
  ]);
  const withQuestion = upsertSection(withSource, "Question", [
    questionTitle,
  ]);
  const withEvidence = upsertSection(withQuestion, "Related Evidence", buildEvidenceSectionLines(evidenceMatches));
  const withGeneratedAnswer = upsertSectionBefore(withEvidence, "Generated Answer", buildGeneratedAnswerSectionLines(generatedAnswer), ["Draft Answer", "Notes"]);
  const withDraftAnswer = ensureSection(withGeneratedAnswer, "Draft Answer", [
    "- Pending synthesis from linked evidence.",
  ]);
  const withNotes = ensureSection(withDraftAnswer, "Notes", [
    "- Add speaker answers, contradictions, and follow-up links here.",
  ]);
  return withNotes.trimEnd() + "\n";
}

function buildGeneratedAnswerSectionLines(generatedAnswer) {
  const normalizedAnswer = normalizeGeneratedAnswer(generatedAnswer);
  return [
    QUESTION_ANSWER_NOTE,
    QUESTION_ANSWER_START,
    ...(normalizedAnswer
      ? normalizedAnswer.split("\n")
      : ["- No generated answer yet. Rerun materialization to refresh this section."]),
    QUESTION_ANSWER_END,
  ];
}

function buildEvidenceSectionLines(evidenceMatches) {
  if (!evidenceMatches.length) {
    return [
      QUESTION_SYNC_NOTE,
      "- No strong local evidence matches yet.",
    ];
  }

  return [
    QUESTION_SYNC_NOTE,
    ...evidenceMatches.map((match) => {
      const reason = match.reasons.join("; ");
      return `- [[${match.id}]] _(${match.category})_${reason ? ` - ${reason}` : ""}`;
    }),
  ];
}

function scoreQuestionEvidencePage(page, context) {
  const titleTokens = collectSearchTokens([page.title, ...(Array.isArray(page.aliases) ? page.aliases : [])].join(" "));
  const textTokens = collectSearchTokens(buildEvidenceSearchText(page));
  const overlappingTitleTokens = intersectTokens(context.questionTokens, titleTokens);
  const overlappingTextTokens = intersectTokens(context.questionTokens, textTokens)
    .filter((token) => !overlappingTitleTokens.includes(token));

  let score = QUESTION_CATEGORY_WEIGHTS[page.category] || 0;
  const reasons = [];

  if (context.sourceLinkedIds.has(page.id)) {
    score += 8;
    reasons.push("linked from source conversation");
  }

  if (overlappingTitleTokens.length) {
    score += Math.min(12, overlappingTitleTokens.length * 4);
    reasons.push(`title overlap: ${overlappingTitleTokens.join(", ")}`);
  }

  if (overlappingTextTokens.length) {
    score += Math.min(6, overlappingTextTokens.length * 2);
    reasons.push(`content overlap: ${overlappingTextTokens.join(", ")}`);
  }

  const normalizedCandidateTitle = normalizeSearchText(page.title);
  if (context.normalizedQuestion && normalizedCandidateTitle) {
    if (context.normalizedQuestion.includes(normalizedCandidateTitle) || normalizedCandidateTitle.includes(context.normalizedQuestion)) {
      score += 5;
      reasons.push("strong phrase match");
    }
  }

  if (score < 4) {
    return { ...page, score: 0, reasons: [] };
  }

  return {
    id: page.id,
    title: page.title,
    category: page.category,
    score,
    reasons,
  };
}

function compareQuestionEvidenceMatches(left, right) {
  if (right.score !== left.score) {
    return right.score - left.score;
  }
  return String(left.title || "").localeCompare(String(right.title || ""));
}

function buildEvidenceSearchText(page) {
  const frontmatterText = Object.values(page.frontmatter || {})
    .flatMap((value) => flattenFrontmatterValues(value))
    .join(" ");
  return [
    page.title,
    ...(Array.isArray(page.aliases) ? page.aliases : []),
    frontmatterText,
    page.excerpt || "",
  ].join(" ");
}

function flattenFrontmatterValues(value) {
  if (Array.isArray(value)) {
    return value.flatMap((item) => flattenFrontmatterValues(item));
  }
  if (value && typeof value === "object") {
    return Object.values(value).flatMap((item) => flattenFrontmatterValues(item));
  }
  const text = String(value || "").trim();
  return text ? [text] : [];
}

function upsertTopHeading(body, title) {
  const normalized = normalizeBody(body);
  if (!normalized.trim()) {
    return `# ${title}\n`;
  }
  if (/^#\s+.+$/m.test(normalized)) {
    return normalized.replace(/^#\s+.+$/m, `# ${title}`);
  }
  return `# ${title}\n\n${normalized.trimStart()}`;
}

function upsertSection(body, sectionTitle, lines) {
  const normalizedBody = normalizeBody(body);
  const nextSection = [
    `## ${sectionTitle}`,
    ...lines,
  ].join("\n").trimEnd();
  const sectionPattern = new RegExp(`##\\s+${escapeRegExp(sectionTitle)}\\b[\\s\\S]*?(?=\\n##\\s+|\\s*$)`, "i");
  if (sectionPattern.test(normalizedBody)) {
    return normalizedBody.replace(sectionPattern, nextSection);
  }
  return `${normalizedBody.trimEnd()}\n\n${nextSection}\n`;
}

function ensureSection(body, sectionTitle, lines) {
  const normalizedBody = normalizeBody(body);
  const sectionPattern = new RegExp(`##\\s+${escapeRegExp(sectionTitle)}\\b`, "i");
  if (sectionPattern.test(normalizedBody)) {
    return normalizedBody;
  }
  return `${normalizedBody.trimEnd()}\n\n## ${sectionTitle}\n${lines.join("\n")}\n`;
}

function upsertSectionBefore(body, sectionTitle, lines, beforeSectionTitles) {
  const normalizedBody = normalizeBody(body);
  const nextSection = [
    `## ${sectionTitle}`,
    ...lines,
  ].join("\n").trimEnd();
  const sectionPattern = new RegExp(`##\\s+${escapeRegExp(sectionTitle)}\\b[\\s\\S]*?(?=\\n##\\s+|\\s*$)`, "i");
  const bodyWithoutSection = normalizedBody.replace(sectionPattern, "").replace(/\n{3,}/g, "\n\n").trimEnd();
  const candidates = Array.isArray(beforeSectionTitles) ? beforeSectionTitles : [beforeSectionTitles];
  let beforeMatch = null;
  for (const candidate of candidates) {
    const beforePattern = new RegExp(`\\n##\\s+${escapeRegExp(candidate)}\\b`, "i");
    const match = beforePattern.exec(bodyWithoutSection);
    if (match && (!beforeMatch || match.index < beforeMatch.index)) {
      beforeMatch = match;
    }
  }
  if (!beforeMatch) {
    return `${bodyWithoutSection.trimEnd()}\n\n${nextSection}\n`;
  }

  const insertAt = beforeMatch.index;
  const prefix = bodyWithoutSection.slice(0, insertAt).trimEnd();
  const suffix = bodyWithoutSection.slice(insertAt).trimStart();
  return `${prefix}\n\n${nextSection}\n\n${suffix}\n`;
}

function normalizeBody(value) {
  return String(value || "").replace(/\r\n/g, "\n").trimEnd();
}

function normalizeGeneratedAnswer(value) {
  return String(value || "")
    .replace(/\r\n/g, "\n")
    .trim()
    .replace(new RegExp(`^${escapeRegExp(QUESTION_ANSWER_START)}\\n?`), "")
    .replace(new RegExp(`\\n?${escapeRegExp(QUESTION_ANSWER_END)}$`), "")
    .trim();
}

function collectSearchTokens(value) {
  return Array.from(new Set(
    normalizeSearchText(value)
      .split(" ")
      .map((token) => token.trim())
      .filter((token) => token && token.length > 2 && !QUESTION_STOPWORDS.has(token))
  ));
}

function intersectTokens(left, right) {
  const rightSet = new Set(right);
  return left.filter((token) => rightSet.has(token));
}

function normalizeSearchText(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegExp(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

module.exports = {
  QUESTION_ANSWER_END,
  QUESTION_ANSWER_NOTE,
  QUESTION_ANSWER_START,
  QUESTION_SYNC_NOTE,
  buildQuestionPageRaw,
  collectQuestionEvidenceMatches,
};
