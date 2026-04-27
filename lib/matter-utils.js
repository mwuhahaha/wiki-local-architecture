const matter = require("gray-matter");

function normalizeMatterInput(raw) {
  return String(raw || "").replace(/^\uFEFF?[\r\n]+(?=---\s*\n)/, "");
}

function parseMatterWithNormalizedInput(raw) {
  return matter(normalizeMatterInput(raw));
}

module.exports = {
  normalizeMatterInput,
  parseMatterWithNormalizedInput,
};
