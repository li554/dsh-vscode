import { MemoryProviderConnection, MemoryProviderDescriptor, MemorySpace } from "./contracts.js";
import { f as MemoryProviderAdapter, h as MemorySpaceAuthority, o as MemorySpaceProviderManifest, p as MemoryProviderAdapterFactoryContext, s as MemorySpaceProviderModule } from "./definitions-3okBrLWJ.js";
//#region src/testing.d.ts
interface MemorySpaceProviderTest {
  readonly registered: boolean;
  readonly descriptor: MemoryProviderDescriptor;
  readonly manifest: MemorySpaceProviderManifest;
  createAdapter(context: MemoryProviderAdapterFactoryContext): MemoryProviderAdapter;
  dispose(): Promise<void>;
}
declare function mountMemorySpaceProvider<C>(module: MemorySpaceProviderModule<C>, options: {
  instanceId?: string;
  sourceInstanceId?: string;
  config: C;
}): Promise<MemorySpaceProviderTest>;
declare function createMemorySpaceProviderFixture(descriptor: MemoryProviderDescriptor, input: MemoryProviderConnection | undefined, options: {
  dataDir: string;
  instanceId?: string;
  memoryBodyId?: string;
}): {
  body: MemorySpace;
  authority: MemorySpaceAuthority;
  connection: MemoryProviderConnection;
};
//#endregion
export { MemorySpaceProviderTest, createMemorySpaceProviderFixture, mountMemorySpaceProvider };