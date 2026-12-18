import { type ClusterResult, type ExecResult, type HostPayload, type ImportResult, type RemoteDirEntry, type SshKeyPayload, type SshKeySummary, type SshPanelHostSummary, type TestResult, type TransferProgress, type TunnelInfo } from '../protocol.ts';
export declare class SshApiError extends Error {
    constructor(message: string);
}
interface PageLocation {
    protocol: string;
    host: string;
}
/**
 * Resolve the socket against the page origin, except on an application-delivered
 * page where only the shell-owned Host can carry the WebSocket upgrade. A
 * network page never uses a published base, so paired remote traffic stays on
 * its gated origin.
 */
export declare function terminalSocketUrl(location: PageLocation, search: string, streamBaseUrl?: string | undefined): string | undefined;
export interface TerminalConnection {
    onReady: ((sessionId: string, alias: string) => void) | undefined;
    onOutput: ((data: string) => void) | undefined;
    onExit: ((code: number | null, error?: string) => void) | undefined;
    onAuthPrompt: ((name: string, instructions: string, prompts: Array<{
        prompt: string;
        echo: boolean;
    }>) => void) | undefined;
    send(data: string): void;
    resize(cols: number, rows: number): void;
    sendAuthResponse(responses: string[]): void;
    /** Detach the socket while the Host keeps the shell alive for a later attach. */
    detach(): void;
    /** Close the socket and end the Host session. */
    close(): void;
}
export declare class SshApi {
    listHosts(queryText?: string): Promise<SshPanelHostSummary[]>;
    createHost(payload: HostPayload): Promise<SshPanelHostSummary>;
    updateHost(alias: string, patch: HostPayload): Promise<SshPanelHostSummary>;
    deleteHost(alias: string): Promise<void>;
    listKeys(): Promise<SshKeySummary[]>;
    createKey(payload: SshKeyPayload): Promise<SshKeySummary>;
    updateKey(id: string, patch: SshKeyPayload): Promise<SshKeySummary>;
    deleteKey(id: string): Promise<void>;
    importSshConfig(): Promise<ImportResult>;
    testHost(alias: string): Promise<TestResult>;
    exec(alias: string, command: string, timeoutMs?: number): Promise<ExecResult>;
    cluster(options: {
        command: string;
        aliases?: string[];
        environment?: string;
        tags?: string[];
        timeoutMs?: number;
        maxWorkers?: number;
    }): Promise<ClusterResult[]>;
    ls(alias: string, path: string): Promise<RemoteDirEntry[]>;
    listTunnels(): Promise<TunnelInfo[]>;
    startTunnel(options: {
        alias: string;
        remotePort: number;
        remoteHost?: string;
        localPort?: number;
    }): Promise<TunnelInfo>;
    stopTunnel(tunnelId: string): Promise<boolean>;
    stopAllTunnels(alias?: string): Promise<number>;
    /** Upload raw bytes; progress arrives as NDJSON and the promise settles on the result frame. */
    uploadFile(file: File, alias: string, remotePath: string, onProgress?: (progress: TransferProgress) => void): Promise<{
        transferredBytes: number;
    }>;
    /** Stream to disk when the File System Access API is available; otherwise return a Blob. */
    downloadFile(alias: string, remotePath: string, onProgress?: (progress: TransferProgress) => void): Promise<{
        blob?: Blob;
        filename: string;
        streamed: boolean;
        bytes: number;
    }>;
    openTerminal(alias: string, cols: number, rows: number): TerminalConnection;
    /** Reattach to a surviving Host session; the Host replays scrollback before ready. */
    attachTerminal(sessionId: string, cols: number, rows: number): TerminalConnection;
    /**
     * End an unattached Host session through one short-lived attach. Return true only
     * when an open socket carried the close frame or the Host reported the session
     * gone; an error, early close, or timeout leaves delivery unproven and returns
     * false so the caller keeps the tab.
     */
    closeTerminalSession(sessionId: string, timeoutMs?: number): Promise<boolean>;
    private terminalSocket;
}
export {};
