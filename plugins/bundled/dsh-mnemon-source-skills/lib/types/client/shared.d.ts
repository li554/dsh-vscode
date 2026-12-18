import { type JSX, type ReactNode } from 'react';
import type { EvolutionSignal, RunStatus, SuggestionStatus, TrajectoryAnnotation, TrajectoryStep } from '../contracts.ts';
import { type SkillsTranslate } from './presentation.ts';
export declare function SkillPath(props: {
    path: string;
}): JSX.Element;
export declare function SignalTag(props: {
    signal: EvolutionSignal;
}): JSX.Element;
export declare function StatusTag(props: {
    status: SuggestionStatus;
}): JSX.Element;
export declare function ActionTag(props: {
    action: 'create' | 'update';
}): JSX.Element;
export declare function RunStatusDot(props: {
    status: RunStatus;
}): JSX.Element;
export declare function useLink(nonce: number | undefined, ready: boolean, follow: () => void): void;
export declare function Busy(props: {
    label: string;
}): JSX.Element;
export declare function Empty(props: {
    glyph: string;
    title: string;
    children: string;
    action?: ReactNode;
}): JSX.Element;
export declare function Confirm(props: {
    title: string;
    body: string;
    confirmLabel: string;
    busy?: boolean;
    danger?: boolean;
    onConfirm: () => void;
    onClose: () => void;
}): JSX.Element;
export declare function Fold(props: {
    title: string;
    meta?: ReactNode;
    defaultOpen?: boolean;
    actions?: ReactNode;
    children: ReactNode;
}): JSX.Element;
export declare function FoldLink(props: {
    title: string;
    meta?: ReactNode;
    onOpen: () => void;
}): JSX.Element;
export declare function Clamp(props: {
    text: string;
    lines?: number;
}): JSX.Element;
export declare function MoreList(props: {
    items: readonly string[];
    shown: number;
}): JSX.Element;
export interface MoreItem {
    id: string;
    label: string;
    danger?: boolean;
    disabled?: boolean;
}
export declare function MoreMenu(props: {
    label: string;
    items: readonly MoreItem[];
    disabled?: boolean;
    onSelect: (id: string) => void;
}): JSX.Element | null;
export declare function StepTimeline(props: {
    steps: readonly TrajectoryStep[];
    annotations?: readonly TrajectoryAnnotation[];
    highlight?: ReadonlySet<number>;
    selected?: ReadonlySet<number>;
    onToggle?: (index: number) => void;
    compact?: boolean;
}): JSX.Element;
export declare function Field(props: {
    label: string;
    hint?: string;
    children: (control: {
        id: string;
        'aria-describedby'?: string;
    }) => ReactNode;
}): JSX.Element;
export declare function diffLabels(t: SkillsTranslate): {
    codeLabel: string;
    wrapLabel: string;
    unwrapLabel: string;
    copy: string;
    copied: string;
    collapseAria: string;
    expandAria: (hidden: number) => string;
    collapse: string;
    expand: (hidden: number) => string;
};
export declare function SkillMarkdown(props: {
    body: string;
}): JSX.Element;
export declare function SkillIcon(props: {
    name: string;
    category?: string | undefined;
}): JSX.Element;
