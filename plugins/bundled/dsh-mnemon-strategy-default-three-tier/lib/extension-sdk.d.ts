import { MemoryAvailableSource, MemoryJsonValue, MemoryStrategyContribution, MemoryStrategyExtensionDefinition, MemoryViewExtensionSlot, MemoryViewExtensionValues, MemoryViewRequest } from "dsh-mnemon/contracts";
//#region src/extension-sdk.d.ts
type ThreeTierExtensionValues = MemoryViewExtensionValues;
type ThreeTierExtensionSlot = MemoryViewExtensionSlot;
/** @deprecated The Host runs the workflows a Strategy declares in its manifest's `workflows`. */
declare function threeTierActionWorkflow(strategyTypeId: string, sourceTypeId: string, actionId: string): 'runtime-capacity' | undefined;
declare function validateThreeTierExtension<K extends ThreeTierExtensionSlot>(slot: K, value: MemoryJsonValue): ThreeTierExtensionValues[K];
declare function defineThreeTierExtension<K extends ThreeTierExtensionSlot>(definition: {
  typeId: string;
  packageName: string;
  slot: K;
  contribute(request: MemoryViewRequest, sources: readonly MemoryAvailableSource[]): ThreeTierExtensionValues[K];
}): MemoryStrategyExtensionDefinition;
declare function threeTierContributions(values: readonly MemoryStrategyContribution[]): Partial<ThreeTierExtensionValues>;
//#endregion
export { ThreeTierExtensionSlot, ThreeTierExtensionValues, defineThreeTierExtension, threeTierActionWorkflow, threeTierContributions, validateThreeTierExtension };