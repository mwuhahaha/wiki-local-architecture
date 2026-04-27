const SELF_AUTHORED_SPEAKER = "Dylan";
const SELF_AUTHORED_CATEGORIES = new Set([
  "entries",
  "personal-notes",
]);
const SELF_AUTHORED_TYPE_HINTS = new Set([
  "entry",
  "journal",
  "diary",
  "personal-note",
  "personal note",
  "reflection",
]);
const SELF_AUTHORED_TEXT_HINTS = [
  /\bvoice diary\b/i,
  /\bpersonal note\b/i,
  /\bpersonal notes\b/i,
  /\bjournal\b/i,
  /\bdiary\b/i,
];

function applyQuoteAttribution(quote, page = null) {
  const explicitQuoteSpeaker = String(quote?.speaker || "").trim();
  if (explicitQuoteSpeaker) {
    return {
      ...quote,
      speaker: explicitQuoteSpeaker,
      speakerInferred: false,
    };
  }

  const explicitPageSpeaker = String(page?.frontmatter?.speaker || page?.frontmatter?.author || "").trim();
  if (explicitPageSpeaker) {
    return {
      ...quote,
      speaker: explicitPageSpeaker,
      speakerInferred: false,
    };
  }

  const inferredSpeaker = inferQuoteSpeakerFromContext({ quote, page });
  return {
    ...quote,
    speaker: inferredSpeaker,
    speakerInferred: Boolean(inferredSpeaker),
  };
}

function inferQuoteSpeakerFromContext({ quote, page }) {
  const pageCategory = normalizeToken(page?.category);
  if (SELF_AUTHORED_CATEGORIES.has(pageCategory)) {
    return SELF_AUTHORED_SPEAKER;
  }

  const pageType = normalizeToken(page?.frontmatter?.type);
  if (SELF_AUTHORED_TYPE_HINTS.has(pageType)) {
    return SELF_AUTHORED_SPEAKER;
  }

  const contextFragments = [
    quote?.meta,
    quote?.sourcePath,
    page?.title,
    page?.id,
  ]
    .map((value) => String(value || "").trim())
    .filter(Boolean);

  if (contextFragments.some((fragment) => SELF_AUTHORED_TEXT_HINTS.some((pattern) => pattern.test(fragment)))) {
    return SELF_AUTHORED_SPEAKER;
  }

  return "";
}

function normalizeToken(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, "-");
}

module.exports = {
  SELF_AUTHORED_SPEAKER,
  applyQuoteAttribution,
  inferQuoteSpeakerFromContext,
};
