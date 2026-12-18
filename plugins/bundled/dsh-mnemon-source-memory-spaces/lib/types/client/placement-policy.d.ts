import { useT } from './settings-presentation.ts';
import type { JSX } from 'react';
import type { MemoryJsonValue } from 'dsh-mnemon/contracts';
import { type MemoryPersistenceStrategy, type MemoryPlacementCapability, type MemoryPlacementPreference, type MemoryProviderDescriptor, type MemoryProviderId } from '../contracts.ts';
import { type ProviderDrafts } from './provider-widgets.tsx';
export type MemoryPlacementMode = 'manual' | 'automatic';
export interface PlacementPolicyDraft {
    mode: MemoryPlacementMode;
    providerId: MemoryProviderId;
    prompt: string;
    dataBoundary: 'allow-remote' | 'local-only';
    preference: MemoryPlacementPreference;
    requiredCapabilities: MemoryPlacementCapability[];
    allowedProviderIds: MemoryProviderId[];
    providerConnections: ProviderDrafts;
}
type Translate = ReturnType<typeof useT>;
export declare function cleanJson(value: unknown): MemoryJsonValue;
export declare function nativeFallbackProvider(t: Translate, serviceConfigured?: boolean): MemoryProviderDescriptor;
export declare function createPlacementPolicyDraft(configured: MemoryPersistenceStrategy | undefined, providers: readonly MemoryProviderDescriptor[]): PlacementPolicyDraft;
export declare function placementPolicyProblem(draft: PlacementPolicyDraft, providers: readonly MemoryProviderDescriptor[], t: Translate): string | null;
export declare function serializePlacementPolicy(draft: PlacementPolicyDraft, providers: readonly MemoryProviderDescriptor[]): MemoryPersistenceStrategy;
export declare function PlacementModeFieldset(props: {
    mode: MemoryPlacementMode;
    radioGroupName: string;
    autoFocusSelected?: boolean;
    disabled?: boolean;
    onChange: (mode: MemoryPlacementMode) => void;
}): JSX.Element;
export declare function PlacementTargetControls(props: {
    draft: PlacementPolicyDraft;
    providers: readonly MemoryProviderDescriptor[];
    providerRadioGroupName: string;
    fieldLayout?: 'settings' | 'dialog';
    disabled?: boolean;
    agentAvailable?: boolean;
    onChange: (patch: Partial<PlacementPolicyDraft>) => void;
}): JSX.Element;
export {};
