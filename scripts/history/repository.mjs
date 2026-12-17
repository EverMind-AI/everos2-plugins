/** Local vocabulary for the host agent. Never include it in a review payload. */
import { execFileSync } from "node:child_process";
import { sensitive } from "./prescreen.mjs";

const generic = new Set((
  "src lib app packages clients domain service services core common shared infra infrastructure algo api config " +
  "utils util helpers base data errors internal index init types ports registry schema models model handlers " +
  "scripts dto parse tests hooks entrypoints desktop prompts migrations resources eval test setup dist build true false unique guard tools group cleanup definition generic state " +
  "http https cli sdk json get put post patch delete readme url pdf yaml home and the for not set sql usd unknown redacted"
).split(" "));

function tracked(workspace, args) {
  try {
    return execFileSync("git", args, { cwd: workspace, encoding: "utf8", timeout: 2000,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" }, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  } catch { return ""; } // Optional evidence only, including oversized repositories.
}

function frequent(values, limit) {
  const counts = new Map();
  for (const word of values) {
    if (!generic.has(word.toLowerCase()) && !sensitive(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return [...counts].filter(([, count]) => count >= 2).sort((a, b) => b[1] - a[1])
    .slice(0, limit).map(([word]) => word);
}

export function domainHints(workspace) {
  // Only inspect the Git index. No traversal of working-tree links, untracked
  // documents or session data. Count each module once per file.
  const modules = [], features = [], evaluations = new Set();
  for (const file of tracked(workspace, ["ls-files", "-z", "--", "."]).split("\0")) {
    if (!/\.(?:py|[cm]?[jt]sx?|go|rs|java|kt|rb|cs|cpp|swift|php)$/i.test(file) ||
        /(?:^|\/)(?:tests?|fixtures?|vendor|node_modules|dist|build|generated|examples?|migrations?|third_party)\//i.test(file) ||
        /(?:^|\/)[._]|(?:test|spec)\.|(?:secret|password|private|token|credential|api[_-]?key)/i.test(file) || sensitive(file)) continue;
    const parts = file.replace(/\.[^.]+$/, "").split("/");
    const stem = parts.pop();
    const words = stem.split(/[-_]/);
    if (/^(?:eval|evaluate|benchmark)$/.test(words[0])) {
      for (const word of words.slice(1)) {
        if (/^[a-z]{3,16}\d{0,2}$/.test(word) && !generic.has(word)) evaluations.add(word);
      }
    }
    const valid = term => /^[a-z]{3,20}\d{0,2}$/.test(term);
    modules.push(...new Set(parts.slice(-2).filter(valid)));
    features.push(...new Set(words.filter(valid)));
  }
  const acronyms = tracked(workspace, ["grep", "--cached", "--no-textconv", "-IhowE",
    "[A-Z][A-Z0-9]{2,7}", "--", "README.md", "docs/*.md"]).split(/\r?\n/).filter(s => /^[A-Z][A-Z0-9]{2,7}$/.test(s));
  // Versioned model names may appear only in a provider adapter on older
  // checkouts. Extract identifiers, never config values or matching lines.
  const models = tracked(workspace, ["grep", "--cached", "--no-textconv", "-IhowE",
    "[a-z]{3,14}-[0-9]{1,2}[.][0-9]{1,3}", "--", "src/*/model/*", "src/models/*"])
    .split(/\r?\n/).filter(s => /^[a-z]{3,14}-\d{1,2}\.\d{1,3}$/.test(s)).map(s => s.split("-")[0]);
  const hints = [...frequent(acronyms, 3), ...frequent(models, 4), ...[...evaluations].slice(0, 6),
    ...frequent(modules, 10), ...frequent(features, 15)];
  return hints.filter((s, i) => hints.findIndex(t => t.toLowerCase() === s.toLowerCase()) === i);
}
