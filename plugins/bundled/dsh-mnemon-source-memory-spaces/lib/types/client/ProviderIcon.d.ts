import type { JSX } from 'react';
import type { MemoryProviderIcon, MemoryProviderId } from '../contracts.ts';
export interface ProviderIconProps {
    providerId: MemoryProviderId;
    icon?: MemoryProviderIcon | undefined;
    className?: string | undefined;
    title?: string | undefined;
}
export declare function ProviderIcon({ providerId, icon, className, title }: ProviderIconProps): JSX.Element;
