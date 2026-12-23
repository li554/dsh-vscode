// Derived from Penro Loop v1.1.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.
import { recordHybridStats, shadowDirectory } from "./shadow.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { archive, loadArchive, readArchive } from "./penro-vault.js";
import { validArchiveId } from "./penro-ids.js";
import { fidelityContract } from "./penro-presets.js";
import { isCheckpointKind } from "./plan.js";
import { hybridSettings } from "./settings.js";
import {
  PolicyController,
  resolveModelConservatism,
  resolvePriceRates,
  resolvePricingCliff,
  inventoryContext,
  deletionBoundaryError,
} from "./penro-policy.js";

export const MAX_FOLD_CHANGES = 8;

const cue = (s) => s.replace(/\s+/g, " ").replace(/[<>]/g, "").trim().slice(0, 95);
const checkpoint = (m) => isCheckpointKind(m?.source?.kind);
const calls = (m) => m?.content?.filter((b) => b.type === "tool-call") ?? [];
const content = (m) =>
  m?.content
    ?.map((b) =>
      b.type === "text" ? b.text : b.type === "tool-call" ? b.name + " " + b.arguments : "[" + b.type + "]",
    )
    .join("\n") ?? "";
const groupId = (kind, seq) => (kind === "summary" ? "x" : "r") + String(seq).padStart(6, "0");

// The suffix boundary keeps js/json/jsonl and c/cpp distinct.
// Preserve drive letters and 8.3 components so vault checks see the full path.
const FILE_REF_RE = /(?<![\p{L}\p{M}\p{N}_./~-])(?:[A-Za-z]:)?[\p{L}\p{M}\p{N}_./~-]+\.(?:js|jsx|ts|tsx|mjs|cjs|py|c|cc|cpp|h|hpp|rs|go|java|json|jsonl|yml|yaml|toml|md|csv|txt|sh|html|css)\b/gu;

function inputOf(call) {
  try {
    return typeof call.arguments === "string" ? JSON.parse(call.arguments) : call.arguments;
  } catch {
    return undefined;
  }
}

function stepFiles(message) {
  const paths = new Set();
  const root = shadowDirectory().replace(/\\+/g, "/").toLowerCase();
  const isVault = (path) => path.toLowerCase().includes(root) || /compaction-spine|spine-shadow/i.test(path);
  const add = (value) => {
    if (typeof value !== "string" || !value || value.length > 4096) return;
    const path = value.replace(/\\+/g, "/");
    if (!isVault(path)) paths.add(path);
  };
  // Mask the whole root before tokenizing; a space in an unquoted temp
  // directory must not leave a path suffix that looks like a new file.
  const vaultRoot = new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  const scan = (raw, shell = false) => {
    const normalized = raw.replace(/\\+/g, "/").replace(vaultRoot, "spine-shadow");
    const rest = !shell ? normalized : normalized.replace(/"([^"\r\n]+)"|'([^'\r\n]+)'/g, (whole, double, single) => {
      const path = double ?? single;
      if (!/\.[^./\s]+$/.test(path)) return whole;
      add(path);
      return " ";
    });
    for (const path of rest.match(FILE_REF_RE) ?? []) add(path);
  };
  for (const call of calls(message)) {
    if (call.name === "live_compact_context") continue;
    const input = inputOf(call);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      scan(typeof call.arguments === "string" ? call.arguments : JSON.stringify(input ?? {}));
      continue;
    }
    // Never run the heuristic over a path field a second time.
    const { path, file_path, filePath, command, ...other } = input;
    for (const direct of [path, file_path, filePath]) add(direct);
    if (typeof command === "string") scan(command, true);
    else if (command != null) scan(JSON.stringify(command));
    if (Object.keys(other).length) scan(JSON.stringify(other));
  }
  return paths;
}

function rangeTitle(group) {
  const message = group.messages[0];
  const call = calls(message)[0];
  if (!call) {
    // DSH checkpoints prepend a fixed warning block before the summary.
    const text = checkpoint(message) ? message.content?.[1]?.text : undefined;
    return cue((text ?? content(message)).slice(0, 150)).slice(0, 48);
  }
  const input = inputOf(call);
  const hint = input?.path ?? input?.file_path ?? input?.command ?? "";
  return cue(call.name + " " + (typeof hint === "string" ? hint : "")).slice(0, 48);
}

function groupsOf(engine, session, pairing) {
  const result = [];
  const nodes = session.surface.nodes;
  const meter = engine.ctx.tokenMeter;
  const prices = new Map(meter.measure(session).nodes.map((n) => [n.seq, n.tokens]));
  const updates = pairing.visibleTodoUpdates(session, nodes);
  const lastTodo = updates[0]?.open ? nodes[updates[0].index] : undefined;
  const systemBoundary = nodes.findLastIndex((seq) => session.eventAt(seq).type === "system/message");
  for (let i = 0; i < nodes.length; ) {
    const start = nodes[i];
    const e = session.eventAt(start);
    if (!["assistant/message", "tool/result", "user/message"].includes(e.type)) {
      i++;
      continue;
    }
    const message = session.deriveEventMessage(e);
    const kind = checkpoint(message) ? "summary" : e.type === "user/message" ? "user" : "work";
    const seqs = [start];
    let complete = pairing.before(session, start);
    while (!pairing.after(session, nodes[i])) {
      if (i + 1 >= nodes.length || session.eventAt(nodes[i + 1]).type !== "tool/result") {
        complete = false;
        break;
      }
      seqs.push(nodes[++i]);
    }
    const messages = seqs.map((seq) => session.deriveEventMessage(session.eventAt(seq)));
    const tokens = seqs.reduce((n, seq, j) => n + (prices.get(seq) ?? meter.estimateMessage(messages[j])), 0);
    const group = {
      start,
      end: nodes[i++],
      id: groupId(kind, start),
      kind,
      complete,
      tokens,
      seqs,
      messages,
      tool: calls(message).length > 0,
    };
    if (i - 1 <= systemBoundary || seqs.includes(lastTodo)) group.complete = false;
    result.push(group);
  }
  return result;
}

function ptcOnly(engine, agent) {
  try {
    const tools = engine.hostService("tools");
    if (!tools?.get?.("run_code", agent)) return false;
    // 0.3 roots expose their callable entries; 0.2 distinguishes SDK schemas
    // from the schemas actually sent to the model.
    const entries = typeof tools.getAll === "function" ? tools.getAll(agent)
      : tools.wireSchemas?.(agent)?.schemas ?? tools.schemas?.(agent);
    return entries?.length === 1 && entries[0].name === "run_code";
  } catch {
    return false;
  }
}

function soloCall(controller, groups, exec) {
  const session = exec.agent.session;
  const outerId = exec.rootCallId || exec.callId;
  const nested = !!exec.parent || outerId !== exec.callId;
  const active = groups.at(-1);
  const outerCalls = calls(active?.messages[0]);
  if (
    !outerId || !active || session.eventAt(active.start).type !== "assistant/message" ||
    outerCalls.length !== 1 || outerCalls[0].id !== outerId || active.messages.length !== 1 ||
    session.surface.nodes.at(-1) !== active.start ||
    groups.some((g) => !g.complete && g.tool && calls(g.messages[0]).length > 1 &&
      g.messages.length <= calls(g.messages[0]).length)
  ) throw Error("Fold must be called alone");
  if (nested) {
    if (outerCalls[0].name !== "run_code" || outerId === exec.callId) throw Error("Fold must be called alone");
    for (const event of session.snapshotEvents()) {
      if (
        (event.type === "tool/ptc-dispatch-start" || event.type === "tool/ptc-dispatch") &&
        event.data.rootCallId === outerId && (event.data.subCallId ?? event.data.callId) !== exec.callId
      ) throw Error("Fold must be called alone");
    }
  }
  if (controller.sealed(exec)) throw Error("Fold must be called alone");
  return { outerId, seq: active.start, nested };
}

export class PenroSessionController {
  pending = new Map();
  sealedOuterIds = new Set();
  steps = 0;
  lastRead = new Map();
  latest = 0;
  latestFromUsage = false;
  constructor(engine, state, pairing) {
    this.engine = engine;
    this.state = state;
    this.pairing = pairing;
    this.estimate = (text) => {
      const meter = engine.ctx.tokenMeter;
      const cost = meter.estimateMessage({ role: "user", content: [{ type: "text", text }] });
      if (!Number.isSafeInteger(cost) || cost < 1) throw Error("Invalid text price");
      return cost;
    };
  }
  configure(agent, options = {}) {
    const route = agent.session.requestHeader?.()?.config ?? agent.options ?? {};
    const model = options.model ?? route.model;
    const tier = resolveModelConservatism(model, hybridSettings(this.engine.liveConfig).foldConservatism);
    const window =
      options.contextWindow ??
      agent.session.requestContext?.()?.contextWindow ??
      route.contextWindow ??
      agent.options?.contextWindow ??
      this.state.contextWindow ??
      200000;
    this.contextWindow = window;
    const reserve =
      Number.isFinite(route.maxTokens) && route.maxTokens > 0 && route.maxTokens < window / 2
        ? route.maxTokens
        : Math.min(16384, Math.floor(window * 0.15));
    this.rates = resolvePriceRates(model, options.priceRates, options.cost);
    const cw = options.cacheWriteMultiplier ??
      (options.cost?.cacheWrite && options.cost.input > 0 ? options.cost.cacheWrite / options.cost.input : 1);
    this.cacheWriteMultiplier = Number.isFinite(cw) && cw > 0 ? cw : 1;
    if (this.model !== model) this.invalidateGrant();
    this.model = model;
    this.tier = tier;
    const config = {
      ...tier,
      preset: "latest",
      usableWindow: Math.max(Math.floor(window * 0.5), window - reserve),
      rates: this.rates,
      cliff: resolvePricingCliff(model),
      cacheWriteMultiplier: this.cacheWriteMultiplier,
    };
    if (this.policy) this.policy.updateConfig(config);
    else this.policy = new PolicyController(config);
    return this;
  }
  log(kind, details) {
    const state = this.state;
    const count = {
      "ingress-offload": "ingressOffloadCount",
      "stage-fold": "stageFoldCount",
      recall: "recallCount",
    }[kind];
    state[count] = (state[count] ?? 0) + 1;
    state.ingressSavedTokens = (state.ingressSavedTokens ?? 0) + (details.ingressSavedTokens ?? 0);
    try {
      this.engine.recordDecision(state, { ...details, kind });
      recordHybridStats(shadowDirectory(), count, details.ingressSavedTokens ?? 0);
    } catch {
      this.engine.ctx.logger?.warn?.("Live Compact metrics unavailable");
    }
  }
  recordReread(target) {
    const registeredAt = this.pending.get(target);
    if (!this.pending.delete(target)) return;
    if (this.policy.settings.preset === "experimental") this.policy.registerReread(registeredAt);
    else this.policy.onOffloadOutcome(true);
  }
  recordArchiveMiss() {
    this.policy.onReuseObserved(this.policy.getReuseTau(), true);
  }
  sealed(exec) {
    return this.sealedOuterIds.has(exec.rootCallId || exec.callId);
  }
  invalidateGrant() {
    this.grant = null;
    this.requestSeq = -1;
  }
  onSurfaceChanged() {
    this.invalidateGrant();
    this.latest = 0;
    this.latestFromUsage = false;
    this.latestSurfaceGen = undefined;
    this.policy?.resetStepBaseline();
  }
  onNativeCompacted() {
    this.onSurfaceChanged();
    this.lastOutputTokens = undefined;
    this.policy?.onCompacted({ kind: "native", removedTokens: 0, summaryTokens: 0, removedSummaryCount: 0 });
  }
  rebaseSurface(delta, session) {
    this.invalidateGrant();
    if (!this.latestFromUsage || this.latest <= 0) return;
    this.latest = Math.max(1, this.latest + delta);
    this.latestSurfaceGen = session.surface.contentGeneration;
    this.policy.onSurfaceDelta(delta);
  }
  onLocalPrune(info, session) {
    const delta = Number.isFinite(info.afterTokens) && Number.isFinite(info.beforeTokens)
      ? info.afterTokens - info.beforeTokens
      : info.summaryTokens - info.removedTokens;
    this.rebaseSurface(delta, session);
    const groups = groupsOf(this.engine, session, this.pairing);
    const activeUserSeq = groups.findLast((g) => g.kind === "user")?.start;
    const done = activeUserSeq !== undefined && info.chunkEnd < activeUserSeq;
    const inv = inventoryContext(groups);
    this.policy.onLocalWorkPruned(
      done ? "done" : "active", done ? inv.completedTokens : inv.activeTotalTokens, info.removedTokens,
    );
  }
  expireOffloads(force = false) {
    if (!this.policy || this.policy.settings.preset === "experimental") return;
    const horizon = Math.round(this.policy.getReuseTau());
    for (const [key, step] of this.pending) {
      if (!force && this.steps - step < horizon) continue;
      this.pending.delete(key);
      this.policy.onOffloadOutcome(false);
    }
  }
  observe(event, session) {
    if (event.type === "turn/start") {
      this.invalidateGrant();
      this.lastRead.clear();
      this.lastOutputTokens = undefined;
      this.expireOffloads(true);
      this.policy?.onUserTurn();
    }
    if (event.type !== "assistant/message") return;
    const u = event.data.usage;
    this.lastOutputTokens = Number.isFinite(u?.outputTokens) && u.outputTokens > 0
      ? Math.round(u.outputTokens) : undefined;
    if (this.grant && this.requestGeneration !== session?.surface?.contentGeneration) this.onSurfaceChanged();
    if (u) {
      const promptIn = (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
      const nextLatest = promptIn > 0 ? promptIn : (u.totalTokens ?? 0) - (u.outputTokens ?? 0);
      if (Number.isFinite(nextLatest) && nextLatest > 0) {
        if (!this.latestFromUsage) this.policy.resetStepBaseline();
        this.latest = nextLatest;
        this.latestFromUsage = true;
        this.latestSurfaceGen = session?.surface?.contentGeneration;
      }
    }
    this.steps++;
    for (const path of stepFiles(event.data.message)) {
      const previous = this.lastRead.get(path);
      if (previous !== undefined) this.policy.onReuseObserved(this.steps - previous, false);
      this.lastRead.delete(path);
      if (this.lastRead.size >= 1024) this.lastRead.delete(this.lastRead.keys().next().value);
      this.lastRead.set(path, this.steps);
    }
    this.expireOffloads();
  }
  notice(agent, options) {
    const session = agent.session;
    this.configure(agent, options);
    if (this.latest > 0 && this.latestSurfaceGen !== session.surface.contentGeneration) this.onSurfaceChanged();
    if (this.requestSeq === session.seq && this.requestGeneration === session.surface.contentGeneration)
      return this.grant?.notice;
    const groups = groupsOf(this.engine, session, this.pairing);
    const prior = this.requestGeneration === session.surface.contentGeneration ? this.grant : null;
    this.grant = null;
    this.requestSeq = session.seq;
    this.requestGeneration = session.surface.contentGeneration;
    if (!groups.some((g) => g.complete && (g.kind === "work" || g.kind === "summary"))) return;
    const user = groups.findLast((g) => g.kind === "user")?.start;
    const measured = this.engine.ctx.tokenMeter.measure(session).totalTokens;
    const decision = this.policy.decide(groups, this.latest || measured);
    const last = groups.at(-1);
    const followsRetryStep = prior && last?.complete && last.start === prior.retryStep &&
      prior.user === user && prior.session.deref() === session &&
      prior.provider === options.provider && prior.window === this.contextWindow;
    const retry = !decision.shouldNotify || !!followsRetryStep;
    if (retry) {
      // A find or validation rejection earns one immediate follow-up, even
      // under urgent pressure, never the old grant or a larger scope.
      if (!followsRetryStep || prior.retry) return;
    }
    const allowed = new Set(retry ? decision.authorizedIds.filter((id) => prior.spans.has(id)) : decision.authorizedIds);
    const eligible = groups.filter((g) => g.complete && g.kind !== "user" && allowed.has(g.id));
    if (!eligible.length) return;
    if (retry && (eligible.length !== prior.spans.size ||
        eligible.some((g) => prior.spans.get(g.id) !== g.seqs.join(",")))) return;
    const ranges = [];
    let previous;
    for (const g of groups) {
      if (!g.complete || g.kind === "user" || !allowed.has(g.id)) {
        previous = null;
        continue;
      }
      const prev = ranges.at(-1);
      if (prev && previous === prev.last && g.kind === prev.last.kind) {
        prev.last = g;
        prev.tokens += g.tokens;
      } else ranges.push({ first: g, last: g, tokens: g.tokens });
      previous = g;
    }
    const headroom = Math.max(0, Math.round((this.policy.cfg.usableWindow - (this.latest || measured)) / 1000));
    const shown = ranges.slice(0, MAX_FOLD_CHANGES);
    const shownTokens = shown.reduce((sum, range) => sum + range.tokens, 0);
    const removable = retry ? prior.decision.removableTokens : decision.removableTokens;
    const target = Math.max(1, Math.round(Math.min(removable, shownTokens) / 1000));
    const guidance = [
      decision.urgent && "Low headroom (~" + headroom + "K before limit). Fold now.",
      decision.foldOnlyAuthorized && "Merge redundant summaries (x*) into one current-state summary.",
      !decision.urgent && !decision.foldOnlyAuthorized &&
        "Aim to save ~" + target + "K net; skip if finishing soon or too little is obsolete.",
      "Protected tail: " + (decision.protectedTailStartId ?? "latest request and recent tools") + ".",
      `Submit 1–${MAX_FOLD_CHANGES} changes in one call.`,
      ptcOnly(this.engine, agent)
        ? "Call run_code alone with only await tools.live_compact_context({action:'fold',changes:[{start_id,end_id,text}]}). Use tools.live_compact_context({action:'find',queries:[...]}) to inspect groups."
        : "Call live_compact_context alone with action='fold', changes=[{start_id,end_id?,text}]. Use find to inspect groups.",
      "r=work; x=summary. Select one contiguous block per kind in listed order, not numeric ID order. Keep separate ranges separate.",
      this.tier.fidelityContract ? fidelityContract : "Preserve constraints, decisions, evidence, failures and next actions.",
    ].filter(Boolean).join("\n");
    const render = (map) => "<live_compact_notice>Completed ranges: " + map + ".\n" + guidance + "</live_compact_notice>";
    const entries = [];
    for (const { first, last, tokens } of shown) {
      const ids = first === last ? first.id : first.id + ".." + last.id;
      const title = rangeTitle(first);
      const entry = ids + " (" + tokens + " tokens, " + first.kind + (title ? ": " + title : "") + ")";
      if (entries.length && this.estimate(render([...entries, entry].join(", "))) > 800) break;
      entries.push(entry);
    }
    const notice = render(entries.join(", "));
    this.grant = {
      decision,
      retry,
      provider: options.provider,
      window: this.contextWindow,
      user,
      notice,
      allowed,
      session: new WeakRef(session),
      spans: new Map(eligible.map((g) => [g.id, g.seqs.join(",")])),
    };
    return notice;
  }
  async execute(args, exec) {
    const session = exec.agent.session;
    exec.signal?.throwIfAborted();
    if (this.sealed(exec)) throw Error("Fold must be called alone");
    if (args.action === "read") {
      const page = readArchive(session, args, this.estimate);
      const base = args.target.split("#")[0];
      const ingressKey = base.startsWith("ingress:") ? base : "ingress:" + base;
      if (base.startsWith("ingress:") || this.pending.has(ingressKey)) this.recordReread(ingressKey);
      else this.recordArchiveMiss();
      this.log("recall", { target: args.target });
      return page;
    }
    if (this.grant && this.requestGeneration !== session.surface.contentGeneration) this.onSurfaceChanged();
    const groups = groupsOf(this.engine, session, this.pairing);
    if (args.action === "find") {
      if (
        !Array.isArray(args.queries) ||
        !args.queries.length ||
        args.queries.length > 8 ||
        args.queries.some((q) => typeof q !== "string" || !q.trim() || q.length > 512)
      )
        throw Error("Expected 1–8 literal queries");
      const latest = groups.findLastIndex((g) => g.kind === "user");
      const matches = [];
      for (const [i, g] of groups.entries()) {
        if (!g.complete || g.kind === "user" || (i >= latest && !this.grant?.allowed.has(g.id))) continue;
        const text = g.messages.map(content).join("\n");
        const index = args.queries.map((q) => text.indexOf(q)).find((n) => n >= 0);
        if (index != null)
          matches.push({ id: g.id, tokens: g.tokens, cue: cue(text.slice(Math.max(0, index - 35), index + 90)) });
        if (matches.length === 20) break;
      }
      const active = groups.at(-1);
      const outer = calls(active?.messages[0]);
      if (this.grant && outer.length === 1 && outer[0].id === (exec.rootCallId || exec.callId))
        this.grant.retryStep = active.start;
      return { matches };
    }
    if (!["fold", "replace"].includes(args.action) || !hybridSettings(this.engine.liveConfig).stageFold)
      throw Error("Unsupported action");
    if (this.busy || this.state.opPin || this.state.maintenanceJob || this.engine.disposed)
      throw Error("Session busy");
    const outer = soloCall(this, groups, exec);
    if (
      !this.grant ||
      this.grant.session.deref() !== session ||
      this.grant.user !== groups.findLast((g) => g.kind === "user")?.start
    )
      throw Error("No current fold notice");
    this.busy = true;
    try {
      return await commit(this, groups, args.changes, exec, outer);
    } finally {
      this.busy = false;
    }
  }
}

function directory(session, groups, target, estimate) {
  const spans = [],
    inherited = new Set(),
    lines = [];
  let first = 1,
    size = 0,
    anchor = "";
  function flush() {
    if (!size) return;
    function emit(lo, hi) {
      const count = estimate(lines.slice(lo - 1, hi).join("\n"));
      if (count > 2000 && hi > lo) {
        const mid = Math.floor((lo + hi) / 2);
        emit(lo, mid);
        emit(mid + 1, hi);
        return;
      }
      if (count > 2000) throw Error("Directory span too large");
      spans.push(`- ${lo === first ? anchor : cue(lines[lo - 1])} [${count} tok] → ${target}#L${lo}-L${hi}`);
    }
    emit(first, lines.length);
    first = lines.length + 1;
    size = 0;
  }
  const messages = groups.flatMap((g) => g.messages);
  for (const m of messages) {
    if (checkpoint(m)) {
      const source = m.source;
      if (source.foldId) {
        const old = loadArchive(session, "fold:" + source.foldId);
        inherited.add("- Earlier stage → fold:" + source.foldId);
        for (const entry of old.record.catalog.split("\n")) inherited.add(entry);
      } else if (source.backupName) inherited.add("- [shadow:cut:" + source.compactionId + "]");
    }
    const body = content(m);
    for (const match of body.matchAll(/\[shadow:(ingress|cut):([^\]\s]+)\]/g))
      if (validArchiveId(match[1], match[2])) inherited.add("- " + match[0]);
    const label = m.role + (m.toolCallId ? " " + m.toolCallId : "");
    for (const line of [label, ...body.split("\n")]) {
      // Split pathological single-line JSON at code-point boundaries. The
      // verbatim host messages remain intact in the companion JSON record.
      let rest = line;
      do {
        let length = Math.min(6000, rest.length);
        while (length > 512 && estimate(rest.slice(0, length)) > 1950) length = Math.floor(length / 2);
        if (length < rest.length && /[\uD800-\uDBFF]/.test(rest[length - 1])) length--;
        const part = rest.slice(0, length);
        const cost = Math.max(1, Math.ceil(Buffer.byteLength(part) / 3));
        if (size + cost > 2000) flush();
        if (!size) anchor = cue(part.length > 20 ? part : body.slice(0, 160));
        lines.push(part);
        size += cost;
        rest = rest.slice(length);
      } while (rest.length);
    }
  }
  flush();
  const entries = [...inherited, ...spans];
  const catalog = entries.join("\n");
  let inline = catalog;
  if (estimate(catalog) > 800) {
    const pointer = `- ${entries.length} archived spans → ${target}:catalog`;
    const prefix = [];
    for (const entry of entries) {
      if (estimate([...prefix, entry, pointer].join("\n")) > 800) break;
      prefix.push(entry);
    }
    inline = [...prefix, pointer].join("\n");
  }
  return {
    transcript: lines.join("\n"),
    metadata: { messages, catalog },
    text: "<penro_directory>\n" + inline + "\n</penro_directory>",
  };
}

async function commit(controller, groups, changes, exec, outer) {
  const { engine, pairing, grant, estimate } = controller;
  const { agent } = exec,
    { session } = agent;
  if (!Array.isArray(changes) || !changes.length || changes.length > MAX_FOLD_CHANGES) {
    grant.retryStep = outer.seq;
    throw Error(`Expected 1–${MAX_FOLD_CHANGES} changes`);
  }
  const used = new Set();
  const plans = changes.map(({ start_id, end_id, text }) => {
    const targetEndId = end_id ?? start_id;
    const i = groups.findIndex((g) => g.id === start_id),
      j = groups.findIndex((g) => g.id === targetEndId);
    if (i < 0 || j < i || typeof text !== "string" || !text.trim() || text.length > 32000) {
      grant.retryStep = outer.seq;
      throw Error("Invalid fold range or summary");
    }
    const span = groups.slice(i, j + 1);
    for (const g of span) {
      if (used.has(g.id) || !g.complete || g.end >= outer.seq || grant.spans.get(g.id) !== g.seqs.join(",")) {
        grant.retryStep = outer.seq;
        throw Error("Protected or stale range");
      }
      used.add(g.id);
    }
    const seqs = span.flatMap((g) => g.seqs);
    const start = seqs[0],
      end = seqs.at(-1);
    const verify = (beforeWrite = false) => {
      const nodes = session.surface.nodes;
      const at = nodes.indexOf(start);
      if (
        at < 0 ||
        pairing.protectedTodoIndex(pairing.visibleTodoUpdates(session, nodes), at, at + seqs.length - 1) >= 0 ||
        !seqs.every((seq, k) => nodes[at + k] === seq) ||
        !pairing.before(session, start) ||
        !pairing.after(session, end)
      ) {
        if (beforeWrite) grant.retryStep = outer.seq;
        throw Error("Unbalanced or non-contiguous range");
      }
    };
    verify(true);
    const compactionId = randomUUID(),
      target = "fold:" + compactionId;
    const dir = directory(session, span, target, estimate);
    const summary = [{ type: "text", text: text.trim() + "\n[shadow:" + target + "]\n" + dir.text }];
    const message = pairing.checkpoint(summary, { kind: "spine-fold", compactionId, foldId: compactionId });
    const tokens = (m) => engine.ctx.tokenMeter.estimateMessage(m);
    const summaryTokens = tokens(message);
    const removedTokens = dir.metadata.messages.reduce((n, m) => n + tokens(m), 0);
    const removedSummaryTokens = span
      .filter((g) => g.kind === "summary")
      .reduce((n, g) => n + tokens(g.messages[0]), 0);
    if (
      !Number.isSafeInteger(summaryTokens) ||
      !Number.isSafeInteger(removedTokens) ||
      summaryTokens <= 0 ||
      removedTokens - summaryTokens < Math.max(256, Math.ceil(removedTokens * 0.01))
    ) {
      grant.retryStep = outer.seq;
      throw Error("Insufficient net saving");
    }
    const price = { shadowedRange: { start, end }, shadowedSeqs: seqs, shadowedTokenCount: removedTokens };
    const observation = {
      kind: removedSummaryTokens ? "fold" : "append",
      removedTokens,
      summaryTokens,
      removedSummaryTokens,
      removedSummaryCount: span.filter((g) => g.kind === "summary").length,
      pool:
        removedTokens === removedSummaryTokens
          ? "fold"
          : groups.indexOf(span[0]) > groups.findLastIndex((g) => g.kind === "user")
            ? "active"
            : "done",
    };
    return { target, dir, message, price, observation, verify, summaryTextTokens: estimate(text.trim()) };
  });
  const boundaryError = deletionBoundaryError(grant.decision, [...used]);
  if (boundaryError) {
    grant.retryStep = outer.seq;
    throw Error(boundaryError);
  }
  delete grant.retryStep;
  const created = [];
  let beforeMeasured;
  try {
    for (const plan of plans) {
      exec.signal?.throwIfAborted();
      const saved = archive(engine, agent, plan.target, plan.dir.transcript, plan.dir.metadata);
      if (plans.length > 1) created.push(saved);
    }
    exec.signal?.throwIfAborted();
    if (engine.standDown() || engine.disposed || grant !== controller.grant) throw Error("Inactive engine");
    const currentOuter = soloCall(controller, groupsOf(engine, session, pairing), exec);
    if (currentOuter.seq !== outer.seq) throw Error("Fold must be called alone");
    for (const plan of plans) plan.verify();
    beforeMeasured = engine.ctx.tokenMeter.measure(session).totalTokens;
  } catch (error) {
    for (const { file, meta } of created) for (const path of [file, meta]) {
      try { fs.unlinkSync(path); } catch {}
    }
    throw error;
  }
  const callOutputTokens = controller.lastOutputTokens;
  controller.lastOutputTokens = undefined;
  if (callOutputTokens > 0) {
    const totalTextTokens = plans.reduce((n, p) => n + p.summaryTextTokens, 0);
    for (const { observation, summaryTextTokens } of plans)
      observation.compactionOutputTokens = Math.max(1, Math.round(callOutputTokens * summaryTextTokens / totalTextTokens));
  }
  // No await between final validation and the adjacent price/replace pairs.
  if (outer.nested) controller.sealedOuterIds.add(outer.outerId);
  for (const { message, price, observation } of plans) {
    const { start, end } = price.shadowedRange;
    const event = session.append("compaction/prune", price);
    session.append("user/message", message, {
      surfaceOp: { op: "replace", startSeq: start, endSeq: end },
      sourceEventSeqs: [event.seq, ...price.shadowedSeqs],
    });
    controller.policy.onCompacted(observation);
  }
  try {
    const afterMeasured = engine.ctx.tokenMeter.measure(session).totalTokens;
    controller.rebaseSurface(afterMeasured - beforeMeasured, session);
  } catch {
    controller.onSurfaceChanged();
    engine.ctx.logger?.warn?.("Live Compact could not measure the fold");
  }
  await engine.ctx.sessions.flush(session);
  for (const { target, observation } of plans)
    controller.log("stage-fold", { target, ...observation, kind: "stage-fold" });
  return { folded: plans.map((p) => p.target) };
}
