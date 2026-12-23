window.__ModuleLoader__.load({
  id: "dsh-live-compact",
  factory(require) {
    /** 全走宿主原生接口的设置界面。 */
    const React = require("react");
    const { SettingsFormModel, settingsNumberField, SettingsForm, SettingsValueField } = require("@deepseek-ai/dsh-client-ui-primitives");
    const h = React.createElement;

    const NS = "compaction-spine";
    const GROUPS = [
      { id: "basic", keys: ["localCut", "minTokens", "pointerTokens", "keepRounds"] },
      {
        id: "advanced",
        keys: [
          "firstStepPrefix",
          "ingressOffload", "ingressMinTokens", "stageFold", "foldConservatism",
          "chunkMin", "chunkMax", "keepRoundTokens", "bigGate", "cooldownMs",
          "thresholdRatio", "headroomTokens", "retainTokens", "compactionRetries",
        ],
      },
    ];
    const KEYS = GROUPS.flatMap((group) => group.keys);
    const PRESET_FIELD = {
      field: "takeoverPresets",
      format: (value) => value === undefined || value === null ? "" : Array.isArray(value) ? JSON.stringify(value) : String(value),
      parse: (text) => {
        const raw = String(text ?? "").trim();
        if (raw === "true" || raw === "false") return { kind: "set", value: raw === "true" };
        if (raw.startsWith("[")) {
          try {
            const value = JSON.parse(raw);
            if (Array.isArray(value) && value.every((id) => typeof id === "string" && id.length > 0)) {
              return { kind: "set", value };
            }
          } catch {}
        }
        return { kind: "set", value: raw };
      },
    };
    const FORCE_FIELD = {
      field: "forceCurrentModel",
      format: (value) => typeof value === "boolean" ? String(value) : "",
      parse: (text) => {
        const raw = text.trim();
        if (!raw) return { kind: "clear" };
        if (raw === "true" || raw === "false") return { kind: "set", value: raw === "true" };
      },
    };
    const hybridFields = {
      firstStepPrefix: { ...FORCE_FIELD, field: "firstStepPrefix" },
      localCut: { ...FORCE_FIELD, field: "localCut" },
      ingressOffload: { ...FORCE_FIELD, field: "ingressOffload" },
      stageFold: { ...FORCE_FIELD, field: "stageFold" },
      foldConservatism: {
        field: "foldConservatism",
        format: (value) => typeof value === "string" || typeof value === "number" ? String(value) : "",
        parse(text) {
          const value = text.trim();
          if (!value) return { kind: "clear" };
          if (["auto", "light", "standard"].includes(value)) return { kind: "set", value };
          if (Number.isFinite(Number(value)) && Number(value) > 0) return { kind: "set", value: Number(value) };
        },
      },
    };
    const LABELS = {
      firstStepPrefix: ["首轮前缀优化", "留空默认 false；可填 true / false"],
      localCut: ["启用本地确定性小切", "留空默认 true；可填 true / false"],
      ingressOffload: ["大结果入站归档", "留空默认 true；可填 true / false"],
      ingressMinTokens: ["工具结果归档附加下限", "默认 0，由 Penro 动态计算"],
      stageFold: ["阶段折叠", "留空默认 true；可填 true / false"],
      foldConservatism: ["折叠保守程度", "留空默认 auto；可填 auto / light / standard 或正数倍率"],
      minTokens: ["起切 token 数", "默认 20000"],
      pointerTokens: ["大结果只留指针", "0 = 跟随一刀上限"],
      keepRounds: ["保留原文轮数", "至少 1 轮，默认 3"],
      chunkMin: ["一刀最小 token", "默认 1000"],
      chunkMax: ["一刀最大 token", "默认 32000"],
      keepRoundTokens: ["收尾停止线", "默认 32000"],
      bigGate: ["绝对停切线", "默认 650000"],
      cooldownMs: ["官方压缩后冷却 ms", "0 = 只跳过一次"],
      thresholdRatio: ["官方大压缩触发比例", "默认 0.8"],
      headroomTokens: ["官方大压缩预留", "默认 65536"],
      retainTokens: ["官方大压缩保留", "默认 8192"],
      compactionRetries: ["官方大压缩重试", "默认 0"],
    };

    const zh = {
      localCutHint: "默认 true（三层融合）：适合前端 UI 构建调试、高频命令/测试循环与轻量 Flash 模型，20K 起零模型自动修剪旧工具轮，零摘要开销。设为 false（原生 Penro Loop 模式）：适合跨多轮深度架构重构、长链排障调研或希望保留更多前序推理原文的场景，完全由 Penro 信息流缓存经济学动态决定入站归档与阶段折叠。",
      forceCurrentModel: "大压缩强制跟随当前模型",
      forceHint: "填 true 可覆盖专用摘要模型，历史内容将发送给当前所选模型的供应商。默认 false，未指定摘要模型时也会跟随会话切换。",
      forceInvalid: "请填 true 或 false，留空恢复默认。",
      takeoverPresets: "接管官方预设",
      takeoverHint: "填 true/false，或填 JSON 数组（例如 [\"standard\"]）限制接管的预设。保存后仅影响新加载的预设；已有会话需重建。",
      takeoverArrayHint: "JSON 数组：只接管列出的 preset ID；也可填 true 或 false。",
      summary: "20000 起切、3 轮留原文、650000 停",
      basic: "常用",
      advanced: "高级设置",
      save: "保存",
      saving: "保存中…",
      invalid: "请填有效数字；留空清除覆盖，使用环境变量或默认值。",
      unavailable: "当前配置不可写",
      saveFailed: "保存失败，修改已保留，请检查后重试。",
      overridden: "已覆盖",
      reset: "恢复默认",
      unavailableHost: "宿主没有提供这一项配置",
    };
    const en = {
      localCutHint: "Default true (3-layer hybrid): best for iterative UI/test loops and lightweight Flash models, trimming older tool rounds locally with zero LLM summary turns. Set false (Pure Penro Loop mode): best for multi-turn architectural refactors, deep investigations, or preserving longer raw reasoning chains under Penro's dynamic KV-cache economics.",
      forceCurrentModel: "Force compaction to use the selected model",
      forceHint: "Enter true to override a dedicated summary model and send history to the selected provider. Default false follows switches when no summary model is pinned.",
      forceInvalid: "Enter true or false, or leave blank to reset.",
      takeoverPresets: "Take over official presets",
      takeoverHint: "Enter true/false, or a JSON array such as [\"standard\"] to limit takeover. Applies to newly loaded presets after saving; recreate existing sessions.",
      takeoverArrayHint: "JSON array: only the listed preset IDs are taken over; true and false are also accepted.",
      summary: "cuts at 20000, keeps 3 rounds, stops at 650000",
      basic: "Common",
      advanced: "Advanced",
      save: "Save",
      saving: "Saving…",
      invalid: "Enter a valid number; leave blank to use the environment or default.",
      unavailable: "Configuration is not writable",
      saveFailed: "Save failed; your edits have been kept.",
      overridden: "Overridden",
      reset: "Reset to default",
      unavailableHost: "The host does not serve this namespace",
    };

    function SettingsPage(props) {
      const { t } = props;
      const state = props.useLiveCompact((snapshot) => snapshot);
      if (props.view === "summary") return t("summary");
      const section = (group) => group.keys.flatMap((name) => {
        const [label, hint] = LABELS[name];
        const field = h(SettingsValueField, {
          key: name,
          id: `live-compact-${name}`,
          label,
          hint,
          numeric: !hybridFields[name],
          disabled: !state.writable || state.saving,
          overriddenLabel: t("overridden"),
          resetLabel: t("reset"),
          invalidLabel: t("invalid"),
          ...state[name],
          onEdit: (text) => props.edit(name, text),
          onReset: () => props.resetField(name),
        });
        return name === "localCut"
          ? [field, h("p", { key: "localCutHint" }, t("localCutHint"))]
          : [field];
      });
      return h(SettingsForm, {
        state,
        labels: {
          unavailable: t("unavailableHost"),
          readOnly: t("unavailable"),
          saveFailed: t("saveFailed"),
          save: t("save"),
          saving: t("saving"),
        },
        onSave: props.save,
        onDiscard: props.discard,
      },
      h("h4", null, t("basic")),
      h(SettingsValueField, {
        id: "live-compact-takeoverPresets",
        label: t("takeoverPresets"),
        hint: t("takeoverArrayHint"),
        numeric: false,
        disabled: !state.writable || state.saving,
        overriddenLabel: t("overridden"),
        resetLabel: t("reset"),
        invalidLabel: t("invalid"),
        ...state.takeoverPresets,
        onEdit: (text) => props.edit("takeoverPresets", text),
        onReset: () => props.resetField("takeoverPresets"),
      }),
      h("p", null, t("takeoverHint")),
      section(GROUPS[0]),
      h("details", null,
        h("summary", null, t("advanced")),
        section(GROUPS[1]),
        h(SettingsValueField, {
          id: "live-compact-forceCurrentModel",
          label: t("forceCurrentModel"),
          hint: t("forceHint"),
          numeric: false,
          disabled: !state.writable || state.saving,
          overriddenLabel: t("overridden"),
          resetLabel: t("reset"),
          invalidLabel: t("forceInvalid"),
          ...state.forceCurrentModel,
          onEdit: (text) => props.edit("forceCurrentModel", text),
          onReset: () => props.resetField("forceCurrentModel"),
        })));
    }

    return {
      inject: ["slots", "locale", "configForms"],
      apply(ctx) {
        const t = ctx.locale.bind("liveCompact");
        ctx.effect(() => ctx.locale.register("liveCompact", { zh, en }), "live-compact: settings dictionary");
        const model = new SettingsFormModel(ctx.configForms.get(NS), [PRESET_FIELD, FORCE_FIELD, ...KEYS.map(name => hybridFields[name] ?? settingsNumberField(name))]);
        const store = model.bind(() => ({
          ...model.shell(),
          forceCurrentModel: model.field("forceCurrentModel"),
          takeoverPresets: model.field("takeoverPresets"),
          ...Object.fromEntries(KEYS.map((name) => [name, model.field(name)])),
        }));
        ctx.effect(() => () => model.dispose(), "live-compact: form subscription");
        ctx.effect(() => ctx.configForms.whileServed([NS], () => ctx.slots.inject("plugins.row.config", () => ctx.slots.register(
          {
            name: "plugins.row.config",
            key: "dsh-live-compact#compaction-spine",
            locale: "liveCompact",
            inject: () => ({ hooks: { liveCompact: store }, ...model.actions() }),
          },
          SettingsPage,
        ))), "live-compact: settings page");
      },
    };
  },
});
