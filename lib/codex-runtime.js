const fs = require("fs");

const DEFAULT_CODEX_NODE_BIN = "/usr/bin/node";
const DEFAULT_CODEX_JS = "/usr/local/lib/node_modules/@openai/codex/bin/codex.js";
const DEFAULT_CODEX_BIN = "codex";

function fileExists(fileSystem, targetPath) {
  if (!targetPath) {
    return false;
  }
  try {
    return fileSystem.existsSync(targetPath);
  } catch (_error) {
    return false;
  }
}

function resolveCodexRuntime(env = process.env, fileSystem = fs) {
  const codeNodeBin = String(env.CODEX_NODE_BIN || DEFAULT_CODEX_NODE_BIN || "").trim();
  const codexJs = String(env.CODEX_JS || DEFAULT_CODEX_JS || "").trim();
  if (fileExists(fileSystem, codeNodeBin) && fileExists(fileSystem, codexJs)) {
    return {
      command: codeNodeBin,
      argsPrefix: [codexJs],
      displayCommand: `${codeNodeBin} ${codexJs}`,
      mode: "node+js",
    };
  }

  const codexBin = String(env.CODEX_BIN || DEFAULT_CODEX_BIN || "codex").trim();
  return {
    command: codexBin,
    argsPrefix: [],
    displayCommand: codexBin,
    mode: "bin",
  };
}

function describeCodexRuntime(runtime) {
  return runtime?.displayCommand || runtime?.command || "codex";
}

module.exports = {
  DEFAULT_CODEX_BIN,
  DEFAULT_CODEX_JS,
  DEFAULT_CODEX_NODE_BIN,
  describeCodexRuntime,
  resolveCodexRuntime,
};
