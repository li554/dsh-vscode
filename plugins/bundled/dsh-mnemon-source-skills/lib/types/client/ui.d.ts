import { type ReactNode } from 'react';
import { installMemorySourceUI, type MemorySourcePageProps } from 'dsh-mnemon/client';
import type { SkillsOverview } from '../contracts.ts';
import { type SkillsPageClient } from './api.ts';
import { type SkillUseRuntimeContext } from './use-skill.tsx';
export type SkillsTab = 'skills' | 'evolution' | 'evals' | 'market' | 'trash';
export type EvolutionFilter = 'pending' | 'done' | 'evidence';
export interface SkillsLocation {
    tab: SkillsTab;
    skillKey?: string;
    skillName?: string;
    suggestionId?: string;
    draftId?: string;
    trajectoryId?: string;
    steps?: number[];
    filter?: EvolutionFilter;
    nonce?: number;
}
export interface EvolutionState {
    on: boolean;
    enable?: () => Promise<void>;
}
export interface SkillsPageContext {
    client: SkillsPageClient;
    writable: boolean;
    revision: number;
    configRevision?: number;
    overview?: SkillsOverview | null;
    refresh(): void;
    navigate(location: SkillsLocation): void;
    notice(text: string): void;
    fail(error: unknown): void;
    useSkill(name: string): void;
    evolution: EvolutionState | undefined;
    openSettings?: (section?: string) => void;
    sessionId?: string;
}
export declare function SkillsSourcePage(props: MemorySourcePageProps): ReactNode;
export declare function installSkillsMemoryUI(ctx: Parameters<typeof installMemorySourceUI>[0], locale?: string): () => void;
type SkillsCordisClientContext = Parameters<typeof installMemorySourceUI>[0] & SkillUseRuntimeContext & {
    effect?: (fn: () => () => void) => void;
    inject?: (deps: readonly string[], callback: (inner: SkillsCordisClientContext) => void) => void;
};
export declare const inject: string[];
export declare function apply(ctx: SkillsCordisClientContext): void;
export {};
