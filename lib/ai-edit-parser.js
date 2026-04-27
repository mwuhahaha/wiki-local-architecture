function parseAiEditContentBlock(text) {
  const raw = String(text || "");
  const startMarker = "<<<WIKI_EDIT_START";
  const endMarker = "<<<WIKI_EDIT_END";
  const start = raw.indexOf(startMarker);
  const end = raw.indexOf(endMarker);
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("AI Edit did not return a marked file payload");
  }

  const contentStart = start + startMarker.length;
  const content = raw.slice(contentStart, end).replace(/^\r?\n/, "");
  if (!content.trim()) {
    throw new Error("AI Edit did not return page content");
  }
  if (looksLikePlaceholderContent(content)) {
    throw new Error("AI Edit returned placeholder content");
  }
  return content;
}

function parseAiWriteBundle(text) {
  const raw = String(text || "");
  const fileMarker = "<<<WIKI_WRITE_FILE";
  const contentMarker = "<<<WIKI_WRITE_CONTENT";
  const endMarker = "<<<WIKI_WRITE_END";
  const writes = [];
  const seenByPath = new Map();
  let cursor = 0;

  while (cursor < raw.length) {
    const fileStart = raw.indexOf(fileMarker, cursor);
    if (fileStart === -1) {
      break;
    }
    const contentStart = raw.indexOf(contentMarker, fileStart + fileMarker.length);
    const blockEnd = raw.indexOf(endMarker, contentStart + contentMarker.length);
    if (contentStart === -1 || blockEnd === -1) {
      throw new Error("AI ingest did not return a complete marked write bundle");
    }

    const relativePath = raw.slice(fileStart + fileMarker.length, contentStart).trim();
    const content = raw.slice(contentStart + contentMarker.length, blockEnd).replace(/^\r?\n/, "");
    if (!relativePath) {
      throw new Error("AI ingest returned a write without a target path");
    }
    if (!content.trim()) {
      throw new Error(`AI ingest returned empty content for ${relativePath}`);
    }
    if (looksLikePlaceholder(relativePath) || looksLikePlaceholderContent(content)) {
      throw new Error(`AI ingest returned placeholder content for ${relativePath}`);
    }
    const priorContent = seenByPath.get(relativePath);
    if (typeof priorContent === "string") {
      if (priorContent !== content) {
        throw new Error(`AI ingest returned conflicting duplicate writes for ${relativePath}`);
      }
      cursor = blockEnd + endMarker.length;
      continue;
    }

    seenByPath.set(relativePath, content);
    writes.push({ relativePath, content });
    cursor = blockEnd + endMarker.length;
  }

  if (!writes.length) {
    throw new Error("AI ingest did not return any marked writes");
  }
  return writes;
}

function parseAiCreatePayload(text) {
  const raw = String(text || "");
  const markers = findLastCreateMarkerSequence(raw);
  const title = raw.slice(markers.title + "<<<WIKI_CREATE_TITLE".length, markers.slug).trim();
  const slug = raw.slice(markers.slug + "<<<WIKI_CREATE_SLUG".length, markers.content).trim();
  const content = raw.slice(markers.content + "<<<WIKI_CREATE_CONTENT".length, markers.end).replace(/^\r?\n/, "");
  if (!title) {
    throw new Error("AI create did not return a title");
  }
  if (!slug) {
    throw new Error("AI create did not return a slug");
  }
  if (!content.trim()) {
    throw new Error("AI create did not return page content");
  }
  if (looksLikePlaceholder(title) || looksLikePlaceholder(slug) || looksLikePlaceholderContent(content)) {
    throw new Error("AI create returned placeholder content");
  }
  return { title, slug, content };
}

function extractAiCreateSecondaryPageIntents(content) {
  const section = extractMarkdownSection(content, "Conference Questions To File Separately");
  if (!section) {
    return [];
  }

  const intents = [];
  const seenBySlug = new Map();
  const itemPattern = /^- Title:\s*(.+)\n\s+Slug:\s*([^\n]+)\s*$/gm;
  let match = itemPattern.exec(section);
  while (match) {
    const title = String(match[1] || "").trim();
    const rawSlug = String(match[2] || "").trim();
    const slug = normalizeCreateSlug(rawSlug);
    if (!title || !slug || looksLikePlaceholder(title) || looksLikePlaceholder(rawSlug)) {
      match = itemPattern.exec(section);
      continue;
    }

    const priorTitle = seenBySlug.get(slug);
    if (priorTitle && priorTitle !== title) {
      throw new Error(`AI create returned conflicting secondary page titles for slug ${slug}`);
    }
    if (!priorTitle) {
      seenBySlug.set(slug, title);
      intents.push({
        category: "questions",
        title,
        slug,
        sourceSection: "conference-questions-to-file-separately",
      });
    }
    match = itemPattern.exec(section);
  }

  return intents;
}

function findLastCreateMarkerSequence(raw) {
  const titleMarker = "<<<WIKI_CREATE_TITLE";
  const slugMarker = "<<<WIKI_CREATE_SLUG";
  const contentMarker = "<<<WIKI_CREATE_CONTENT";
  const endMarker = "<<<WIKI_CREATE_END";

  const end = raw.lastIndexOf(endMarker);
  if (end === -1) {
    throw new Error("AI output did not return a marked payload");
  }
  const content = raw.lastIndexOf(contentMarker, end);
  const slug = raw.lastIndexOf(slugMarker, content);
  const title = raw.lastIndexOf(titleMarker, slug);
  if (title === -1 || slug === -1 || content === -1 || !(title < slug && slug < content && content < end)) {
    throw new Error("AI output did not return a marked payload");
  }
  return { title, slug, content, end };
}

function extractMarkdownSection(raw, heading) {
  const normalizedRaw = String(raw || "");
  const headingPattern = new RegExp(`^##\\s+${escapeRegExp(heading)}\\s*$`, "m");
  const headingMatch = headingPattern.exec(normalizedRaw);
  if (!headingMatch) {
    return "";
  }

  const sectionStart = headingMatch.index + headingMatch[0].length;
  const remaining = normalizedRaw.slice(sectionStart);
  const nextHeadingOffset = remaining.search(/\n##\s+/);
  return nextHeadingOffset === -1
    ? remaining
    : remaining.slice(0, nextHeadingOffset + 1);
}

function normalizeCreateSlug(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function looksLikePlaceholder(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return [
    "final title",
    "final slug only",
    "final-slug-only",
    "[final title]",
    "[final slug only]",
    "[full updated file contents here]",
    "[full markdown file contents including frontmatter and heading]",
  ].includes(normalized);
}

function looksLikePlaceholderContent(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized === "[full markdown file contents including frontmatter and heading]"
    || normalized === "[full updated file contents here]";
}

function escapeRegExp(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

module.exports = {
  extractAiCreateSecondaryPageIntents,
  parseAiCreatePayload,
  parseAiEditContentBlock,
  parseAiWriteBundle,
};
