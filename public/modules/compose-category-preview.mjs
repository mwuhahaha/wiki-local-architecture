export function renderComposeCategoryPreviewHtml(data, {
  selectedCategory = "",
  autoSyncState = null,
  suppressedSignature = "",
  routingSignature = "",
  escapeHtml = (value) => String(value || ""),
} = {}) {
  const submitted = data.submittedCategory || selectedCategory || "unknown";
  const effective = data.effectiveCategory || submitted;
  const hasOverride = Boolean(data.hasOverride || (submitted && effective && submitted !== effective));
  const reason = String(data.routingReason || "").replace(/^explicit-category-instruction:/, "explicit user instruction: ");
  const autoSyncNotice = autoSyncState?.applied
    ? `
      <div class="compose-category-preview-notice">
        <p><strong>Category auto-switched:</strong> ${escapeHtml(autoSyncState.originalCategory)} -> ${escapeHtml(autoSyncState.effectiveCategory)}</p>
        <p class="muted">The preview updated the category select because the notes included an explicit filing instruction. You can keep the original choice if you want, but the server can still enforce a different effective category on submit.</p>
        <div class="compose-category-preview-actions">
          <button type="button" class="ghost-button inline-action" data-compose-preview-action="keep-original">Keep original category: ${escapeHtml(autoSyncState.originalCategory)}</button>
        </div>
      </div>
    `
    : "";
  const suppressedNotice = suppressedSignature && suppressedSignature === routingSignature
    ? `
      <div class="compose-category-preview-notice">
        <p><strong>Keeping your selected category:</strong> ${escapeHtml(selectedCategory || submitted)}</p>
        <p class="muted">The preview still detects ${escapeHtml(effective)}, but auto-switch is paused because you chose to keep the original category for this evidence.</p>
      </div>
    `
    : "";
  return `${autoSyncNotice}${suppressedNotice}${hasOverride
    ? `
      <p><strong>Routing override:</strong> ${escapeHtml(submitted)} -> ${escapeHtml(effective)}</p>
      <p class="muted">${escapeHtml(reason || "explicit text instruction detected")}</p>
      ${data.routingEvidence ? `<p class="muted">Evidence: ${escapeHtml(data.routingEvidence)}</p>` : ""}
    `
    : `
      <p><strong>Detected category:</strong> ${escapeHtml(effective)}</p>
      <p class="muted">${data.routingEvidence
        ? `Evidence: ${escapeHtml(data.routingEvidence)}`
        : "No explicit category override detected yet; submit will use the selected category unless stronger text evidence appears."}</p>
    `}`;
}
