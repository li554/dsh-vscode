export interface SecretEnvelope {
    version: 1;
    algorithm: 'aes-256-gcm';
    iv: string;
    tag: string;
    ciphertext: string;
}
export interface SecretKeyStore {
    read(): string | null;
    write(value: string): void;
}
export interface SecretVault {
    encrypt(value: string, context: string): SecretEnvelope;
    decrypt(envelope: SecretEnvelope, context: string): string;
}
export declare function isSecretEnvelope(value: unknown): value is SecretEnvelope;
export declare function keyringFailure(action: string, error: unknown, platform?: string): Error;
export declare class KeyringSecretVault implements SecretVault {
    private readonly store;
    private key;
    constructor(store?: SecretKeyStore);
    encrypt(value: string, context: string): SecretEnvelope;
    decrypt(envelope: SecretEnvelope, context: string): string;
    private masterKey;
}
