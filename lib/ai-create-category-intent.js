"use strict";

function escapeRegExp(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeCategory(value) {
  return String(value || "").trim().toLowerCase();
}

function buildCategoryAliases(category) {
  const normalized = normalizeCategory(category);
  if (!normalized) {
    return [];
  }
  const spaced = normalized.replace(/-/g, " ");
  const compact = spaced.replace(/\s+/g, " ").trim();
  const values = new Set([normalized, compact]);

  if (!compact.endsWith("s")) {
    values.add(`${compact}s`);
  }
  if (compact.endsWith("s")) {
    values.add(compact.slice(0, -1));
  }
  if (compact.endsWith("ies")) {
    values.add(`${compact.slice(0, -3)}y`);
  }
  if (compact.endsWith("y")) {
    values.add(`${compact.slice(0, -1)}ies`);
  }

  return Array.from(values)
    .map((value) => value.trim())
    .filter(Boolean);
}

function collectIntentSnippets(text) {
  const normalized = String(text || "").replace(/\r/g, "\n");
  if (!normalized.trim()) {
    return [];
  }
  return normalized
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean)
    .flatMap((part) => part.split(/(?<=[.!?])\s+|\n+/))
    .map((part) => part.trim())
    .filter(Boolean);
}

function findExplicitCategoryIntent(text, allowedCategories) {
  const snippets = collectIntentSnippets(text);
  const categories = Array.from(new Set((allowedCategories || []).map(normalizeCategory).filter(Boolean)));
  if (!snippets.length || !categories.length) {
    return null;
  }

  const aliasesByCategory = new Map(categories.map((category) => [category, buildCategoryAliases(category)]));
  const explicitLeadIns = [
    "put this in",
    "put this under",
    "file this in",
    "file this under",
    "save this in",
    "save this under",
    "route this to",
    "route this under",
    "belongs in",
    "belongs under",
    "goes in",
    "goes under",
    "should go in",
    "should go under",
    "should be in",
    "should be under",
    "place this in",
    "place this under",
    "categorize this as",
    "category is",
    "target category is",
    "use category",
    "in category",
    "under category",
  ];

  for (const rawSnippet of snippets) {
    const snippet = rawSnippet.toLowerCase();
    for (const category of categories) {
      const aliases = aliasesByCategory.get(category) || [];
      for (const alias of aliases) {
        const aliasPattern = escapeRegExp(alias);
        const explicitPatterns = [
          new RegExp(`\\b(?:${explicitLeadIns.map(escapeRegExp).join("|")})\\s+["'\`]?${aliasPattern}["'\`]?\\b`, "i"),
          new RegExp(`\\b${aliasPattern}\\b\\s+(?:category|bucket|folder)\\b`, "i"),
        ];
        if (explicitPatterns.some((pattern) => pattern.test(snippet))) {
          return {
            category,
            confidence: "high",
            reason: `explicit-category-instruction:${alias}`,
            evidence: rawSnippet,
          };
        }
      }
    }
  }

  return null;
}

module.exports = {
  findExplicitCategoryIntent,
};
