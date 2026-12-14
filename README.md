# One-Tap Google Drive Sync

[![GitHub Latest Release](https://img.shields.io/github/v/release/skntrl/one-tap-google-drive-sync)](https://github.com/skntrl/one-tap-google-drive-sync/releases/latest)

**One-Tap Google Drive Sync** (`id: one-tap-drive-sync`, `isDesktopOnly: false`) is a 100% free, zero-server, cross-platform Obsidian Community Plugin that syncs your vault directly with Google Drive using your own free Google Cloud OAuth credentials.

## Highlights

- **100% Free & Zero Developer Servers:** No backend servers, no redirect URLs, and no hardcoded author keys. All requests go directly from Obsidian (`requestUrl`) to Google (`oauth2.googleapis.com` and `www.googleapis.com`).
- **Works Everywhere:** Authenticates via Google's official OAuth 2.0 Device Flow (`TVs and Limited Input devices`)—identical flow on **Linux, Windows, macOS, Android, and iOS**.
- **Privacy-First `drive.file` Isolation:** Requests only `https://www.googleapis.com/auth/drive.file`, storing everything inside `ObsidianSync/<VaultName>/`. The plugin cannot read, list, modify, or delete any other file in your Google Drive.
- **Sync-Before-Write Startup Gate & Close Guard:** Locks Markdown editors read-only via CodeMirror 6 `EditorState.readOnly` during startup delta checks (`changes.list`, with an 8-second **Continue Offline** escape hatch) and intercepts desktop window closing (`✕`) to flush and push unsynced edits before exit.
- **Portable Built-In Version History (`.sync-history/`):** Stores SHA-256 content-addressed gzip snapshots via Web `CompressionStream` / `DecompressionStream` and resolves conflicts anytime via a line-by-line diff viewer (**Keep Local**, **Keep Remote**, **Restore Selected Version**, or **Manual Merge**).
- **Seamless Gmail Account Switching:** Clears local tokens and Drive mappings via **Switch Google Account** without touching notes or `.sync-history/`, matching unchanged files by SHA-256 hash on secondary devices.

---

## Quick Start

1. Download `main.js`, `manifest.json`, and `styles.css` from the **[Latest GitHub Release](https://github.com/skntrl/one-tap-google-drive-sync/releases/latest)**.
2. Place all 3 files directly inside `<YourVault>/.obsidian/plugins/one-tap-drive-sync/`.
3. Follow the beginner-proof step-by-step walkthrough in **[SETUP.md](./SETUP.md)** to create your free Google Cloud key (takes ~5 minutes, no credit card or domain needed) and sign in across your computer and phone.

---

## Privacy

See [PRIVACY.md](./PRIVACY.md). Credentials, OAuth tokens, Drive `fileId` mappings, and `startPageToken` stay strictly in device-local `window.localStorage`—never inside your vault or `data.json`.

---

## Development & Building From Source

```bash
npm install
npm test
npm run build
```

- `npm test` runs the Vitest suite covering the 3-way diff matrix, path exclusions, `localStorage` isolation, `CompressionStream` round-trip & retention pruning, Device Flow polling & `401` refresh, and multi-device sync/conflict/account-switch integration tests.
- `npm run build` type-checks with `tsc -noEmit -skipLibCheck` and compiles `main.js` via `esbuild` (`platform: "browser"`, zero top-level Node `require()` calls).
