/** Atomically persist host entries in `$DSH_HOME/dsh-ssh.json` with every secret encrypted by the system-keychain vault. */
import type { HostPayload, ImportResult, SshHostEntry, SshHostSummary, SshKeyPayload, SshKeySummary, SshPanelHostSummary } from './protocol.ts';
import { type SecretEnvelope, type SecretVault } from './secret-vault.ts';
export declare function storePath(): string;
export declare function sshConfigPath(): string;
type StoredSecret = string | SecretEnvelope;
interface StoredHostEntry extends Omit<SshHostEntry, 'auth'> {
    auth: Omit<SshHostEntry['auth'], 'password' | 'passphrase' | 'privateKey'> & {
        password?: StoredSecret;
        passphrase?: StoredSecret;
        privateKey?: StoredSecret;
    };
}
export declare function validateHostPayload(payload: unknown): string | undefined;
export declare function validateAlias(alias: string): string | undefined;
export declare class HostStore {
    readonly path: string;
    private readonly sshConfigOverride;
    private readonly vault;
    constructor(path?: string, sshConfigOverride?: string, vault?: SecretVault);
    list(query?: string): SshHostEntry[];
    /** Secret-free host list that never opens the keychain, decrypts, or migrates the store. */
    listSummaries(query?: string): SshHostSummary[];
    /** Browser-only host list with the same keychain-free guarantee as listSummaries. */
    listPanelSummaries(query?: string): SshPanelHostSummary[];
    /** Presence check that never decrypts, so plugin activation does not depend on keychain availability. */
    hasStoredHosts(): boolean;
    find(alias: string): SshHostEntry | undefined;
    /** Secret-free host lookup that never opens the keychain, decrypts, or migrates the store. */
    findSummary(alias: string): SshHostSummary | undefined;
    /** Secret-free projection for browser and agent surfaces. */
    summarize(entry: SshHostEntry | StoredHostEntry): SshHostSummary;
    /** Browser-only projection exposing the stored key path for managed-key matching. */
    summarizePanel(entry: SshHostEntry | StoredHostEntry): SshPanelHostSummary;
    create(payload: HostPayload): SshHostEntry;
    update(alias: string, patch: Partial<HostPayload>): SshHostEntry;
    delete(alias: string): void;
    listKeys(): SshKeySummary[];
    /** Register a local key path or an imported private-key body. */
    createKey(payload: SshKeyPayload): SshKeySummary;
    /** Omitted fields and a blank passphrase preserve stored values. */
    updateKey(id: string, patch: SshKeyPayload): SshKeySummary;
    /** Delete only the managed reference; host auth.keyPath values remain untouched. */
    deleteKey(id: string): void;
    /** Resolve a transient managed-key selection into the host's runtime key material. */
    resolveManagedKey<T extends HostPayload | Partial<HostPayload>>(payload: T): T;
    private summarizeKey;
    /**
     * Import single-pattern Host blocks, expanding Include and preserving
     * ProxyCommand. Skip Match, wildcard, invalid, and existing aliases with a
     * reason; a missing HostName falls back to the pattern.
     */
    importFromSshConfig(): ImportResult;
    /** Cache parsed store data by file identity; every save invalidates it. */
    private cache;
    private load;
    private readStored;
    private storedHosts;
    private save;
    private hydrate;
    private dehydrate;
    private readSecret;
    private writeSecret;
    private writeStored;
}
/** Trim an agent path, expand `~`, and resolve the SSH_AUTH_SOCK token. */
export declare function normalizeAgentPath(agentPath: string | undefined): string | undefined;
/** Trim ProxyCommand and treat empty or OpenSSH `none` as an explicit clear. */
export declare function normalizeProxyCommand(raw: string | undefined): string | undefined;
/**
 * Enable forwarding only for explicit yes/true/on. Unknown values leave it
 * off without discarding the Host block.
 */
export declare function parseForwardAgentValue(raw: string | undefined): boolean;
export declare function expandHome(path: string): string;
export {};
