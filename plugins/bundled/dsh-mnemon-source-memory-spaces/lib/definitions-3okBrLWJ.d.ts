import { EdgeType, Insight, JsonValue, MemoryGraphSnapshot, MemoryListRequest, MemoryProviderCapabilities, MemoryProviderConfigField, MemoryProviderConnection, MemoryProviderDescriptor, MemoryProviderIcon, MemorySpace, MemorySpaceStats, RememberRequest, SearchRequest } from "./contracts.js";
import { Context, Plugin } from "@deepseek-ai/cordis";
//#region src/providers/adapter.d.ts
interface MemorySpaceAuthority {
  readonly runner: {
    effectiveDataDir(): string;
  };
  list(): MemorySpace[];
  providerConnection(id: string, expectedProviderId?: string): MemoryProviderConnection;
}
interface MemorySpaceNativeRunOptions {
  signal?: AbortSignal;
  store?: string;
  maxOutputBytes?: number;
}
interface MemorySpaceNativeRunner {
  runJson(args: readonly string[], options?: MemorySpaceNativeRunOptions): Promise<JsonValue>;
  runText(args: readonly string[], options?: MemorySpaceNativeRunOptions): Promise<string>;
}
interface MemoryProviderAdapterFactoryContext {
  memorySpaces?: MemorySpaceAuthority;
  /** @deprecated Use memorySpaces when present; retained for existing Provider factories. */
  memoryBodies: MemorySpaceAuthority;
  config: {
    timeoutMs: number;
    defaultRecallLimit?: number;
  };
  nativeRunner?: MemorySpaceNativeRunner;
}
interface ProviderSpaceStatus {
  healthy: boolean;
  error?: string;
  stats?: MemorySpaceStats;
}
interface ProviderSearchResult {
  results: Insight[];
  hint?: string;
}
interface ProviderScoreSemantics {
  kind: 'normalized-relevance' | 'provider-native';
}
type MemoryProviderScoreSemantics = 'normalized-relevance' | 'provider-native' | 'none';
declare const NORMALIZED_RELEVANCE_SCORE: ProviderScoreSemantics;
interface ProviderEntityIndex {
  memories: Insight[];
  complete: boolean;
}
interface ProviderMemorySpace {
  externalId: string;
  name: string;
  description: string;
  connection: MemoryProviderConnection;
}
interface MemoryProviderAdapter {
  readonly id: MemorySpace['provider']['id'];
  readonly scoreSemantics?: ProviderScoreSemantics;
  discover?(connection: MemoryProviderConnection, signal?: AbortSignal): Promise<ProviderMemorySpace[]>;
  invalidateStatus?(memoryBodyId?: string): void;
  status(body: MemorySpace, signal?: AbortSignal): Promise<ProviderSpaceStatus>;
  search(body: MemorySpace, request: SearchRequest, signal?: AbortSignal): Promise<ProviderSearchResult>;
  graph(body: MemorySpace, signal?: AbortSignal): Promise<MemoryGraphSnapshot>;
  list(body: MemorySpace, request: MemoryListRequest, signal?: AbortSignal): Promise<Insight[]>;
  remember(body: MemorySpace, request: RememberRequest, signal?: AbortSignal): Promise<JsonValue>;
  metadataSample?(body: MemorySpace, limit: number, signal?: AbortSignal): Promise<Insight[]>;
  entityIndex?(body: MemorySpace, signal?: AbortSignal): Promise<ProviderEntityIndex>;
  rememberMany?(body: MemorySpace, requests: readonly RememberRequest[], signal?: AbortSignal): Promise<JsonValue[]>;
  get?(body: MemorySpace, id: string, signal?: AbortSignal): Promise<Insight | undefined>;
  related?(body: MemorySpace, id: string, depth: number, edge?: EdgeType, signal?: AbortSignal): Promise<Insight[]>;
  link?(body: MemorySpace, sourceId: string, targetId: string, type: EdgeType, weight: number, reason?: string, signal?: AbortSignal): Promise<JsonValue>;
  forget?(body: MemorySpace, id: string, signal?: AbortSignal): Promise<JsonValue>;
  dispose?(): void | Promise<void>;
}
/** @deprecated Use ProviderSpaceStatus. */
type ProviderBodyStatus = ProviderSpaceStatus;
//#endregion
//#region src/providers/definitions.d.ts
declare const MEMORY_SPACE_PROVIDER_API_VERSION: "dsh-mnemon.memory-space-provider/v1";
type MemorySpaceProviderScoreSemantics = 'normalized-relevance' | 'provider-native' | 'none';
interface MemorySpaceProviderManifest {
  apiVersion: typeof MEMORY_SPACE_PROVIDER_API_VERSION;
  kind: 'provider';
  typeId: string;
  packageName: string;
  version: string;
  label: string;
  icon?: MemoryProviderIcon | undefined;
  summary: string;
  summaryI18nKey?: string;
  origin: 'native' | 'third-party';
  locality: 'local' | 'remote';
  workspaceBinding: MemoryProviderDescriptor['workspaceBinding'];
  capabilities: MemoryProviderCapabilities;
  fields: MemoryProviderConfigField[];
  secrets: string[];
  scoreSemantics: MemorySpaceProviderScoreSemantics;
}
interface MemorySpaceProviderRuntimeContext extends MemoryProviderAdapterFactoryContext {
  providerInstanceId: string;
  manifest: MemorySpaceProviderManifest;
}
interface MemorySpaceProviderDefinition {
  manifest: MemorySpaceProviderManifest;
  create(context: MemorySpaceProviderRuntimeContext): MemoryProviderAdapter;
}
type MemorySpaceProviderDisposer = () => void | Promise<void>;
interface MemorySpaceProviderHost {
  install(owner: Context, definition: MemorySpaceProviderDefinition): MemorySpaceProviderDisposer;
}
interface MemorySpaceProviderModule<Config = undefined> {
  readonly id: string;
  readonly Config?: Plugin.Base<Config>['Config'];
  apply(ctx: Context, host: MemorySpaceProviderHost, config: Config): void | Promise<void>;
}
interface MemorySpaceProviderEntry<Config = unknown> {
  instanceId: string;
  module: MemorySpaceProviderModule<Config>;
  config: Config;
}
declare function defineMemorySpaceProvider<Config>(module: MemorySpaceProviderModule<Config>): MemorySpaceProviderModule<Config>;
declare function defineMemorySpaceProviderDefinition(definition: MemorySpaceProviderDefinition): MemorySpaceProviderDefinition;
//#endregion
export { ProviderSearchResult as C, ProviderScoreSemantics as S, MemorySpaceNativeRunner as _, MemorySpaceProviderHost as a, ProviderEntityIndex as b, MemorySpaceProviderRuntimeContext as c, defineMemorySpaceProviderDefinition as d, MemoryProviderAdapter as f, MemorySpaceNativeRunOptions as g, MemorySpaceAuthority as h, MemorySpaceProviderEntry as i, MemorySpaceProviderScoreSemantics as l, MemoryProviderScoreSemantics as m, MemorySpaceProviderDefinition as n, MemorySpaceProviderManifest as o, MemoryProviderAdapterFactoryContext as p, MemorySpaceProviderDisposer as r, MemorySpaceProviderModule as s, MEMORY_SPACE_PROVIDER_API_VERSION as t, defineMemorySpaceProvider as u, NORMALIZED_RELEVANCE_SCORE as v, ProviderSpaceStatus as w, ProviderMemorySpace as x, ProviderBodyStatus as y };