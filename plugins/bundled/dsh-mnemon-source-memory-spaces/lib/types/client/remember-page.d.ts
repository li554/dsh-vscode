import type { JSX } from 'react';
import { type MemorySpaceView } from '../contracts.ts';
import type { MemorySpacesPageClient } from './api.ts';
export declare function RememberPage(props: {
    client: MemorySpacesPageClient;
    agentAvailable: boolean;
    memoryBodies: MemorySpaceView[];
    writeEnabled: boolean;
    seed: string;
    embeddingManaged?: boolean | undefined;
    onMutate: () => void;
    onClose: () => void;
    onView?: () => void;
}): JSX.Element;
