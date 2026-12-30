import { rememberImport, projectSummary } from "./project-summary.js";
import { sessionEvent } from "#everos/host-input";
import { approvalReminder } from "../onboarding/pending-join.js";
import { consumePrivateInput, consumeProjectReply, privateInput, invitationForAssistant } from "../onboarding/private-input.js";
import { sessionBinding, switchHint } from "./session-policy.js";
import { buildAgentQuery, engineHostName } from "./agent-query.js";
import { isAgentMemoryItem } from "./agent-memory.js";
import { parseCommand, runCommand } from "../tools/commands.js";
import { setupRequest } from "../tools/command-input.js";
import { compactionCountForEngine, observeCompactionsInRecall } from "./compaction.js";
import { isConnected, resolveLang, resolvePromptLang } from "#everos/configuration";
import { supportsWorkQuery, validCachedStatus } from "#everos/capabilities";
import { createClient, deadline, describeError } from "#everos/memory-client";
import { automaticDecision, ensureSessionDetail } from "./session.js";
import { buildQuery, shouldRecall } from "./query.js";
import { render, renderLive, summaryLine } from "#everos/presentation";
import {
  AGENT_MEMORY_TYPES,
  AGENT_NAME, HOST_REVIEW,
  PROFILE_EVERY_RECALLS,
  RECALL_DEADLINE_MS,
  SEARCH_LIMIT,
} from "../../ports/constants.js";
import {
  claimWarning,
  connectionKey,
  ensureConnectionScope,
  engineSessionIdFor,
  ledgerOf,
  mergeLedger,
  mutateState,
  readStateDetail,
  recordTurnAuth,
  sessionIdFor,
  updateState,
} from "#everos/session-store";
import { readConversationBefore, scanCompactionsIncremental, transcriptFloor } from "../../ports/transcript.js";

const MIN_REMAINING_MS = 200;
const MIN_SERVER_BUDGET_MS = 100;
const MAX_SERVER_BUDGET_MS = 60000;

/** Optional profile data cannot use up the search deadline, even on a stuck transport. */
export async function readProfile(client, signal, timeoutMs = 1500) {
  const limit = AbortSignal.any([signal, deadline(timeoutMs)]);
  if (limit.aborted) return null;
  let stop;
  try {
    return await Promise.race([
      client.getProfile(limit),
      new Promise(resolve => {
        stop = () => resolve(null);
        limit.addEventListener("abort", stop, { once: true });
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (stop) limit.removeEventListener("abort", stop);
  }
}

function sameCursor(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.path === b.path
    && a.ino === b.ino
    && a.fileId === b.fileId
    && a.offset === b.offset
    && a.baseIndex === b.baseIndex
    && a.anchorHash === b.anchorHash
    && a.activeTurnId === b.activeTurnId
  );
}

/**
 * Compute client HTTP abort budget and server `budget.max_ms` from the true
 * remaining time since hook entry, reserving headroom for response return,
 * rendering, and locked ledger persistence. Returns `null` when not enough time
 * remains to make a useful search call.
 */
export function computeSearchBudget(timeoutMs, startedAt, now = Date.now()) {
  const total = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : RECALL_DEADLINE_MS;
  const elapsed = Math.max(0, now - startedAt);
  const remainingMs = total - elapsed;
  const reserveMs = Math.min(1200, Math.max(150, Math.floor(total * 0.2)));
  const serverMaxMs = Math.min(MAX_SERVER_BUDGET_MS, Math.floor(remainingMs - reserveMs));
  if (remainingMs < MIN_REMAINING_MS || serverMaxMs < MIN_SERVER_BUDGET_MS) {
    return null;
  }
  return { remainingMs: Math.floor(remainingMs), serverMaxMs };
}

/**
 * Build the `POST /api/v3/memories/search` body.
 *
 * Both modes share the configured tier, track and recall budget. AgentMemory mode
 * restricts the search to its five memory types.
 */
export function searchBody(prompt, hostSessionId, dataDir, project, config = {}, extra = {}) {
  const engineSession = hostSessionId ? engineSessionIdFor(dataDir, hostSessionId) : null;
  const agentOnly = config.memory === "agent_memory";
  const useEnvelope = config.track !== "chat" && (extra.useEnvelope !== undefined ? extra.useEnvelope === true : agentOnly);

  let query = null;
  if (useEnvelope) {
    query = buildAgentQuery({
      message: prompt,
      session: engineSession,
      host: engineHostName(AGENT_NAME),
      cwd: extra.cwd ?? "",
      before: extra.before ?? [],
      compactions: extra.compactions ?? 0,
      at: extra.at ?? new Date().toISOString(),
    });
  }
  if (!query) query = buildQuery(prompt);

  const body = {
    query,
    track: config.track ?? "work",
    tier: config.tier ?? "medium",
    top_k: SEARCH_LIMIT,
  };
  if (project?.id) body.project_id = project.id;
  if (engineSession) body.caller_session_id = engineSession;
  if (agentOnly && body.track === "work") body.types = [...AGENT_MEMORY_TYPES];
  if (Number.isInteger(extra.serverMaxMs) && extra.serverMaxMs >= 1) {
    body.budget = { max_ms: Math.min(MAX_SERVER_BUDGET_MS, extra.serverMaxMs) };
  }
  return body;
}

function stillCurrent(state, snapshot) {
  return state.upload
    && (state.privacyGen ?? 0) === snapshot.privacyGen
    && (state.compactionGen ?? 0) === snapshot.compactionGen
    && (!snapshot.connKey || !state.connKey || state.connKey === snapshot.connKey);
}

async function readContext({ config, debug, sessionId, scopedState, connKey, useEnvelope, transcriptPath }) {
  const initialPrivacyGen = scopedState.privacyGen ?? 0;
  // Read transcript OUTSIDE any state lock only when envelope context, an
  // active ledger, or pending compactions actually require it, using an
  // incremental verified tail cursor when a committed entry frontier is known.
  let scan = null;
  const needTranscript = Boolean(transcriptPath) && (
    useEnvelope || Boolean(scopedState.ledger) || (scopedState.pendingCompactions?.length ?? 0) > 0
  );
  if (needTranscript) {
    const cursor = !scopedState.lastCommittedTurnId || Number.isInteger(scopedState.lastCommittedEntryIndex)
      ? scopedState.transcriptCursor ?? null
      : null;
    const inc = await scanCompactionsIncremental(transcriptPath, cursor);
    scan = inc.scan;
    if (scan?.compactions?.length) {
      const observed = observeCompactionsInRecall(config.dataDir, sessionId, scan, transcriptPath);
      if (observed.changed) debug("observed fresh compaction; cleared local AgentMemory ledger");
    }
    if (inc.nextCursor && !sameCursor(scopedState.transcriptCursor, inc.nextCursor)) {
      mutateState(config.dataDir, sessionId, (cur) => {
        if (connKey && cur.connKey && cur.connKey !== connKey) return null;
        return { ...cur, transcriptCursor: inc.nextCursor };
      });
    }
  }

  const stateDetail = readStateDetail(config.dataDir, sessionId);
  if (
    !stateDetail.ok
    || !stateDetail.state.upload
    || (stateDetail.state.privacyGen ?? 0) !== initialPrivacyGen
    || (connKey && stateDetail.state.connKey && stateDetail.state.connKey !== connKey)
  ) {
    debug("upload/privacy/connection changed before reading context; aborting");
    return undefined;
  }
  const state = stateDetail.state;

  const before = useEnvelope && transcriptPath
    ? await readConversationBefore(transcriptPath, {
      allowedTurns: state.allowedTurns,
      allowedTurnsPath: state.allowedTurnsPath,
      prompts: state.prompts,
      scan,
    })
    : [];

  return { before, state };
}

function beginSearch({ config, debug, sessionId, snapshot, state }) {
  // Atomic pre-HTTP generation guard + recall count update: guarantees no HTTP
  // request leaves the machine if /off, /on, compaction, or a connection switch
  // landed while reading `before`.
  let preHttpAborted = false;
  let previousRecalls = state.recalls;
  const preCheck = mutateState(config.dataDir, sessionId, (cur) => {
    if (!stillCurrent(cur, snapshot)) {
      preHttpAborted = true;
      return null;
    }
    previousRecalls = cur.recalls;
    return { ...cur, recalls: cur.recalls + 1 };
  });
  if (preHttpAborted) {
    debug("aborted before HTTP search: upload/privacy/compaction/connection changed");
    return undefined;
  }
  if (!preCheck.ok) {
    const latest = readStateDetail(config.dataDir, sessionId);
    if (!latest.ok || !stillCurrent(latest.state, snapshot)) {
      debug("aborted before HTTP search: state unreadable or stale after lock contention");
      return undefined;
    }
  }
  return previousRecalls;
}

function renderAndCommit({ config, debug, sessionId, snapshot, found, profile, prompt, ownSession, locale }) {
  // Detect AgentMemory template language strictly from AgentMemory items before
  // falling back to the user prompt, so a #1 English generic hit cannot flip
  // Chinese AgentMemory into English templates.
  const agentContents = Array.isArray(found.items)
    ? found.items.filter((i) => isAgentMemoryItem(i)).map((i) => i?.content)
    : [];
  const lang = resolveLang(config.lang, ...agentContents, prompt);
  const feedbackLang = resolvePromptLang(config.lang, locale);

  const renderWithLedger = (ledger) => render(
    found.items,
    profile,
    {
      self: config.subject,
      longDocuments: config.longDocuments === true,
      ownSession,
      ledger,
      lang,
      feedbackLang,
    },
  );

  // Arbitrate AgentMemory leaf claiming INSIDE the state lock against the
  // latest persisted ledger so two overlapping recalls never inject the same
  // leaf version twice, and reject any result whose generation went stale.
  let stale = false;
  let rendered = null;
  const commit = mutateState(config.dataDir, sessionId, (cur) => {
    if (!stillCurrent(cur, snapshot)) {
      stale = true;
      return null;
    }
    rendered = renderWithLedger(ledgerOf(cur));
    // Count rendered memory separately from search attempts, including timeouts.
    const observed = Boolean(rendered?.block) && !cur.recalled;
    if (!rendered?.emitted) return observed ? { ...cur, recalled: true } : null;
    const { ledger, changed } = mergeLedger(cur.ledger, rendered.emitted);
    if (!changed && !observed) return null;
    return { ...cur, ...(observed ? { recalled: true } : {}), ...(ledger ? { ledger } : {}) };
  });
  if (stale) {
    debug("discarded stale recall result: session upload/privacy/compaction/connection changed while in flight");
    return undefined;
  }
  if (!commit.ok) {
    // Fail-open on lock timeout only if state is still readable, authorized,
    // and in the same generation; never inject after /off or state corruption.
    const latest = readStateDetail(config.dataDir, sessionId);
    if (!latest.ok || !stillCurrent(latest.state, snapshot)) {
      debug("discarded stale recall result after lock timeout");
      return undefined;
    }
    rendered = renderWithLedger(ledgerOf(latest.state));
    debug("ledger persistence skipped due to state lock contention");
  }

  return rendered;
}

function takeLiveWork({ config, sessionId, connKey }) {
  // The team's live work as the last turn's activity report found it, told
  // once per change (activity.js) — disabled in agent_memory-only mode.
  let freshLive = null;
  const liveDetail = readStateDetail(config.dataDir, sessionId);
  if (
    liveDetail.ok
    && liveDetail.state.destination !== "personal"
    && liveDetail.state.upload
    && (!connKey || !liveDetail.state.connKey || liveDetail.state.connKey === connKey)
  ) {
    const liveBlock = renderLive(liveDetail.state.live);
    freshLive = liveBlock && liveBlock.key !== liveDetail.state.liveShown ? liveBlock : null;
    if (freshLive) {
      mutateState(config.dataDir, sessionId, (cur) => {
        if (connKey && cur.connKey && cur.connKey !== connKey) return null;
        return { ...cur, liveShown: freshLive.key };
      });
    }
  }
  return freshLive;
}

/**
 * UserPromptSubmit: observe compactions, build privacy-safe conversation
 * context, search memories within the remaining hook budget, render a
 * <=6,000-token `<everos_memory>` block, and arbitrate & commit ONLY emitted
 * AgentMemory version keys inside the state lock after verifying upload,
 * privacy, compaction, and connection generations did not change.
 */
export async function recall(input, options) {
  const event=sessionEvent(input);
  const config=options.config;
  try {
    if (rememberImport(config,AGENT_NAME,event)) {
      if (event.id) recordTurnAuth(config.dataDir,event.id,event.turn,{denied:true,protect:true});
      return undefined;
    }
  } catch { return undefined; }
  const result=await recallMemory(input,options);
  if (result?.stop || !event.primary || parseCommand(event.prompt) || setupRequest(event.prompt) ||
      config?.needsApproval || config?.profileError || privateInput(event.prompt)) return result;
  try {
    const notice = await projectSummary(config, AGENT_NAME, event, options.separateProjectContext);
    if (notice) {
      const merged = { ...result };
      for (const [field, text] of Object.entries(notice)) {
        if (text) merged[field] = [result?.[field], text].filter(Boolean).join("\n");
      }
      return merged;
    }
  } catch { /* An unavailable summary never interferes with recall. */ }
  return result;
}

async function recallMemory(input, { config, debug, injectContext = true, prepareContext }) {
  const startedAt = Date.now();
  const event = sessionEvent(input);
  const prompt = event.prompt;
  const rawId = typeof event.id === "string" ? event.id.trim() : "";
  const hasRealSessionId = Boolean(rawId && rawId !== "unknown" && rawId !== "default" && event.id.length <= 512);
  const sessionId = hasRealSessionId ? event.id : "unknown";
  const turnId = event.turn;
  const command = parseCommand(prompt);
  const isSetupCmd = ["profile", "confirm", "web"].includes(command?.name);
  if (!event.primary) {
    if (isSetupCmd || (privateInput(prompt) && !invitationForAssistant(prompt))) {
      return { stop: "EverOS: use a persisted primary user session to connect or change settings. No credentials were sent." };
    }
    debug?.("subagent session; skipping recall");
    return undefined;
  }

  const initialDetail = readStateDetail(config.dataDir, sessionId);
  if (HOST_REVIEW) {
    const reply = await consumeProjectReply(input, config, initialDetail);
    if (reply) {
      if (hasRealSessionId) recordTurnAuth(config.dataDir, sessionId, turnId, { denied: true, protect: true });
      return { stop: reply };
    }
  }
  if (privateInput(prompt)) {
    if (hasRealSessionId) recordTurnAuth(config.dataDir, sessionId, turnId, { denied: true, protect: true });
    if (!isSetupCmd && invitationForAssistant(prompt)) return undefined;
    // Typed profile additions, confirmations and web logins are local
    // controls. Do not let a command failure fall through to inference.
    if (isSetupCmd) {
      try {
        return await runCommand(command, input, { config, debug });
      } catch {
        return { stop: "EverOS: check the connection status before trying again." };
      }
    }
    return { stop: await consumePrivateInput(input, config) };
  }
  if (isSetupCmd) {
    // Non-secret setup commands (e.g. /everos:profile list, /everos:web) stay
    // local without marking the conversation with a privacy gap (hadOffGap).
    try {
      return await runCommand(command, input, { config, debug });
    } catch {
      return { stop: "EverOS: check the connection status before trying again." };
    }
  }
  if (hasRealSessionId && event.transcript && !["personal", "sync"].includes(command?.name) && initialDetail.ok && initialDetail.state.transcriptPath !== event.transcript) {
    updateState(config.dataDir, sessionId, { transcriptPath: event.transcript });
  }
  if (command) return runCommand(command, input, { config, debug });
  if (setupRequest(prompt)) {
    if (hasRealSessionId) recordTurnAuth(config.dataDir, sessionId, turnId, { denied: true, protect: true });
    return undefined;
  }

  if (initialDetail.ok && initialDetail.state.destination === "personal" && (initialDetail.state.live || initialDetail.state.liveShown)) {
    mutateState(config.dataDir, sessionId, (cur) => cur.destination === "personal"
      ? { ...cur, live: undefined, liveShown: undefined } : null);
  }
  if (!initialDetail.ok) {
    debug("session state is unreadable; pausing search (run /everos:off or /everos:on to reset)");
    return undefined;
  }
  if (!initialDetail.state.upload || !isConnected(config) || config.needsApproval || config.profileError) {
    recordTurnAuth(config.dataDir, sessionId, turnId, {
      privacyGen: initialDetail.state.privacyGen ?? 0,
      denied: true,
      protect: initialDetail.state.upload,
    });
    if (!initialDetail.state.upload) {
      debug("upload is off for this session; not searched");
      let offState = initialDetail.state;
      const key = connectionKey(config);
      if (
        event.primary !== false
        && offState.targetPaused
        && isConnected(config)
        && !config.needsApproval
        && !config.profileError
        && sessionBinding(offState, key) !== "pause"
      ) {
        const reconciled = ensureConnectionScope(config.dataDir, sessionId, config);
        if (reconciled.state) offState = reconciled.state;
      }
      const targetSwitched = Boolean(
        offState.targetPaused
        || sessionBinding(offState, key) === "pause",
      );
      if (!injectContext || targetSwitched) return undefined;
      return {
        additionalContext: "EverOS automatic memory is off for this conversation. Do not call EverOS tools unless the user explicitly asks.",
      };
    }
    debug("not connected or approval needed; not searched");
    if (hasRealSessionId && injectContext && !initialDetail.state.targetPaused) {
      const reminder = approvalReminder(config, sessionId);
      if (reminder) return { additionalContext: reminder };
    }
    return undefined;
  }

  const scoped = ensureConnectionScope(config.dataDir, sessionId, config);
  if (!scoped.ok) {
    recordTurnAuth(config.dataDir, sessionId, turnId, { denied: true, protect: true });
    return scoped.paused && scoped.notify ? { systemMessage: switchHint } : undefined;
  }
  const connKey = connectionKey(config);
  const scopedDetail = scoped;
  if (!scopedDetail.ok || !scopedDetail.state.upload) {
    debug("upload turned off or state unreadable after connection scope check; aborting");
    return undefined;
  }
  const scopedState = scopedDetail.state;
  const initialPrivacyGen = scopedState.privacyGen ?? 0;

  // With no turn to authorize and no possible context, a local command or
  // short prompt needs no request, including a scope lookup.
  if (!turnId && !event.transcript && !scopedState.transcriptPath && !shouldRecall(prompt)) return undefined;

  const client = createClient(config);
  let failureCheckingScope;
  const decision = await automaticDecision(client, {
    hostSessionId: sessionId, dataDir: config.dataDir, cwd: event.cwd ?? process.cwd(),
    signal: deadline(config.recallTimeoutMs),
  }).catch((err) => { failureCheckingScope = err; return null; });
  if (!decision || !decision.canRecall) {
    recordTurnAuth(config.dataDir, sessionId, turnId, { privacyGen: initialPrivacyGen, denied: true, protect: true });
    if (failureCheckingScope && claimWarning(config.dataDir, sessionId)) {
      return { systemMessage: `EverOS at ${config.url} ${describeError(failureCheckingScope)} — this prompt goes without memories.` };
    }
    debug("Automatic memory paused: no permitted destination");
    if (!failureCheckingScope && injectContext && (decision?.reason === "outside" || decision?.reason === "project_off")) {
      return {
        additionalContext: "EverOS automatic memory is paused for this conversation. Do not call EverOS tools unless the user explicitly asks.",
      };
    }
    return undefined;
  }
  const readOnlyRecall = !decision.canCapture;
  const permission = decision.destination;

  if (readOnlyRecall) {
    // Read-only projects allow automatic recall without ever opening a server session or capturing turns.
    recordTurnAuth(config.dataDir, sessionId, turnId, { privacyGen: initialPrivacyGen, denied: true, protect: true });
    if (!injectContext) return undefined;
  } else {
    if (prepareContext) {
      const current = readStateDetail(config.dataDir, sessionId);
      if (!current.ok || !current.state.upload || current.state.targetPaused ||
          current.state.connKey !== connKey || (current.state.privacyGen ?? 0) !== initialPrivacyGen ||
          current.state.turnAuth?.[turnId]?.denied || config.isCurrent?.() === false) return undefined;
      await prepareContext();
    }

    // Stamp turn authorization before short-prompt filtering so Stop
    // knows which privacy generation and connection authorized this turn.
    const transcriptPathPre = event.transcript ?? scopedState.transcriptPath;
    if (turnId) {
      const authRes = recordTurnAuth(config.dataDir, sessionId, turnId, { privacyGen: initialPrivacyGen, connKey });
      if (!authRes.written) return undefined;
    } else if (scopedState.protectHistory && !scopedState.privacyFloor && transcriptPathPre) {
      // Some hosts give only Stop a turn id. On the first verified submit
      // after a private interval trust only future entries in this exact log.
      const floor = await transcriptFloor(transcriptPathPre);
      if (floor) {
        const recorded = mutateState(config.dataDir, sessionId, cur => {
          if (!cur.upload || cur.connKey !== connKey || (cur.privacyGen ?? 0) !== initialPrivacyGen) return null;
          return { ...cur, privacyFloor: { ...floor, privacyGen: initialPrivacyGen } };
        });
        if (!recorded.written) return undefined;
      }
    }

    // Capture-only adapters still need the same per-turn authorization.
    if (!injectContext) return undefined;
  }
  const transcriptPath = event.transcript ?? scopedState.transcriptPath;
  const agentOnly = config.memory === "agent_memory";
  const cachedStatus = validCachedStatus(scopedState, config);
  const useEnvelope = !readOnlyRecall && config.track !== "chat" && (agentOnly || supportsWorkQuery(cachedStatus, config.tier));

  const context = await readContext({ config, debug, sessionId, scopedState, connKey, useEnvelope, transcriptPath });
  if (!context) return undefined;
  const { before, state } = context;
  if (!shouldRecall(prompt, { hasBefore: before.length > 0 })) {
    debug("skipped: slash command or below the token floor");
    return undefined;
  }

  const timing = computeSearchBudget(config.recallTimeoutMs, startedAt);
  if (!timing) {
    debug(`skipped search: remaining hook budget too low (timeout=${config.recallTimeoutMs}ms)`);
    return undefined;
  }

  const snapshot = {
    privacyGen: state.privacyGen ?? 0,
    compactionGen: state.compactionGen ?? 0,
    connKey,
  };

  const previousRecalls = beginSearch({ config, debug, sessionId, snapshot, state });
  if (previousRecalls === undefined) return undefined;
  const wantProfile = !agentOnly && previousRecalls % PROFILE_EVERY_RECALLS === 0;

  const signal = deadline(timing.remainingMs);
  let project = readOnlyRecall ? decision.recallProject : (state.destination === "project" ? state.boundProject : undefined);
  let ownSession = null;
  if (!readOnlyRecall) {
    try {
      const opened = await ensureSessionDetail(client, { permission, hostSessionId: sessionId, dataDir: config.dataDir, cwd: event.cwd ?? process.cwd(), memory: config.memory, signal, debug });
      const verified = readStateDetail(config.dataDir, sessionId);
      if (!verified.ok) return undefined;
      project = verified.state.destination === "personal" ? null : verified.state.project;
      if (opened.project !== undefined && event.id) ownSession = opened.id;
    } catch (error) {
      debug(`recall session identity failed: ${error.message}`);
      if (state.destination === "auto") updateState(config.dataDir, sessionId, { project: undefined });
      if (!permission.unrestricted) return undefined;
    }
  }
  const current = readStateDetail(config.dataDir, sessionId);
  const replaced = ownSession && current.state.engineSessionId === ownSession
    && state.engineSessionId !== ownSession;
  if (replaced) snapshot.compactionGen = current.state.compactionGen ?? 0;
  if (!current.ok || !stillCurrent(current.state, snapshot) || current.state.connKey !== snapshot.connKey) {
    return undefined;
  }
  if (current.state.destination === "personal") project = null;
  const remaining = computeSearchBudget(config.recallTimeoutMs, startedAt);
  if (!remaining) {
    return claimWarning(config.dataDir, sessionId)
      ? { systemMessage: `EverOS at ${config.url} is not answering within the recall deadline.` }
      : undefined;
  }
  const body = searchBody(prompt, ownSession ? event.id : null, config.dataDir, project, config, {
    useEnvelope,
    cwd: event.cwd ?? "",
    before: ownSession && !replaced ? before : [],
    compactions: ownSession ? compactionCountForEngine(current.state) : 0,
    at: new Date(startedAt).toISOString(),
    serverMaxMs: remaining.serverMaxMs,
  });

  let failure = null;
  const search = client.search(body, signal).catch((error) => {
    failure = error;
    debug(`search failed: ${error.message}`);
    return null;
  });

  const [found, profile] = await Promise.all([search, wantProfile
    ? readProfile(client, signal, Math.min(1500, Math.floor(remaining.remainingMs / 4)))
    : null]);
  if (found === null) {
    const afterErr = readStateDetail(config.dataDir, sessionId);
    if (!afterErr.ok || !afterErr.state.upload || (afterErr.state.privacyGen ?? 0) !== snapshot.privacyGen) {
      return undefined;
    }
    return claimWarning(config.dataDir, sessionId)
      ? { systemMessage: `EverOS at ${config.url} ${describeError(failure)} \u2014 this prompt goes without memories.` }
      : undefined;
  }
  // The engine can return HTTP 200 with whatever was ready at the deadline.
  const truncatedBy = found.meta?.truncated?.by ?? found.truncated?.by;
  const degraded = found.meta?.degraded ?? found.degraded;
  const timedOut = truncatedBy === "time" || (Array.isArray(degraded) && degraded.includes("deadline"));
  if (Array.isArray(degraded) && degraded.length) debug(`degraded routes: ${degraded.join(", ")}`);

  const rendered = renderAndCommit({ config, debug, sessionId, snapshot, found, profile, prompt, ownSession, locale: event.locale });
  if (rendered === undefined) return undefined;
  const freshLive = agentOnly || config.track === "chat" ? null : takeLiveWork({ config, sessionId, connKey });

  debug(
    `recall done: items=${found.items?.length ?? 0} tokens=${rendered?.tokens ?? 0}`
    + (rendered?.counts?.agent ? ` agent=${JSON.stringify(rendered.counts.agent)}` : "")
    + (truncatedBy ? ` truncated=${truncatedBy}` : ""),
  );

  if (!rendered && !freshLive) {
    if (timedOut) {
      return { systemMessage: "EverOS memory search timed out. No memories were added to this prompt." };
    }
    debug("no hits");
    return config.verbose ? { systemMessage: "EverOS: no relevant memory" } : undefined;
  }
  const blocks = [rendered?.block, freshLive?.block].filter(Boolean);
  const summary = [
    rendered ? summaryLine(rendered.counts) : null,
    freshLive ? "EverOS: live work of the team" : null,
    timedOut ? "Search timed out. Results may be incomplete." : null,
  ].filter(Boolean).join(" \u00b7 ");
  return { additionalContext: blocks.join("\n"), systemMessage: summary || undefined };
}
