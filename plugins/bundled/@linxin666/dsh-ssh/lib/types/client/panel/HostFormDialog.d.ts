import type { SshApi } from '../api.ts';
import type { SshPanelHostSummary } from '../../protocol.ts';
export interface HostFormDialogProps {
    api: SshApi;
    editing?: SshPanelHostSummary | null;
    onClose: () => void;
    onSaved: (host: SshPanelHostSummary) => void;
}
export declare function HostFormDialog({ api, editing, onClose, onSaved }: HostFormDialogProps): import("react").JSX.Element;
