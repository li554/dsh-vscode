import type { FieldOption, TaskAgentModelCatalog } from 'dsh-mnemon/client';
import type { DraftPreferencesView, ModelRoute } from '../contracts.ts';
import { type SkillsTranslate } from './presentation.ts';
import type { SkillsPageContext } from './ui.tsx';
export declare function modelOptionValue(model: ModelRoute | null | undefined): string;
export declare function modelOptionPick(value: string): ModelRoute | null;
export declare function modelOptionsFrom(models: TaskAgentModelCatalog | null, t: SkillsTranslate, autoKey: 'tests.modelAuto' | 'evolution.modelAuto'): FieldOption<string>[];
export declare function modelCardOptionsFrom(modelOptions: readonly FieldOption<string>[], t: SkillsTranslate, autoKey: 'tests.modelAuto' | 'evolution.modelAuto', defaultModel?: ModelRoute | null): FieldOption<string>[];
export interface ModelChoice {
    models: TaskAgentModelCatalog | null;
    preferences: DraftPreferencesView;
    options: FieldOption<string>[];
    cardOptions: FieldOption<string>[];
    saveDraftModel(model: ModelRoute | null): void;
    saveSuggestionModel(id: string, model: ModelRoute | null): void;
    saveRunModel(model: ModelRoute | null): void;
    saveSkillRunModel(skillName: string, model: ModelRoute | null): void;
}
export declare function useModelChoice(context: SkillsPageContext, autoKey: 'tests.modelAuto' | 'evolution.modelAuto'): ModelChoice;
