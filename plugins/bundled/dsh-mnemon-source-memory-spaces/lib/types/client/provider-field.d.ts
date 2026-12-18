import { type JSX } from 'react';
import type { MemoryProviderConfigField } from '../contracts.ts';
export interface ProviderFieldProps {
    field: MemoryProviderConfigField;
    value: string | number | boolean | undefined;
    saved: boolean;
    clearing?: boolean;
    disabled?: boolean;
    layout: 'settings' | 'dialog';
    onChange: (value: string | number | boolean) => void;
    onClearChange?: (clearing: boolean) => void;
}
export declare function ProviderField(props: ProviderFieldProps): JSX.Element;
