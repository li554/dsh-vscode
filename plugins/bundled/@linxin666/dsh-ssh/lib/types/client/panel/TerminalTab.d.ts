import type { SshApi } from '../api.ts';
import type { PanelController } from './controller.ts';
import { type TerminalFontSource } from './helpers.ts';
export interface TerminalTabProps {
    api: SshApi;
    controller: PanelController;
    presetAlias?: string;
    /** Absent in tests and legacy mounts, leaving the CSS font chain in effect. */
    terminalFont?: TerminalFontSource;
}
/** The challenge form may answer only the socket bound to the same tab. */
export declare function challengeBelongsToLink(linkTabId: string | undefined, formTabId: string | undefined): boolean;
export declare function TerminalTab({ api, controller, presetAlias, terminalFont }: TerminalTabProps): import("react").JSX.Element;
