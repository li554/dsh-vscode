//#region src/source-kind.d.ts
type MarketSourceKind = 'catalog' | 'well-known' | 'github' | 'search';
interface DetectedSource {
  kind: 'catalog' | 'well-known' | 'github' | 'json';
  location: string;
  label: string;
}
//#endregion
//#region src/auto-adoption.d.ts
declare function skillCaseSignature(cases: readonly EvalCase[]): string;
declare function compareAutomaticSkillRuns(cases: readonly EvalCase[], baseline: BacktestRun | undefined, draft: BacktestRun | undefined, casesHash: string): {
  outcome: 'unmeasured' | 'regressed' | 'not-worse';
  baselineScore?: number;
  draftScore?: number;
};
//#endregion
//#region src/contracts.d.ts
declare const MAX_SKILL_BYTES: number;
type BuiltinSkillRootKind = 'project-dsh' | 'project-agents' | 'user-dsh' | 'user-agents';
type SkillRootKind = 'project-dsh' | 'project-agents' | 'custom' | 'user-dsh' | 'user-agents';
declare const BUILTIN_SKILL_ROOT_KINDS: readonly BuiltinSkillRootKind[];
declare const SKILL_ROOT_KINDS: readonly SkillRootKind[];
declare const SKILL_ROOT_RANK: Readonly<Record<SkillRootKind, number>>;
interface SkillCreationConfig {
  customRoot?: string;
  customLinks?: BuiltinSkillRootKind[];
  create: SkillRootKind[];
  default: SkillRootKind;
}
interface SkillCreationChoices {
  roots: SkillRootKind[];
  default: SkillRootKind;
}
interface SkillRoot {
  kind: SkillRootKind;
  path: string;
  exists: boolean;
  readOnly?: boolean;
}
interface SkillInvocation {
  modelInvocable: boolean;
  userInvocable: boolean;
}
interface SkillSummary {
  key: string;
  name: string;
  description: string;
  whenToUse?: string;
  root: SkillRootKind;
  rootPath: string;
  path: string;
  layout: 'bundle' | 'flat';
  linked?: boolean;
  readOnly?: boolean;
  invocation: SkillInvocation;
  evolutionDisabled?: boolean;
  scope?: string[];
  outOfScope?: string[];
  hash: string;
  bytes: number;
  modifiedAt: string;
  shadowedBy?: string;
  resources?: string[];
}
interface SkillProblem {
  root: SkillRootKind;
  path: string;
  reason: string;
}
interface SkillCatalog {
  creation?: SkillCreationChoices;
  projectRoot?: string;
  roots: SkillRoot[];
  skills: SkillSummary[];
  problems: SkillProblem[];
}
interface SkillResourceFile {
  path: string;
  hash: string;
  bytes: number;
  content?: string;
  binary?: boolean;
}
interface SkillDraftFileChange {
  path: string;
  action: 'upsert' | 'delete';
  content?: string;
  baseHash?: string | null;
}
declare function parseSkillDraftFiles(value: unknown): SkillDraftFileChange[] | undefined;
interface SkillDocument extends SkillSummary {
  content: string;
  frontmatter: string;
  body: string;
  resourceFiles?: SkillResourceFile[];
}
type SkillVersionReason = 'original' | 'edit' | 'evolution' | 'restore' | 'invocation' | 'create' | 'install' | 'rename' | 'merge';
interface SkillVersion {
  archivedName?: string;
  bundleSnapshot?: boolean;
  bundlePaths?: string[];
  id: string;
  skillKey: string;
  hash: string;
  bytes: number;
  reason: SkillVersionReason;
  createdAt: string;
  suggestionId?: string;
  draftId?: string;
  note?: string;
}
type EvolutionSignal = 'correction' | 'directive' | 'tool-failure' | 'approach-change' | 'procedure' | 'skill-gap' | 'skill-misleading' | 'success';
declare const EVOLUTION_SIGNALS: readonly EvolutionSignal[];
type TrajectoryStepKind = 'user' | 'assistant' | 'tool' | 'skill';
interface TrajectoryStep {
  index: number;
  turn: number;
  kind: TrajectoryStepKind;
  text: string;
  tool?: {
    name: string;
    ok: boolean;
    input?: string;
    error?: string;
  };
  skill?: {
    name: string;
    by: 'model' | 'user';
  };
  at?: string;
}
interface TrajectoryAnnotation {
  step: number;
  signal: EvolutionSignal;
  note: string;
  suggestionIds?: string[];
}
interface TrajectoryStats {
  turns: number;
  userCharacters: number;
  toolCalls: number;
  toolFailures: number;
  uniqueTools: number;
  skills: string[];
}
interface ReviewScore {
  score: number;
  threshold: number;
  textLengthScore: number;
  turnScore: number;
  toolCallScore: number;
  toolDiversityScore: number;
}
interface TrajectorySummary {
  id: string;
  sessionId: string;
  sessionTitle?: string;
  workspace?: string;
  startedAt: string;
  endedAt: string;
  stats: TrajectoryStats;
  score?: ReviewScore;
  annotationCount: number;
  signals: EvolutionSignal[];
  suggestionIds: string[];
  caseIds: string[];
  reviewId?: string;
  outcome: 'suggested' | 'nothing' | 'error' | 'captured';
  pinned: boolean;
  createdAt: string;
}
interface Trajectory extends TrajectorySummary {
  steps: TrajectoryStep[];
  annotations: TrajectoryAnnotation[];
  reviewSummary?: string;
}
interface EvidenceReference {
  trajectoryId: string;
  steps: number[];
}
type SuggestionStatus = 'pending' | 'drafting' | 'review' | 'adopted' | 'dismissed' | 'expired' | 'invalidated';
declare const SUGGESTION_STATUSES: readonly SuggestionStatus[];
interface SkillOrigin {
  path: string;
  workspace?: string;
}
type SkillResolution = 'available' | 'missing' | 'origin-unavailable';
interface SkillSuggestion {
  id: string;
  skillName: string;
  action: 'create' | 'update';
  targetRoot?: SkillRootKind;
  summary: string;
  rationale?: string;
  confidence: number;
  signals: EvolutionSignal[];
  evidence: EvidenceReference[];
  triage?: SuggestionTriage;
  skillKey?: string;
  skillFileHash?: string;
  origin?: SkillOrigin;
  sourceSessionId?: string;
  sourceSessionTitle?: string;
  reviewId?: string;
  status: SuggestionStatus;
  draftId?: string;
  lastError?: string;
  autoAdoption?: AutoAdoptionEvent[];
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}
type DraftStatus = 'ready' | 'adopted' | 'discarded';
interface SkillDraft {
  id: string;
  suggestionId?: string;
  skillName: string;
  action: 'create' | 'update';
  baseKey?: string;
  baseHash?: string;
  origin?: SkillOrigin;
  targetRoot?: SkillRootKind;
  content: string;
  files?: SkillDraftFileChange[];
  baseFileHashes?: Record<string, string | null>;
  notes: string;
  changes: string[];
  guidance: string[];
  status: DraftStatus;
  runIds: string[];
  createdAt: string;
  updatedAt: string;
}
interface EvalCheck {
  id: string;
  text: string;
  must: boolean;
}
interface EvalCase {
  id: string;
  skillName: string;
  title: string;
  prompt: string;
  context?: string;
  requiresVision?: boolean;
  checks: EvalCheck[];
  origin: {
    kind: 'review' | 'trajectory' | 'manual';
    trajectoryId?: string;
    steps?: number[];
    suggestionId?: string;
  };
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}
type RunTargetKind = 'current' | 'draft' | 'version' | 'none';
interface RunTarget {
  kind: RunTargetKind;
  hash?: string;
  skillKey?: string;
  draftId?: string;
  versionId?: string;
}
interface ModelRoute {
  provider: string;
  model: string;
}
interface DraftPreferences {
  version: 1;
  draftModel?: ModelRoute;
  runModel?: ModelRoute;
  suggestionModels: Record<string, ModelRoute>;
  skillRunModels: Record<string, ModelRoute>;
}
interface DraftPreferencesView {
  model?: ModelRoute;
  runModel?: ModelRoute;
  suggestionModels: Record<string, ModelRoute>;
  skillRunModels: Record<string, ModelRoute>;
}
interface CaseResult {
  caseId: string;
  title: string;
  verdict: 'pass' | 'fail' | 'error';
  score: number;
  checks: Array<{
    checkId: string;
    pass: boolean;
    note: string;
  }>;
  steps: string[];
  answer: string;
  summary?: string;
  error?: string;
  unmeasuredReason?: 'requires-vision';
  fullyGraded?: boolean;
}
type RunStatus = 'running' | 'completed' | 'failed' | 'interrupted';
interface BacktestRun {
  id: string;
  skillName: string;
  target: RunTarget;
  status: RunStatus;
  progress: {
    done: number;
    total: number;
  };
  caseIds: string[];
  casesHash?: string;
  model?: ModelRoute & {
    reasoningEffort?: string;
  };
  results: CaseResult[];
  passRate?: number;
  score?: number;
  errors?: number;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}
interface ReviewLogEntry {
  id: string;
  at: string;
  sessionId: string;
  sessionTitle?: string;
  trigger: 'automatic' | 'manual';
  score?: ReviewScore;
  durationMs: number;
  outcome: 'suggested' | 'nothing' | 'error';
  summary?: string;
  suggestions: number;
  cases: number;
  trajectoryId?: string;
  error?: string;
  turn?: number;
  autoAdoptions?: Array<AutoAdoptionEvent & {
    suggestionId: string;
    skillName: string;
  }>;
  suggestionIds?: string[];
}
interface SkillsPolicy {
  allowCreate?: boolean;
  allowUpdate?: boolean;
  minConfidence: number;
  expiryDays: number;
  maxPendingPerSession: number;
}
declare const DEFAULT_SKILLS_POLICY: Readonly<SkillsPolicy>;
interface TrashEntry {
  id: string;
  name: string;
  kind: 'bundle' | 'file';
  trashedAt: string;
  bytes: number;
  root?: SkillRootKind;
  key?: string;
  originalPath?: string;
  workspace?: string;
  mergedInto?: string;
  mergedIntoKey?: string;
}
interface SkillRenamePreview {
  fromKey: string;
  toKey: string;
  fromName: string;
  toName: string;
  fromPath: string;
  toPath: string;
  versionDirectory: {
    from: string;
    to: string;
  };
  affected: {
    versions: number;
    suggestions: number;
    drafts: number;
    cases: number;
    runs: number;
    installs: number;
    preferences: number;
  };
  shadowWarning?: string;
}
interface SkillRenameResult {
  skill: SkillSummary;
  preview: SkillRenamePreview;
}
interface SkillMergePreview {
  targetKey: string;
  targetName: string;
  targetPath: string;
  sources: Array<{
    key: string;
    name: string;
    path: string;
    layout: 'bundle' | 'flat';
    hash: string;
  }>;
  affected: {
    versions: number;
    suggestions: number;
    mergedSuggestions: number;
    discardedDrafts: number;
    cases: number;
    deduplicatedCases: number;
    runs: number;
  };
}
interface SkillMergeResult {
  skill: SkillSummary;
  trashed: Array<{
    key: string;
    name: string;
    trashedTo: string;
  }>;
  preview: SkillMergePreview;
}
interface TrashRestoreInput {
  id: string;
  root?: SkillRootKind;
  name?: string;
  replace?: boolean;
  expectedHash?: string;
}
interface TrashRestorePreview {
  name: string;
  roots: SkillRootKind[];
  needsRoot: boolean;
  path?: string;
  conflict?: {
    hash: string;
  };
}
interface SkillsOverview {
  counts: {
    skills: number;
    pending: number;
    drafting: number;
    drafts: number;
    trajectories: number;
    cases: number;
    runsRunning: number;
    trash: number;
  };
  lastReviewAt?: string;
  attention: Array<{
    kind: 'suggestion' | 'draft' | 'regression';
    id: string;
    skillName: string;
    title: string;
    at: string;
  }>;
  reviews: ReviewLogEntry[];
}
interface ReviewRecordInput {
  review: Omit<ReviewLogEntry, 'id' | 'trajectoryId' | 'suggestions' | 'cases' | 'suggestionIds'>;
  policy?: Partial<SkillsPolicy>;
  trajectory: Omit<Trajectory, 'id' | 'createdAt' | 'pinned' | 'suggestionIds' | 'caseIds' | 'annotationCount' | 'signals' | 'outcome' | 'reviewId'>;
  annotations: TrajectoryAnnotation[];
  suggestions: Array<{
    skillName: string;
    action: 'create' | 'update';
    targetRoot?: SkillRootKind;
    summary: string;
    rationale?: string;
    confidence: number;
    signals: EvolutionSignal[];
    steps: number[];
  }>;
  cases: Array<{
    skillName: string;
    title: string;
    prompt: string;
    checks: Array<{
      text: string;
      must: boolean;
    }>;
    steps: number[];
  }>;
}
interface ReviewRecordResult {
  reviewId: string;
  trajectoryId?: string;
  suggestionIds: string[];
  createdSuggestionIds?: string[];
  inserted: number;
  updated: number;
  casesAdded: number;
  skipped: Array<{
    skillName?: string;
    action?: string;
    reason: string;
  }>;
}
interface EvidencePack {
  skillName: string;
  action: 'create' | 'update';
  suggestion?: SkillSuggestion;
  skill?: SkillDocument;
  excerpts: Array<{
    trajectoryId: string;
    sessionTitle?: string;
    steps: TrajectoryStep[];
    annotations: TrajectoryAnnotation[];
  }>;
  cases: EvalCase[];
  lastRun?: BacktestRun;
  catalog: Array<{
    name: string;
    description: string;
    root: SkillRootKind;
  }>;
  drafts: SkillDraft[];
}
interface CatalogView extends SkillCatalog {
  stats: Record<string, {
    open: number;
    cases: number;
    lastPassRate?: number;
    lastScore?: number;
    lastRunAt?: string;
  }>;
}
interface SuggestionView {
  suggestion: SkillSuggestion;
  hashCurrent: boolean;
  skill?: SkillDocument;
  resolution?: SkillResolution;
  skillInCatalog?: boolean;
  draft?: SkillDraft;
  trajectories: TrajectorySummary[];
}
interface DraftView {
  draft: SkillDraft;
  conflict?: 'base-changed' | 'target-exists';
  base?: SkillDocument;
  baseFileContents?: Record<string, string>;
  resolution?: SkillResolution;
  runs: BacktestRun[];
}
type LocalizedText = string | Partial<Record<string, string>>;
type MarketSource = {
  type: 'github';
  repo: string;
  path: string;
  ref?: string;
} | {
  type: 'url';
  url: string;
} | {
  type: 'path';
  path: string;
} | {
  type: 'artifact';
  url: string;
  format: 'skill-md' | 'archive';
  digest: string;
} | {
  type: 'files';
  base: string;
  files: string[];
} | {
  type: 'indexed';
  id: string;
};
interface MarketEntry {
  name: string;
  title?: LocalizedText;
  description: LocalizedText;
  category?: string;
  tags?: string[];
  author?: string;
  license?: string;
  version?: string;
  homepage?: string;
  source: MarketSource;
  installs?: number;
  origin?: string;
}
interface MarketRegistryFile {
  version: 1;
  id?: string;
  name: LocalizedText;
  description?: LocalizedText;
  homepage?: string;
  categories?: Array<{
    id: string;
    label: LocalizedText;
  }>;
  skills: MarketEntry[];
}
interface MarketRegistry {
  id: string;
  kind: MarketSourceKind;
  location: string;
  builtin: boolean;
  enabled: boolean;
  name?: LocalizedText;
  description?: LocalizedText;
  homepage?: string;
  fetchedAt?: string;
  entries: number;
  error?: string;
}
type MarketInstallState = 'available' | 'installed' | 'update' | 'modified' | 'conflict';
interface MarketItem extends MarketEntry {
  registryId: string;
  state: MarketInstallState;
  skillKey?: string;
  installedVersion?: string;
}
interface MarketView {
  registries: MarketRegistry[];
  categories: Array<{
    id: string;
    label: LocalizedText;
  }>;
  items: MarketItem[];
  stale: string[];
}
interface MarketAudit {
  provider: string;
  status: 'pass' | 'warn' | 'fail';
  summary?: string;
  risk?: string;
}
interface MarketBudgetViolation {
  kind: 'files' | 'total-bytes' | 'file-bytes';
  actual: number;
  limit: number;
  path?: string;
}
interface MarketPreview {
  registryId: string;
  name: string;
  content: string;
  files: Array<{
    path: string;
    bytes: number;
  }>;
  totalFiles?: number;
  totalBytes: number;
  truncated?: boolean;
  budgetViolations?: MarketBudgetViolation[];
  audits?: MarketAudit[];
  homepage?: string;
  partial?: boolean;
}
interface MarketSearchResult {
  query: string;
  items: MarketItem[];
  error?: string;
}
interface MarketInstall {
  skillKey: string;
  registryId: string;
  name: string;
  version?: string;
  source: MarketSource;
  hash: string;
  files: number;
  installedAt: string;
}
declare const AUTO_ADOPTION_STAGES: readonly ["queued", "drafting", "backtesting", "rewriting", "adopted", "paused", "review"];
declare const AUTO_ADOPTION_REASONS: readonly ["disabled", "no-cases", "case-limit", "unmeasured", "regressed", "changed", "failed", "queue-full", "model-unavailable", "interrupted", "daily-limit", "duplicate-skill"];
interface AutoAdoptionEvent {
  at: string;
  stage: typeof AUTO_ADOPTION_STAGES[number];
  attempt: number;
  reason?: typeof AUTO_ADOPTION_REASONS[number];
  detail?: string;
  baselineScore?: number;
  draftScore?: number;
}
type DraftExpectation = {
  id: string;
  hash: string;
} | null;
interface AutomaticAdoption {
  reservationId?: string;
  attempt: number;
  draftHash: string;
  baselineRunId: string;
  draftRunId: string;
  casesHash: string;
}
declare function skillDraftSignature(draft: Pick<SkillDraft, 'content' | 'files'>): string;
interface SuggestionTriage {
  version: 1;
  classification: 'durable' | 'one-off' | 'uncertain';
  windows: number;
  sessions: number;
  steps: number;
  confidence: number;
}
interface AutoAdoptionQuota {
  date: string;
  timeZone: string;
  used: number;
  limit: number;
}
type AutoAdoptionReservation = AutoAdoptionQuota & ({
  allowed: true;
  reservationId: string;
} | {
  allowed: false;
  reason: 'daily-limit' | 'duplicate-skill';
});
//#endregion
export { SkillDraft as $, MarketInstallState as A, parseSkillDraftFiles as At, ReviewRecordInput as B, EvolutionSignal as C, TrajectoryStats as Ct, MarketBudgetViolation as D, TrashEntry as Dt, MarketAudit as E, TrajectorySummary as Et, MarketSearchResult as F, MarketSourceKind as Ft, RunTargetKind as G, ReviewScore as H, MarketSource as I, SUGGESTION_STATUSES as J, SKILL_ROOT_KINDS as K, MarketView as L, MarketPreview as M, compareAutomaticSkillRuns as Mt, MarketRegistry as N, skillCaseSignature as Nt, MarketEntry as O, TrashRestoreInput as Ot, MarketRegistryFile as P, DetectedSource as Pt, SkillDocument as Q, ModelRoute as R, EvidenceReference as S, TrajectoryAnnotation as St, MAX_SKILL_BYTES as T, TrajectoryStepKind as Tt, RunStatus as U, ReviewRecordResult as V, RunTarget as W, SkillCreationChoices as X, SkillCatalog as Y, SkillCreationConfig as Z, DraftView as _, SkillsPolicy as _t, AutoAdoptionReservation as a, SkillProblem as at, EvalCheck as b, SuggestionView as bt, BacktestRun as c, SkillResolution as ct, CatalogView as d, SkillRootKind as dt, SkillDraftFileChange as et, DEFAULT_SKILLS_POLICY as f, SkillSuggestion as ft, DraftStatus as g, SkillsOverview as gt, DraftPreferencesView as h, SkillVersionReason as ht, AutoAdoptionQuota as i, SkillOrigin as it, MarketItem as j, skillDraftSignature as jt, MarketInstall as k, TrashRestorePreview as kt, BuiltinSkillRootKind as l, SkillResourceFile as lt, DraftPreferences as m, SkillVersion as mt, AUTO_ADOPTION_STAGES as n, SkillMergePreview as nt, AutomaticAdoption as o, SkillRenamePreview as ot, DraftExpectation as p, SkillSummary as pt, SKILL_ROOT_RANK as q, AutoAdoptionEvent as r, SkillMergeResult as rt, BUILTIN_SKILL_ROOT_KINDS as s, SkillRenameResult as st, AUTO_ADOPTION_REASONS as t, SkillInvocation as tt, CaseResult as u, SkillRoot as ut, EVOLUTION_SIGNALS as v, SuggestionStatus as vt, LocalizedText as w, TrajectoryStep as wt, EvidencePack as x, Trajectory as xt, EvalCase as y, SuggestionTriage as yt, ReviewLogEntry as z };