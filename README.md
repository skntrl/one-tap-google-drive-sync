# One-Tap Google Drive Sync for Obsidian

A free, zero-server, open-source Obsidian plugin that syncs your vault across desktop and mobile through an isolated folder (`ObsidianSync/<VaultName>/`) in your own Google Drive.

## Features
- **One-Tap Sync & Startup Gate:** Pulls remote changes before editing to reduce conflicts, with an offline fallback when disconnected.
- **Desktop Close Protection:** Warns and syncs unsaved edits automatically before closing Obsidian on desktop.
- **Built-In Snapshot History:** Stores compressed content-addressed revisions inside `.sync-history/` with a built-in diff and conflict resolver.
- **Bring Your Own Free Google Credentials:** Uses OAuth 2.0 Device Flow with the non-sensitive `drive.file` scope—no servers, subscriptions, or third-party relays.

See [SETUP.md](./SETUP.md) for step-by-step setup instructions.
