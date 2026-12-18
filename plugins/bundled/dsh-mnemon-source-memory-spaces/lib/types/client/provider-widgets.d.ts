import type { JSX } from 'react';
import type { MemoryProviderConnection, MemoryProviderDescriptor, MemoryProviderId, MemorySpaceProvider, MemorySpaceView } from '../contracts.ts';
export type ProviderDrafts = Partial<Record<MemoryProviderId, MemoryProviderConnection>>;
export declare function mergeProviderDefaults(providers: readonly MemoryProviderDescriptor[], current: ProviderDrafts): ProviderDrafts;
export declare function providerDraftComplete(provider: MemoryProviderDescriptor | undefined, connection: MemoryProviderConnection | undefined): boolean;
export declare function readyProviderId(providers: readonly MemoryProviderDescriptor[], current?: MemoryProviderId): MemoryProviderId | undefined;
export declare function readyFirst(providers: readonly MemoryProviderDescriptor[]): MemoryProviderDescriptor[];
export declare function providerUnavailableKey(provider: MemoryProviderDescriptor): 'overview.nativeCliRequired' | 'overview.providerServiceRequired';
export declare function nativeSpaceProvider(provider: MemorySpaceProvider): boolean;
export declare function ProviderMemoryFields(props: {
    provider: MemoryProviderDescriptor;
    connection: MemoryProviderConnection;
    onChange: (key: string, value: string | number | boolean) => void;
    body?: MemorySpaceView;
    clearSecrets?: string[];
    onClearSecretsChange?: (keys: string[]) => void;
    layout?: 'settings' | 'dialog';
    disabled?: boolean;
}): JSX.Element;
/** @deprecated Use nativeSpaceProvider. */
export declare const nativeBodyProvider: typeof nativeSpaceProvider;
