import { WebSocket } from 'ws';
import type { KeyboardInteractiveHandler } from './connection-pool.ts';
import type { ShellSession } from './pty.ts';
export interface TerminalSessionDeps {
    openShell(alias: string, size: {
        cols: number;
        rows: number;
    }, onKeyboardInteractive?: KeyboardInteractiveHandler): Promise<ShellSession>;
    now?: () => number;
    maxBufferBytes?: number;
    idleMs?: number;
    exitGraceMs?: number;
}
export declare class TerminalSessionRegistry {
    private readonly sessions;
    private readonly deps;
    private readonly maxBufferBytes;
    private readonly idleMs;
    private readonly exitGraceMs;
    constructor(deps: TerminalSessionDeps);
    open(ws: WebSocket, alias: string, size: {
        cols: number;
        rows: number;
    }): Promise<void>;
    /** Attach and replay scrollback; return false for an expired or reaped session. */
    attach(ws: WebSocket, sessionId: string, size: {
        cols: number;
        rows: number;
    }): boolean;
    dispose(): void;
    size(): number;
    private bind;
    /** Remove one socket while keeping the Host shell alive. */
    private detach;
    private end;
    /** Mark the session exited and retain it briefly for reattach. */
    private finish;
    /** Keep at most maxBytes from the tail without splitting UTF-8 characters. */
    private trimTailToUtf8Bytes;
    /** Append to the constant-time replay ring while enforcing the byte cap. */
    private pushOutput;
    private send;
    private sendPayload;
    private applyBackpressure;
    /** Route a keyboard-interactive challenge through an attached socket. */
    private keyboardInteractive;
    private scheduleReap;
    private clearReap;
}
