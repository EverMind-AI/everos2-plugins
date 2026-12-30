// Give each public operation concrete inputs. Use a private home and loopback
// transport; do not touch installed credentials, open browsers or poll a live service.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { loadConfig } from "#everos/configuration";
import { resolveInvitation } from "#everos/invitation";
import { selectTarget } from "#everos/target";
import { createClient } from "#everos/memory-client";
import { adapters } from "#everos/history-inputs";
import { stamp } from "#everos/history-catalog";

export async function resultCases(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "port-contracts-"));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const file = path.join(dir, "client.json");
  const env = { HOME:dir, EVEROS_AUTH__CLIENT_CONFIG:file, EVEROS_NO_BROWSER:"1",
    GIT_CEILING_DIRECTORIES:path.dirname(dir), SSH_CONNECTION:"isolated", PATH:process.env.PATH };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous == null) delete process.env[name]; else process.env[name] = previous; });
  }

  const me = {subject:{id:"person"}, projects:[{id:"P", access:"member"}]};
  const server = createServer((req, res) => {
    req.resume();
    const data = { ...me, session_id:"S", turns:[], status:"joined", subject_id:"person",
      project_id:"P", require_approval:false, outside_projects:false, project_modes:{} };
    res.writeHead(200, { "content-type":"application/json" });
    res.end(JSON.stringify({data, jsonrpc:"2.0", id:1, result:{content:[]}}));
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const serverUrl = "http://127.0.0.1:" + server.address().port;
  const cfg = { ...loadConfig(env, {readOnly:true}), assistant:"codex", key:"local-test",
    url:serverUrl, subject:"person", dataDir:dir, isCurrent:() => true };
  const host = cfg.assistant;
  const client = createClient(cfg);
  const signal = AbortSignal.timeout(10000);
  const code = "abcdef".repeat(5);
  const request = resolveInvitation(code, cfg, serverUrl, env);
  const target = selectTarget(cfg, serverUrl, env);
  const profile = {url:serverUrl, key:cfg.key, subject:cfg.subject, assistant:host, env};
  const pair = path.join(dir, "pairing");
  const cancel = () => "cancel";
  const event = {session_id:"S",prompt:"hello"};
  const text = ["hello"];
  const filters = {redactInvitation:text, includesCredential:text, includesCredentialFragment:text, redactInviteCodes:text};
  const context = {dir, config:cfg, fingerprint:"f".repeat(64)};
  const transcript = path.join(dir, "empty.jsonl");
  fs.writeFileSync(transcript, "");
  const item = {host, file:transcript, id:"S"};
  item.stamp = stamp(item);
  const preview = path.join(dir, "preview");
  const note = path.join(dir, "note");
  fs.writeFileSync(preview, "{}");

  return {
    credentials:{...filters, isSetupMessage:text, isMemoryCleanupTool:text, hasMemoryCleanupCall:[event], omitMemoryCleanupTurns:[[]]},
    installation:{pluginVersion:[], historySkill:[], startPersonal:[]},
    "host-input":{hostLocale:[{locale:"zh-CN"}], literalInput:text, promptSession:[event], sessionEvent:[event], setupEvent:[event],
      stripHostWrappers:text, unpackCommand:text},
    presentation:{neutralizeFenceTokens:text, render:[[]], renderLive:[[]], summaryLine:[{}]},
    interaction:{askWorkspace:[cancel,{target:serverUrl, action:"init",plan:{}}],
      reviewWorkspace:[{target:serverUrl,action:"init",plan:{}},()=>false,()=>{ throw Error("expired"); },env],
      askRecording:[cancel,{label:"Alice",target:serverUrl},cfg.key], presentReview:[{ok:false,message:'No selection'},env],
      profileActions:[false], profilePrompt:[[],false], switchOptions:[cfg,serverUrl,env]},
    // A mismatched selection must stop both review entry points before presenting UI.
    review:{requestReview:[cfg,serverUrl,code,code,env], startReview:[{target:serverUrl,baseline:"stale"},env]},
    authorization:{cancelPairing:[cfg,env], pairingStatus:[cfg,env], waitForPairing:[cfg,env,"S"], presentPairing:[{target:serverUrl},code,cfg,env,{}],
      projectReply:[cfg,"S","hello",false], reviewMarker:[cfg]},
    browser:{openWebsite:[serverUrl], openReview:[{ok:false},env]},
    "history-choice":{askPerson:[cancel,{}], importQuestion:[context,{invitation:{name:"Project"},entries:[]},[]],
      reviewQuestion:[context,{name:"Project"},5]},
    "history-readers":{readSnapshot:[item,dir,adapters[host].transcript], sourceState:[item,cfg,true,{}]},
    "history-catalog":{discover:[dir,[],{sourceRoots:{}}], activityMtime:[item], stamp:[item], within:[dir,file]},
    transport:{forwardMcp:[cfg,"{}",null,2000,signal], invokeTool:[cfg,"read",{},signal], isMissingCallingSession:[{}], mcpFailure:text},
    "input-format":{...filters, parseSetupText:text, validReviewLink:[new URL(serverUrl),false,host,true]},
    website:{browserAccess:[cfg,host,env], transportWarning:[cfg], requestReview:[{target:"http://example.test"},host,cfg],
      preview:[cfg,serverUrl,code,signal]},
    target:{selectTarget:[cfg,serverUrl,env], targetUnchanged:[cfg,target,env], claimBinding:[cfg,serverUrl,env],
      restoreBinding:[cfg,{},env], matchesClaim:[cfg,{server:serverUrl},env]},
    identity:{connectionEntry:[cfg,env], credentialStatus:[cfg,serverUrl,undefined,signal],
      invitationPage:[request.service,serverUrl,code,{}], label:text, matchesTarget:[{},serverUrl,me,false],
      projectAccess:[me,"P"], serviceFor:[cfg,serverUrl,env], visibleIdentity:[serverUrl,me],
      identityTarget:[serverUrl,me], connectorHint:[serverUrl]},
    invitation:{invitationForAssistant:[code], containsPrivateInput:[code], hasPermanentKey:text,
      privateCodeTarget:[code], grantTarget:[code], requestContext:[code], needsLocalIdentity:[code],
      publicJoinResult:[{subject_id:"person"}], resolveInvitation:[code,cfg,serverUrl,env]},
    exchange:{exchangeInvitation:[{...request,target:serverUrl,key:cfg.key,signal}], savedIdentity:[serverUrl,cfg.key,undefined,signal]},
    claims:{accessClaims:[cfg,serverUrl,env]},
    capabilities:{capabilityLine:[{},cfg],engineHostName:[host],probeEngineStatus:[client,cfg,signal],
      supportsWorkQuery:[{},"light"], validCachedStatus:[{},cfg]},
    errors:{workspaceFailure:[{status:403,code:'pending_approval'}], errorHint:[401], recordingDenied:["denied",""], serviceFailure:[{status:401}], writeRejected:[{status:403,code:"forbidden"}], sessionConflict:["conflict",""]},
    "memory-client":{assistantScope:[client,signal], createClient:[cfg], originalSessionPage:[cfg,"S",1,signal,()=>{}],
      deadline:[100],describeError:[new Error("error")]},
    projects:{projectClient:[client,signal],projectOperations:[],projectSources:[cfg,"P",null,signal]},
    "history-api":{historyClient:[cfg], historyContext:[client,"P","profile",signal], importClient:[cfg,{}],
      reviewExcerpts:[client,"P",{},signal]},
    http:{sendHttp:[serverUrl,{signal}]},
    loopback:{serveNavigation:[serverUrl,()=>false], serveReview:[{page:"/review", present:()=>{}, isActive:()=>false, clear:()=>{}}],
      postConfirmation:[server.address().port,{accept:true},2000]},
    profiles:{approve:[file,host,"example"], fingerprint:["default",profile], hasLegacyProfile:[file,host],
      load:[file], select:[file,host,env,false], selectLocal:[file,host], update:[file,()=>true],
      withJoinLock:[file,signal,()=>true], withSubmission:[file,'a'.repeat(64),()=>true], write:[file,profile]},
    configuration:{fixedProfile:[env], overrides:[env], isConnected:[cfg], isLoopback:[serverUrl],
      loadConfig:[env], normalizeUrl:[serverUrl], readJsonObject:[file], resolveLang:["en","hello"],
      resolvePromptLang:["auto","zh-CN",env]},
    "pairing-store":{loadPairing:[pair],savePairing:[pair,{server:serverUrl,verifier:"private"}]},
    "application-store":{discardApplications:[cfg],pairingPath:[cfg],removePairing:[pair],
      records:[cfg],savePrivate:[note,{}],saveRecords:[cfg,[]]},
    "local-identity":{deviceName:[],existingAbsDir:[dir],isInsideDir:[dir,dir],gitUserEmail:[dir,env],
      gitUserName:[dir,env],readProfiles:[file],writeClientConfig:[file,profile]},
    "session-store":{importMarker:[cfg,"codex","batch"],pendingProjectImports:[cfg,"codex","S"],withImportMarker:[cfg,"codex","batch",()=>true],applyConnectionScope:[{},"conn"], claimWarning:[dir,"S"], connectionKey:[cfg],
      consumeSubagentBridgeCall:[dir,{session:"S",tool:"memory_search",args:{query:"hi"}}],
      engineSessionIdFor:[dir,"S"], ensureConnectionScope:[dir,"S",cfg], ledgerOf:[{}], mergeLedger:[{},{}],
      mutateState:[dir,"S",state=>state], nextEngineSessionId:["S",2], readState:[dir,"S"],
      readStateDetail:[dir,"S"], recordSubagentBridgeCall:[dir,{session:"S",tool:"memory_search",args:{query:"hi"},parentSession:["P"]}],
      recordTurnAuth:[dir,"S","T",{privacyGen:0,connKey:"conn"}],
      rememberPrompt:[dir,"S","T","hello"], toolRefreshFile:[dir], pruneState:[dir],
      replaceEngineIdentity:[{},"S"], requestToolRefresh:[dir], sessionIdFor:["S"], updateState:[dir,"S",{}]},
    "session-data":{emptyLedger:[]},
    "consolidation-store":{consolidateStatePath:[cfg],mutateConsolidationEntry:[cfg,()=>null],
      readConsolidationEntry:[cfg],retryDelay:[1],storageBackoff:[cfg]},
    "history-manifest":{adoptManifests:[cfg,context.fingerprint,"test"],importReminders:[cfg,context.fingerprint,"test"]},
    "history-store":{atomicJson:[note,{}],consumePreview:[preview],importLocation:[dir,context.fingerprint,env,{}],
      directoryForImport:[dir],hasCheckpoint:[note],importDeviceId:[context],localTasks:[context],
      manifestPath:[context,"tasks","test"],previousCheckpoint:[context,{request_id:"test"},()=>false],readJson:[note],statSync:[file]},
    "history-workspaces":{workspaceAnchors:[dir],anchorSpelling:["path",dir],readWorkspaceBrief:[dir],safeLabel:text},
    "history-fields":{readControl:[{}],writeControl:[{aliases:[]}]},
    repository:{tracked:[dir,["ls-files"]]},
    git:{gitOutput:[["rev-parse","--is-inside-work-tree"],dir],checkoutEvidence:[dir],localFolder:[dir],localLinks:[dir,'0'.repeat(64)],discoverRepositories:[dir]},
    tokens:{clipToTokens:["hello",10],estimateHistoryTokens:text,estimateTokens:text,safeSliceEnd:["hello",4]},
  };
}
