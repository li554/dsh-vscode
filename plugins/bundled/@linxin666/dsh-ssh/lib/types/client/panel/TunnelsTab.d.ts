import type { SshApi } from '../api.ts';
import type { TunnelInfo } from '../../protocol.ts';
export declare const TUNNEL_POLL_MS = 5000;
/** Return `next` only for a user-visible change so an unchanged poll keeps the previous reference. */
export declare function diffTunnels(prev: TunnelInfo[] | null, next: TunnelInfo[]): TunnelInfo[] | null;
export interface TunnelsTabProps {
    api: SshApi;
    /** Pause polling while the panel is closed without discarding form state. */
    active?: boolean;
    onTunnelsChange?: (tunnels: readonly TunnelInfo[]) => void;
}
export declare function TunnelsTab({ api, active, onTunnelsChange }: TunnelsTabProps): import("react").JSX.Element;
