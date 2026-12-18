/** Report controller-held terminal and tunnel activity without background polling. */
import { type ReactNode } from 'react';
import type { Context as ClientContext } from '@deepseek-ai/cordis';
import type { TunnelInfo } from '../protocol.ts';
import type { PanelController, TerminalTabRecord } from './panel/controller.ts';
/** Stable id shared by the activity source and its island icon. */
export declare const SSH_ACTIVITY_ID = "dsh-ssh";
export type SshActivityStatus = 'queued' | 'running' | 'stopping' | 'done' | 'failed' | 'inactive';
export interface SshSessionActivity {
    readonly id: string;
    readonly status: SshActivityStatus;
}
export declare function sshActivitiesFrom(tabs: readonly TerminalTabRecord[], tunnels: readonly TunnelInfo[]): readonly SshSessionActivity[];
export declare function SshActivityIcon(): ReactNode;
/** Register the optional activity source and icon; the disposer releases both. */
export declare function registerSshSessionActivity(ctx: ClientContext, controller: Pick<PanelController, 'getSnapshot' | 'getActiveTunnels' | 'subscribe'>): () => void;
