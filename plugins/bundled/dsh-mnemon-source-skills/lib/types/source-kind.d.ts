export type MarketSourceKind = 'catalog' | 'well-known' | 'github' | 'search';
export interface DetectedSource {
    kind: 'catalog' | 'well-known' | 'github' | 'json';
    location: string;
    label: string;
}
export interface GithubLocation {
    repo: string;
    ref?: string;
    path: string;
}
export declare function githubUrl(location: GithubLocation): string;
export declare function parseGithub(input: string): GithubLocation | undefined;
export declare function detectSource(input: string): DetectedSource | undefined;
