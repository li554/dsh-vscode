/**
 * Run the user's ProxyCommand with Host privileges and expose its stdio as the
 * ssh2 transport, matching ssh(1)'s trust for the same configuration line.
 */
import { type ChildProcess } from 'node:child_process';
import { Duplex } from 'node:stream';
export interface ProxyTarget {
    host: string;
    port: number;
    user: string;
    /** Host alias used by OpenSSH's `%n` token. */
    alias: string;
}
/** Expand ProxyCommand tokens; unknown `%X` sequences remain verbatim. */
export declare function expandProxyTokens(command: string, target: ProxyTarget): string;
export interface ProxyCommandProcess {
    stream: Duplex;
    /** Spawned shell; ending the transport kills it and, on POSIX, its process group. */
    child: ChildProcess;
}
/**
 * Bridge the command's stdio into a Duplex. Destroy it with exit status and
 * stderr tail on spawn failure or pre-handshake exit instead of waiting for
 * ssh2's ready timeout.
 */
export declare function startProxyCommand(rawCommand: string, target: ProxyTarget): ProxyCommandProcess;
