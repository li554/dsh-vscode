import { type JSX, type ReactNode } from 'react';
import type { MemoryProviderServiceCatalog } from '../contracts.ts';
import type { MemorySpacesSettingsClient } from './settings-client.ts';
interface ProviderSettingsSectionProps {
    client?: MemorySpacesSettingsClient | undefined;
    retained: Map<string, unknown>;
    workspaceLabel?: string;
    activeScope: 'global' | 'workspace';
    refreshKey: number;
    disabled: boolean;
    scopeChanging: boolean;
    leading?: ReactNode;
    blocked?: ReactNode;
    pending?: boolean;
    notice?: ReactNode;
    onChanged?: () => void;
    onCatalog?: (catalog: MemoryProviderServiceCatalog) => void;
}
export declare function ProviderSettingsSection(props: ProviderSettingsSectionProps): JSX.Element;
export {};
