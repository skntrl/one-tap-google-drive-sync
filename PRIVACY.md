# Privacy Policy — One-Tap Google Drive Sync

**One-Tap Google Drive Sync** (`id: one-tap-drive-sync`) is a 100% open-source, zero-server Obsidian Community Plugin.

- **No developer servers:** The plugin has no backend servers, analytics, ads, or telemetry. Every network request goes directly from your device to Google's official endpoints (`oauth2.googleapis.com` and `www.googleapis.com`).
- **Your own credentials:** You create and control your own free Google Cloud OAuth Client ID and Client Secret.
- **Minimal Drive permission (`drive.file`):** The plugin requests only the `https://www.googleapis.com/auth/drive.file` scope. It can only read, write, and sync files inside the `ObsidianSync/<VaultName>/` folder it creates—it cannot see or access any other files in your Google Drive.
- **Device-local storage:** Your OAuth Client ID, Client Secret, access/refresh tokens, and Drive file ID mappings are stored locally on your device in Obsidian's `window.localStorage` and are never uploaded or shared with third parties.
