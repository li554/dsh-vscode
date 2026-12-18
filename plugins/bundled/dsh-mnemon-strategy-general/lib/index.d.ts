import * as projectionSDK from "dsh-mnemon/extension-sdk";
import { MemoryStrategyDefinition } from "dsh-mnemon/contracts";
import { Context } from "@deepseek-ai/cordis";
//#region src/strategy.d.ts
declare const GENERAL_STRATEGY_TYPE_ID = "general";
interface GeneralStrategyConfig {
  residentSourceKeys?: string[];
  instruction?: string;
}
declare function createGeneralStrategy(config?: GeneralStrategyConfig): MemoryStrategyDefinition;
declare const GENERAL_VIEW_STRATEGY: projectionSDK.MemoryStrategyDefinition;
//#endregion
//#region src/index.d.ts
type Config = GeneralStrategyConfig;
declare const name = "dsh-mnemon-strategy-general";
declare const inject: string[];
declare const memoryPlugin: projectionSDK.MemoryPluginDescriptor;
declare const memoryStrategyConfiguration: projectionSDK.MemoryStrategyConfiguration;
declare function apply(ctx: Context, config?: Config): void;
//#endregion
export { Config, GENERAL_STRATEGY_TYPE_ID, GENERAL_VIEW_STRATEGY, apply, createGeneralStrategy, inject, memoryPlugin, memoryStrategyConfiguration, name };