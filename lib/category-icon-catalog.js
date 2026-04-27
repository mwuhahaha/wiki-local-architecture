const fs = require("fs");

const DEFAULT_CATEGORY_ICON = "file";
const SUPPORTED_CATEGORY_ICONS = new Set([
  "audio",
  "calendar",
  "categories",
  "chapters",
  "check-circle",
  "file",
  "gear",
  "image",
  "lightbulb",
  "links",
  "map",
  "pen",
  "plus",
  "quote",
  "quotes",
  "robot",
  "save",
  "scan",
  "sparkles",
]);

const catalogCache = new Map();

function normalizeCategoryLookupKey(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[_/]+/g, "-")
    .replace(/[^a-z0-9\u00c0-\u024f\s-]/gi, " ")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function isSupportedCategoryIcon(iconName) {
  return SUPPORTED_CATEGORY_ICONS.has(String(iconName || "").trim());
}

function buildCatalogIndexes(entries = []) {
  const exact = new Map();
  const aliases = new Map();
  const normalizedEntries = [];

  for (const entry of entries) {
    const normalizedCategory = normalizeCategoryLookupKey(entry?.category);
    if (!normalizedCategory) {
      continue;
    }

    const normalizedEntry = {
      category: normalizedCategory,
      icon: isSupportedCategoryIcon(entry?.icon) ? entry.icon : DEFAULT_CATEGORY_ICON,
      aliases: Array.isArray(entry?.aliases)
        ? entry.aliases
          .map((alias) => normalizeCategoryLookupKey(alias))
          .filter(Boolean)
        : [],
    };

    normalizedEntries.push(normalizedEntry);
    exact.set(normalizedCategory, normalizedEntry);
    for (const alias of normalizedEntry.aliases) {
      if (!aliases.has(alias)) {
        aliases.set(alias, normalizedEntry);
      }
    }
  }

  return {
    entries: normalizedEntries,
    exact,
    aliases,
  };
}

function loadCategoryIconCatalog(catalogPath, fileSystem = fs) {
  const resolvedPath = String(catalogPath || "").trim();
  if (!resolvedPath) {
    return buildCatalogIndexes([]);
  }

  let stats = null;
  try {
    stats = fileSystem.statSync(resolvedPath);
  } catch (_error) {
    return buildCatalogIndexes([]);
  }

  const cached = catalogCache.get(resolvedPath);
  if (cached && cached.mtimeMs === stats.mtimeMs) {
    return cached.catalog;
  }

  let parsed = {};
  try {
    parsed = JSON.parse(fileSystem.readFileSync(resolvedPath, "utf8"));
  } catch (_error) {
    parsed = {};
  }

  const catalog = buildCatalogIndexes(Array.isArray(parsed.entries) ? parsed.entries : []);
  catalogCache.set(resolvedPath, { mtimeMs: stats.mtimeMs, catalog });
  return catalog;
}

function lookupCategoryIcon(category, catalog = buildCatalogIndexes([])) {
  const normalizedCategory = normalizeCategoryLookupKey(category);
  if (!normalizedCategory) {
    return {
      category: "",
      icon: DEFAULT_CATEGORY_ICON,
      matchedBy: "default",
      canonicalCategory: "",
    };
  }

  const exactMatch = catalog.exact.get(normalizedCategory);
  if (exactMatch) {
    return {
      category: normalizedCategory,
      icon: exactMatch.icon,
      matchedBy: "exact",
      canonicalCategory: exactMatch.category,
    };
  }

  const aliasMatch = catalog.aliases.get(normalizedCategory);
  if (aliasMatch) {
    return {
      category: normalizedCategory,
      icon: aliasMatch.icon,
      matchedBy: "alias",
      canonicalCategory: aliasMatch.category,
    };
  }

  return {
    category: normalizedCategory,
    icon: DEFAULT_CATEGORY_ICON,
    matchedBy: "default",
    canonicalCategory: normalizedCategory,
  };
}

function buildCategoryIconMeta(categories = [], catalog = buildCatalogIndexes([])) {
  return Object.fromEntries(
    categories
      .map((category) => {
        const normalizedCategory = normalizeCategoryLookupKey(category);
        return [normalizedCategory, lookupCategoryIcon(normalizedCategory, catalog)];
      })
      .filter(([category]) => Boolean(category))
  );
}

module.exports = {
  DEFAULT_CATEGORY_ICON,
  SUPPORTED_CATEGORY_ICONS,
  buildCategoryIconMeta,
  isSupportedCategoryIcon,
  loadCategoryIconCatalog,
  lookupCategoryIcon,
  normalizeCategoryLookupKey,
};
