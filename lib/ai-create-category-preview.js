"use strict";

const { findExplicitCategoryIntent } = require("./ai-create-category-intent");

function normalizeCategory(value) {
  return String(value || "").trim().toLowerCase();
}

function buildAiCreateCategoryPreview({ submittedCategory, allowedCategories, textInputs }) {
  const normalizedSubmittedCategory = normalizeCategory(submittedCategory);
  const normalizedAllowedCategories = Array.from(new Set((allowedCategories || []).map(normalizeCategory).filter(Boolean)));
  if (!normalizedSubmittedCategory) {
    throw new Error("Category is required");
  }
  if (normalizedAllowedCategories.length && !normalizedAllowedCategories.includes(normalizedSubmittedCategory)) {
    throw new Error(`Category "${normalizedSubmittedCategory}" is not configured for this project`);
  }

  const detectedCategoryIntent = findExplicitCategoryIntent(
    (textInputs || []).map((item) => String(item || "").trim()).filter(Boolean).join("\n\n"),
    normalizedAllowedCategories
  );
  const effectiveCategory = detectedCategoryIntent?.confidence === "high"
    ? detectedCategoryIntent.category
    : normalizedSubmittedCategory;

  return {
    submittedCategory: normalizedSubmittedCategory,
    effectiveCategory,
    routingEvidence: detectedCategoryIntent?.evidence || "",
    routingReason: detectedCategoryIntent?.reason || "",
    hasOverride: Boolean(effectiveCategory && effectiveCategory !== normalizedSubmittedCategory),
  };
}

module.exports = {
  buildAiCreateCategoryPreview,
};
