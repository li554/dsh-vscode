import type { MemoryComponentHost } from 'dsh-mnemon/client';
import type { MemoryProviderServiceCatalog, MemoryProviderServiceView, MnemonEmbeddingFill, MnemonEmbeddingStatus, UpdateMemoryProviderServiceRequest } from '../contracts.ts';
export interface MemorySpacesSettingsClient {
    statusSummary(): Promise<{
        commandFound: boolean;
    }>;
    providerServices(): Promise<MemoryProviderServiceCatalog>;
    updateProviderService(request: UpdateMemoryProviderServiceRequest): Promise<MemoryProviderServiceView>;
    embeddingStatus(): Promise<MnemonEmbeddingStatus>;
    fillEmbeddings(memoryBodyId: string): Promise<MnemonEmbeddingFill>;
}
type Operations = NonNullable<MemoryComponentHost['operations']>;
export declare function memorySpacesSettingsClient(operations: Operations): MemorySpacesSettingsClient;
export {};
