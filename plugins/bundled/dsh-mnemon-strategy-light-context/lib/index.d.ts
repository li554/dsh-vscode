import * as sdk from "dsh-mnemon/extension-sdk";
import { Context } from "@deepseek-ai/cordis";
//#region src/index.d.ts
interface Config {
  maxProjectionCharacters?: number;
}
declare const name = "dsh-mnemon-strategy-light-context";
declare const inject: string[];
declare const memoryPlugin: sdk.MemoryPluginDescriptor;
declare function createLightContextExtension(config?: Config): sdk.MemoryStrategyExtensionDefinition;
declare function apply(ctx: Context, config?: Config): void;
declare const memoryStrategyConfiguration: sdk.MemoryStrategyConfiguration;
//#endregion
export { Config, apply, createLightContextExtension, inject, memoryPlugin, memoryStrategyConfiguration, name };