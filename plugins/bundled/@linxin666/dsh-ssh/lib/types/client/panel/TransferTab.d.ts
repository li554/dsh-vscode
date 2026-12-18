import type { SshApi } from '../api.ts';
import { type RenderDirectoryDialog } from './directory-dialog.ts';
export interface TransferTabProps {
    api: SshApi;
    renderDirectoryDialog?: RenderDirectoryDialog;
}
export declare function TransferTab({ api, renderDirectoryDialog }: TransferTabProps): import("react").JSX.Element;
