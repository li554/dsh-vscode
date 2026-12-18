# Platform patches for @deepseek-ai/dsh@0.3.0-rc.2

All entries in `manifest.json` are validated by `python .smoke/platform-patches.py verify`
and stored under `.smoke/platform-patches/<package>/...`.

## Disposition

1. `dsh-session-format-v0-to-v1/lib/index.js`: keep the legacy v0 tolerance
   (drop plugin-authored content-block annotations / source summary / low-version
   descriptors where applicable) ported onto the 0.3.0-rc.2 implementation.
2. `dsh-api-settings-controller/lib/index.js`: keep the embedded-mode sentinel
   (`[dsh-vscode:open-settings] <path>`) before the native open call.
3. `dsh-api-session-controller/lib/index.js` and `lib/types/commands.js`: keep
   the fork-created agent handle cleanup so a forked session cannot inherit a
   stale inbox from the source session. The target now creates the child
   through `createFromData`; both the host mutation path and the command type
   module carry the clear.
4. `dsh-sandbox-local/lib/index.js`: keep `windowsHide: true` on the Windows
   ACL capability probe (no console window in the Electron extension host).
5. `dsh-web-frontend/dist/index.html`: re-inject both extension scripts into
   the 0.3.0-rc.2 SPA shell: the clipboard fallback shim and the boot probe
   (`dsh:app-ready` / `dsh:plugin-load-error`).
6. `dsh-app-boot/lib/index.js` and
   `lib/worker/profile-resolution-bootstrap.js`: keep the Electron-internals
   path (`--expose-internals` first, `node-addon-require-builtin` fallback)
   for VS Code's Electron runtime.
7. `dsh-plugin-manager/lib/index.js` and
   `dsh-client-ui-plugin-manager/lib/client.js`: keep the baked-plugin state
   integration (`.dsh-vscode-baked.json`): expose installed/removable baked
   plugins, persist enable/disable and uninstall state, and show package-level
   controls in the installed-plugins group; the client relies on
   `pkg.removable` in its listing predicate.
8. `dsh-host-directory-picker-auto/lib/index.js`: **new in 0.5.0**. The
   0.3.0-rc.2 directory picker resolves to the native chooser on Windows in
   loopback mode, which is unavailable in the embedded VS Code runtime.
   Return `browse` when `DSH_EMBEDDED=1`; the extension now relies on the
   platform's always-registered directory-picker surfaces and its overlay only
   enables `ui-sidebar-browser`.

## Verification

- `python .smoke/platform-patches.py verify`: 11 files / 11 entries OK.
- `node .smoke/boot-test.mjs --electron`: 15/15 checks passed.
- `node .smoke/ui-boot-test.mjs --from-repo`: real-browser UI checks passed
  with DSH 0.3.0-rc.2 and the upgraded bundled plugins.
- `node .smoke/profile-overlay-test.mjs`: overlay + `--dump-config` checks
  passed (adaptive directory-picker preserved; both surfaces declared; browser
  enabled; user `cordis.patch.yml` untouched).
