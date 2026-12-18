import type { SshEngine } from './engine.ts';
import type { SshAuthKind, SshHostSummary } from './protocol.ts';
/** Agent host row; ProxyCommand is reduced to a boolean because its text may embed credentials. */
export interface AgentHostRow {
    alias: string;
    host: string;
    port: number;
    user: string;
    auth: SshAuthKind;
    keyReady: boolean;
    proxyJump: string[];
    proxyCommandConfigured: boolean;
    forwardAgent: boolean;
    description?: string;
    environment?: string;
    tags: string[];
    location?: string;
    createdAt: number;
    updatedAt: number;
}
export declare function toAgentHostRow(host: SshHostSummary): AgentHostRow;
export declare function sshListTool(engine: SshEngine): import("@deepseek-ai/dsh-tools").ToolDefinition;
export declare function sshExecTool(engine: SshEngine): import("@deepseek-ai/dsh-tools").ToolDefinition;
export declare function sshUploadTool(engine: SshEngine): import("@deepseek-ai/dsh-tools").ToolDefinition;
export declare function sshDownloadTool(engine: SshEngine): import("@deepseek-ai/dsh-tools").ToolDefinition;
export declare function sshTunnelTool(engine: SshEngine): import("@deepseek-ai/dsh-tools").ToolDefinition;
export declare function sshClusterTool(engine: SshEngine): import("@deepseek-ai/dsh-tools").ToolDefinition;
