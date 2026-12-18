export declare const SKILL_USE_EVENT = "dsh-mnemon:skill-use";
export interface SessionInputState {
    readonly draft: string;
}
export interface SessionInputController {
    readonly state: {
        getSnapshot(): SessionInputState;
    };
    setDraft(text: string): void;
    focus?: () => void;
}
export interface DraftInitializationOptions {
    readonly prompt?: string;
    readonly clearPreviousDraft?: boolean;
    readonly whenDraftExists?: 'replace' | 'append' | 'keep';
}
export type DraftInitializationResult = 'applied' | 'preserved' | 'blocked';
export interface RetainedSessionBinding {
    readonly sessionId: string;
    readonly ctx: unknown;
}
export interface SessionInputResolver {
    for?: (actx: unknown) => SessionInputController | undefined;
    requestDraftInitialization?: (binding: RetainedSessionBinding, options: DraftInitializationOptions) => DraftInitializationResult;
}
export interface SessionSummaryRow {
    readonly id: string;
    readonly retainedBy?: Readonly<Partial<Record<string, number>>>;
}
export interface SessionsRuntime {
    readonly list?: {
        getSnapshot(): {
            readonly ids?: readonly string[];
            readonly byId: Readonly<Record<string, SessionSummaryRow | undefined>>;
        };
    };
    scope?: (sessionId: string) => unknown;
    binding?: (sessionId: string) => RetainedSessionBinding | undefined;
    retainInfo?: (sessionId: string) => {
        getSnapshot(): {
            readonly retainedBy: Readonly<Partial<Record<string, number>>>;
        };
    };
}
export interface UiSessionRuntime {
    readonly adapter?: {
        readonly current?: {
            getSnapshot(): {
                readonly key?: string | undefined;
            };
        };
    };
}
export interface UiWorkspaceRuntime {
    openSession?: (target: string) => void;
    startSession?: (workspaceId?: string, options?: DraftInitializationOptions) => void;
}
export interface SkillUseRuntimeContext {
    slots: unknown;
    conversation?: {
        input?: SessionInputResolver | undefined;
    } | undefined;
    sessions?: SessionsRuntime | undefined;
    uiSession?: UiSessionRuntime | undefined;
    uiWorkspace?: UiWorkspaceRuntime | undefined;
    layout?: {
        selectPanel?: (panelId: string | null) => void;
    } | undefined;
}
export declare function isDirectSkillUseActive(): boolean;
export declare function requestSkillUse(name: string, sessionId?: string): boolean;
export declare function draftWithSkill(draft: string, name: string): string;
interface ComposerInputActions {
    setDraft(text: string): void;
}
export interface SkillUseBridgeProps {
    sessionId?: string;
    inputActions?: ComposerInputActions;
    useInput?: <T>(selector: (state: {
        draft: string;
    }) => T) => T;
}
export declare function SkillUseBridge(props: SkillUseBridgeProps): null;
export declare const SKILL_USE_SLOT = "conversation.input.left";
export declare function installSkillUseBridge(ctx: SkillUseRuntimeContext): () => void;
export {};
