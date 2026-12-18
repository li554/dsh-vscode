import * as projectionSDK from "dsh-mnemon/extension-sdk";
import { MemoryAvailableSource, MemoryJsonValue, MemoryViewRequest, MemoryViewSpec } from "dsh-mnemon/contracts";
import { Context } from "@deepseek-ai/cordis";
//#region src/strategy.d.ts
declare const DEFAULT_THREE_TIER_VIEW_STRATEGY: {
  createTurn: (view: projectionSDK.ComposableMemoryView) => projectionSDK.MemoryStrategyTurn;
  manifest: {
    apiVersion: "dsh-mnemon/v1";
    kind: "strategy";
    typeId: string;
    packageName: string;
    deterministic: true;
    supportedSourceRoles: ("working-context" | "narrative" | "durable-evidence")[];
    maxSources: number;
    maxRoutes: number;
    maxActions: number;
    extensionSlots: string[];
    workflows: ("idle-review" | "runtime-capacity")[];
  };
  compose: (request: MemoryViewRequest, sources: readonly MemoryAvailableSource[], contributions?: readonly projectionSDK.MemoryStrategyContribution[]) => MemoryViewSpec;
};
//#endregion
//#region src/index.d.ts
declare const name = "dsh-mnemon-strategy-default-three-tier";
declare const inject: string[];
declare const memoryPlugin: projectionSDK.MemoryPluginDescriptor;
declare const memoryStrategyConfiguration: projectionSDK.MemoryStrategyConfiguration;
declare function apply(ctx: Context, config?: {
  routedSourceKeys?: string[];
}): void;
//#endregion
export { DEFAULT_THREE_TIER_VIEW_STRATEGY, apply, inject, memoryPlugin, memoryStrategyConfiguration, name };