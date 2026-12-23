/** 设置系统 */

/** 用户可调项。默认值与 1.1.1 的行为完全一致：不配置就一切照旧。 */
export const DEFAULTS = Object.freeze({
  minTokens: 20000, // 轮后小切的起点
  keepRounds: 3, // 原处保留的最近已结束工具轮数
  keepRoundTokens: 32000, // 云端收尾停止线
  pointerTokens: 0, // 0 = 跟随 chunkMax
  chunkMin: 1000, // 不够这一刀就不切
  chunkMax: 32000, // 一刀上限，等于卡片轨道
  bigGate: 650000, // 绝对停切线
  cooldownMs: 0, // 0 = 只用 seq 一次性跳过
});

/** 旧的环境变量仍然有效，但只作为 config 缺席时的兜底。 */
export const ENV = Object.freeze({
  minTokens: "SPINE_MIN_TOKENS",
  keepRounds: "SPINE_KEEP_ROUNDS",
  keepRoundTokens: "SPINE_KEEP_ROUND_TOKENS",
  pointerTokens: "SPINE_POINTER_TOKENS",
  chunkMin: "SPINE_CHUNK_MIN",
  chunkMax: "SPINE_CHUNK_MAX",
  cooldownMs: "SPINE_COOLDOWN_MS",
});

// volatile 字段的现值是 cosmokit 的取值对象，读之前先摊平。
const plain = (value) => (value && typeof value === "object" && typeof value.get === "function" ? value.get() : value);

/** 预设加载时取得独立快照；未配置的 volatile 引用不能覆盖较低优先级的值。 */
export function configSnapshot(config = {}) {
  return Object.fromEntries(Object.entries(config ?? {}).flatMap(([key, value]) => {
    const current = plain(value);
    return current == null ? [] : [[key, current]];
  }));
}

export const ENGINE_DEFAULTS = Object.freeze({
  auto: true,
  thresholdRatio: 0.8,
  headroomTokens: 65536,
  retainTokens: 8192,
  compactionRetries: 0,
});

const ENGINE_ENV = Object.freeze({
  thresholdRatio: "SPINE_THRESHOLD_RATIO",
  headroomTokens: "SPINE_HEADROOM_TOKENS",
  retainTokens: "SPINE_RETAIN_TOKENS",
});
export const HYBRID_DEFAULTS = Object.freeze({
  firstStepPrefix: false,
  localCut: true, ingressOffload: true, ingressMinTokens: 0, stageFold: true, foldConservatism: "auto",
});

function bool(cfgVal, envVal, fallback) {
  const value = plain(cfgVal);
  if (typeof value === "boolean") return value;
  if (typeof envVal === "string") {
    if (/^(?:0|false|off|no)$/i.test(envVal.trim())) return false;
    if (/^(?:1|true|on|yes)$/i.test(envVal.trim())) return true;
  }
  return fallback;
}

export function hybridSettings(config = {}, env = process.env) {
  const floor = finite(config.ingressMinTokens) ?? finite(env?.SPINE_INGRESS_MIN_TOKENS);
  const mode = plain(config.foldConservatism);
  return {
    firstStepPrefix: bool(config.firstStepPrefix, env?.SPINE_FIRST_STEP_PREFIX, HYBRID_DEFAULTS.firstStepPrefix),
    localCut: bool(config.localCut, env?.SPINE_LOCAL_CUT, true),
    ingressOffload: bool(config.ingressOffload, env?.SPINE_INGRESS_OFFLOAD, true),
    ingressMinTokens: Number.isSafeInteger(floor) && floor >= 0 ? floor : HYBRID_DEFAULTS.ingressMinTokens,
    stageFold: bool(config.stageFold, env?.SPINE_STAGE_FOLD, true),
    foldConservatism: ["light", "standard"].includes(mode) || (Number.isFinite(mode) && mode > 0) ? mode : "auto",
  };
}

const PLUGIN_KEYS = new Set([...Object.keys(HYBRID_DEFAULTS), "takeoverPresets", "forceCurrentModel", ...Object.keys(DEFAULTS)]);

/** 只剥离本插件字段；其余字段（包括未知键）交给实际安装的 stock 校验。 */
export function engineConfig(config = {}, env = process.env) {
  const next = {};
  for (const [key, value] of Object.entries(config ?? {})) {
    if (!PLUGIN_KEYS.has(key)) next[key] = plain(value);
  }
  for (const [key, fallback] of Object.entries(ENGINE_DEFAULTS)) {
    // retainRatio / retainTokens 是宿主互斥选项，不能用默认 token 数盖掉显式比例。
    if (key === "retainTokens" && next.retainRatio != null) continue;
    const envName = ENGINE_ENV[key];
    if (next[key] == null) next[key] = finite(envName ? env?.[envName] : undefined) ?? fallback;
  }
  return next;
}

const finite = (value) => {
  const source = plain(value);
  if (typeof source !== "number" && typeof source !== "string") return undefined;
  if (typeof source === "string" && !source.trim()) return undefined;
  const number = Number(source);
  return Number.isFinite(number) ? number : undefined;
};

export function forceCurrentModel(config) {
  return plain(config?.forceCurrentModel) === true;
}

export function readSettings(config = {}, env = process.env) {
  const next = {};
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    const envName = ENV[key];
    const numeric = (value) => {
      const number = finite(value);
      return key === "keepRounds" && (!Number.isInteger(number) || number < 1) ? undefined : number;
    };
    next[key] =
      numeric(config?.[key]) ?? numeric(envName ? env?.[envName] : undefined) ?? fallback;
  }
  if (!next.pointerTokens) next.pointerTokens = next.chunkMax;
  return Object.freeze(next);
}

/**
 * 复用实际安装的 stock schema，保留宿主字段和校验，不修改原 schema。
 * 每个字段都要 .volatile()：宿主的设置界面只列出 volatile 字段，漏一个就整份表单不出现。
 * 数值字段不注入 schema 默认值，保留“未显式配置”的状态，运行时才解析环境变量和默认值。
 */
export function configSchema(z, stockSchema) {
  const count = (min) => z.number().step(1).min(min);
  const stockFields = stockSchema?.dict ?? {
    auto: z.boolean(),
    thresholdRatio: z.number(),
    headroomTokens: count(0),
    retainTokens: count(0),
    compactionRetries: count(0),
  };
  return z.object({
    ...Object.fromEntries(Object.entries(stockFields).map(([key, field]) => [
      key, field.meta?.volatile ? field : z(field).volatile(),
    ])),
    takeoverPresets: z.union([z.boolean(), z.array(z.string())]).default(true)
      .description("接管官方预设中的压缩引擎；可填 false 或 preset ID 数组限制接管范围。修改后只影响新加载的预设，已有会话需重建。")
      .volatile(),
    forceCurrentModel: z.boolean().default(false)
      .description("强制官方大压缩跟随当前会话所选模型，覆盖专用摘要模型。开启后历史内容可能发送至新供应商。")
      .volatile(),
    firstStepPrefix: z.boolean().description("首轮前缀优化（默认关闭）。新会话和独立子代理优先写入工作区指令和技能目录，会改变首轮消息的保存顺序。").volatile(),
    localCut: z.boolean().description("启用本地确定性小切。默认 true（三层融合）适合前端调试、高频命令和测试循环，默认从 20K token 起在本地修剪旧工具轮，无需模型摘要。跨多轮重构、排障或调研需要保留更多原文时，设为 false（原生 Penro Loop），停用轮中和轮末小切，保留动态归档和阶段折叠。").volatile(),
    ingressOffload: z.boolean().description("在工具结果进入上下文前归档大型文本。").volatile(),
    ingressMinTokens: count(0).description("工具结果动态归档的附加下限；0（默认）表示完全由 Penro 信息流缓存经济学动态计算。").volatile(),
    stageFold: z.boolean().description("允许按缓存收益提示折叠已完成阶段。").volatile(),
    foldConservatism: z.union([z.const("auto"), z.const("light"), z.const("standard"), z.number().min(0.001)])
      .description("折叠策略 auto、light、standard 或正数倍率。").volatile(),
    minTokens: count(0)
      .description("轮后小切的起点，上下文到这个 token 数才切一刀。")
      .volatile(),
    keepRounds: count(1)
      .description("最近几个已结束的工具轮留在原文，至少 1 轮，默认 3。")
      .volatile(),
    keepRoundTokens: count(0)
      .description("云端收尾停止线，降到这个 token 数以下就不再切。")
      .volatile(),
    pointerTokens: count(0)
      .description("单个工具结果超过这个 token 数只留指针；0 = 跟随 chunkMax。")
      .volatile(),
    chunkMin: count(0)
      .description("一刀的最小量，不够就不切，避免每轮一张碎卡片。")
      .volatile(),
    chunkMax: count(1)
      .description("一刀的最大量，和卡片轨道同为 32000。")
      .volatile(),
    bigGate: count(1)
      .description("绝对停切线，超过就不再做小切，交给官方大压缩。")
      .volatile(),
    cooldownMs: count(0)
      .description("官方压缩之后跳过小切的时间窗；0 = 只按事件序号跳过一次。")
      .volatile(),
  });
}
