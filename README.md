# AutoPacX

## Screenshots

![Tracked apps in the dark theme](screenshots/01-apps-dark.png)

![Deb packages view](screenshots/02-deb-packages.png)

![Add-app dialog](screenshots/03-add-app-dialog.png)

![Settings sheet](screenshots/04-settings.png)

A GitHub-release package manager for Linux. Desktop application built with
Electron, React 19 and TypeScript.

This directory is a clean-room TypeScript rewrite (Wave 1 — walking skeleton)
of the original Flutter application. No business logic is implemented yet; it
only boots an Electron window with a secured renderer and a React placeholder.

## Requirements

- Node.js 20+
- pnpm (enable via `corepack enable`)

## Commands

```bash
pnpm install     # install dependencies (downloads the Electron binary)
pnpm dev         # run the app in development
pnpm typecheck   # type-check the node (main/preload) and web (renderer) projects
pnpm test        # run unit tests with vitest
pnpm build       # bundle main, preload and renderer with electron-vite
pnpm package     # build a Linux AppImage with electron-builder
```

## Layout

- `src/core` — framework-free shared logic and contracts (no Electron/Node/DOM).
- `src/main` — Electron main process, IPC handlers and security policy.
- `src/preload` — sandboxed `contextBridge` bridge.
- `src/renderer` — React renderer (Tailwind CSS v4).

## Privileged operations (pkexec + polkit)

Installing a package, removing one, or writing a binary into a system directory
requires root. AutoPacX never builds a shell string and never asks `pkexec` to
run a generic interpreter or package manager. Every privileged step is an argv
array of the form
`pkexec /usr/lib/autopacx/autopacx-helper <verb> <args...>`, where the
root-owned helper (`resources/autopacx-helper`) accepts a small, validated
verb protocol (`apt-install`, `rpm-install`, `dpkg-remove`, `rpm-remove`,
`atomic-install`, `backup`, `cleanup`) and rejects any path outside the app's
own download/staging directories or a fixed install-directory allowlist. For the
GUI to show a named, readable authentication prompt, two things are needed on
the machine:

1. **A running polkit authentication agent** — e.g. `polkit-gnome`,
   `polkit-kde-agent`, or the agent shipped by the desktop environment. Without
   one, `pkexec` fails with `Error executing command as another user: No
authentication agent found`.
2. **This policy file and helper installed** — `resources/org.autopacx.policy`
   copied to `/usr/share/polkit-1/actions/org.autopacx.policy`, and
   `resources/autopacx-helper` installed root:root 0755 at
   `/usr/lib/autopacx/autopacx-helper`. The policy binds its single action to
   that one helper, so the prompt reads "Authentication is required to install
   or remove a package with AutoPacX" and no other program can be run through
   the action. Authentication is required every time (`auth_admin`, not
   `auth_admin_keep`), so approvals are never cached.

Both files are shipped inside the package (via `extraResources` in
`electron-builder.yml`) and installed by the package post-install script. To
install them by hand from a source checkout:

```bash
sudo install -m 644 resources/org.autopacx.policy \
  /usr/share/polkit-1/actions/org.autopacx.policy
sudo install -m 755 -o root -g root resources/autopacx-helper \
  /usr/lib/autopacx/autopacx-helper
```

Running the app from a source checkout without those two files is supported, but
any privileged install then fails with a clear "Privileged helper not found"
error rather than silently falling back to a generic root command.

## GitHub token

The GitHub personal access token is stored **encrypted** in `settings.json`
using Electron's `safeStorage` (backed by the OS keyring: gnome-keyring /
KWallet / Keychain / DPAPI). The renderer never receives the token —
`getSettings` returns a masked map with a `hasGithubToken` flag. If no keyring
is available, saving a token fails with a clear error instead of writing it in
plaintext. A legacy plaintext `github_token` is encrypted automatically on
startup.

## SourceForge

AutoPacX can track a project hosted on SourceForge as well as on GitHub. Paste
`https://sourceforge.net/projects/<project>` (or any deeper URL beneath it) into
the Repository field of the add/edit dialog; the provider is detected from the
URL host, so there is no separate provider selector. A bare SourceForge project
slug is **not** accepted — a single slug cannot be told apart from a GitHub
`owner/repo` reference — so only a full SourceForge URL is. GitHub remains the
default: a bare `owner/repo` or a `github.com` URL still tracks a GitHub
repository.

Discovery reads the project's **path-scoped Files RSS feed**,
`https://sourceforge.net/projects/<project>/rss?path=/release/`, on demand
(there is no polling). Scoping the feed to `/release/` is what makes its items
the project's actual release artifacts; the version tag is the `/release/<ver>/`
path segment. Items are mapped onto the same release/asset model the GitHub path
uses and run through the identical glob and architecture filtering, so an app's
asset filter and architecture list behave the same for both providers.

Supported artifact formats are the ones the installer already classifies
(`identifyAssetType` in `src/main/services/installer-service.ts`): `.deb`,
`.rpm`, `.AppImage`, `.flatpak`, `.snap`, the binary archives `.tar.gz`/`.tgz`,
`.tar.xz`/`.txz`, `.tar.bz2`/`.tbz2`, `.tar.zst` and `.zip`, and raw ELF
binaries (a platform-token filename, or the app's own executable). Formats
outside that set — `.7z`, `.tar.lz`, `.run` self-extracting installers and the
like — are not supported.

First-cut limitations:

- **No SourceForge search UI.** The Files RSS feed has no search endpoint, so
  project search remains GitHub-only.
- **`best_release.json` is not used.** It reports the wrong "best file" for some
  projects (a translation zip for cudatext), so discovery relies on the Files RSS
  feed instead.
- **Download URLs are short-lived.** The URL a feed item carries is the stable
  SourceForge download page; SourceForge redirects it through a tokenized
  `downloads.sourceforge.net` link whose `ts`/`st` tokens expire. AutoPacX never
  persists that URL and re-resolves a fresh one from the RSS feed at install
  time.
- **No publisher checksum verification.** The feed exposes an md5 per item, but
  it is not checked; the installer only re-hashes the downloaded file internally
  to detect changes between download and install.

## Tracking direct `.deb` download URLs

AutoPacX can track a plain `https://…/*.deb` link directly, in addition to
GitHub/SourceForge releases. Only `.deb` artifacts are supported this way;
other formats (`.AppImage`, `.exe`, `.rpm`, archives) must come from a release.

Use the **Deb packages** view → **Add package**. The dialog takes a direct
`https` link to the `.deb` file and an optional internal name (auto-derived
from the URL filename when left blank). Validation rejects anything that is
not an `https` URL ending in `.deb`, with a distinct message per failure
mode (not a URL, not HTTPS, not a `.deb`). A tracked deb is re-checked for
updates via `DatabaseService.fetchDebInfo` and installed through the same
privileged helper as repository apps.

When a direct `.deb` URL is pasted into the **Add app** dialog's Repository
field instead, the dialog recognises it (via `isDirectArtifactUrl`) and shows
the hint "Direct .deb download: track it in the Deb packages view"; submitting
is refused with "Direct .deb downloads are tracked in the Deb packages view"
rather than a repository-format error, pointing the user at the Deb view.

## Installation path

The **Add app** dialog now has an **Installation path** field (absolute path
of the installed file, e.g. `/home/you/.local/bin/my-app`). It is validated
in the renderer with the same rules as the installer (`installTargetError`:
must be absolute, must name a file not a directory, no trailing slash). The
value is persisted on the tracked app (`TrackedApp.targetPath`) and is used as
the install destination; leaving it blank keeps the installer default
(`~/.local/bin/<binary>` or the app-data AppImage directory).

The field can be hidden by a caller that collects the destination itself (the
Add & install flow passes `showTargetPath={false}` so the user is only asked
once).

## Add & install flow (Discover)

Searching GitHub and choosing **Add & install** no longer drops the collected
metadata. The flow is now three steps:

1. **Add app dialog** (seeded with the repository) collects the full metadata:
   asset filter pattern, tag prefix, architectures, pre-release flag, launch
   command, package name, install type — seeded from the user's settings
   defaults — plus the install destination.
2. **Install options dialog** confirms the destination (target path + binary
   name), which is persisted on the new tracked row.
3. **Asset picker** (`GithubAssetDialog`) selects the release asset, then the
   install runs.

All of that metadata is passed to `addApp` (not just `repoOwner`/`repoName`/
`displayName`), so installs use the configured filter instead of defaults. If
the repository is already tracked, the flow continues with the existing row
instead of failing.

## Startup version sync

On launch, AutoPacX reconciles every tracked collection against **local**
evidence only (no network): apps (`AppService.reconcileInstallState`), deb
packages (`DebService.reconcileInstalledVersions`) and pacstall packages
(`PacstallService.reconcileInstalledVersions`). For apps whose installed
version is still unknown, the probe derives it via `getExternalVersion` and
persists it together with any detected package name / launch command, so
adopted or never-checked apps stop appearing as "not installed". A stored
version is never re-probed (it is the evidence); a null probe keeps the
stored value. Probes run with bounded concurrency (4) and persistence runs
one row at a time to avoid lost updates on the whole-list store. After the
renderer's first load finishes, a `data-changed` event tells it to refetch
the `apps` / `debPackages` / `pacstallPackages` queries.

## ClickHouse / multi-component upgrades

Several fixes target releases that ship multiple related packages (e.g.
ClickHouse server + client):

- **4-component versions**: `isNewerVersion` keeps every numeric component of
  the first dotted run, not just major.minor.patch, so `26.10.5.57` is newer
  than `26.10.5.56`. Versions are zero-padded to 4 components for comparison.
- **Release channels**: `-stable` and `-lts` suffixes are treated as release
  channels, not prereleases, so they do not change which upstream version is
  newer.
- **Deb upgrade re-resolve**: `DebService.install` calls `fetchDebInfo` before
  downloading and uses `info.resolvedUrl` (the final redirected URL) instead
  of always the pinned URL, so a pinned link that redirects to a versioned
  file downloads the current build on upgrade. The resolved URL is persisted
  as `packageUrl` when it differs, and is re-validated (HTTPS, no credentials)
  before download.
- **Asset selection by installed package**: `selectPackageInfo` accepts an
  optional `installedPackageName` and prefers the asset whose name contains it
  over the alphabetically first one. `AppService.install` passes the app's
  `packageName`, so a tracked ClickHouse server is not "upgraded" with a
  client deb.

## Out of scope / deferred

The following were investigated but are **not** implemented in this release:

- **Non-deb direct URLs** (`.AppImage`, `.exe`, `.rpm`): only `.deb` links
  can be tracked directly; other formats still require a GitHub/SourceForge
  release. (`isDirectArtifactUrl` returns `null` for them.)
- **Medium/low UI gaps** (RC11): no bulk/multi-URL paste, drag-and-drop,
  auto-derived name/version, remembered last-used install path, inline
  pre-submit validation, cancel-in-flight, queue/history view, single-asset
  skip, keyboard shortcuts, or pre-submit duplicate check beyond a warning.
- **RC10**: pacstall "Install" still tracks and installs immediately with no
  options dialog or confirmation.
- **RC12**: `openExternal` host allowlist is unchanged (GitHub/SourceForge
  only); tracked direct download hosts cannot be opened in the browser.
- **RC13**: version probes are Linux-only (`dpkg`/`rpm`/`which`/`flatpak`/
  `pacstall`); on macOS/Windows every probe returns `null`.
- **Already-tracked repository** (`handleAddToList`): the "Add to list"
  action tracks with minimal metadata (`repoOwner`/`repoName`/`displayName`
  only), dropping filter/tag-prefix/arch/prerelease/launch/package/install-type
  defaults. Use **Add & install** to collect metadata.
- **Deb re-resolve redirect limitation**: a redirect target that is not HTTPS
  or carries credentials is discarded (`resolvedUrl` stays `null`) and the
  original pinned URL is used; the bytes are still validated before download.

## Restricted networks

`pnpm install` downloads the Electron runtime from GitHub Releases. On networks
where GitHub is unreachable, point the downloader at a mirror and, if the
connection is intercepted by a TLS proxy, trust its CA:

```bash
export ELECTRON_MIRROR=https://cdn.npmmirror.com/binaries/electron/
export NODE_EXTRA_CA_CERTS=/path/to/proxy-ca.pem   # only if a TLS proxy is in use
pnpm install
```

## License

MIT © 2024 PlebOne. See [LICENSE](./LICENSE).
