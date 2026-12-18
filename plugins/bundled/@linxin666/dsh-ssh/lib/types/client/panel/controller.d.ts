/**
 * Own panel state outside the page because the layout unmounts inactive
 * panels. Terminal tabs are records over Host sessions; a still-connecting
 * socket is adopted until its id arrives so no Host PTY loses its owner.
 */
import type { TerminalConnection } from '../api.ts';
import type { TunnelInfo } from '../../protocol.ts';
export type SshTab = 'hosts' | 'keys' | 'terminal' | 'transfer' | 'tunnels' | 'cluster';
export declare const SSH_PANEL_ID = "ssh";
export type TerminalTabStatus = 'connecting'
/** The host reported a session id; the shell is live. */
 | 'connected'
/** The remote shell ended. The tab keeps its screen; the session id is cleared. */
 | 'exited'
/** The connection failed. The tab keeps the reason; the session id is cleared. */
 | 'error';
export interface TerminalAuthPrompt {
    name: string;
    instructions: string;
    prompts: Array<{
        prompt: string;
        echo: boolean;
    }>;
}
/** A terminal tab record is independent of the socket currently serving it. */
export interface TerminalTabRecord {
    /** Stable local id; never the Host session id. */
    id: string;
    /** Several tabs may intentionally share one alias. */
    alias: string;
    status: TerminalTabStatus;
    /** Present only while the Host shell is live. */
    sessionId?: string;
    detail?: string;
    /** A close that never reached the Host; the tab is retained. */
    closeError?: string;
    /** Challenge captured for this tab regardless of which tab was visible. */
    authPrompt?: TerminalAuthPrompt;
    /** Per-tab draft so one challenge can never submit another tab's input. */
    authAnswers?: string[];
}
export type TerminalTabPatch = Omit<TerminalTabRecord, 'id' | 'alias'>;
/** Action to apply once an adopted connection reports its session id. */
export type TerminalLinkIntent = 'detach' | 'close';
export interface PanelControllerSnapshot {
    panelOpen: boolean;
    activeTab: SshTab;
    terminalTabs: readonly TerminalTabRecord[];
    activeTerminalTabId: string | undefined;
    /** Host used by the next terminal tab. */
    draftAlias: string;
}
/** Layout-owned panel selection; absence keeps the controller state-only. */
export interface PanelNavigationFace {
    /** Select this panel, or null to return the column to the conversation. */
    select(panelId: string | null): void;
}
export interface PanelControllerDeps {
    /** Absent in shell-less compositions, which keep pure state transitions. */
    panel?: PanelNavigationFace;
}
export declare class PanelController {
    private readonly deps;
    private panelOpen;
    private activeTab;
    private terminalTabs;
    private activeTerminalTabId;
    private draftAlias;
    private activeTunnels;
    private nextTerminalTabSeq;
    private listeners;
    /** Keep output outside the snapshot so chunks do not re-render the panel. */
    private readonly retainedScreens;
    /** Sockets awaiting a session id; retaining them prevents ownerless Host PTYs. */
    private readonly adoptedLinks;
    /** Cached so getSnapshot stays referentially stable between changes. */
    private snapshot;
    constructor(deps?: PanelControllerDeps);
    getSnapshot(): PanelControllerSnapshot;
    /** Latest tunnel list mirrored outside the render snapshot. */
    getActiveTunnels(): readonly TunnelInfo[];
    setActiveTunnels(tunnels: readonly TunnelInfo[]): void;
    subscribe(fn: () => void): () => void;
    /** Flip state before requesting selection so subscribers never observe an open panel still showing the conversation. */
    open(): void;
    close(): void;
    toggle(): void;
    /** Reflect a panel selection made outside this controller. */
    syncPanelSelection(panelId: string | null): void;
    setActiveTab(tab: SshTab): void;
    /** Create the terminal tab before its view so a panel switch can adopt the connecting socket. */
    requestConnect(alias: string): void;
    /** Each tab owns a separate Host PTY even when aliases match. */
    openTerminalTab(alias: string): string;
    /** Show the tab and align the toolbar with its host. */
    setActiveTerminalTab(id: string): void;
    /** Remove the tab and its screen, then select the next neighbor or none. */
    closeTerminalTab(id: string): void;
    terminalTab(id: string): TerminalTabRecord | undefined;
    /** Apply a partial update unless the tab was already closed. */
    patchTerminalTab(id: string, patch: Partial<TerminalTabPatch>): void;
    /** Record the Host session and clear the challenge it carried. */
    readyTerminalTab(id: string, sessionId: string): void;
    /** Keep the exited tab and screen, but drop the dead session id. */
    exitTerminalTab(id: string, detail?: string): void;
    /** Keep a failed tab with its reason so the user can close it explicitly. */
    failTerminalTab(id: string, detail: string): void;
    /** Keep the live session id and tab when a background close was not delivered. */
    markTerminalCloseFailed(id: string, reason: string): void;
    /** Store this tab's challenge with blank answers of the matching length. */
    setTerminalAuthPrompt(id: string, prompt: TerminalAuthPrompt): void;
    setTerminalAuthAnswer(id: string, index: number, value: string): void;
    clearTerminalAuthPrompt(id: string): void;
    setDraftAlias(alias: string): void;
    appendTerminalOutput(id: string, chunk: string): void;
    readTerminalOutput(id: string): string;
    /** Forget retained output because a fresh Host replay replaces it. */
    clearTerminalOutput(id: string): void;
    /**
     * Keep a still-connecting socket after its view leaves. Apply the intent once
     * the session id arrives: detach preserves the shell, close ends a tab the
     * user removed.
     */
    adoptTerminalLink(tabId: string, connection: TerminalConnection, intent: TerminalLinkIntent): void;
    /** Reclaim an adopted socket so showing its tab cannot open a second PTY. */
    reclaimTerminalLink(tabId: string): TerminalConnection | undefined;
    private commit;
    private selectPanel;
}
