import { type MemorySpaceView, type MemoryGraphNode, type MemoryGraphSnapshot } from '../contracts.ts';
import { type MnemonTranslate } from 'dsh-mnemon/client';
export declare function graphNodeKey(node: MemoryGraphNode): string;
export declare function graphNodeKind(node: MemoryGraphNode): NonNullable<MemoryGraphNode['kind']>;
export declare function enrichMultiSpaceGraph(graph: MemoryGraphSnapshot, bodies: MemorySpaceView[]): MemoryGraphSnapshot;
export declare function graphKindLabel(t: MnemonTranslate, node: MemoryGraphNode): string;
export interface MemoryGraphProps {
    graph: MemoryGraphSnapshot;
    selectedId?: string | undefined;
    onSelect: (node: MemoryGraphNode) => void;
    onClearSelection?: () => void;
    quiet?: boolean;
    onQuietChange?: (quiet: boolean) => void;
}
export declare const MemoryGraph: import("react").NamedExoticComponent<MemoryGraphProps>;
