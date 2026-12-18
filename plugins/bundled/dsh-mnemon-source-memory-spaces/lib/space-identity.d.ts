//#region src/space-identity.d.ts
declare class MemorySpaceIdentity {
  #private;
  constructor(parent: string);
  of(bytes: Uint8Array): string;
  contains(outer: Uint8Array, inner: Uint8Array): boolean;
  merge(local: Uint8Array, incoming: Uint8Array): Uint8Array | undefined;
  dispose(): void;
}
//#endregion
export { MemorySpaceIdentity };