import type { Context as ClientContext } from '@deepseek-ai/cordis';
import { type SshKey } from './locales.ts';
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
    interface LocaleNamespaceMap {
        'dsh-ssh': SshKey;
    }
}
export declare const inject: string[];
export type { PanelControllerSnapshot } from './panel/controller.ts';
export type { SshPanelProps } from './panel/SshPanel.tsx';
export type { HostsTabProps } from './panel/HostsTab.tsx';
export type { HostFormDialogProps } from './panel/HostFormDialog.tsx';
export type { TerminalTabProps } from './panel/TerminalTab.tsx';
export type { TransferTabProps } from './panel/TransferTab.tsx';
export type { TunnelsTabProps } from './panel/TunnelsTab.tsx';
export type { ClusterTabProps } from './panel/ClusterTab.tsx';
export type { SshKey } from './locales.ts';
export declare function apply(ctx: ClientContext): void;
