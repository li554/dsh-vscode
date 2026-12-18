import { type DshLocale } from './settings-presentation.ts';
import { type ReactNode } from 'react';
import { type MemoryComponentSettingsProps, type MemoryComponentUIContext } from 'dsh-mnemon/client';
export declare function yieldsComponentSettings(client: {
    readonly MNEMON_COMPONENT_FALLBACK_PRIORITY?: unknown;
}): boolean;
export declare function installMemorySpacesSettings(ctx: MemoryComponentUIContext & {
    locale?: DshLocale | undefined;
}): () => void;
export declare function MemorySpacesSettings(props: MemoryComponentSettingsProps & {
    locale?: DshLocale | undefined;
}): ReactNode;
