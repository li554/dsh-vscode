import { type MemoryGraphEdge, type MemoryGraphNode } from '../contracts.ts';
import { type MemoryGraphProps } from './memory-graph.tsx';
export interface Point3D {
    x: number;
    y: number;
    z: number;
}
export interface Camera3D {
    yaw: number;
    pitch: number;
    distance: number;
}
export interface ProjectedNode {
    id: string;
    node: MemoryGraphNode;
    sx: number;
    sy: number;
    rz: number;
    scale: number;
    radius: number;
}
export declare function compute3DLayout(nodes: readonly MemoryGraphNode[], edges: readonly MemoryGraphEdge[]): Map<string, Point3D>;
export declare function project3DPoint(point: Point3D, camera: Camera3D, width: number, height: number): {
    sx: number;
    sy: number;
    rz: number;
    scale: number;
} | undefined;
export declare function pickProjectedNode(projected: readonly ProjectedNode[], x: number, y: number): MemoryGraphNode | undefined;
export declare const MemoryGraph3D: import("react").NamedExoticComponent<MemoryGraphProps>;
