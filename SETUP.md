# One-Tap Drive Sync — Setup & User Guide

**One-Tap Drive Sync** is a 100% free, zero-server, cross-platform Obsidian Community Plugin that syncs your vault directly with your own Google Drive using your own free Google Cloud OAuth credentials.

- **Zero developer servers:** Every network request goes directly from Obsidian to Google (`oauth2.googleapis.com` and `www.googleapis.com`).
- **Privacy by design:** Uses only Google's non-sensitive `drive.file` scope, isolating everything inside `ObsidianSync/<VaultName>/`. The plugin cannot read, list, modify, or delete any other file in your Google Drive.
- **Portable version history:** Every edit and conflict is compressed and stored in `.sync-history/` right inside your vault so history travels across devices and survives Gmail account switches.

---

## Part 1: Create Your Free Google Cloud Credentials (One-Time, ~5 Minutes)

> **No credit card or billing account is required.** Google Cloud OAuth & the Google Drive API are free for personal usage quotas.

### Step 1: Create a Brand-New Google Cloud Project
> **Important:** Always create a **brand-new, dedicated project** for Obsidian sync. Do **not** reuse an old Firebase or web app project that already has OAuth **App domain** or `docs.google.com` entries in Branding—reusing an existing project often triggers `Application home page must not be empty` and `Missing domain: google.com` errors.

1. Open the [Google Cloud Console](https://console.cloud.google.com/) and sign in with your Google account.
2. Click the project selector dropdown in the top bar and click **New Project**.
3. Name it something clear (for example, `Obsidian Drive Sync`) and click **Create** (leave Organization as *No organization* if asked).
4. Make sure your newly created project is selected in the top bar project dropdown.

### Step 2: Enable the Google Drive API
1. Use the top search bar (`Search (/) for resources, docs, products, and more`) to search for **Google Drive API**.
2. Click **Google Drive API**, then click **Enable**.

### Step 3: Initialize Google Auth Platform & Branding
1. Open **☰ → Google Auth Platform → Overview** (or search **Google Auth Platform** in the top bar).
2. If you see *"Google Auth Platform not configured yet"*, click **Get started** and complete the quick wizard:
   - **App Information:** Enter **App name** (`One-Tap Drive Sync`) and choose your Gmail for **User support email**.
   - **Audience:** Select **External**.
   - **Contact Information:** Enter your Gmail address.
   - **Finish:** Accept the Google API Services User Data Policy and click **Create**.
3. Open **Branding** in the **Google Auth Platform** left sidebar (`Overview` → `Branding` → `Audience` → `Clients` → `Data Access` → `Verification Center` → `Settings`):
   - **App information:** Confirm **App name** (`One-Tap Drive Sync`) and **User support email** (your Gmail).
   - **App logo:** **Leave this blank (do NOT upload a logo).** As Google notes on this screen, uploading a logo forces verification requirements once you publish out of Testing mode.
   - **App domain & Authorized domains:**
     - Google Auth Platform requires **Application home page** and **Authorized domains** whenever **In production** is active (or when a privacy link is filled in). Fill them out for free with zero servers:
       - **Application home page:** Enter your GitHub repository or GitHub Pages URL (e.g., `https://github.com/<your-username>/one-tap-drive-sync` or `https://<your-username>.github.io/one-tap-drive-sync/`).
       - **Application privacy policy link:** Enter a public link to your privacy note—either on GitHub (e.g., `https://github.com/<your-username>/one-tap-drive-sync/blob/main/PRIVACY.md` or your GitHub URL) or a public Google Doc (`https://docs.google.com/document/d/...`).
       - **Authorized domains:** Click **+ Add domain** and add **`github.com`** (and **`github.io`** if using GitHub Pages), plus **`google.com`** if your privacy policy URL uses `docs.google.com` (this satisfies Google's `Missing domain: google.com` check).
   - **Developer contact information** (at the bottom): Enter your Gmail address, then click **Save**.
   - **Right-hand "Verification status" panel:** Ignore *"Your branding needs to be verified before it can be shown to users."* and **do NOT click `Verify branding`**.

### Step 4: Set Publishing Status to External → In production under Audience
> **Why this matters:** In **Testing** mode, Google expires OAuth refresh tokens every **7 days**, forcing you to sign in again every week. Setting Publishing status to **In production** keeps your refresh tokens working indefinitely without weekly sign-outs!

1. In the **Google Auth Platform** left sidebar, click **Audience**.
2. Confirm **User type** is **External**.
3. Under **Publishing status**, click **Publish app** and confirm switching to **In production**.
4. **Do NOT submit in Verification Center:** Leave **Verification Center** untouched—you do not need Google verification for your own personal project. When signing in the first time, Google may display *"Google hasn't verified this app"*—simply click **Advanced → Go to One-Tap Drive Sync (unsafe)** → **Continue**.
5. *(Optional zero-domain fallback: if you prefer not to enter any App domain URLs, you may leave **Audience** in **Testing** and add your Gmail under **Test users**; the plugin preserves your credentials and Drive mappings and will prompt a 1-tap **Sign in with Google** renewal every 7 days when the Testing token expires.)*

### Step 5: Add Only the `drive.file` Scope under Data Access
1. In the **Google Auth Platform** left sidebar, click **Data Access**.
2. Click **Add or remove scopes**.
3. Filter for `drive.file` and check ONLY:
   - **`https://www.googleapis.com/auth/drive.file`** (*"See, edit, create, and delete only the specific Google Drive files you use with this app"*).
4. **Do NOT add** `drive`, `drive.readonly`, or `drive.metadata`.
5. Click **Update**, then click **Save** at the bottom of the **Data Access** page.

### Step 6: Create a "TVs and Limited Input devices" Client under Clients
1. In the **Google Auth Platform** left sidebar, click **Clients**.
2. Click **+ Create client**.
3. Under **Application type**, select **TVs and Limited Input devices**.
   - *(This flow requires zero redirect URIs, zero localhost servers, and works identically on desktop and mobile!)*
4. Give it a name (e.g., `Obsidian Sync`) and click **Create**.
5. Copy both values shown in the dialog:
   - **Client ID** (looks like `123456789-xxxx.apps.googleusercontent.com`)
   - **Client Secret** (looks like `GOCSPX-...`)

> Keep these two values handy—you will paste them into Obsidian once per device. You can reuse the **same** Client ID and Client Secret on all of your devices (Linux, Windows, macOS, Android, iOS).
> *(Note: **Google Auth Platform → Overview** displays your free daily **OAuth token grant rate** limit—10,000 grants/day by default. If your console displays the legacy **APIs & Services** layout instead, **Branding/Audience/Data Access** correspond to **OAuth consent screen**, and **Clients** corresponds to **Credentials**.)*

---

## Part 2: Install the Plugin (`main.js`, `manifest.json`, `styles.css`)

If you downloaded a release (or built locally with `npm install && npm run build`), you need three files:
- `main.js`
- `manifest.json`
- `styles.css`

Inside your Obsidian vault folder, locate (or create) the plugin directory:

```text
<YourVaultFolder>/.obsidian/plugins/one-tap-drive-sync/
```

Copy `main.js`, `manifest.json`, and `styles.css` directly into that folder.

### Where to Find Your Vault Folder by Platform

- **Linux:**
  - Open your vault folder in your file manager (or terminal), e.g. `~/Documents/MyVault/.obsidian/plugins/one-tap-drive-sync/`.
  - Press `Ctrl + H` in most Linux file managers to show hidden `.obsidian` folders.
- **Windows:**
  - Open File Explorer to your vault folder, e.g. `C:\Users\<You>\Documents\MyVault\.obsidian\plugins\one-tap-drive-sync\`.
  - In File Explorer, click **View → Show → Hidden items** if `.obsidian` is hidden.
- **macOS:**
  - Open Finder to your vault folder, e.g. `~/Documents/MyVault/.obsidian/plugins/one-tap-drive-sync/`.
  - Press `Cmd + Shift + .` (Period) in Finder to toggle hidden `.obsidian` folders.
- **Android (and iOS):**
  - Copy the `one-tap-drive-sync` folder (containing `main.js`, `manifest.json`, and `styles.css`) into `<YourVaultFolder>/.obsidian/plugins/one-tap-drive-sync/` using your device's file manager (e.g., *Files* / *Material Files* on Android with "Show hidden files" enabled, or via USB/ADB/cloud transfer into the vault folder).
  - *(Note: On Obsidian mobile, you can also open Settings → Community plugins → folder icon / verify community plugins are enabled.)*

### Enable the Plugin in Obsidian
1. Open Obsidian and open your vault.
2. Go to **Settings → Community plugins**.
3. If Restricted mode is on, click **Turn on community plugins**.
4. Find **One-Tap Drive Sync** in the Installed plugins list and toggle it **On**.

---

## Part 3: Sign In with Gmail

1. On first launch, the **Connect Google Drive** onboarding modal opens automatically (or open **Settings → One-Tap Drive Sync → Sign in with Google**).
2. Paste your **Google OAuth Client ID** and **Google OAuth Client Secret**.
   - *(These credentials and your OAuth tokens are stored strictly in device-local `window.localStorage`, never inside your vault files or `data.json`.)*
3. Click **Sign in with Google**.
4. A verification code (for example, `ABCD-EFGH`) will appear. Click **Copy Code & Open Google Sign-In**.
5. In the browser tab that opens (`https://www.google.com/device`), paste the code, choose your Gmail account, and approve the `drive.file` permission.
   - *(If Google shows the "Google hasn't verified this app" screen for your personal project, click **Advanced → Go to One-Tap Drive Sync (unsafe)** → **Continue**.)*
6. Return to Obsidian—the plugin automatically finishes signing in and creates `ObsidianSync/<VaultName>/` in your Google Drive along with a `_READ_ME.txt` notice.

### Important Note About `drive.file` Isolation
Because the plugin uses only the `drive.file` scope, it can **only see files and folders it created itself**. Files you manually upload or drag-and-drop into `ObsidianSync/<VaultName>/` via the Google Drive website or Google Drive mobile app will **not** appear in Obsidian.

---

## Part 4: Daily Usage & Conflict Resolution

- **Startup Sync Gate:** Whenever you open Obsidian while signed in, editors lock briefly read-only while checking Google Drive deltas (`changes.list`). If you are offline or the check exceeds 8 seconds, click **Continue Offline** to edit immediately; offline edits are flagged for a full 3-way check next time you sync.
- **One-Tap Sync Button:** Click the cloud icon in the left ribbon (or bottom toolbar on mobile), or run **Sync Now** from the Command Palette:
  - **Cloud + Check:** Synced
  - **Spinning Arrows:** Syncing
  - **Amber Dot:** Unsynced local changes
  - **Cloud Slash:** Offline
  - **Warning Badge + Count:** Unresolved conflict(s) pending review
- **Desktop Close Guard:** Closing Obsidian desktop with unsaved/unsynced changes automatically pauses closing, flushes open editors, pushes changes to Drive, and closes cleanly once synced (with **Close Anyway (Skip Sync)** and **Cancel** buttons always available).
- **Version History & Conflict Diff Modal:** Right-click any file (**View Drive Version History**), click the conflict badge, or run **View Drive Version History** from the Command Palette to inspect the chronological timeline, view color-coded line diffs against the common ancestor, and choose **Keep Local**, **Keep Remote**, **Restore Selected Version**, or **Manual Merge**.

---

## Part 5: Switching Gmail Accounts Later

Your notes and `.sync-history/` version history are completely decoupled from your Google account:

1. Open **Settings → One-Tap Drive Sync**.
2. Click **Switch Google Account**.
   - This clears only your device-local OAuth tokens, Drive `fileId` mappings, and `startPageToken`.
   - **Zero local notes and zero `.sync-history/` snapshots are deleted.**
3. *(Optional)* If you created a new Google Cloud project under your new Gmail, update your **Client ID** and **Client Secret** in the modal; otherwise keep your existing credentials.
4. Click **Sign in with Google** and authorize with your new Gmail account.
5. Click **Sync Now** on your primary device—`ObsidianSync/<VaultName>/` is created cleanly in the new Google Drive and all notes plus `.sync-history/` are uploaded.
6. On your **secondary devices** (laptop, phone, tablet):
   - Open **Settings → One-Tap Drive Sync → Switch Google Account** and sign into the same new Gmail account.
   - Click **Sync Now**. Unchanged local files match the new Drive files by **SHA-256 hash** and link cleanly without creating duplicates!

---

## Building From Source (Developers)

```bash
npm install
npm test
npm run build
```

This runs the Vitest unit test suite, verifies TypeScript types with zero errors, and compiles the production `main.js` bundle via `esbuild`.
