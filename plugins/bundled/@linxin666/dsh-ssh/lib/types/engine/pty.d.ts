import { type KeyboardInteractiveHandler, type PoolEngine } from './connection-pool.ts';
export interface ShellSession {
    onData?: (data: Buffer) => void;
    onExit?: (code: number | null, error?: string) => void;
    send(data: string): void;
    resize(cols: number, rows: number): void;
    close(): void;
    pause(): void;
    resume(): void;
}
/** Open a standalone PTY connection so closing the shell cannot tear down pooled exec or tunnel traffic. */
export declare function openShell(engine: PoolEngine, alias: string, size: {
    cols: number;
    rows: number;
}, onKeyboardInteractive?: KeyboardInteractiveHandler): Promise<ShellSession>;
