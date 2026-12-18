import type { SshApi } from '../api.ts';
interface KeysTabProps {
    api: SshApi;
    confirmAction?: (message: string) => boolean;
}
export declare function KeysTab({ api, confirmAction }: KeysTabProps): import("react").JSX.Element;
export {};
