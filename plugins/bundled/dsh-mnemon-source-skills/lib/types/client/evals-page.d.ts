import { type JSX } from 'react';
import type { SkillsLocation, SkillsPageContext } from './ui.tsx';
export declare function scoreTone(score: number | undefined): 'good' | 'bad' | undefined;
export declare function EvalsPage(props: {
    context: SkillsPageContext;
    location: SkillsLocation;
}): JSX.Element;
