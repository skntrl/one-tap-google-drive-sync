import { App, Notice, Plugin, PluginSettingTab, Setting } from 'obsidian';
import { DeviceAuthService } from '../auth/deviceAuth';
import { SyncService } from '../sync/syncService';
import { AutoSyncInterval, HistoryRetention, PluginSettings } from '../types';
import { DRIVE_ROOT_FOLDER, sanitizeDriveFolderName } from '../utils/paths';
import { LocalStorageStore } from '../utils/storage';
import { OnboardingModal } from './OnboardingModal';

export interface SettingsTabHost {
  settings: PluginSettings;
  saveSettings: () => Promise<void>;
  onSettingsUpdated: () => void;
  openOnboardingModal: (isAccountSwitch?: boolean) => void;
  openHistoryDiffModal: () => void;
}

export class OneTapDriveSyncSettingTab extends PluginSettingTab {
  private showSecret = false;

  constructor(
    app: App,
    plugin: Plugin,
    private readonly auth: DeviceAuthService,
    private readonly store: LocalStorageStore,
    private readonly syncService: SyncService,
    private readonly host: SettingsTabHost
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl('h2', { text: 'One-Tap Google Drive Sync Settings' });

    const syncState = this.store.getSyncState();
    const creds = this.auth.getCredentials() ?? { clientId: '', clientSecret: '' };
    const isSignedIn = this.auth.isSignedIn();
    const driveFolder = `${DRIVE_ROOT_FOLDER}/${sanitizeDriveFolderName(this.app.vault.getName())}/`;

    // Account & Connection Section
    containerEl.createEl('h3', { text: 'Google Drive Account & OAuth Credentials' });

    const helperNote = containerEl.createDiv({ cls: 'otds-info-banner' });
    helperNote.createEl('p', {
      text: "Create a free 'TVs and Limited Input devices' OAuth client in Google Cloud Console—no credit card or domain needed.",
    });

    const vaultReminder = containerEl.createDiv({ cls: 'otds-vault-reminder' });
    vaultReminder.createEl('strong', { text: 'Vault Name Rule: ' });
    vaultReminder.appendText(
      `Every device must use the exact same Obsidian vault name (including capital letters) so they connect to `
    );
    vaultReminder.createEl('code', { text: driveFolder });
    vaultReminder.appendText(' in Google Drive.');

    const hasExistingSessionData = Boolean(
      creds.clientId && creds.clientSecret && (syncState.lastSyncAt || Object.keys(syncState.manifest).length > 0)
    );

    const statusSetting = new Setting(containerEl)
      .setName('Connection Status')
      .setDesc(
        isSignedIn
          ? `Connected · Isolated Drive folder: ${driveFolder}${
              syncState.lastSyncAt
                ? ` · Last synced: ${new Date(syncState.lastSyncAt).toLocaleString()}`
                : ''
            }`
          : hasExistingSessionData
            ? 'Session expired or signed out. Your Client ID/Secret and local vault sync mappings are preserved — click Sign in with Google to reconnect.'
            : 'Not signed in. Enter your free Google Cloud OAuth credentials and click Sign in with Google.'
      );

    statusSetting.addButton((btn) =>
      btn
        .setButtonText(isSignedIn ? 'Sync Now' : 'Sign in with Google')
        .setCta()
        .onClick(async () => {
          if (isSignedIn) {
            const res = await this.syncService.runSync('manual');
            new Notice(res.success ? 'Drive sync complete!' : res.error || 'Sync failed.');
            this.display();
          } else {
            this.host.openOnboardingModal(false);
          }
        })
    );

    if (isSignedIn) {
      statusSetting.addButton((btn) =>
        btn.setButtonText('Switch Google Account').onClick(() => {
          this.auth.signOut(true);
          this.syncService.markForceFullCheckNextSync();
          new Notice(
            'Cleared local Google session & Drive file ID mappings. Your notes and .sync-history/ are intact.'
          );
          this.display();
          this.host.openOnboardingModal(true);
        })
      );
    }

    new Setting(containerEl)
      .setName('Google OAuth Client ID')
      .setDesc(
        'From your own free Google Cloud project ("TVs and Limited Input devices" client). Stored in localStorage only.'
      )
      .addText((text) =>
        text
          .setPlaceholder('123456789-xxxx.apps.googleusercontent.com')
          .setValue(creds.clientId)
          .onChange((val) => {
            const current = this.auth.getCredentials() ?? { clientId: '', clientSecret: '' };
            this.auth.saveCredentials({ ...current, clientId: val.trim() });
          })
      );

    const secretSetting = new Setting(containerEl)
      .setName('Google OAuth Client Secret')
      .setDesc('Stored strictly in device-local window.localStorage (never inside the vault or data.json).');

    let secretInputEl: HTMLInputElement | null = null;
    secretSetting
      .addText((text) => {
        secretInputEl = text.inputEl;
        text.inputEl.type = this.showSecret ? 'text' : 'password';
        text
          .setPlaceholder('GOCSPX-...')
          .setValue(creds.clientSecret)
          .onChange((val) => {
            const current = this.auth.getCredentials() ?? { clientId: '', clientSecret: '' };
            this.auth.saveCredentials({ ...current, clientSecret: val.trim() });
          });
      })
      .addExtraButton((btn) =>
        btn
          .setIcon('eye')
          .setTooltip('Show or hide Client Secret')
          .onClick(() => {
            this.showSecret = !this.showSecret;
            if (secretInputEl) {
              secretInputEl.type = this.showSecret ? 'text' : 'password';
            }
          })
      );

    new Setting(containerEl)
      .setName('Device Name')
      .setDesc('Recorded in .sync-history/ snapshots to identify edits from this device.')
      .addText((text) =>
        text
          .setPlaceholder('My Laptop')
          .setValue(syncState.deviceName)
          .onChange((val) => {
            const latest = this.store.getSyncState();
            latest.deviceName = val.trim() || 'Obsidian Device';
            this.store.setSyncState(latest);
          })
      );

    // Sync Behavior Section
    containerEl.createEl('h3', { text: 'Sync Behavior & Vault Isolation' });

    new Setting(containerEl)
      .setName('Debounced Idle Auto-Sync')
      .setDesc('Optionally sync automatically after you pause typing.')
      .addDropdown((dd) =>
        dd
          .addOption('off', 'Off (Manual & Close Guard only)')
          .addOption('15s', '15 seconds after typing stops')
          .addOption('30s', '30 seconds after typing stops')
          .addOption('2m', '2 minutes after typing stops')
          .setValue(this.host.settings.autoSyncInterval)
          .onChange(async (val) => {
            this.host.settings.autoSyncInterval = val as AutoSyncInterval;
            await this.host.saveSettings();
            this.host.onSettingsUpdated();
          })
      );

    new Setting(containerEl)
      .setName('Sync .obsidian/ Themes, Snippets & Other Plugins')
      .setDesc(
        'OFF by default. When enabled, workspace.json, workspace-mobile.json, and plugins/one-tap-drive-sync/ remain permanently excluded.'
      )
      .addToggle((toggle) =>
        toggle.setValue(this.host.settings.syncObsidianConfig).onChange(async (val) => {
          this.host.settings.syncObsidianConfig = val;
          await this.host.saveSettings();
          this.host.onSettingsUpdated();
        })
      );

    // Version History & Conflicts Section
    containerEl.createEl('h3', { text: 'Portable Version History & Conflicts' });

    new Setting(containerEl)
      .setName('History Retention (.sync-history/)')
      .setDesc('Unresolved conflict snapshots are always retained regardless of this setting.')
      .addDropdown((dd) =>
        dd
          .addOption('50', 'Keep last 50 versions per file')
          .addOption('90d', 'Keep 90 days')
          .addOption('forever', 'Keep Forever')
          .setValue(this.host.settings.historyRetention)
          .onChange(async (val) => {
            this.host.settings.historyRetention = val as HistoryRetention;
            await this.host.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Create .conflict Copy File on Conflict')
      .setDesc(
        'OFF by default (keeps your current device file active and shows conflicts in the Diff Modal). Enable to also write <name>.conflict-YYYYMMDD-HHmmss.<ext>.'
      )
      .addToggle((toggle) =>
        toggle.setValue(this.host.settings.createConflictCopy).onChange(async (val) => {
          this.host.settings.createConflictCopy = val;
          await this.host.saveSettings();
        })
      );

    const statusSnapshot = this.syncService.getStatusSnapshot();
    new Setting(containerEl)
      .setName('Version History & Conflict Resolution')
      .setDesc(
        statusSnapshot.conflictCount > 0
          ? `${statusSnapshot.conflictCount} unresolved conflict(s) pending resolution.`
          : 'Browse compressed snapshots, inspect diffs, or restore previous revisions.'
      )
      .addButton((btn) =>
        btn.setButtonText('Open Version History & Conflicts').onClick(() => {
          this.host.openHistoryDiffModal();
        })
      );

    new Setting(containerEl)
      .setName('Force Full 3-Way Check on Next Sync')
      .setDesc('Clears cached change page token so the next sync re-scans all files in ObsidianSync/<VaultName>/.')
      .addButton((btn) =>
        btn.setButtonText('Reset Change Token').onClick(() => {
          const st = this.store.getSyncState();
          st.startPageToken = null;
          this.store.setSyncState(st);
          this.syncService.markForceFullCheckNextSync();
          new Notice('Next sync will run a full 3-way vault check.');
        })
      );
  }
}

export { OnboardingModal };
