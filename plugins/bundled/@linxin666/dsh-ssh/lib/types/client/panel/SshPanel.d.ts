import type { SshApi } from '../api.ts';
import type { PanelController } from './controller.ts';
import { type TerminalFontSource } from './helpers.ts';
import type { RenderDirectoryDialog } from './directory-dialog.ts';
export interface SshPanelProps {
    controller: PanelController;
    api: SshApi;
    terminalFont?: TerminalFontSource;
    renderDirectoryDialog?: RenderDirectoryDialog;
}
export declare function SshPanel({ controller, api, terminalFont, renderDirectoryDialog }: SshPanelProps): import("react").JSX.Element;
