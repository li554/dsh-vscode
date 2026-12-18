import type { MnemonSourceManagementClient, TaskAgentModelCatalog } from 'dsh-mnemon/client';
import type { BacktestRun, CatalogView, DraftPreferencesView, DraftView, EvalCase, MarketPreview, MarketRegistry, MarketSearchResult, MarketView, EvidencePack, ModelRoute, ReviewLogEntry, ReviewRecordResult, RunTarget, SkillDocument, SkillDraft, SkillMergePreview, SkillMergeResult, SkillRenamePreview, SkillRenameResult, SkillRootKind, SkillSuggestion, SkillSummary, SkillVersion, SkillsOverview, SuggestionStatus, SuggestionView, Trajectory, TrajectorySummary, TrashEntry, TrashRestoreInput, TrashRestorePreview } from '../contracts.ts';
export interface CaseDraft {
    id?: string;
    skillName: string;
    title: string;
    prompt: string;
    context?: string;
    requiresVision?: boolean;
    checks: Array<{
        id?: string;
        text: string;
        must: boolean;
    }>;
    enabled?: boolean;
}
export interface SkillsPageClient {
    overview(): Promise<SkillsOverview>;
    catalog(): Promise<CatalogView>;
    skill(key: string): Promise<SkillDocument & {
        versions: SkillVersion[];
    }>;
    version(key: string, id: string): Promise<{
        version: SkillVersion;
        content: string;
    }>;
    suggestions(status?: readonly SuggestionStatus[]): Promise<SkillSuggestion[]>;
    suggestion(id: string): Promise<SuggestionView>;
    trajectories(filter?: {
        skill?: string;
        signal?: string;
    }): Promise<TrajectorySummary[]>;
    trajectory(id: string): Promise<Trajectory>;
    cases(skill?: string): Promise<EvalCase[]>;
    runs(skill?: string): Promise<BacktestRun[]>;
    run(id: string): Promise<BacktestRun>;
    draft(id: string): Promise<DraftView>;
    reviews(filter?: {
        sessionId?: string;
        limit?: number;
    }): Promise<ReviewLogEntry[]>;
    evidencePack(input: {
        suggestionId?: string;
        draftId?: string;
        skill?: string;
    }): Promise<EvidencePack>;
    createSkill(input: {
        name: string;
        description: string;
        root?: SkillRootKind;
    }): Promise<SkillSummary>;
    saveSkill(key: string, content: string, expectedHash: string): Promise<SkillSummary>;
    setInvocation(key: string, invocation: {
        modelInvocable: boolean;
        userInvocable: boolean;
    }, expectedHash: string): Promise<SkillSummary>;
    deleteSkill(key: string, expectedHash: string): Promise<{
        trashedTo: string;
    }>;
    aliases(): Promise<Record<string, string>>;
    previewRenameSkill(input: {
        key: string;
        newName: string;
    }): Promise<SkillRenamePreview>;
    renameSkill(input: {
        key: string;
        newName: string;
        expectedHash: string;
    }): Promise<SkillRenameResult>;
    previewMergeSkills(input: {
        targetKey: string;
        sourceKeys: string[];
    }): Promise<SkillMergePreview>;
    mergeSkills(input: {
        targetKey: string;
        sourceKeys: string[];
        expectedHashes: Record<string, string>;
        content?: string;
    }): Promise<SkillMergeResult>;
    trash(): Promise<TrashEntry[]>;
    previewTrashRestore(input: TrashRestoreInput): Promise<TrashRestorePreview>;
    restoreTrash(input: TrashRestoreInput): Promise<{
        key: string;
        path: string;
    }>;
    purgeTrash(id: string): Promise<{
        purged: string;
    }>;
    emptyTrash(): Promise<{
        purged: number;
    }>;
    restoreVersion(key: string, versionId: string, expectedHash: string): Promise<SkillSummary>;
    dismissSuggestion(id: string): Promise<SkillSuggestion>;
    deleteSuggestion(id: string): Promise<{
        deleted: string;
    }>;
    deleteDraft(id: string): Promise<{
        deleted: string;
    }>;
    pinTrajectory(id: string, pinned: boolean): Promise<TrajectorySummary>;
    deleteTrajectory(id: string): Promise<{
        deleted: string;
    }>;
    saveCase(input: CaseDraft): Promise<EvalCase>;
    deleteCase(id: string): Promise<{
        deleted: string;
    }>;
    updateDraft(id: string, content: string): Promise<SkillDraft>;
    adoptDraft(id: string, root?: SkillRootKind): Promise<{
        skill: SkillSummary;
        version: SkillVersion;
    }>;
    discardDraft(id: string): Promise<SkillDraft>;
    linkRun(draftId: string, runId: string): Promise<void>;
    cancelRun(id: string): Promise<BacktestRun>;
    draftPreferences(): Promise<DraftPreferencesView>;
    saveDraftModel(model: ModelRoute | null): Promise<DraftPreferencesView>;
    saveSuggestionModel(id: string, model: ModelRoute | null): Promise<DraftPreferencesView>;
    saveRunModel(model: ModelRoute | null): Promise<DraftPreferencesView>;
    saveSkillRunModel(skillName: string, model: ModelRoute | null): Promise<DraftPreferencesView>;
    models(): Promise<TaskAgentModelCatalog>;
    market(): Promise<MarketView>;
    marketPreview(registryId: string, name: string): Promise<MarketPreview>;
    searchMarket(query: string): Promise<MarketSearchResult>;
    refreshMarket(ids?: string[]): Promise<MarketRegistry[]>;
    installMarket(input: {
        registryId: string;
        name: string;
        root?: SkillRootKind;
        overwrite?: boolean;
    }): Promise<{
        skill: SkillSummary;
        updated: boolean;
    }>;
    addRegistry(location: string): Promise<MarketRegistry>;
    removeRegistry(id: string): Promise<{
        removed: string;
    }>;
    toggleRegistry(id: string, enabled: boolean): Promise<MarketRegistry>;
    canAssist(operation: 'skill-draft' | 'skill-backtest' | 'skill-derive-cases' | 'skill-review-now'): boolean;
    generateDraft(input: {
        suggestionId?: string;
        draftId?: string;
        skill?: string;
        guidance?: string;
        targetRoot?: SkillRootKind;
        backtest?: boolean;
        provider?: string;
        model?: string;
    }): Promise<{
        started: true;
    }>;
    backtest(input: {
        skillName: string;
        target: RunTarget;
        caseIds?: string[];
        provider?: string;
        model?: string;
    }): Promise<{
        runId: string;
    }>;
    deriveCases(input: {
        trajectoryId: string;
        skillName: string;
        steps?: number[];
    }): Promise<{
        added: EvalCase[];
        skipped: number;
    }>;
    reviewNow(): Promise<ReviewRecordResult>;
    invalidatePreferences?(): void;
    beginReadWave?(onLateStaleRead?: () => void): void;
    markWaveIdleAndCheckStale?(): boolean;
}
export declare function skillsPageClient(management: MnemonSourceManagementClient): SkillsPageClient;
