import type { BacktestRun, EvalCase } from './contracts.ts';
export declare function skillCaseSignature(cases: readonly EvalCase[]): string;
export declare function compareAutomaticSkillRuns(cases: readonly EvalCase[], baseline: BacktestRun | undefined, draft: BacktestRun | undefined, casesHash: string): {
    outcome: 'unmeasured' | 'regressed' | 'not-worse';
    baselineScore?: number;
    draftScore?: number;
};
