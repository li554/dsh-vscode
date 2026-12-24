# dsh-gitlab-shim

`dsh-gitlab-shim` is the bundled, independent plugin behind the GitLab change
management in `dsh-vscode`. It does **not** patch the official
`@deepseek-ai/dsh-forge-gitlab` provider. The provider keeps invoking its normal
`glab` executable; this plugin writes a small wrapper and prepends that
directory to the DSH host's `PATH`.

The wrapper forwards to Node/Electron and implements the subset of the GitLab
CLI used by DSH Forge:

- `glab auth status --all --output json` (host/sign-in discovery)
- `glab auth login --hostname <host>` and `--with-token` (local credential save)
- `glab api` for REST and GraphQL reads and writes, including `-i`, `-X`,
  `-H`, `--input -`, `-f` and `-F`

It is not intended as a complete replacement for every `glab` subcommand.
Commands outside DSH Forge's integration (for example `glab mr checkout`) are
not implemented.

## Credentials

Credentials live in `<DSH_HOME>/gitlab-cli/credentials.json`, separate from the
extension and from platform Forge code. Open **DSH → Settings → GitLab 监控**
(the plugin's `settings.section`) to enter and verify a token, replace it, or
clear a saved host. The page calls authenticated host routes
`/dsh-gitlab-shim/credentials` and never returns stored token values.

For a terminal flow, the generated wrapper still accepts:

```text
glab auth login --hostname gitlab.com --with-token
```

The token should be a GitLab personal, project, or group access token with the
`api` scope (read/write merge requests, notes, approvals, pipelines and
discussions). The shim stores the token locally with owner-only permissions
where the OS supports them and never prints it.

Self-managed hosts can be entered with their scheme and port in the DSH
settings page. Tokens are stored per host; the official provider discovers
signed-in hosts from `glab auth status` and keeps its configured `hosts` list.
No VS Code settings or commands are used for GitLab credentials, and the VS
Code extension contributes no GitLab settings page or token commands.

## Background monitoring and DSH notifications

Version 1.2.0 adds an always-on background monitor inside the DSH host plus a
DSH client overlay. The monitor does not depend on Forge's change-request page
or any session panel being open: while VS Code and the DSH host are running, it
polls every saved host (default every 15 seconds) and records notifications in
`<DSH_HOME>/gitlab-cli/monitor-state.json`.

Monitored MRs are open merge requests where the current GitLab user is an
author, assignee, or reviewer. After the first silent baseline for a host, the
monitor creates one notification when:

- a tracked MR gets a new head commit (`sha` changes);
- the user is requested as a reviewer for an MR;
- another new relevant MR appears (author/assignee).

Events are deduplicated by id and kept in a small pending queue. The host
serves them on an authenticated same-origin route (`/dsh-gitlab-shim/notifications`).
The DSH client plugin (`client.js`) mounts in `shell.overlay`, so the notice is
drawn inside the DSH page on any screen. It is not a VS Code notification.
While the DSH page is hidden or not running, events remain queued; when it is
visible again the client fetches them, shows up to five stacked notices, and
acknowledges them. Notices auto-dismiss after 30 seconds and include a close
button and an MR link.

The first poll for a host is a silent baseline to avoid announcing existing MRs.
Poll failures leave the snapshot untouched and are retried on later ticks.
Removing a host's token also removes its snapshot; re-adding it starts with a
new baseline.

## DSH settings page

Version 1.2.0 registers the `GitLab 监控` page under DSH Settings:

- GitLab host/address and access token (verified before saving; tokens are
  never sent back to the client or rendered in the DOM);
- saved hosts with their verified username, plus per-host token removal;
- background polling on/off and the polling interval (5–3600 seconds,
  default 15 seconds).

The page reads and writes the authenticated same-origin routes
`/dsh-gitlab-shim/settings` and `/dsh-gitlab-shim/credentials`; preferences are
stored in `<DSH_HOME>/gitlab-cli/monitor-settings.json` and applied to the
running monitor immediately (a changed interval or re-enabled monitor triggers
a poll). Optional host plugin config (used as defaults when no saved
preferences exist):

- `monitorEnabled: false` disables the background poller (the overlay route
  still works for queued events).
- `monitorIntervalMs` chooses the poll interval; it is clamped to 5–3600
  seconds, default 15 seconds.

If VS Code is closed entirely, nothing can poll or display a notice. On the
next launch the persisted snapshot lets the monitor detect changes that are
still visible as open MRs; MRs that were created and merged while closed do not
appear in the opened-MR query.
