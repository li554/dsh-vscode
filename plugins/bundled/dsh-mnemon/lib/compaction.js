import { i as readSnapshotAuthority, n as markSnapshotCompactionStep, r as markSummaryAuthority, u as summaryWithoutTransientMemory } from "./snapshot-compaction-CJiMu8QT.js";
import { BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";
//#region src/compaction.ts
var MnemonCompactionEngine = class extends BasicCompactionEngine {
	constructor(...[ctx, config]) {
		super(ctx, config);
		ctx.on("agent/pre-step", ({ agent, turn, step }, next) => {
			markSnapshotCompactionStep(agent.session, turn, step);
			return next();
		}, { prepend: true });
	}
	async summarize(...[input, agent, signal]) {
		const session = agent.session;
		const authority = await readSnapshotAuthority(session, signal);
		signal?.throwIfAborted();
		markSummaryAuthority(session, authority);
		const messages = summaryWithoutTransientMemory(input.messages, authority?.state);
		if (messages === input.messages) return super.summarize(input, agent, signal);
		const { llmStreamCall: _defaultReplay, ...summary } = await super.summarize({
			...input,
			messages
		}, agent, signal);
		return summary;
	}
};
//#endregion
export { MnemonCompactionEngine as default };
