import * as sdk from "dsh-mnemon/extension-sdk";
import { Context } from "@deepseek-ai/cordis";
//#region src/index.d.ts
interface Config {
  sourceKeys?: string[];
  writableSourceKeys?: string[];
}
declare const name = "dsh-mnemon-strategy-scoped";
declare const inject: string[];
declare const memoryPlugin: sdk.MemoryPluginDescriptor;
declare function createScopedExtension(config?: Config): sdk.MemoryStrategyExtensionDefinition;
declare function apply(ctx: Context, config?: Config): void;
declare const memoryStrategyConfiguration: sdk.MemoryStrategyConfiguration;
//#endregion
export { Config, apply, createScopedExtension, inject, memoryPlugin, memoryStrategyConfiguration, name };