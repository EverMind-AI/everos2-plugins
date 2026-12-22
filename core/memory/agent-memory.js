/** Render structured AgentMemory results for inclusion in the host memory block. */
import { AGENT_MEMORY_TYPES, SAID_MAX_TOKENS } from "../../ports/constants.js";
import { emptyLedger } from "#everos/session-data";
import { estimateTokens, safeSliceEnd } from "#everos/tokens";

export { buildAgentQuery, engineHostName } from "./agent-query.js";
export { clipToTokens, estimateTokens } from "#everos/tokens";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const AGENT_ROUTE_TYPES = {
  above: new Set(["agent_node"]),
  task: new Set(["agent_node"]),
  brief: new Set(["message", "state", "agent_node"]),
  summary: new Set(["state"]),
  state: new Set(["state"]),
  context: new Set(["agent_node", "constraint_context"]),
  constraint: new Set(["constraint"]),
  experience: new Set(["experience"]),
};

const AGENT_TYPE_SET = new Set(AGENT_MEMORY_TYPES);

/** Review causes travel beside content; they never turn it into an empty hit. */
export function reviewNotice(item) {
  const reviews = Array.isArray(item?.reviews) ? item.reviews : [];
  const reasons = new Set(reviews.map((r) => r.note === "upstream_memory_forgotten" ? "removed" : r.reason));
  const notes = [];
  if (reasons.has("purge") || reasons.has("removed")) notes.push("source removed");
  if (reasons.has("correct")) notes.push("source corrected");
  if (item?.needs_review || item?.tags?.needs_review || item?.tags?.stale || item?.stale_reason) notes.push("source changed");
  if (notes.length || reasons.size) return `[Needs review${notes.length ? `: ${notes.join("; ")}` : ""}]`;
  return item?.stale ? "[Due for review]" : "";
}

const WORDS = {
  zh: {
    intro: "\u8bb0\u5fc6\u4e0e\u7528\u6237\u672c\u8f6e\u8bf4\u6cd5\u4e0d\u4e00\u81f4\u65f6\uff0c\u4ee5\u672c\u8f6e\u4e3a\u51c6\u3002",
    comma: "\uff0c",
    listing: "\u3001",
    historical: "(\u5386\u53f2) ",
    day(iso) {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ""));
      if (!m) return "";
      return `${Number(m[2])}\u6708${Number(m[3])}\u65e5`;
    },
  },
  en: {
    intro: "Where recalled work memory disagrees with what the user says in this turn, this turn prevails.",
    comma: ", ",
    listing: ", ",
    historical: "(historical) ",
    day(iso) {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ""));
      if (!m) return "";
      const month = MONTHS[Number(m[2]) - 1];
      return month ? `${month} ${Number(m[3])}` : "";
    },
  },
};

const HISTORICAL_PREFIX = /^(?:\[(?:historical|archived)(?:\b[^\]]*)?\]|\(historical\)|\u3010\u5386\u53f2\u3011|\(\u5386\u53f2\))/i;
const XML_ENTITY_MAP = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  "#39": "'",
  "#x27": "'",
};

const XML_ENTITY_RE = /&(amp|lt|gt|quot|apos|#39|#x27);/gi;

/**
 * Decode one layer of pre-existing basic XML/HTML entities (e.g. `&amp;`
 * echoed by an extractor LLM from XML-escaped prompt input) so re-escaping
 * stays idempotent instead of producing `&amp;amp;` or `&amp;lt;`.
 */
function decodeXmlEntitiesOnce(text) {
  return String(text ?? "").replace(
    XML_ENTITY_RE,
    (match, name) => XML_ENTITY_MAP[name.toLowerCase()] ?? match,
  );
}

function escapeRawXmlText(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** Escape text inside an XML element so recalled content can never inject tags or close fences. */
export function escapeXmlText(text) {
  return escapeRawXmlText(decodeXmlEntitiesOnce(text));
}

/** Escape text inside a double-quoted XML attribute value. */
export function escapeXmlAttr(text) {
  return escapeXmlText(text).replaceAll('"', "&quot;").replace(/[\r\n]+/g, " ");
}

function cleanItemText(text) {
  return escapeRawXmlText(
    decodeXmlEntitiesOnce(text).trim().replace(/[\u3002.\uff1b;]+$/, ""),
  );
}

function openTag(tag, attrs = {}) {
  let out = `<${tag}`;
  for (const [k, v] of Object.entries(attrs)) {
    if (v) out += ` ${k}="${escapeXmlAttr(v)}"`;
  }
  return `${out}>`;
}

/**
 * Longest decoded prefix of `raw` such that `escapeRawXmlText(prefix) + suffix`
 * fits within `maxTokens`. Decoding once and slicing plain text before escaping
 * guarantees monotone binary search and never splits an HTML entity or a
 * surrogate pair.
 */
function clipEscapedToTokens(raw, maxTokens, suffix = "\n[...]") {
  const s = decodeXmlEntitiesOnce(String(raw ?? "").trim());
  if (!s || maxTokens <= 0) return "";
  const escapedFull = escapeRawXmlText(s);
  if (estimateTokens(escapedFull) <= maxTokens) return escapedFull;
  if (estimateTokens(suffix) >= maxTokens) return "";
  let low = 0;
  let high = s.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const end = safeSliceEnd(s, mid);
    const candidate = escapeRawXmlText(s.slice(0, end).trimEnd()) + suffix;
    if (estimateTokens(candidate) <= maxTokens) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  const end = safeSliceEnd(s, low);
  const head = s.slice(0, end).trimEnd();
  return head ? `${escapeRawXmlText(head)}${suffix}` : "";
}

/**
 * Identify whether a returned MemoryItem carries AgentMemory's structured
 * single-round hierarchy. Checks BOTH `why.route` prefix AND `item.type`, so
 * multiround (`core:round0`, ...) or generic (`bm25`, `vector`) hits keep their
 * flat rendering instead of being misclassified.
 */
export function isAgentMemoryItem(item) {
  if (!item || typeof item !== "object") return false;
  const route = String(item?.why?.route ?? "");
  const prefix = route.split("/", 1)[0];
  const allowed = AGENT_ROUTE_TYPES[prefix];
  if (!allowed) return false;
  const type = String(item.type ?? "");
  return allowed.has(type) || (prefix === "brief" && AGENT_TYPE_SET.has(type));
}

function itemMark(prefix, item, w) {
  const id = String(item?.id ?? "");
  const parts = [`${prefix}${id.slice(-4)}`];
  const day = w.day(item?.source?.at);
  if (day) parts.push(day);
  return `[${parts.join(w.comma)}]`;
}

function splitNameDesc(content) {
  const text = String(content ?? "");
  const nl = text.indexOf("\n");
  if (nl === -1) return [text.trim(), ""];
  return [text.slice(0, nl).trim(), text.slice(nl + 1).trim()];
}

function formatStateBullet(leaf, w) {
  const prefix = leaf.kind === "summary" ? "L" : "S";
  const raw = decodeXmlEntitiesOnce(leaf.item?.content).trim();
  const hist = leaf.isHistorical && !HISTORICAL_PREFIX.test(raw) ? w.historical : "";
  return `- ${reviewNotice(leaf.item) ? `${reviewNotice(leaf.item)} ` : ""}${hist}${escapeRawXmlText(raw.replace(/[\u3002.\uff1b;]+$/, ""))} ${itemMark(prefix, leaf.item, w)}`;
}

function formatRuleBullet(prefix, item, w) {
  return `- ${reviewNotice(item) ? `${reviewNotice(item)} ` : ""}${cleanItemText(item?.content)} ${itemMark(prefix, item, w)}`;
}

function groupHeading(tag, attrs, description) {
  const header = openTag(tag, attrs);
  const background = cleanItemText(description);
  return background ? `${header}\n<background>${background}</background>` : header;
}

function contextHeading(kind, context) {
  const tag = kind === "constraint" ? "constraints" : "experiences";
  if (!context || (context.kind && context.kind !== `${kind}_context`)) return openTag(tag);
  return groupHeading(tag, { context: context.name }, context.description);
}

/**
 * Version-qualified ledger key for an AgentMemory item so an in-place memory
 * revision (`version: 1 -> 2` on the same `id`) is delivered instead of hidden
 * by an earlier version's ledger entry. Falls back to plain `id` when `version`
 * is omitted.
 */
export function ledgerKey(item) {
  const id = String(item?.id ?? "");
  if (!id) return "";
  const version = Number.isInteger(item?.version) && item.version > 0 ? `${id}@v${item.version}` : id;
  const causes = (Array.isArray(item?.reviews) ? item.reviews : [])
    .map((r) => `${r.reason}:${r.cause}`).sort();
  return causes.length ? `${version}@review:${JSON.stringify(causes)}` : version;
}

function groupItems(items, ledger, w) {
  const seenTasks = new Set(ledger?.tasks ?? []);
  const seenLines = new Set(ledger?.lines ?? []);
  const seenStates = new Set(ledger?.states ?? []);
  const seenConstraints = new Set(ledger?.constraints ?? []);
  const seenExperiences = new Set(ledger?.experiences ?? []);

  const tasks = [];
  const rules = [];
  const lessons = [];
  const held = [];

  let above = [];
  let currentTask = null;
  // Explicit bundles take precedence over adjacency in legacy responses.
  const contexts = new Map();
  let unbundledContext = null;

  const rankOf = (item) => {
    const r = item?.why?.rank;
    return Number.isInteger(r) && r > 0 ? r : Infinity;
  };

  for (const item of Array.isArray(items) ? items : []) {
    const route = String(item?.why?.route ?? "");
    const kind = route.split("/", 1)[0];
    const [name, description] = splitNameDesc(item?.content);
    const id = String(item?.id ?? "");
    const key = ledgerKey(item);
    const rank = rankOf(item);
    const bundle = typeof item?.bundle === "string" ? item.bundle : "";

    if (kind === "above") {
      unbundledContext = null;
      if (name) above.push(name);
    } else if (kind === "task") {
      unbundledContext = null;
      // An existing task can gain or clear review without changing its version.
      // Its header must survive even when every leaf was already delivered.
      const priorReview = [...seenTasks].some((old) => old.startsWith(`${key.split("@review:")[0]}@review:`));
      const isNew = !seenTasks.has(key) && (route === "task/new" || !!reviewNotice(item) || priorReview);
      let heading = isNew
        ? groupHeading("states", { task: name, part_of: above.join(w.listing) }, description)
        : openTag("states", { task: name });
      if (reviewNotice(item)) heading += `\n${reviewNotice(item)}`;
      currentTask = { id, key, name, heading, isNew, briefs: [], leaves: [], rank, origIdx: tasks.length };
      tasks.push(currentTask);
      above = [];
    } else if (kind === "brief" && currentTask) {
      if (currentTask.isNew && item?.content) {
        currentTask.briefs.push([reviewNotice(item), String(item.content)].filter(Boolean).join(" "));
      }
    } else if ((kind === "summary" || kind === "state") && currentTask) {
      const bucket = kind === "summary" ? seenLines : seenStates;
      if (key && bucket.has(key)) {
        held.push(key);
        continue;
      }
      const isHistorical = route === "state/historical";
      currentTask.leaves.push({
        id,
        key,
        kind,
        isHistorical,
        item,
        passage: typeof item?.evidence?.passage === "string" ? item.evidence.passage.trim() : "",
        saidText: null,
        rank,
        seq: currentTask.leaves.length,
      });
    } else if (kind === "context") {
      const context = {
        name,
        description,
        kind: item.type === "constraint_context"
          ? item.type
          : [item.node?.kind, item.data?.kind].find((k) => typeof k === "string" && k),
      };
      if (bundle) contexts.set(bundle, context);
      unbundledContext = bundle ? null : context;
    } else if (kind === "constraint" || kind === "experience") {
      const bucket = kind === "constraint" ? seenConstraints : seenExperiences;
      if (key && bucket.has(key)) {
        held.push(key);
        continue;
      }
      const list = kind === "constraint" ? rules : lessons;
      const context = bundle ? contexts.get(bundle) : unbundledContext;
      const heading = contextHeading(kind, context);
      list.push({ id, key, heading, item, rank, origIdx: list.length });
    }
  }

  // Respect engine `why.rank` priority when present (falling back to input order).
  for (const t of tasks) {
    t.leaves.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.seq - b.seq));
    t.bestRank = t.leaves.reduce((best, leaf) => Math.min(best, leaf.rank), t.rank);
  }
  tasks.sort((a, b) => (a.bestRank !== b.bestRank ? a.bestRank - b.bestRank : a.origIdx - b.origIdx));
  rules.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.origIdx - b.origIdx));
  lessons.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.origIdx - b.origIdx));
  return { tasks, rules, lessons, held };
}

function groupedBlocks(tag, entries) {
  // Equal titles can describe different scopes. Budget and group by the full heading.
  const groups = new Map();
  for (const { heading, bullet } of entries) {
    if (!groups.has(heading)) groups.set(heading, []);
    groups.get(heading).push(bullet);
  }
  return [...groups].map(([heading, bullets]) =>
    [heading, ...bullets, `</${tag}>`].join("\n")
  );
}

function taskAllowance({ tasks, rules, lessons }, leafBudget) {
  if (!tasks.some((t) => t.isNew || t.leaves.length)) return leafBudget;
  const text = [
    ...groupedBlocks("constraints", rules),
    ...groupedBlocks("experiences", lessons),
  ].join("\n");
  const demand = text ? estimateTokens(text) + 1 : 0;
  return leafBudget - Math.min(demand, Math.floor(leafBudget * 0.4));
}

function sourceMicros(item) {
  const at = item?.source?.at;
  const ms = Date.parse(at ?? "");
  if (!Number.isFinite(ms)) return -Infinity; // Undated entries first, in input order.
  // Engine timestamps can differ within a millisecond, which Date.parse drops.
  const fraction = /\.\d{3}(\d{1,3})/.exec(at)?.[1] ?? "";
  return ms * 1000 + Number(fraction.padEnd(3, "0"));
}

function summariesFirst(a, b) {
  if (a.kind === b.kind) return 0;
  return a.kind === "summary" ? -1 : 1;
}

function fitTasks(tasks, taskBudget, w, cut) {
  const keptTasks = [];
  let taskRoom = taskBudget;
  for (const t of tasks) {
    if (!t.isNew && t.leaves.length === 0) continue;
    const frameText = `${t.heading}\n</states>`;
    const frameTokens = estimateTokens(frameText) + 1;
    if (frameTokens > taskRoom) {
      if (t.id) cut.push(t.id);
      for (const leaf of t.leaves) if (leaf.id) cut.push(leaf.id);
      continue;
    }
    let room = taskRoom - frameTokens;
    const fitted = [];
    for (const leaf of t.leaves) {
      const bullet = formatStateBullet(leaf, w);
      const cost = estimateTokens(bullet) + 1;
      if (cost > room) {
        if (leaf.id) cut.push(leaf.id);
        continue;
      }
      room -= cost;
      fitted.push({ ...leaf, bullet, at: sourceMicros(leaf.item) });
    }
    if (!t.isNew && fitted.length === 0) continue;
    // Evidence allocation and bounded ledger eviction depend on source order.
    fitted.sort((a, b) => summariesFirst(a, b) || a.seq - b.seq);
    taskRoom = room;
    keptTasks.push({
      id: t.id,
      key: t.key,
      name: t.name,
      heading: t.heading,
      isNew: t.isNew,
      briefs: t.briefs,
      attachedBriefs: [],
      leaves: fitted,
    });
  }

  return { keptTasks, usedByTasks: taskBudget - taskRoom };
}

/** First fit leaves, allowing each side to use the other's unused space. */
function fitLeaves(groups, leafBudget, w) {
  const { tasks, rules, lessons, held } = groups;
  const cut = [];
  for (const entry of rules) entry.bullet = formatRuleBullet("C", entry.item, w);
  for (const entry of lessons) entry.bullet = formatRuleBullet("X", entry.item, w);
  const { keptTasks, usedByTasks } = fitTasks(tasks, taskAllowance(groups, leafBudget), w, cut);
  let rulesRoom = leafBudget - usedByTasks;

  // Pass 1b: Fit constraints (likeliest first) then experiences (likeliest first).
  const keptRules = [];
  const keptLessons = [];
  const fitGroupEntries = (tag, source, dest) => {
    const openContexts = new Set();
    for (const entry of source) {
      const { heading, bullet } = entry;
      const wrapperCost = openContexts.has(heading) ? 0 : estimateTokens(`${heading}\n</${tag}>`) + 1;
      const cost = wrapperCost + estimateTokens(bullet) + 1;
      if (cost > rulesRoom) {
        if (entry.id) cut.push(entry.id);
        continue;
      }
      openContexts.add(heading);
      rulesRoom -= cost;
      dest.push(entry);
    }
  };
  fitGroupEntries("constraints", rules, keptRules);
  fitGroupEntries("experiences", lessons, keptLessons);

  return { keptTasks, keptRules, keptLessons, held, cut };
}

function assemble({ keptTasks, keptRules, keptLessons }, w, { chronological = false } = {}) {
  const blocks = [];
  for (const t of keptTasks) {
    const lines = [t.heading];
    for (const brief of t.attachedBriefs) {
      lines.push(`<original_message>\n${brief}\n</original_message>`);
    }
    const leaves = chronological
      ? [...t.leaves].sort((a, b) => summariesFirst(a, b) || a.at - b.at || a.seq - b.seq)
      : t.leaves;
    for (const leaf of leaves) {
      lines.push(leaf.bullet);
      if (leaf.saidText) lines.push(`<said>\n${leaf.saidText}\n</said>`);
    }
    lines.push("</states>");
    blocks.push(lines.join("\n"));
  }
  blocks.push(...groupedBlocks("constraints", keptRules), ...groupedBlocks("experiences", keptLessons));
  return blocks.length ? [w.intro, ...blocks].join("\n") : "";
}

function attachEvidence(selection, w, text, maxTokens, maxSaidTokens) {
  const { keptTasks } = selection;
  // Pass 2: Attach `<original_message>` briefs and `<said>` passages from
  // remaining token space, capped at `maxSaidTokens`.
  let currentTokens = estimateTokens(text);
  let saidBudget = Math.min(Math.max(0, maxTokens - currentTokens), Math.max(0, maxSaidTokens));
  const MIN_PASSAGE_TOKENS = 16;

  if (saidBudget > MIN_PASSAGE_TOKENS) {
    // New task briefs first, then state passages in task/leaf order.
    for (const t of keptTasks) {
      for (const rawBrief of t.briefs) {
        if (saidBudget <= MIN_PASSAGE_TOKENS) break;
        const wrapCost = estimateTokens("<original_message>\n\n</original_message>") + 1;
        const avail = saidBudget - wrapCost;
        if (avail < MIN_PASSAGE_TOKENS) break;
        const clipped = clipEscapedToTokens(rawBrief, avail);
        if (!clipped) continue;
        t.attachedBriefs.push(clipped);
        const nextText = assemble(selection, w);
        const nextTokens = estimateTokens(nextText);
        if (nextTokens <= maxTokens) {
          saidBudget -= Math.max(0, nextTokens - currentTokens);
          currentTokens = nextTokens;
          text = nextText;
        } else {
          t.attachedBriefs.pop();
          break;
        }
      }
    }

    for (const t of keptTasks) {
      for (const leaf of t.leaves) {
        if (saidBudget <= MIN_PASSAGE_TOKENS) break;
        if (!leaf.passage) continue;
        const wrapCost = estimateTokens("<said>\n\n</said>") + 1;
        const avail = saidBudget - wrapCost;
        if (avail < MIN_PASSAGE_TOKENS) break;
        const clipped = clipEscapedToTokens(leaf.passage, avail);
        if (!clipped) continue;
        leaf.saidText = clipped;
        const nextText = assemble(selection, w);
        const nextTokens = estimateTokens(nextText);
        if (nextTokens <= maxTokens) {
          saidBudget -= Math.max(0, nextTokens - currentTokens);
          currentTokens = nextTokens;
          text = nextText;
        } else {
          leaf.saidText = null;
          break;
        }
      }
    }
  }

  return text;
}

function trimOverflow(selection, w, text, maxTokens) {
  const { keptTasks, keptRules, keptLessons, cut } = selection;
  // Final defensive guarantee: never exceed maxTokens even by 1 token.
  while (text && estimateTokens(text) > maxTokens) {
    if (keptLessons.length > 0) {
      const dropped = keptLessons.pop();
      if (dropped.id) cut.push(dropped.id);
    } else if (keptRules.length > 0) {
      const dropped = keptRules.pop();
      if (dropped.id) cut.push(dropped.id);
    } else if (keptTasks.length > 0) {
      const last = keptTasks.at(-1);
      if (last.leaves.length > 0) {
        const dropped = last.leaves.pop();
        if (dropped.id) cut.push(dropped.id);
        if (!last.isNew && last.leaves.length === 0) keptTasks.pop();
      } else {
        const dropped = keptTasks.pop();
        if (dropped.id) cut.push(dropped.id);
      }
    } else {
      break;
    }
    text = assemble(selection, w);
  }

  return text;
}

/** Record only leaf versions that survived the final trim. */
function delivered({ keptTasks, keptRules, keptLessons, held, cut }, text) {
  const emitted = emptyLedger();
  for (const t of keptTasks) {
    if (t.key) emitted.tasks.push(t.key);
    for (const leaf of t.leaves) {
      if (!leaf.key) continue;
      if (leaf.kind === "summary") emitted.lines.push(leaf.key);
      else emitted.states.push(leaf.key);
    }
  }
  for (const r of keptRules) if (r.key) emitted.constraints.push(r.key);
  for (const x of keptLessons) if (x.key) emitted.experiences.push(x.key);

  const rawTop = keptRules[0]?.item?.content
    ?? keptTasks[0]?.leaves[0]?.item?.content
    ?? keptTasks[0]?.name
    ?? keptLessons[0]?.item?.content
    ?? null;
  const top = rawTop ? decodeXmlEntitiesOnce(rawTop) : null;

  return {
    text,
    tokens: estimateTokens(text),
    emitted,
    counts: {
      tasks: emitted.tasks.length,
      lines: emitted.lines.length,
      states: emitted.states.length,
      constraints: emitted.constraints.length,
      experiences: emitted.experiences.length,
      held: held.length,
      cut: cut.length,
      top,
    },
  };
}

/**
 * Render AgentMemory structured items within `maxTokens` (leaf-first, then
 * `<said>` / `<original_message>` from remaining token room capped at
 * `maxSaidTokens`).
 *
 * Returns `{ text, tokens, emitted, counts }` or `null` when nothing fits.
 * `emitted` records ONLY versioned keys that actually appear in `text`.
 */
export function renderAgentMemory(
  items,
  { ledger = null, lang = "en", maxTokens = 3900, maxSaidTokens = SAID_MAX_TOKENS } = {},
) {
  const w = WORDS[lang] ?? WORDS.en;
  const introTokens = estimateTokens(w.intro) + 1;
  const leafBudget = maxTokens - introTokens;
  if (leafBudget <= 0) {
    return null;
  }

  const selection = fitLeaves(groupItems(items, ledger, w), leafBudget, w);
  let text = assemble(selection, w);
  if (!text) return null;
  text = attachEvidence(selection, w, text, maxTokens, maxSaidTokens);
  text = trimOverflow(selection, w, text, maxTokens);
  if (!text) return null;
  // Reorder whole, newline-delimited bullets with their evidence after budgeting.
  if (selection.keptTasks.some((t) => t.leaves.length > 1)) {
    text = assemble(selection, w, { chronological: true });
  }
  return delivered(selection, text);
}
