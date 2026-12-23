// Derived from Penro Loop v1.1.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.
import { hybridSettings } from "./settings.js";
import { MAX_FOLD_CHANGES, PenroSessionController } from "./penro-fold.js";
import { offload } from "./penro-ingress.js";

const registries = new WeakMap(),
  streams = new WeakMap();
const original = (value) => value?.[Symbol.for("cordis.original")] ?? value;
const string = { type: "string" },
  integer = { type: "integer" };
const parameters = {
  type: "object",
  required: ["action"],
  additionalProperties: false,
  properties: {
    action: { type: "string", enum: ["read", "find", "fold", "replace"] },
    target: string,
    offset: integer,
    limit: integer,
    query: string,
    column: integer,
    queries: { type: "array", items: string },
    changes: {
      type: "array",
      minItems: 1,
      maxItems: MAX_FOLD_CHANGES,
      items: {
        type: "object",
        required: ["start_id", "text"],
        additionalProperties: false,
        properties: { start_id: string, end_id: string, text: string },
      },
    },
  },
};

export function owns(engine, agent) {
  if (!agent?.session?.id || engine.disposed || engine.standDown()) return false;
  // In 0.3 the Agent's scope can see the global provider while its preset
  // owns a separate service. Follow the Agent's bound revision across HMR.
  const ctx = agent.ctx;
  const active = typeof ctx?.get === "function"
    ? ctx.get("agentPresets")?.serviceFor?.(agent, "compaction") ?? ctx.get("compaction")
    : ctx?.compaction;
  return original(active) === original(engine);
}

function register(tools, engines, pairing) {
  function owner(agent) {
    for (const engine of engines) if (owns(engine, agent)) return engine;
  }
  const unregister = tools.register({
    name: "live_compact_context",
    host: "independent",
    description:
      `Read exact archived lines from Live Compact shadow items (action='read', target='ingress:<id>'|'cut:<id>'|'fold:<id>'|'<toolCallId>', optional offset/limit/query), search completed context groups (action='find', queries=[...]), or fold completed multi-stage history ranges (action='fold', changes=[{start_id, end_id?, text}], 1–${MAX_FOLD_CHANGES} changes) ONLY when a <live_compact_notice> is present.`,
    parameters,
    isConcurrencySafe: () => false,
    output: { schema: { type: "string" }, render: (_args, text) => [{ type: "text", text }] },
    async execute(args, exec) {
      const engine = owner(exec.agent);
      if (!engine) throw Error("No active Live Compact session");
      const controller = sessionController(engine, exec.agent, pairing);
      return JSON.stringify(await controller.execute(args, exec));
    },
  });
  let stop, stopGuard;
  try {
    const denial = (exec) => {
      if (!exec.parent && (!exec.rootCallId || exec.rootCallId === exec.callId)) return;
      const engine = owner(exec.agent);
      if (engine?.sessionState.get(exec.agent.session.id)?.penro?.sealed(exec))
        return "Fold must be called alone";
    };
    // All supported hosts run monotonic guards after asynchronous pre-policy.
    // The fallback also protects hosts with only the waterfall extension.
    stopGuard = typeof tools.guard === "function" ? tools.guard(denial)
      : tools.ctx.on("tools/pre-execute", async (exec, next) => {
        const decision = await next();
        const reason = denial(exec);
        return reason && decision?.kind === "allow" ? { kind: "deny", reason } : decision;
      });
    // Run downstream policy first. Never override a veto or safe replacement.
    stop = tools.ctx.on("tools/post-execute", async (exec, result, next) => {
      const decision = await next();
      if (decision?.kind !== "accept" || "value" in decision || "content" in decision) return decision;
      const engine = owner(exec.agent);
      if (!engine) return decision;
      try {
        const replacement = offload(
          engine,
          exec,
          result,
          sessionController(engine, exec.agent, pairing),
          hybridSettings(engine.liveConfig),
        );
        return replacement ? { ...decision, ...replacement } : decision;
      } catch (error) {
        engine.ctx.logger?.warn?.(
          "Live Compact ingress retained original output (" + (error.code || "archive unavailable") + ")",
        );
        return decision;
      }
    });
  } catch (error) {
    stopGuard?.();
    unregister?.();
    throw error;
  }
  return () => {
    stop?.();
    stopGuard?.();
    unregister?.();
  };
}

function sessionController(engine, agent, pairing) {
  const state = engine.stateFor(agent);
  // Tool callbacks belong to the last priced request. Reconfiguring here
  // with empty options would discard its cache-write rate and window.
  return (state.penro ??= new PenroSessionController(engine, state, pairing).configure(agent));
}

// Cordis waterfall next() takes *no* arguments. Changing the request inside a
// listener cannot change the final closure. Intercept the one instance dispatch
// immediately before the waterfall, preserving the host's prepared registration.
function wrap(llm, engines, pairing) {
  const key = typeof llm.streamWithRegistration === "function" ? "streamWithRegistration" : "stream";
  const descriptor = Object.getOwnPropertyDescriptor(llm, key);
  const dispatch = llm[key];
  function wrapped(options, ...rest) {
    let request = options;
    if (options?.sessionId && Array.isArray(options.messages) && pairing.isAgentLoopRequest?.(options)) {
      for (const engine of engines) {
        const state = engine.sessionState.get(options.sessionId);
        const agent = pairing.liveAgent(state);
        if (!agent || !owns(engine, agent)) continue;
        try {
          const controller = sessionController(engine, agent, pairing);
          if (!hybridSettings(engine.liveConfig).stageFold) {
            controller.configure(agent, options);
            break;
          }
          const text = controller.notice(agent, options);
          if (text) {
            const notice = pairing.createUserMessage({
              content: [{ type: "text", text }],
              source: { kind: "live-compact-notice" },
            });
            const messages = Object.freeze([...options.messages, notice]);
            request = Object.freeze(pairing.markAgentLoopRequest({ ...options, messages }));
          }
        } catch (error) {
          engine.ctx.logger?.warn?.("Live Compact notice unavailable: " + error.message);
        }
        break;
      }
    }
    return Reflect.apply(dispatch, this, [request, ...rest]);
  }
  Object.defineProperty(llm, key, { configurable: true, writable: true, value: wrapped });
  return () => {
    if (llm[key] !== wrapped) return;
    if (descriptor) Object.defineProperty(llm, key, descriptor);
    else delete llm[key];
  };
}

function join(table, service, engine, install) {
  const key = original(service);
  let hub = table.get(key);
  if (!hub) {
    const engines = new Set();
    hub = { engines, dispose: install(key, engines) };
    table.set(key, hub);
  }
  hub.engines.add(engine);
  return () => {
    if (!hub.engines.delete(engine) || hub.engines.size) return;
    table.delete(key);
    hub.dispose();
  };
}

export function installHybrid(engine, pairing) {
  const tools = engine.hostService("tools");
  if (!tools?.register || !tools.ctx?.on) return;
  // During 1.2.0 HMR the last old preset still owns the shared tool. Earlier
  // replacements and the new root must join once it releases the name. Wait
  // until the registration transaction finishes before inspecting the hub.
  const registry = original(tools);
  const lookup = registry.registered ?? registry.get;
  const occupied = () => !registries.has(registry) && lookup?.call(registry, "live_compact_context");
  if (occupied()) {
    let pending, remove;
    const stop = registry.ctx.on("tools/change", () => {
      if (pending) return;
      pending = setImmediate(() => {
        pending = undefined;
        try {
          if (engine.disposed || occupied()) return;
          stop();
          remove = installHybrid(engine, pairing);
        } catch (error) {
          engine.ctx.logger?.warn?.("Live Compact tools unavailable: " + error.message);
        }
      });
    });
    return () => {
      stop();
      clearImmediate(pending);
      remove?.();
    };
  }
  const remove = join(registries, tools, engine, (t, set) => register(t, set, pairing));
  let unwrap;
  try {
    const llm = engine.hostService("llm");
    if (typeof llm?.stream === "function") unwrap = join(streams, llm, engine, (l, set) => wrap(l, set, pairing));
  } catch (error) {
    remove();
    throw error;
  }
  return () => {
    unwrap?.();
    remove();
  };
}
