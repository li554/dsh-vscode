import type { JSX } from 'react';
import type { Insight, MemoryProviderId, MemoryReadSource } from '../contracts.ts';
import { type MnemonTranslate } from 'dsh-mnemon/client';
export { mergeProviderDefaults, nativeBodyProvider, nativeSpaceProvider, providerDraftComplete, ProviderMemoryFields, providerUnavailableKey, readyFirst, readyProviderId, type ProviderDrafts, } from './provider-widgets.tsx';
export declare function categoryLabel(t: MnemonTranslate, category: string): string;
export declare function insightKey(insight: Insight): string;
export declare function MemoryProviderBadge(props: {
    providerId: MemoryProviderId;
    label: string;
}): JSX.Element;
export declare function ReadSourcePanel(props: {
    title: string;
    hint?: string;
    compact?: boolean | undefined;
    sources: readonly MemoryReadSource[];
    selectedBodyId?: string | undefined;
    onSelect?: (memoryBodyId: string | undefined) => void;
}): JSX.Element | null;
export declare function InsightCard(props: {
    insight: Insight;
    writeEnabled: boolean;
    onForget: (insight: Insight) => Promise<void>;
    onRelated?: (insight: Insight) => void;
    onClone?: (insight: Insight) => void;
}): JSX.Element;
