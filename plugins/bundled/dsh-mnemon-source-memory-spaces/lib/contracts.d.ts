import { MemoryJsonValue as JsonValue, MemoryReadGrant } from "dsh-mnemon/contracts";
//#region src/contracts.d.ts
type MemoryProviderId = string;
declare const NATIVE_PROVIDER_ID = "mnemon-native";
declare const DEFAULT_TIMEOUT_MS = 10000;
declare const DEFAULT_RECALL_LIMIT = 10;
declare const DEFAULT_RECALL_QUALITY_POLICY = "strict-v1";
declare function isNativeProvider(provider: {
  readonly id: MemoryProviderId;
  readonly typeId?: string | undefined;
}): boolean;
type MemoryProviderConnectionValue = string | number | boolean;
type MemoryProviderConnection = Record<string, MemoryProviderConnectionValue>;
interface MemoryProviderIcon {
  kind: 'brand' | 'data-url' | 'glyph';
  value: string;
}
interface MemoryProviderConfigOption {
  value: string;
  label: string;
  i18nKey?: string;
}
interface MemoryProviderConfigField {
  key: string;
  label: string;
  i18nKey?: string;
  scope: 'service' | 'memory';
  role?: 'global-location';
  input: 'text' | 'url' | 'secret' | 'number' | 'boolean' | 'select' | 'path';
  required: boolean;
  defaultValue?: MemoryProviderConnectionValue;
  placeholder?: string;
  help?: string;
  min?: number;
  max?: number;
  maxLength?: number;
  pattern?: string;
  normalize?: 'trim-trailing-slash';
  validationMessage?: string;
  discoveryDefaultFrom?: string;
  options?: MemoryProviderConfigOption[];
}
declare const MEMORY_PLACEMENT_CAPABILITIES: readonly ["graph", "entities", "related", "exact-write", "link", "forget"];
type MemoryPlacementCapability = (typeof MEMORY_PLACEMENT_CAPABILITIES)[number];
type MemoryPlacementPreference = 'balanced' | 'local-first' | 'shared-first';
interface MemoryPlacementRules {
  allowedProviderIds?: MemoryProviderId[];
  dataBoundary?: 'allow-remote' | 'local-only';
  requiredCapabilities?: MemoryPlacementCapability[];
  preference?: MemoryPlacementPreference;
}
interface MemoryPersistenceStrategy {
  mode?: 'manual' | 'automatic';
  providerId?: MemoryProviderId;
  prompt?: string;
  rules?: MemoryPlacementRules;
  providerConnections?: Partial<Record<MemoryProviderId, MemoryProviderConnection>>;
}
interface ResolvedMemoryPersistenceStrategy {
  mode: 'manual' | 'automatic';
  providerId: MemoryProviderId;
  providerDefaulted?: true;
  prompt: string;
  rules: {
    allowedProviderIds: MemoryProviderId[];
    dataBoundary: 'allow-remote' | 'local-only';
    requiredCapabilities: MemoryPlacementCapability[];
    preference: MemoryPlacementPreference;
  };
  providerConnections: Partial<Record<MemoryProviderId, MemoryProviderConnection>>;
}
interface AutomaticMemoryPlacementRequest {
  mode: 'automatic';
  prompt?: string;
  rules?: MemoryPlacementRules;
}
interface MemoryPlacementDecision {
  mode: 'automatic';
  providerId: MemoryProviderId;
  decidedBy: 'rules' | 'llm';
  reason: string;
  confidence: 'high' | 'medium' | 'low';
  candidateProviderIds: MemoryProviderId[];
  appliedRules: string[];
  decidedAt: string;
  runId?: string;
  subagentProvider?: string;
}
interface MemoryProviderCapabilities {
  search: boolean;
  browse: boolean;
  graph: boolean;
  entities: boolean;
  related: boolean;
  remember: boolean;
  link: boolean;
  forget: boolean;
  writeMode: 'exact' | 'async-extracting';
  deletionMode: 'soft' | 'hard' | 'unsupported';
}
interface MemoryProviderDescriptor {
  typeId?: string;
  id: MemoryProviderId;
  label: string;
  icon?: MemoryProviderIcon;
  kind: 'local' | 'remote';
  workspaceBinding: 'automatic' | 'optional-override' | 'provider-global';
  summary: string;
  summaryI18nKey?: string;
  origin: 'native' | 'third-party';
  capabilities: MemoryProviderCapabilities;
  fields: MemoryProviderConfigField[];
  serviceConfigured?: boolean;
}
interface MemoryProviderServiceView {
  providerId: MemoryProviderId;
  enabled: boolean;
  configured: boolean;
  settings: MemoryProviderConnection;
  configuredSecrets: string[];
  secretValues?: MemoryProviderConnection;
}
interface MemoryProviderServiceCatalog {
  providers: MemoryProviderDescriptor[];
  items: MemoryProviderServiceView[];
  generatedAt: string;
}
interface UpdateMemoryProviderServiceRequest {
  providerId: MemoryProviderId;
  settings: MemoryProviderConnection;
  enabled?: boolean;
  clearSecrets?: string[];
}
interface MemoryProviderRuntimeStatus {
  providerId: MemoryProviderId;
  label: string;
  icon?: MemoryProviderIcon;
  enabled: boolean;
  configured: boolean;
  status: 'disabled' | 'idle' | 'healthy' | 'unhealthy';
  memoryBodyCount: number;
  activeMemoryBodyCount: number;
  error?: string;
}
interface MemorySpaceProvider {
  id: MemoryProviderId;
  typeId?: string;
  label: string;
  icon?: MemoryProviderIcon;
  origin?: 'native' | 'third-party';
  kind: 'local' | 'remote';
  location: string;
  targetUri?: string;
  account?: string;
  user?: string;
  actorPeerId?: string;
  apiKeyConfigured: boolean;
  settings: MemoryProviderConnection;
  configuredSecrets: string[];
  capabilities: MemoryProviderCapabilities;
}
interface OpenVikingSpaceConnection {
  endpoint: string;
  targetUri: string;
  apiKey?: string;
  account?: string;
  user?: string;
  actorPeerId?: string;
}
interface MemorySpace {
  id: string;
  name: string;
  description: string;
  active: boolean;
  dbPath: string;
  provider: MemorySpaceProvider;
  placement?: MemoryPlacementDecision;
  createdAt: string;
  updatedAt: string;
}
interface CreateMemorySpaceRequest {
  name: string;
  description: string;
  active?: boolean;
  providerId?: MemoryProviderId;
  connection?: MemoryProviderConnection;
  providerConnections?: Partial<Record<MemoryProviderId, MemoryProviderConnection>>;
  openViking?: OpenVikingSpaceConnection;
  placement?: AutomaticMemoryPlacementRequest;
}
interface UpdateMemorySpaceRequest {
  name?: string;
  description?: string;
  active?: boolean;
  connection?: MemoryProviderConnection;
  clearSecrets?: string[];
  openViking?: Partial<OpenVikingSpaceConnection> & {
    clearApiKey?: boolean;
  };
}
interface MemorySpaceMetadataUpdate {
  memoryBodyId: string;
  title: string;
  description: string;
}
interface MemorySpaceMetadataMaintenanceResult {
  delegated: true;
  runId: string;
  provider: string;
  summary: string;
  updates: MemorySpaceMetadataUpdate[];
}
type Category = 'preference' | 'decision' | 'fact' | 'insight' | 'context' | 'general';
declare const CATEGORIES: readonly ["preference", "decision", "fact", "insight", "context", "general"];
type Source = 'user' | 'agent' | 'external';
declare const SOURCES: readonly ["user", "agent", "external"];
type EdgeType = 'temporal' | 'semantic' | 'causal' | 'entity';
declare const EDGE_TYPES: readonly ["temporal", "semantic", "causal", "entity"];
type Intent = 'WHY' | 'WHEN' | 'ENTITY' | 'GENERAL';
declare const INTENTS: readonly ["WHY", "WHEN", "ENTITY", "GENERAL"];
type RecallRelevanceTier = 'high' | 'medium' | 'ranked' | 'low' | 'unknown';
declare function normalizeEntityKey(entity: string): string;
interface Insight {
  id: string;
  content: string;
  category?: string;
  importance?: number;
  tags?: string[];
  entities?: string[];
  source?: string;
  score?: number;
  normalizedScore?: number;
  relevanceTier?: RecallRelevanceTier;
  federatedScore?: number;
  confidence?: string;
  intent?: string;
  matchedVia?: string;
  createdAt?: string;
  depth?: number;
  edgeType?: string;
  memoryBodyId?: string;
  memoryBodyName?: string;
  memoryProviderId?: MemoryProviderId;
  memoryProviderLabel?: string;
  memoryCapabilities?: MemoryProviderCapabilities;
  externalUri?: string;
}
interface SearchRequest {
  query: string;
  mode?: 'smart' | 'keyword' | 'basic';
  limit?: number;
  category?: Category;
  source?: Source;
  intent?: Intent;
  memoryBodyIds?: string[];
  inspect?: boolean;
}
interface RememberRequest {
  content: string;
  category?: Category;
  importance?: number;
  tags?: string[];
  entities?: string[];
  source?: Source;
  memoryBodyId?: string;
}
interface MemorySpaceStats {
  totalInsights: number;
  deletedInsights: number;
  edgeCount: number;
  oplogCount: number;
  dbSizeBytes: number;
  byCategory: Record<string, number>;
  topEntities: Array<{
    entity: string;
    count: number;
  }>;
}
interface MemorySpaceView extends MemorySpace {
  mnemonDefault: boolean;
  providerEnabled?: boolean;
  healthy: boolean;
  statusLoading?: boolean;
  error?: string;
  stats?: MemorySpaceStats;
}
interface MemorySpaceWriteScopeRequest {
  viewId: string;
  grant: MemoryReadGrant;
}
interface MemorySpaceWriteScope {
  viewId: string;
  sourceInstanceKey: string;
  memoryBodyIds: string[];
}
interface MemorySpaceCatalog {
  items: MemorySpaceView[];
  providers: MemoryProviderDescriptor[];
  persistenceStrategy?: Omit<ResolvedMemoryPersistenceStrategy, 'providerConnections'>;
  total: number;
  activeCount: number;
  directory: string;
  generatedAt: string;
  writeScope?: MemorySpaceWriteScope;
  rediscovery?: {
    running: boolean;
    last?: MemorySpaceRediscovery;
  };
}
interface MemorySpaceRediscoveryResult {
  providerId: MemoryProviderId;
  label: string;
  found: number;
  added: Array<{
    id: string;
    name: string;
  }>;
  disconnected: number;
  error?: string;
  timedOut?: boolean;
}
interface MemorySpaceRediscovery {
  at: string;
  trigger: 'startup' | 'manual';
  results: MemorySpaceRediscoveryResult[];
}
interface MemoryGraphNode extends Insight {
  color: string;
  graphId?: string;
  kind?: 'memory' | 'entity' | 'space';
  memoryBodyIds?: string[];
  memoryBodyNames?: string[];
  occurrenceCount?: number;
}
interface MemoryGraphEdge {
  sourceId: string;
  targetId: string;
  label: string;
  color: string;
  type?: EdgeType | 'scope';
}
interface MemoryGraphSnapshot {
  nodes: MemoryGraphNode[];
  edges: MemoryGraphEdge[];
  generatedAt: string;
  memoryBodies?: Array<Pick<MemorySpace, 'id' | 'name' | 'active'>>;
  sources?: MemoryReadSource[];
}
type MemoryReadMode = 'search' | 'graph' | 'projection' | 'enumerable' | 'query-only' | 'entities' | 'unsupported';
type MemoryReadStatus = 'ready' | 'empty' | 'query-required' | 'unsupported' | 'unavailable' | 'loading';
interface MemoryReadSource {
  memoryBodyId: string;
  memoryBodyName: string;
  providerId: MemoryProviderId;
  providerLabel: string;
  mode: MemoryReadMode;
  status: MemoryReadStatus;
  itemCount: number;
  edgeCount?: number;
  memoryCount?: number;
  complete?: boolean;
  hint?: string;
  quality?: RecallQualityStats;
}
interface RecallQualityStats {
  policyId: string;
  fallbackFrom?: string;
  fetched: number;
  retained: number;
  selected: number;
  droppedLowScore: number;
  droppedNonPositiveScore: number;
  droppedInvalidScore: number;
  unscored: number;
  unscaled: number;
  ranked?: number;
  outOfRange?: number;
}
interface MemoryListRequest {
  query?: string;
  category?: Category;
  limit?: number;
  memoryBodyIds?: string[];
}
interface MemoryListView {
  items: MemoryGraphNode[];
  total: number;
  generatedAt: string;
  sources?: MemoryReadSource[];
}
interface MemorySpaceMetadataSample {
  memoryBodyId: string;
  name: string;
  description: string;
  providerId: MemorySpace['provider']['id'];
  providerLabel: string;
  method: 'native-basic' | 'browse' | 'search';
  evidence: Array<Pick<Insight, 'content' | 'category' | 'entities'>>;
}
interface MemoryPlacementCandidate {
  id: MemoryProviderId;
  label: string;
  kind: 'local' | 'remote';
  configured: boolean;
  summary: string;
  capabilities: MemoryProviderCapabilities;
}
interface PreparedMemoryPlacement {
  prompt: string;
  candidates: MemoryPlacementCandidate[];
  appliedRules: string[];
  selectorBrief: string;
}
interface LlmMemoryPlacementSelection {
  providerId: string;
  reason: string;
  confidence: string;
}
declare const DEFAULT_EMBEDDING_ENDPOINT = "http://localhost:11434";
declare const DEFAULT_EMBEDDING_MODEL = "nomic-embed-text";
declare const EMBEDDING_PROTOCOL_AUTO = "auto";
declare const EMBEDDING_PROTOCOL_OLLAMA = "ollama";
declare const EMBEDDING_PROTOCOL_OPENAI = "openai";
declare const DEFAULT_EMBEDDING_PROTOCOL = "auto";
declare const MNEMON_EMBEDDING_PROTOCOLS: readonly ["auto", "ollama", "openai"];
interface RecallQualityConfig {
  policy?: string;
  lowScoreThreshold?: number;
  highScoreThreshold?: number;
  candidateMultiplier?: number;
  maxMediumResults?: number;
  maxRankedResults?: number;
  maxUnknownResults?: number;
}
interface ResolvedRecallQualityConfig {
  policy: string;
  lowScoreThreshold: number;
  highScoreThreshold: number;
  candidateMultiplier: number;
  maxMediumResults: number;
  maxRankedResults: number;
  maxUnknownResults: number;
}
type MnemonEmbeddingProtocol = (typeof MNEMON_EMBEDDING_PROTOCOLS)[number];
interface MnemonEmbeddingConfig {
  enabled?: boolean;
  endpoint?: string;
  model?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  apiKeyRef?: string;
  protocol?: MnemonEmbeddingProtocol;
}
interface ResolvedMnemonEmbeddingConfig {
  enabled: boolean;
  endpoint: string;
  model: string;
  apiKey: string;
  apiKeyEnv?: string;
  apiKeyRef?: string;
  protocol: MnemonEmbeddingProtocol;
}
interface MnemonEmbeddingSettingsView extends MnemonEmbeddingConfig {
  apiKeyStorage?: 'none' | 'legacy' | 'environment' | 'credentials';
  apiKeyConfigured?: boolean;
}
declare const EMBEDDING_CREDENTIAL_PREFIX = "dsh-mnemon/embedding-";
declare const EMBEDDING_CREDENTIAL_REFERENCE: RegExp;
declare const EMBEDDING_ENVIRONMENT_NAME: RegExp;
interface MnemonEmbeddingCredential {
  version: 1;
  endpoint: string;
  apiKey: string;
}
interface MnemonEmbeddingStatus {
  available: boolean;
  model: string;
  protocol?: string;
  totalInsights: number;
  embedded: number;
  coverage: string;
  spaces?: MnemonEmbeddingSpaceStatus[];
}
interface MnemonEmbeddingSpaceStatus {
  memoryBodyId: string;
  name: string;
  active: boolean;
  totalInsights: number;
  embedded: number;
  coverage: string;
  error?: string;
}
interface MnemonEmbeddingFill {
  memoryBodyId: string;
  filled: number;
  remaining: number;
  model: string;
  stopped?: 'time' | 'refused';
}
interface MemorySpacesStatus {
  healthy: boolean;
  error?: string;
  version?: string;
  cliPath: string;
  commandFound: boolean;
  dataDir: string;
  store: string;
  mnemonDefaultStore: string;
  dshActiveStores: string[];
  writeEnabled: boolean;
  timeoutMs: number;
  defaultRecallLimit: number;
  recallQuality: ResolvedRecallQualityConfig;
  embeddingManaged?: boolean;
  memoryBodyDirectory: string;
  memoryBodies: MemorySpaceView[];
  providerServices?: MemoryProviderRuntimeStatus[];
  stats?: MemorySpaceStats & {
    dbPath?: string;
  };
}
interface EntityView {
  items: Array<{
    entity: string;
    count: number;
  }>;
  insights: Insight[];
  selected?: string;
  sources?: MemoryReadSource[];
  total?: number;
  complete?: boolean;
}
interface EntityMemoriesView {
  entity: string;
  total: number;
  offset: number;
  items: Insight[];
  complete: boolean;
  sources: MemoryReadSource[];
}
interface EntityRelatedView {
  entity: string;
  items: Insight[];
  sources: MemoryReadSource[];
}
declare const MEMORY_SPACES_DIRECTORY = "data";
declare const MEMORY_SPACE_REGISTRY_FILE = ".dsh-memory-bodies.json";
declare const MEMORY_SPACE_DATABASE_FILE = "mnemon.db";
declare const MEMORY_SPACE_ID_PATTERN: RegExp;
declare const MEMORY_SPACE_NAME_MAX_LENGTH = 100;
declare const MEMORY_SPACE_DESCRIPTION_MAX_LENGTH = 1000;
declare const MNEMON_ACTIVE_STORE_FILE = "active";
declare const MEMORY_PROVIDER_REGISTRY_FILE = "memory-providers.json";
interface MemorySpaceRegistryEntry {
  id: string;
  name: string;
  description: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}
interface MemorySpaceRegistryFile {
  version: 1;
  bodies: MemorySpaceRegistryEntry[];
}
declare function parseMemorySpaceRegistry(value: unknown): MemorySpaceRegistryFile;
interface MemorySpaceRegistrySummary {
  valid: boolean;
  spaces: number;
  active: number;
}
declare function summarizeMemorySpaceRegistry(value: unknown): MemorySpaceRegistrySummary;
interface MemoryProviderRegistrySummary {
  valid: boolean;
  services: number;
  connections: number;
}
declare function summarizeMemoryProviderRegistry(value: unknown): MemoryProviderRegistrySummary;
/** @deprecated Use CreateMemorySpaceRequest. The wire shape is unchanged. */
type CreateMemoryBodyRequest = CreateMemorySpaceRequest;
/** @deprecated Use UpdateMemorySpaceRequest. The wire shape is unchanged. */
type UpdateMemoryBodyRequest = UpdateMemorySpaceRequest;
/** @deprecated Use MemorySpace. The wire shape is unchanged. */
type MemoryBody = MemorySpace;
/** @deprecated Use MemorySpaceCatalog. The wire shape is unchanged. */
type MemoryBodyCatalog = MemorySpaceCatalog;
type MemoryBodyDirectory = MemorySpaceCatalog;
/** @deprecated Use MemorySpaceMetadataMaintenanceResult. The wire shape is unchanged. */
type MemoryBodyMetadataMaintenanceResult = MemorySpaceMetadataMaintenanceResult;
/** @deprecated Use MemorySpaceMetadataSample. The wire shape is unchanged. */
type MemoryBodyMetadataSample = MemorySpaceMetadataSample;
/** @deprecated Use MemorySpaceMetadataUpdate. The wire shape is unchanged. */
type MemoryBodyMetadataUpdate = MemorySpaceMetadataUpdate;
/** @deprecated Use MemorySpaceProvider. The wire shape is unchanged. */
type MemoryBodyProvider = MemorySpaceProvider;
/** @deprecated Use MemorySpaceStats. The wire shape is unchanged. */
type MemoryBodyStats = MemorySpaceStats;
/** @deprecated Use MemorySpaceView. The wire shape is unchanged. */
type MemoryBodyView = MemorySpaceView;
/** @deprecated Use OpenVikingSpaceConnection. The wire shape is unchanged. */
type OpenVikingBodyConnection = OpenVikingSpaceConnection;
//#endregion
export { AutomaticMemoryPlacementRequest, CATEGORIES, Category, CreateMemoryBodyRequest, CreateMemorySpaceRequest, DEFAULT_EMBEDDING_ENDPOINT, DEFAULT_EMBEDDING_MODEL, DEFAULT_EMBEDDING_PROTOCOL, DEFAULT_RECALL_LIMIT, DEFAULT_RECALL_QUALITY_POLICY, DEFAULT_TIMEOUT_MS, EDGE_TYPES, EMBEDDING_CREDENTIAL_PREFIX, EMBEDDING_CREDENTIAL_REFERENCE, EMBEDDING_ENVIRONMENT_NAME, EMBEDDING_PROTOCOL_AUTO, EMBEDDING_PROTOCOL_OLLAMA, EMBEDDING_PROTOCOL_OPENAI, EdgeType, EntityMemoriesView, EntityRelatedView, EntityView, INTENTS, Insight, Intent, type JsonValue, LlmMemoryPlacementSelection, MEMORY_PLACEMENT_CAPABILITIES, MEMORY_PROVIDER_REGISTRY_FILE, MEMORY_SPACES_DIRECTORY, MEMORY_SPACE_DATABASE_FILE, MEMORY_SPACE_DESCRIPTION_MAX_LENGTH, MEMORY_SPACE_ID_PATTERN, MEMORY_SPACE_NAME_MAX_LENGTH, MEMORY_SPACE_REGISTRY_FILE, MNEMON_ACTIVE_STORE_FILE, MNEMON_EMBEDDING_PROTOCOLS, MemoryBody, MemoryBodyCatalog, MemoryBodyDirectory, MemoryBodyMetadataMaintenanceResult, MemoryBodyMetadataSample, MemoryBodyMetadataUpdate, MemoryBodyProvider, MemoryBodyStats, MemoryBodyView, MemoryGraphEdge, MemoryGraphNode, MemoryGraphSnapshot, MemoryListRequest, MemoryListView, MemoryPersistenceStrategy, MemoryPlacementCandidate, MemoryPlacementCapability, MemoryPlacementDecision, MemoryPlacementPreference, MemoryPlacementRules, MemoryProviderCapabilities, MemoryProviderConfigField, MemoryProviderConfigOption, MemoryProviderConnection, MemoryProviderConnectionValue, MemoryProviderDescriptor, MemoryProviderIcon, MemoryProviderId, MemoryProviderRegistrySummary, MemoryProviderRuntimeStatus, MemoryProviderServiceCatalog, MemoryProviderServiceView, MemoryReadMode, MemoryReadSource, MemoryReadStatus, MemorySpace, MemorySpaceCatalog, MemorySpaceMetadataMaintenanceResult, MemorySpaceMetadataSample, MemorySpaceMetadataUpdate, MemorySpaceProvider, MemorySpaceRediscovery, MemorySpaceRediscoveryResult, MemorySpaceRegistryEntry, MemorySpaceRegistryFile, MemorySpaceRegistrySummary, MemorySpaceStats, MemorySpaceView, MemorySpaceWriteScope, MemorySpaceWriteScopeRequest, MemorySpacesStatus, MnemonEmbeddingConfig, MnemonEmbeddingCredential, MnemonEmbeddingFill, MnemonEmbeddingProtocol, MnemonEmbeddingSettingsView, MnemonEmbeddingSpaceStatus, MnemonEmbeddingStatus, NATIVE_PROVIDER_ID, OpenVikingBodyConnection, OpenVikingSpaceConnection, PreparedMemoryPlacement, RecallQualityConfig, RecallQualityStats, RecallRelevanceTier, RememberRequest, ResolvedMemoryPersistenceStrategy, ResolvedMnemonEmbeddingConfig, ResolvedRecallQualityConfig, SOURCES, SearchRequest, Source, UpdateMemoryBodyRequest, UpdateMemoryProviderServiceRequest, UpdateMemorySpaceRequest, isNativeProvider, normalizeEntityKey, parseMemorySpaceRegistry, summarizeMemoryProviderRegistry, summarizeMemorySpaceRegistry };