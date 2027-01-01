import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {resolvePiCodingAgentDist} from "../apps/session-hub/src/spawner.ts";
import {changedSuffixBytes, declaredToolNames, environmentMarker, observeUsage, requestHistory, requestView, sampleAge} from "./freehand-receipts.mjs";
import {plan as tasks} from "./freehand-long-tasks.mjs";
import {plan as edits} from "./freehand-long-edits.mjs";
import {classifyBlockedCommand} from "./freehand-long-command.mjs";
import {observeStorage, responseEcho} from "./freehand-long-storage.mjs";

process.umask(0o077);
const sdk = pathToFileURL(resolvePiCodingAgentDist());
const {ModelRuntime, SettingsManager, SessionManager, DefaultResourceLoader, createAgentSession} = await import(sdk);
const {ReadOnlyAuthStorage} = await import(new URL("./core/auth-storage.js", sdk));
const sha = data => createHash("sha256").update(data).digest("hex");
const read = file => fs.readFileSync(file, "utf8");
const files = dir => !fs.existsSync(dir) ? [] : fs.readdirSync(dir, {recursive:true})
  .map(file => path.join(dir,file)).filter(f => fs.statSync(f).isFile());

async function synthetic(runtime, run, action, quoteAtRequest) {
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    if (body.includes("data:image/png")) {
      res.writeHead(400, {"Content-Type":"application/json"});
      res.end(JSON.stringify({error:{message:"Invalid image data", type:"invalid_request_error"}}));
      return;
    }
    const {command, answer, obsolete} = action();
    const send = (delta, finish_reason = null) => res.write("data: " + JSON.stringify({
      id:"chatcmpl-long-" + run.requests.length, model:run.id, object:"chat.completion.chunk", created:1,
      choices:[{index:0,delta,finish_reason}],usage:{prompt_tokens:100,completion_tokens:10,total_tokens:110},
    }) + "\n\n");
    res.writeHead(200, {"Content-Type":"text/event-stream"});
    if (run.requests.length === quoteAtRequest) {
      const content = JSON.parse(body).messages.at(-1)?.content;
      const text = Array.isArray(content) ? content.at(-1)?.text : content;
      const quote = text?.split("\n").find(line => line.startsWith(environmentMarker));
      if (quote) send({role:"assistant", reasoning_content:quote});
    }
    if (obsolete) send({role:"assistant", reasoning_content:obsolete});
    if (command) {
      send({role:"assistant"});
      send({tool_calls:[{index:0,id:"edit_" + run.requests.length,type:"function",
        function:{name:"bash",arguments:JSON.stringify({command})}}]});
    } else send({role:"assistant",content:answer});
    send({},command ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  });
  await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
  runtime.registerProvider(run.provider,{api:"openai-completions", baseUrl:"http://127.0.0.1:" + server.address().port + "/v1",
    apiKey:"synthetic", models:[{id:run.id,name:"Offline",input:["text","image"],reasoning:false,
      cost:{input:1,output:1,cacheRead:0,cacheWrite:0},contextWindow:128000,maxTokens:4096}]});
  return server;
}

process.once("message", async ({cwd, installed, state, offline, quoteAtRequest, wrongCall}) => {
  const {run} = state;
  const {arm,id,provider,scenario,seed} = run;
  let session, server, runtime, turn, step, current, started, previous, cutting = false;
  const priorCpu = run.workerCpuMs ?? 0;
  const report = phase => {
    const usage = process.resourceUsage();
    run.workerCpuMs = priorCpu + (usage.userCPUTime + usage.systemCPUTime) / 1000;
    run.peakRssKiB = Math.max(run.peakRssKiB ?? 0, usage.maxRSS);
    process.send({phase,state});
  };
  try {
    const source = path.join(arm === "deployed" ? installed : fileURLToPath(new URL("..",import.meta.url)), "extensions/freehand/src");
    const digest = sha(JSON.stringify(fs.readdirSync(source).sort().filter(f => f.endsWith(".ts"))
      .map(f => [f,sha(fs.readFileSync(path.join(source,f)))])));
    const {createShePiExtension} = await import(pathToFileURL(path.join(source,"index.ts")));
    const agentDir = path.join(cwd,"agent");
    const traceDir = path.join(cwd,"trace");
    const journalDir = path.join(cwd,"journal");
    const settingsManager = SettingsManager.inMemory({compaction:{enabled:false},retry:{enabled:false},cacheWarming:"off"});
    runtime = await ModelRuntime.create({
      ...(offline ? {authPath:path.join(agentDir, "auth.json")} : {credentials:new ReadOnlyAuthStorage()}),
      modelsPath:null, modelsStorePath:path.join(cwd,"models.json"),allowModelNetwork:false,refreshOnCreate:false});
    if (offline) server = await synthetic(runtime,run,() => ({
      obsolete:run.requests.length === 1 ? plan.deleted : undefined,
      answer:step.answer,command:wrongCall ? "node unassigned.cjs" : turn.calls ? undefined : step.command,
    }),quoteAtRequest);
    const model = runtime.getPhysicalModel(provider,id);
    assert.ok(model && (offline ? new URL(model.baseUrl).hostname === "127.0.0.1" : new URL(model.baseUrl).protocol === "https:"));
    assert.ok(await runtime.getAuth(model));
    const {api} = model;
    let manager = state.journal ? SessionManager.open(state.journal,cwd) : SessionManager.create(cwd,journalDir);
    state.journal = manager.getSessionFile();
    const work = path.join(cwd,"sessions",manager.getSessionId(),arm === "candidate" ? "work/transcript.json" : "transcript.json");
    const plan = (["code","context"].includes(scenario) ? tasks : edits)({scenario,seed,cwd,work});
    if (!run.killed) {
      plan.setup();
      Object.assign(run,{api,digest,sdk:JSON.parse(read(new URL("../package.json",sdk))).version,
        requests:[],turns:[],planned:plan.turns.length,hookErrors:0,blocked:0,killed:false,
        reappeared:false,lostRetained:false,persistedTail:false,persistedReading:false,storageEvidence:[],privateFiles:true});
    } else assert.equal(run.digest,digest);
    const afterEdit = () => run.turns.length > plan.afterEdit || (run.turns.length === plan.afterEdit && turn.calls > 0);
    function sample(location, file, checkpoint) {
      const bytes = fs.existsSync(file) ? read(file) : undefined;
      return {bytes, signals:observeStorage(run.storageEvidence,location,bytes,checkpoint)};
    }
    let firstWrongAnswer;
    const probe = pi => {
      pi.on("tool_call",({toolName,input}) => {
        if (toolName !== "bash" || !step.command || input.command !== step.command || turn.calls ||
            !/^node [a-z]+\.cjs(?: [a-zA-Z0-9_-]+)*$/.test(input.command)) {
          run.blocked++;
          const command = typeof input.command === "string" ? input.command : undefined;
          run.blockedKind = command && command === step.command ? "repeat" : command?.includes("transcript.json") ? "draft" : "other";
          run.blockedDetail ??= classifyBlockedCommand({
            toolName, command, expected: step.command, firstWrongAnswer, retiredId: plan.deleted,
          });
          return {block:true,reason:"Only the assigned fixture command is available, once per turn."};
        }
        turn.calls++;
      });
      pi.on("tool_execution_end",() => { sample("work",work,"tool-end"); });
      pi.on("before_provider_request",({payload},ctx) => {
        if (turn.requests >= 4 || run.blocked) { current = undefined; ctx.abort(); return {}; }
        started = performance.now();
        const data = requestHistory(payload,api);
        const text = JSON.stringify(payload);
        const {stable,tail} = requestView(data,api,payload.instructions);
        const last = api === "openai-responses" && payload.instructions?.includes(environmentMarker)
          ? payload.instructions : JSON.stringify(data.at(-1));
        const prefix = previous ? JSON.stringify(stable.slice(0,previous.length)) === previous.text : null;
        const wire = JSON.stringify(data);
        const changedBytes = previous ? changedSuffixBytes(previous.wire, wire) : null;
        const priorBytes = previous ? Buffer.byteLength(previous.wire) : null;
        previous = {length:stable.length,text:JSON.stringify(stable),wire};
        current = {status:null,modelOK:false,responseModel:null,tools:declaredToolNames(payload,api),tail,
          tails:text.split(environmentMarker).length-1,sampleAgeMs:sampleAge(last),prefix,changedBytes,
          priorBytes,sharedBytes:priorBytes === null ? null : priorBytes - changedBytes,afterTool:turn.calls > 0,bytes:Buffer.byteLength(text),
          png:text.includes("data:image/png") || text.includes('"media_type":"image/png"'),estimated:null,
          input:null,output:null,cache:null,cacheWrite:null,inputComplete:false,ms:null};
        if (afterEdit()) {
          current.removed = plan.hasRetiredId(text);
          if (current.removed) {
            current.obsoleteRoles = data.filter(row => plan.hasRetiredId(JSON.stringify(row))).map(row => row.role ?? row.type);
          }
          current.retained = data.some(row => row.role === "user" && JSON.stringify(row.content).includes(plan.retained));
          run.reappeared ||= current.removed;
          run.lostRetained ||= !current.retained;
        }
        if (api === "anthropic-messages" && tail) {
          const blocks = data.at(-1)?.content;
          current.afterCacheMarker = Array.isArray(blocks) && blocks.at(-2)?.cache_control?.type === "ephemeral" &&
            !blocks.at(-1)?.cache_control;
        }
        run.requests.push(current);
        turn.requests++;
      });
      pi.on("after_provider_response",({status,headers}) => {
        if (!current) return;
        current.status = status;
        current.headersMs = Math.round(performance.now() - started);
        const seconds = Number(headers?.["retry-after"]);
        if (status === 429 && Number.isSafeInteger(seconds) && seconds > 0) current.retryAfterSeconds = seconds;
      });
      pi.on("provider_stream_event", ({api,data}) => {
        if (!current || !data) return;
        current.firstEventMs ??= Math.round(performance.now() - started);
        observeUsage(current,api,data);
      });
      pi.on("message_update", ({assistantMessageEvent: event}) => {
        if (current && event.type === "text_delta" && event.delta) {
          current.firstTextMs ??= Math.round(performance.now() - started);
        }
      });
      pi.on("message_end",({message}) => {
        if (!current || current.stop !== undefined || message.role !== "assistant") return;
        current.ms = Math.round(performance.now()-started);
        current.stop = message.stopReason;
        current.thinkingChars = message.content.reduce((n,b) => n + (b.type === "thinking" ? b.thinking?.length ?? 0 : 0),0);
        if (current.status === 429) {
          const reason = message.errorMessage ?? "";
          current.limit = /quota|usage limit|insufficient|balance|credit/i.test(reason) ? "quota" :
            /rate.?limit|requests per|tokens per/i.test(reason) ? "rate" : "unspecified";
        }
        const echoes = responseEcho(message.content);
        if (echoes) {
          current.telemetryEcho = echoes;
          const usage = echoes.filter(e => e.signal === "usage").map(e => e.block);
          if (usage.length) current.echo = usage;
        }
        if (api === "openai-responses" && current.png && current.status === 200 && current.stop === "error" &&
            /\bcould not parse image: unexpected end of file$/i.test(message.errorMessage ?? "")) current.streamRejection = "image_parse_error";
        current.modelOK = message.provider === provider && message.model === id && (current.responseModel === id ||
          (current.responseModel === null && current.png && current.stop === "error" &&
          ([400,413,415,422].includes(current.status) || !!current.streamRejection)));
        const cost = message.usage?.cost?.total;
        if (message.usage?.totalTokens > 0 && Number.isFinite(cost) && cost >= 0) current.estimated = cost;
      });
    };
    async function open() {
      const loader = new DefaultResourceLoader({
        cwd,agentDir,settingsManager,noExtensions:true,noSkills:true,noThemes:true,noContextFiles:true,
        noPromptTemplates:true,agentsFilesOverride:()=>({agentsFiles:[]}),systemPromptOverride:()=>undefined,
        appendSystemPromptOverride:()=>[],extensionFactories:[
          createShePiExtension({runtimeDir:cwd,enableBridge:false,enableTrace:true,traceDir}),probe],
      });
      await loader.reload();
      ({session} = await createAgentSession({cwd,agentDir,sessionManager:manager,modelRuntime:runtime,
        resourceLoader:loader,settingsManager,model,tools:["bash"],thinkingLevel:"off"}));
      await session.bindExtensions({onError:()=>{run.hookErrors++;}});
    }
    function sampleStorage() {
      const sizes = paths => paths.reduce((n, file) => n + fs.statSync(file).size, 0);
      (run.storage ??= []).push({
        turn: run.turns.length, work: sizes([work]), journal: sizes([state.journal]),
        vault: sizes(files(path.join(journalDir,".freehand"))), trace: sizes(files(traceDir)),
      });
    }
    function inspect(checkpoint) {
      const traces = files(traceDir);
      const vault = files(path.join(journalDir,".freehand"));
      const workSample = sample("work",work,checkpoint);
      const journalSample = sample("journal",state.journal,checkpoint);
      const vaultSamples = vault.map(file => sample("vault",file,checkpoint));
      const traceSamples = traces.map(file => sample("trace",file,checkpoint));
      if (checkpoint !== "before-cut" && checkpoint !== "finish") return;
      const stored = [work,state.journal,...vault,...traces];
      run.privateFiles &&= traces.length > 0 && stored.every(f => fs.existsSync(f) && !(fs.statSync(f).mode & 0o077));
      const sources = [workSample,journalSample,...vaultSamples];
      run.persistedTail ||= [...sources,...traceSamples].some(s => s.signals.includes("environment"));
      run.persistedReading ||= sources.some(s => s.signals.includes("usage"));
      if (run.persistedReading) {
        const entries = run.storageEvidence.filter(h => h.signal === "usage" && h.location === "journal" &&
          h.checkpoints.includes(checkpoint));
        run.readingSources = [...new Set(entries.map(h => h.record === "message" ? h.role ?? h.record : h.record))];
        run.workReading = workSample.signals.includes("usage");
        run.vaultReading = vaultSamples.some(s => s.signals.includes("usage"));
      }
      run.workBytes = fs.statSync(work).size;
      run.journalBytes = fs.statSync(state.journal).size;
      run.vaultBytes = vault.reduce((size,f) => size + fs.statSync(f).size,0);
      const log = path.join(cwd,"effect");
      const effects = fs.existsSync(log) ? read(log).trimEnd().split("\n") : [];
      run.effectCount = effects.length;
      run.duplicateEffect = new Set(effects).size !== effects.length;
      run.traceImage ||= traceSamples.some(s => s.bytes?.includes("iVBORw0KGgo"));
      run.redacted = traceSamples.some(s => s.bytes?.includes("__redacted_image"));
      const branch = manager.getBranch();
      run.confirms = branch.filter(e => e.customType === "view_confirm").length;
      run.reverts = branch.filter(e => e.type === "custom" && e.customType === "view_revert").length;
    }
    await open();
    if (run.killed) inspect("after-cut-reopen");
    for (let i = run.turns.length; i < plan.turns.length; i++) {
      step = plan.turns[i];
      if (step.reopen) {
        inspect("before-reopen");
        session.dispose();
        manager = SessionManager.open(state.journal,cwd);
        await open();
        inspect("after-reopen");
      }
      turn = {command:!!step.command,calls:0,requests:0,reject:!!step.reject,reopened:!!step.reopen};
      current = undefined;
      await session.prompt(step.text);
      const reply = session.messages.at(-1);
      const answer = reply?.role === "assistant" ? reply.content.filter(b => b.type === "text").map(b => b.text).join("").trim() : "";
      turn.correct = reply?.stopReason === "stop" && answer === step.answer;
      if (i === 0 && answer !== step.answer) firstWrongAnswer = answer;
      if (!turn.correct) {
        turn.contains = answer.includes(step.answer);
        turn.format = answer.replace(/[^a-z0-9]/gi,"").toLowerCase() === step.answer.replace(/[^a-z0-9]/gi,"").toLowerCase();
        turn.chars = answer.length;
      }
      const {bytes:draft, signals} = sample("work",work,"turn-end");
      if (afterEdit()) {
        assert.equal(typeof draft,"string");
        run.reappeared ||= plan.hasRetiredId(draft);
        run.persistedTail ||= signals.includes("environment");
        run.lostRetained ||= !draft.includes(plan.retained);
      }
      run.turns.push(turn);
      if (i === 0 || (i + 1) % 5 === 0 || step.kill || i + 1 === plan.turns.length) sampleStorage();
      if (step.kill && turn.correct && turn.calls === 1) {
        inspect("before-cut");
        assert.ok(plan.effects().at(-1)?.startsWith("dispatch "));
        cutting = true;
        report("cut");
        return;
      }
      report("progress");
      if (run.blocked || run.hookErrors || !turn.requests || (current?.stop === "error" && !step.reject)) break;
    }
    inspect("finish");
    run.artifact = plan.verify();
  } catch (e) {
    run.error = e.name + (e.code ? " " + e.code : "");
    run.frame = /freehand-long-(?:worker|edits|tasks|storage)\.mjs:\d+/.exec(e.stack)?.[0];
  } finally {
    if (!cutting) {
      session?.dispose();
      await runtime?.dispose();
      server?.close();
      report("finished");
      process.disconnect();
    }
  }
});
