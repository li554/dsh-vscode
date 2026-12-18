import type { ReactNode } from 'react';
import type { RemoteDirEntry } from '../../protocol.ts';
/** Factory slot owned by the official directory-picker browser plugin. */
export declare const DIRECTORY_BROWSER_DIALOG_FACTORY = "directory.browser.dialog";
export interface DirectoryDialogEntry {
    readonly name: string;
    readonly path: string;
    readonly hidden: boolean;
}
export interface DirectoryDialogListing {
    readonly path: string;
    readonly home?: string;
    readonly crumbs: readonly DirectoryDialogEntry[];
    readonly entries: readonly DirectoryDialogEntry[];
    readonly truncated: boolean;
}
export interface DirectoryDialogRenderProps {
    readonly open: boolean;
    readonly busy: boolean;
    readonly listDirectory: (path?: string, signal?: AbortSignal) => Promise<DirectoryDialogListing>;
    readonly onOpen: (path: string) => void;
    readonly onClose: () => void;
}
export type RenderDirectoryDialog = (props: DirectoryDialogRenderProps) => ReactNode;
export type RenderFactorySlotFn = (name: string, props: Record<string, unknown>, options?: {
    readonly fallback?: ReactNode;
}) => ReactNode;
export declare function hasDirectoryBrowserFactory(slots: unknown): boolean;
/** Normalize a POSIX directory path to `/` or a path without a trailing slash. */
export declare function normalizeRemoteDirPath(raw: string | undefined): string;
/** Format a confirmed directory with a trailing slash for the transfer input. */
export declare function formatRemoteDirectoryPath(raw: string): string;
/** Adapt remote entries to directories sorted by name. */
export declare function remoteEntriesToDirectoryListing(dir: string | undefined, entries: readonly RemoteDirEntry[]): DirectoryDialogListing;
