import type { ProfileManifest } from './profile.ts';
/**
 * Preserve an enabled installation before removing its old package reference. A custom profile without
 * the Web composition receives the native rows in its own patch. Retried loads recognize those rows.
 * @param dir Profile directory.
 * @param manifest Current profile manifest.
 * @param webDirectory Resolve the installed Web composition for a custom profile.
 * @returns Manifest after any required migration.
 */
export declare function migrateCuaBundle(dir: string, manifest: ProfileManifest, webDirectory: () => string): ProfileManifest;
//# sourceMappingURL=migrate-cua.d.ts.map