import type { SshApi } from '../api.ts';
import type { SshPanelHostSummary } from '../../protocol.ts';
export interface HostsTabProps {
    api: SshApi;
    onConnect: (alias: string) => void;
}
export type HostGroupBy = 'none' | 'environment' | 'tags';
export interface HostGroup {
    /** Environment name, one tag, or the empty ungrouped bucket. */
    key: string;
    hosts: SshPanelHostSummary[];
}
/**
 * A multi-tag host appears in every tag group. Groups sort alphabetically, the
 * empty bucket sorts last, and host order within a group follows the API.
 */
export declare function groupHosts(hosts: SshPanelHostSummary[], groupBy: HostGroupBy): HostGroup[];
export declare function HostsTab({ api, onConnect }: HostsTabProps): import("react").JSX.Element;
