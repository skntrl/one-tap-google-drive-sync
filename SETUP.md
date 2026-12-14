# Easy Setup Guide — One-Tap Google Drive Sync

Welcome! This guide walks you through setting up **One-Tap Google Drive Sync** step by step in plain English. Even if you have never touched Google Cloud Console before, just follow one box at a time and you will be syncing in minutes.

---

> ### What You Need
> - **Cost:** **$0 forever** (Google Cloud Console does **not** ask for a credit card or billing account for Google Drive!)
> - **Domain or website:** **None required** (you will just paste a free GitHub link)
> - **Time needed:** **About 10 minutes once**, then **1 tap** to sync forever

---

## Part 1: Get Your Free Google Key (5 Minutes, Do Once)

Think of this step like making your own private house key for Google Drive so nobody else's server ever touches your notes. You only do this **once**, and you can reuse the exact same **Client ID** and **Client Secret** on your computer, laptop, and phone!

### Step 1 — Create a Free Google Cloud Project
1. Open [console.cloud.google.com](https://console.cloud.google.com/) in your browser and sign in with your Gmail account.
2. Click the project dropdown button at the very top-left (next to **Google Cloud**) and click **New Project**.
3. Type `Obsidian Sync` for the **Project name** and click **Create** (leave Organization as *No organization* if asked).
4. Make sure `Obsidian Sync` is selected in that top-left project dropdown.
5. Click the big search bar at the top, type **Google Drive API**, click **Google Drive API**, and click the blue **Enable** button.

> **How to Check It Worked:** After a few seconds, the page shows **API Enabled** (or a **Disable API** button) for Google Drive API, and the top-left bar says `Obsidian Sync`.

---

### Step 2 — Fill Out Branding (No Custom Domain Needed)
1. Click the **☰** menu at the top-left (or use the top search bar) and go to **Google Auth Platform → Overview**.
   - If you see a **"Get started"** button, click it, type `One-Tap Google Drive Sync` for App name, choose your Gmail, pick **External**, enter your Gmail for Contact Information, agree, and click **Create**.
2. In the left sidebar under **Google Auth Platform**, click **Branding**.
3. Fill in these fields:
   - **App name:** `One-Tap Google Drive Sync`
   - **User support email:** pick your Gmail address from the dropdown.
   - **App logo:** **Leave this completely blank** (do not upload an image).
   - **Application home page:** paste:
     ```text
     https://github.com/skntrl/one-tap-google-drive-sync
     ```
     *(If you forked this repo to your own GitHub account, you can paste your own GitHub repo link instead.)*
   - **Application privacy policy link:** paste:
     ```text
     https://github.com/skntrl/one-tap-google-drive-sync/blob/main/PRIVACY.md
     ```
     *(Or your own fork's `PRIVACY.md` link.)*
   - **Authorized domains:** click **+ Add domain**, type `github.com`, and press Enter.
   - **Developer contact information** (at the bottom): type your Gmail address.
4. Click **Save** at the bottom.
5. **Ignore the box on the right** that says *"Your branding needs to be verified before it can be shown to users"* and **do NOT click `Verify branding`**.

> **How to Check It Worked:** You see a green "Saved" message (or **Save** becomes grayed out) with zero red errors on the page.

---

### Step 3 — Set Audience to "In Production" (Stops Weekly Logouts)
1. In the left sidebar under **Google Auth Platform**, click **Audience**.
2. Make sure **User type** is set to **External** and save if asked.
3. Under **Publishing status**, click **Publish app** and confirm.
4. **Publishing status** should now say **In production**.

> **Why we do this:** If you leave it in "Testing", Google logs you out every 7 days. Switching to **In production** stops those weekly logouts—and because this key is only for you, you do **not** need to verify your brand!

> **How to Check It Worked:** Under **Audience → Publishing status**, you see **In production**.

---

### Step 4 — Lock Permissions to Only Your Obsidian Folder
1. In the left sidebar under **Google Auth Platform**, click **Data Access**.
2. Click **Add or remove scopes**.
3. In the filter box, type `drive.file`.
   - *Tip: If `drive.file` does not appear when you type it in the filter box, refresh the browser page once so Google loads the newly enabled Drive API scopes.*
4. Check **ONLY** the box for:
   - `https://www.googleapis.com/auth/drive.file` (*"See, edit, create, and delete only the specific Google Drive files you use with this app"*).
   - **Do NOT check** any other Drive permission (`drive`, `drive.readonly`, or `drive.metadata`).
5. Click **Update**, then scroll down and click **Save**.

> **Why this keeps your Drive safe:** The `drive.file` permission guarantees this plugin can **only** touch its own `ObsidianSync` folder. It is technically impossible for it to read, change, or delete any of your other Google Drive photos, schoolwork, or documents!

> **How to Check It Worked:** Under **Data Access → Your non-sensitive scopes**, you see `.../auth/drive.file` listed.

---

### Step 5 — Create Your Client ID and Client Secret
1. In the left sidebar under **Google Auth Platform**, click **Clients**.
2. Click **+ Create client**.
3. Set **Application type** to **TVs and Limited Input devices**.
4. Leave **"Use this client for an AI-powered agent"** **unchecked**.
5. Give it any name (like `My Obsidian Sync`) and click **Create**.
6. A popup shows two important keys—copy and save both somewhere safe (like a text note):
   - **Client ID** (ends in `.apps.googleusercontent.com`)
   - **Client Secret** (starts with `GOCSPX-`)

> **Important Wait Tip:** Google can sometimes take **up to 5 minutes** to turn on a brand-new key. If sign-in gives an `invalid_client` error right away, wait 5 minutes and try again!

> **How to Check It Worked:** You see your new client listed under **Clients**, and you have both your **Client ID** and **Client Secret** copied down.

---

## Part 2: Install and Connect on Your Computer (Linux / Windows / macOS)

### Step 1 — Download the 3 Plugin Files
1. Open [https://github.com/skntrl/one-tap-google-drive-sync/releases/latest](https://github.com/skntrl/one-tap-google-drive-sync/releases/latest).
2. Download these **3 exact files**:
   - `main.js`
   - `manifest.json`
   - `styles.css`

> **How to Check It Worked:** You see `main.js`, `manifest.json`, and `styles.css` inside your computer's **Downloads** folder.

---

### Step 2 — Put the 3 Files into Your Vault's Hidden `.obsidian` Folder
1. Find where your Obsidian vault lives on your computer:
   - Open Obsidian → click the **vault switcher icon** (bottom-left) → **Manage vaults...** → look at the folder path shown under your vault name.
   - **Quick shortcut:** Inside Obsidian, open **Settings → Community plugins**, and click the tiny **folder icon** next to **Installed plugins**—that opens your `.obsidian/plugins/` folder automatically!
2. If you are opening the vault folder manually in your file manager, show hidden folders so you can see `.obsidian`:
   - **Linux:** press `Ctrl + H`
   - **Windows:** click **View → Show → Hidden items** (or press `Ctrl + H` in supported file managers)
   - **macOS:** press `Cmd + Shift + .` (Command + Shift + Period)
3. Inside `.obsidian/plugins/`, create a new folder named **exactly**:
   ```text
   one-tap-drive-sync
   ```
4. Copy `main.js`, `manifest.json`, and `styles.css` **directly inside** that folder:
   ```text
   <YourVaultFolder>/.obsidian/plugins/one-tap-drive-sync/
   ├── main.js
   ├── manifest.json
   └── styles.css
   ```
   > **Watch out!** Do **not** put them inside an extra nested folder (like `one-tap-drive-sync/one-tap-drive-sync/main.js`). The 3 files must sit directly inside `one-tap-drive-sync/`.

> **How to Check It Worked:** Opening `<YourVaultFolder>/.obsidian/plugins/one-tap-drive-sync/` shows all 3 files sitting right next to each other.

---

### Step 3 — Turn On the Plugin & Sign In
1. In Obsidian, open **Settings → Community plugins**.
2. Click **Turn on community plugins** (turns off **Restricted mode**).
3. Click the **Reload plugins** button (circular arrow icon next to **Installed plugins**).
4. Find **One-Tap Google Drive Sync** and switch its toggle **ON**.
5. The sign-in window opens automatically (or open **Settings → One-Tap Google Drive Sync**).
6. Paste your **Client ID** and **Client Secret**, then click **Sign in with Google**.
7. A short code appears! Click **Copy Code & Open google.com/device** (or open [https://www.google.com/device](https://www.google.com/device) in your browser).
8. Paste the code, pick your Gmail account, and if Google shows *"Google hasn't verified this app"*, click **Advanced** (bottom-left) → **Go to One-Tap Drive Sync (unsafe)** → **Continue** (Google labels all personal unverified projects 'unsafe' by default—this is normal because you created this key yourself).
9. Go back to Obsidian (it finishes signing in automatically) and press the cloud **Sync** button on the left ribbon!

> **How to Check It Worked:** Open [drive.google.com](https://drive.google.com) in your browser. You should see a new folder called **`ObsidianSync/<YourVaultName>`** containing your notes and a `_READ_ME.txt` file!

---

## Part 3: Install and Connect on Your Android Phone (and iPhone/iPad)

> ### Important Rule First!
> Make sure the vault on your phone has the **EXACT SAME NAME** (same spelling and same capital letters!) as the vault on your computer—for example, `MyNotes` and `MyNotes`, **not** `MyNotes` and `mynotes`. That way both devices connect to the same `ObsidianSync/<YourVaultName>/` folder in Google Drive.

### Step 1 — Create an Empty Vault in Obsidian on Your Phone First
1. Open the Obsidian app on your phone.
2. Tap **Create new vault**.
3. Type the **exact same vault name** (matching capital letters, e.g., `MyNotes`) as your computer vault.
4. Choose **Device storage** (or a local folder on your phone) and tap **Create**.
   - Doing this first makes Obsidian create both your vault folder and the hidden `.obsidian` folder automatically!

> **How to Check It Worked:** Your new empty vault opens in Obsidian on your phone with the exact same name as your computer vault.

---

### Step 2 — Download the 3 Plugin Files on Your Phone
1. Open [https://github.com/skntrl/one-tap-google-drive-sync/releases/latest](https://github.com/skntrl/one-tap-google-drive-sync/releases/latest) in your phone's browser (Chrome, Firefox, Safari).
2. Tap and download `main.js`, `manifest.json`, and `styles.css`.
3. Check the filenames in your downloads—make sure your browser did **not** add `.txt` to the end (if you see `manifest.json.txt` or `main.js.txt`, rename it back to `manifest.json` or `main.js`).

> **How to Check It Worked:** All 3 files appear in your phone's **Downloads** folder with exact names `main.js`, `manifest.json`, and `styles.css`.

---

### Step 3 — Move the 3 Files into `.obsidian/plugins/one-tap-drive-sync/`
- **On Android:** Google's built-in **Files** app hides folders starting with a dot like `.obsidian`.
  1. Install **Material Files** (free, open source on Play Store / F-Droid) or open **Samsung My Files** and turn ON **Show hidden system files** in its settings.
  2. Open your phone's Obsidian vault folder (for example `Documents/MyNotes/`).
  3. Open `.obsidian` → `plugins` (create `plugins` if needed) → create a folder named `one-tap-drive-sync`.
  4. Move `main.js`, `manifest.json`, and `styles.css` directly into `<YourPhoneVault>/.obsidian/plugins/one-tap-drive-sync/`.
- **On iPhone / iPad:** Apple's built-in **Files** app can hide dot-folders like `.obsidian`, so copy the 3 files into `<YourVaultName>/.obsidian/plugins/one-tap-drive-sync/` using a computer/Mac Finder (via USB cable) or a third-party iOS file manager app that displays hidden dot-folders.

> **How to Check It Worked:** Inside `<YourPhoneVault>/.obsidian/plugins/one-tap-drive-sync/`, you can see `main.js`, `manifest.json`, and `styles.css`.

---

### Step 4 — Enable & Sign In on Mobile
1. Open the Obsidian app on your phone and open your vault (same exact name as your computer!).
2. Tap **Settings** (gear icon) → **Community plugins**.
3. Turn off **Restricted mode** (**Turn on community plugins**), then tap the **Reload plugins** button.
4. Toggle **One-Tap Google Drive Sync** **ON**.
5. Paste the **exact same Client ID and Client Secret** you used on your computer, tap **Sign in with Google**, tap **Copy Code & Open google.com/device**, and paste the code at [https://www.google.com/device](https://www.google.com/device).
6. If Google shows *"Google hasn't verified this app"*, click **Advanced** (bottom-left) → **Go to One-Tap Drive Sync (unsafe)** → **Continue** (Google labels all personal unverified projects 'unsafe' by default—this is normal because you created this key yourself).
7. Return to Obsidian and tap the **Sync** button!

> **How to Check It Worked:** Your notes from your computer appear inside Obsidian on your phone within seconds!

---

## Part 4: Everyday Features & Switching Gmail Accounts Later

Once you're set up, syncing works quietly in the background:

1. **Automatic Sync When Opening Obsidian (+ Continue Offline):**
   - Every time you open Obsidian, it quickly checks Google Drive for changes before letting you edit stale notes.
   - If you have no internet (like on a plane or train) or it takes longer than 8 seconds, a **Continue Offline** button appears so you are never locked out of your notes. Any offline edits are checked cleanly the next time you sync online.
2. **One-Tap Sync Button Anytime:**
   - Tap the cloud icon in the sidebar/ribbon (or run **Sync Now** from the Command Palette) anytime:
     - **Cloud + Check:** Everything is synced
     - **Spinning Arrows:** Syncing right now
     - **Amber Dot:** You have local edits waiting to sync
     - **Cloud Slash:** Offline
     - **Warning Badge + Number:** A conflict needs your attention
3. **Desktop Red `✕` Close Guard:**
   - On Windows, Linux, and macOS, if you click the red **`✕`** close button while you still have unsynced edits, Obsidian pauses closing, saves your open notes, pushes them to Google Drive automatically, and closes cleanly once synced! (**Close Anyway (Skip Sync)** and **Cancel** buttons are always right there if you're offline.)
4. **View Old Versions & Resolve Conflicts Anytime:**
   - Right-click any note and pick **View Drive Version History** (or click the conflict warning badge). Every revision is compressed in `.sync-history/` right inside your vault. You can compare color-coded line diffs and pick **Keep Local**, **Keep Remote**, **Restore Selected Version**, or **Manual Merge**.
5. **Switch to a New Gmail Account Later:**
   - Open **Settings → One-Tap Google Drive Sync → Switch Google Account**.
   - This clears only your local login token and Drive links—**zero notes and zero `.sync-history/` versions are deleted**. Sign in with your new Gmail, tap **Sync**, and on your other devices switch to the same new Gmail too (unchanged notes link by SHA-256 hash without duplicating!).

> **How to Check It Worked:** Edit a note on your phone, tap **Sync**, then open Obsidian on your computer—your phone's edit appears automatically, and right-clicking the note → **View Drive Version History** shows the saved revision!

---

## Part 5: Quick Fixes ("If Something Goes Wrong")

| Problem | Why It Happens & How to Fix It |
| --- | --- |
| **`Access blocked: This app has not completed the Google verification process`** | Either **Publishing status** is still set to **Testing** instead of **In production** (Part 1 Step 3), or an extra sensitive scope was checked under **Data Access** instead of **only** `.../auth/drive.file` (Part 1 Step 4). Fix both in Google Auth Platform, click **Save**, and try signing in again. |
| **`invalid_client` error right after creating Google keys** | Google Cloud takes up to **5 minutes** to activate a brand-new OAuth Client ID and Client Secret. Wait 5 minutes, double-check there are no extra spaces when pasting, and click **Sign in with Google** again. |
| **Plugin doesn't show up in Obsidian → Community plugins** | One of the 3 files is missing or nested inside an extra folder. Make sure `main.js`, `manifest.json`, and `styles.css` sit **directly** inside `<Vault>/.obsidian/plugins/one-tap-drive-sync/` and click **Reload plugins**. |
| **Computer and phone created two separate folders in Google Drive** | Your vault names had different spelling or capital letters (for example, `MyNotes` vs `mynotes`). Rename one vault so both devices match **letter-for-letter**, then tap **Sync**. |
| **Files I dragged into `ObsidianSync/` on drive.google.com don't appear in Obsidian** | This is expected! Because of the privacy-protecting `drive.file` permission, the plugin can **only** see files created by the plugin itself—never files uploaded manually via the Google Drive website. Always put files inside your Obsidian vault folder so the plugin uploads them. |
