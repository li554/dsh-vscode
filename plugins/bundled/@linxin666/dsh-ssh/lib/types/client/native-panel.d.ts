import type { Context as ClientContext } from '@deepseek-ai/cordis';
import type { SshApi } from './api.ts';
import { SSH_PANEL_ID, type PanelController } from './panel/controller.ts';
import { type TerminalFontSource } from './panel/helpers.ts';
import { type RenderFactorySlotFn } from './panel/directory-dialog.ts';
export { SSH_PANEL_ID };
/**
 * Draw only the glyph inside the shell-owned row. `data-dsh-panel-entry` is
 * the sole DOM hook skins use to resolve the row's owning plugin.
 */
export declare function SshPanelIcon({ size }: {
    size: number;
    active: boolean;
}): React.ReactElement;
/** The layout mounts this page only while selected; the wrapper keeps the skin semantic anchor. */
export declare function SshPanelPage({ controller, api, terminalFont, renderFactorySlot, hasDirectoryDialog }: {
    controller: PanelController;
    api: SshApi;
    terminalFont?: TerminalFontSource;
    renderFactorySlot?: RenderFactorySlotFn;
    hasDirectoryDialog?: () => boolean;
}): React.ReactElement;
/**
 * Register both seats through ctx.slots.inject so load order cannot leave the
 * panel half-mounted; a shell that never declares a seat leaves it absent
 * without failing boot.
 */
export declare function registerSshPanel(ctx: ClientContext, controller: PanelController, api: SshApi, terminalFont?: TerminalFontSource): () => void;
