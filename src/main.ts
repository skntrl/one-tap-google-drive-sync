import { Compartment, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  addIcon,
  MarkdownView,
  Menu,
  Notice,
  Platform,
  Plugin,
  setIcon,
  TFile,
} from 'obsidian';
import { DeviceAuthService } from './auth/deviceAuth';
import { DriveClient } from './drive/driveClient';
import { VersionStore } from './history/versionStore';
import { SyncService } from './sync/syncService';
import {
  AutoSyncInterval,
  DEFAULT_SETTINGS,
  PluginSettings,
  SyncStatusSnapshot,
} from './types';
import { createObsidianHttpClient } from './utils/network';
import { isPathExcluded, isSyncHistoryPath } from './utils/paths';
import { LocalStorageStore } from './utils/storage';
import { ObsidianVaultFileSystem } from './utils/vaultFs';
import { CloseSyncModal } from './ui/CloseSyncModal';
import { HistoryDiffModal } from './ui/HistoryDiffModal';
import { OnboardingModal } from './ui/OnboardingModal';
import { OneTapDriveSyncSettingTab } from './ui/SettingsTab';
import { StartupGateModal } from './ui/StartupGateModal';

const ICON_CLOUD_CHECK = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242"/><path d="m9 16 2.5 2.5L16 14"/></svg>`;
const ICON_CLOUD_SYNC = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>`;
const ICON_CLOUD_DIRTY = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>`;
const ICON_CLOUD_OFFLINE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m2 2 20 20"/><path d="M5.782 5.782A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.307-.193"/><path d="M21.532 16.5A4.5 4.5 0 0 0 17.5 10h-1.79A7.008 7.008 0 0 0 10.74 5.07"/></svg>`;
const ICON_CLOUD_CONFLICT = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>`;

interface ElectronBrowserWindowLike {
  on(event: 'close', listener: (e: { preventDefault(): void }) => void): void;
  removeListener(event: 'close', listener: (e: { preventDefault(): void }) => void): void;
  close(): void;
}

function getDefaultDeviceName(): string {
  if (Platform.isAndroidApp) return 'Obsidian Android';
  if (Platform.isIosApp) return 'Obsidian iOS';
  if (Platform.isMacOS) return 'Obsidian macOS';
  if (Platform.isWin) return 'Obsidian Windows';
  if (Platform.isLinux) return 'Obsidian Linux';
  return 'Obsidian Device';
}

function autoSyncIntervalToMs(interval: AutoSyncInterval): number | null {
  switch (interval) {
    case '15s':
      return 15_000;
    case '30s':
      return 30_000;
    case '2m':
      return 120_000;
    default:
      return null;
  }
}

export default class OneTapDriveSyncPlugin extends Plugin {
  settings: PluginSettings = { ...DEFAULT_SETTINGS };

  private store!: LocalStorageStore;
  private auth!: DeviceAuthService;
  private drive!: DriveClient;
  private fs!: ObsidianVaultFileSystem;
  private versionStore!: VersionStore;
  private syncService!: SyncService;

  private readOnlyCompartment = new Compartment();
  private isReadOnlyLocked = false;

  private ribbonEl: HTMLElement | null = null;
  private ribbonBadgeEl: HTMLElement | null = null;
  private statusBarEl: HTMLElement | null = null;
  private unsubscribeStatus: (() => void) | null = null;

  private autoSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private isForceClosing = false;
  private closeModalOpen = false;
  private closeCanceled = false;
  private electronWindow: ElectronBrowserWindowLike | null = null;
  private electronCloseHandler: ((e: { preventDefault(): void }) => void) | null = null;

  async onload(): Promise<void> {
    await this.loadPluginSettings();

    const vaultId = (this.app as { appId?: string }).appId || this.app.vault.getName();
    this.store = new LocalStorageStore(vaultId);
    // Ensure default deviceName is populated once per device
    this.store.getSyncState(getDefaultDeviceName());

    const httpClient = createObsidianHttpClient();
    this.auth = new DeviceAuthService(httpClient, this.store);
    this.drive = new DriveClient(httpClient, this.auth);
    this.fs = new ObsidianVaultFileSystem(this.app);
    this.versionStore = new VersionStore(this.fs);
    this.syncService = new SyncService(
      this.fs,
      this.drive,
      this.auth,
      this.store,
      this.versionStore,
      () => this.settings
    );

    this.registerCustomIcons();
    this.registerEditorExtension(this.readOnlyCompartment.of(EditorState.readOnly.of(false)));

    this.setupRibbonAndStatusBar();
    this.registerCommandsAndMenus();
    this.registerVaultAndLifecycleEvents();
    this.setupCloseGuards();

    this.addSettingTab(
      new OneTapDriveSyncSettingTab(this.app, this, this.auth, this.store, this.syncService, {
        settings: this.settings,
        saveSettings: () => this.savePluginSettings(),
        onSettingsUpdated: () => this.scheduleAutoSyncIfNeeded(),
        openOnboardingModal: (isSwitch = false) => this.openOnboardingModal(isSwitch),
        openHistoryDiffModal: () => this.openHistoryDiffModal(),
      })
    );

    this.unsubscribeStatus = this.syncService.onStatusChange((snapshot) => {
      this.updateStatusIndicators(snapshot);
    });

    this.app.workspace.onLayoutReady(() => {
      void this.onWorkspaceReady();
    });
  }

  onunload(): void {
    this.clearAutoSyncTimer();
    this.setEditorsReadOnly(false);
    this.unsubscribeStatus?.();
    this.unsubscribeStatus = null;

    if (this.electronWindow && this.electronCloseHandler) {
      try {
        this.electronWindow.removeListener('close', this.electronCloseHandler);
      } catch {
        // Ignore teardown errors
      }
      this.electronWindow = null;
      this.electronCloseHandler = null;
    }
  }

  private async loadPluginSettings(): Promise<void> {
    const raw = (await this.loadData()) as Partial<PluginSettings> | null;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(raw ?? {}),
    };
  }

  private async savePluginSettings(): Promise<void> {
    // Persist ONLY non-secret preferences in data.json (never tokens, secrets, or Drive mappings)
    const sanitized: PluginSettings = {
      syncObsidianConfig: Boolean(this.settings.syncObsidianConfig),
      autoSyncInterval: this.settings.autoSyncInterval,
      historyRetention: this.settings.historyRetention,
      createConflictCopy: Boolean(this.settings.createConflictCopy),
    };
    await this.saveData(sanitized);
  }

  private registerCustomIcons(): void {
    addIcon('otds-cloud-check', ICON_CLOUD_CHECK);
    addIcon('otds-cloud-sync', ICON_CLOUD_SYNC);
    addIcon('otds-cloud-dirty', ICON_CLOUD_DIRTY);
    addIcon('otds-cloud-offline', ICON_CLOUD_OFFLINE);
    addIcon('otds-cloud-conflict', ICON_CLOUD_CONFLICT);
  }

  private setupRibbonAndStatusBar(): void {
    this.ribbonEl = this.addRibbonIcon('otds-cloud-check', 'One-Tap Google Drive Sync', () => {
      void this.handleOneTapSyncClick();
    });
    this.ribbonEl.addClass('otds-ribbon-btn');

    this.ribbonBadgeEl = this.ribbonEl.createSpan({ cls: 'otds-ribbon-badge is-hidden' });
    this.ribbonBadgeEl.addEventListener('click', (evt) => {
      const snap = this.syncService.getStatusSnapshot();
      if (snap.conflictCount > 0) {
        evt.stopPropagation();
        this.openHistoryDiffModal();
      }
    });

    this.registerDomEvent(this.ribbonEl, 'contextmenu', (evt: MouseEvent) => {
      evt.preventDefault();
      const menu = new Menu();
      const snap = this.syncService.getStatusSnapshot();
      menu.addItem((item) =>
        item
          .setTitle('Sync Now')
          .setIcon('otds-cloud-sync')
          .onClick(() => {
            void this.handleOneTapSyncClick();
          })
      );
      menu.addItem((item) =>
        item
          .setTitle(
            snap.conflictCount > 0
              ? `View Drive Version History (${snap.conflictCount} conflict${
                  snap.conflictCount === 1 ? '' : 's'
                })`
              : 'View Drive Version History'
          )
          .setIcon('history')
          .onClick(() => {
            this.openHistoryDiffModal();
          })
      );
      menu.addItem((item) =>
        item
          .setTitle(this.auth.isSignedIn() ? 'Account & Settings' : 'Sign in with Google')
          .setIcon('settings')
          .onClick(() => {
            if (!this.auth.isSignedIn()) {
              this.openOnboardingModal(false);
            } else {
              (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting?.open();
              (this.app as unknown as { setting?: { openTabById(id: string): void } }).setting?.openTabById(
                this.manifest.id
              );
            }
          })
      );
      menu.showAtMouseEvent(evt);
    });

    if (!Platform.isMobileApp) {
      this.statusBarEl = this.addStatusBarItem();
      this.statusBarEl.addClass('otds-status-bar');
      this.registerDomEvent(this.statusBarEl, 'click', () => {
        const snap = this.syncService.getStatusSnapshot();
        if (snap.conflictCount > 0) {
          this.openHistoryDiffModal();
        } else {
          void this.handleOneTapSyncClick();
        }
      });
    }
  }

  private registerCommandsAndMenus(): void {
    this.addCommand({
      id: 'sync-now',
      name: 'Sync Now',
      callback: () => {
        void this.handleOneTapSyncClick();
      },
    });

    this.addCommand({
      id: 'view-drive-version-history',
      name: 'View Drive Version History',
      callback: () => {
        const activeFile = this.app.workspace.getActiveFile();
        this.openHistoryDiffModal(activeFile?.path);
      },
    });

    this.addCommand({
      id: 'resolve-sync-conflicts',
      name: 'Resolve Sync Conflicts',
      callback: () => {
        this.openHistoryDiffModal();
      },
    });

    this.addCommand({
      id: 'google-sign-in',
      name: 'Sign in with Google / Switch Account',
      callback: () => {
        this.openOnboardingModal(this.auth.isSignedIn());
      },
    });

    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (file instanceof TFile && !isPathExcluded(file.path, this.settings) && !isSyncHistoryPath(file.path)) {
          menu.addItem((item) => {
            item
              .setTitle('View Drive Version History')
              .setIcon('history')
              .onClick(() => {
                this.openHistoryDiffModal(file.path);
              });
          });
        }
      })
    );
  }

  private registerVaultAndLifecycleEvents(): void {
    const onLocalEdit = (path: string) => {
      if (this.syncService.isPathSuppressed(path)) {
        return;
      }
      if (isPathExcluded(path, this.settings) || isSyncHistoryPath(path)) {
        return;
      }
      this.syncService.markLocalChange(path, true);
      this.scheduleAutoSyncIfNeeded();
    };

    this.registerEvent(this.app.vault.on('create', (file) => onLocalEdit(file.path)));
    this.registerEvent(this.app.vault.on('modify', (file) => onLocalEdit(file.path)));
    this.registerEvent(this.app.vault.on('delete', (file) => onLocalEdit(file.path)));
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        if (this.syncService.isPathSuppressed(file.path) || this.syncService.isPathSuppressed(oldPath)) {
          return;
        }
        this.syncService.markLocalRename(oldPath, file.path);
        this.scheduleAutoSyncIfNeeded();
      })
    );

    this.registerEvent(
      this.app.workspace.on('editor-change', (_editor, info) => {
        const filePath = info.file?.path;
        if (!filePath || this.isReadOnlyLocked) {
          return;
        }
        onLocalEdit(filePath);
      })
    );

    this.registerEvent(
      this.app.workspace.on('active-leaf-change', () => {
        if (this.isReadOnlyLocked) {
          this.setEditorsReadOnly(true);
        }
      })
    );

    this.registerDomEvent(window, 'online', () => {
      this.syncService.setOnlineStatus(true);
    });
    this.registerDomEvent(window, 'offline', () => {
      this.syncService.setOnlineStatus(false);
    });

    if (Platform.isMobileApp) {
      this.registerDomEvent(document, 'visibilitychange', () => {
        if (document.visibilityState === 'hidden' && this.auth.isSignedIn()) {
          void this.handleMobileBackgroundPush();
        }
      });
    }
  }

  private setupCloseGuards(): void {
    if (Platform.isMobileApp) {
      return;
    }

    // Fallback DOM beforeunload guard
    this.registerDomEvent(window, 'beforeunload', (evt: BeforeUnloadEvent) => {
      if (this.isForceClosing) {
        return;
      }
      if (
        this.hasConfiguredSyncAccount() &&
        (this.syncService.getHasUnsyncedChanges() || this.hasDirtyMarkdownEditor())
      ) {
        evt.preventDefault();
        evt.returnValue = '';
      }
    });

    // Electron BrowserWindow close guard (dynamically accessed inside try/catch, zero top-level require)
    try {
      const dynamicRequire = (window as unknown as { require?: (id: string) => unknown }).require;
      if (typeof dynamicRequire !== 'function') {
        return;
      }

      let win: ElectronBrowserWindowLike | null = null;
      try {
        const electronMod = dynamicRequire('electron') as {
          remote?: { getCurrentWindow?: () => ElectronBrowserWindowLike };
        };
        win = electronMod?.remote?.getCurrentWindow?.() ?? null;
      } catch {
        win = null;
      }

      if (!win) {
        try {
          const remoteMod = dynamicRequire('@electron/remote') as {
            getCurrentWindow?: () => ElectronBrowserWindowLike;
          };
          win = remoteMod?.getCurrentWindow?.() ?? null;
        } catch {
          win = null;
        }
      }

      if (win && typeof win.on === 'function' && typeof win.close === 'function') {
        this.electronWindow = win;
        this.electronCloseHandler = (evt: { preventDefault(): void }) => {
          if (this.isForceClosing) {
            return;
          }
          if (!this.hasConfiguredSyncAccount()) {
            return;
          }
          if (!this.syncService.getHasUnsyncedChanges() && !this.hasDirtyMarkdownEditor()) {
            return;
          }

          evt.preventDefault();
          if (!this.closeModalOpen) {
            void this.runDesktopCloseSyncFlow(win!);
          }
        };
        win.on('close', this.electronCloseHandler);
      }
    } catch {
      // Safe fallback to beforeunload if Electron remote is unavailable
    }
  }

  private hasDirtyMarkdownEditor(): boolean {
    let dirty = false;
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.view instanceof MarkdownView && (leaf.view as unknown as { dirty?: boolean }).dirty) {
        dirty = true;
      }
    });
    return dirty;
  }

  private async flushAllEditors(): Promise<void> {
    try {
      const active = this.app.workspace.activeEditor as { save?: () => Promise<void> } | null;
      if (active && typeof active.save === 'function') {
        await active.save();
      }
    } catch {
      // Ignore save errors on inactive editors
    }

    const saves: Array<Promise<void>> = [];
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.view instanceof MarkdownView) {
        const view = leaf.view as MarkdownView & { dirty?: boolean };
        if (view.dirty) {
          saves.push(view.save().catch(() => undefined));
        }
      }
    });
    if (saves.length > 0) {
      await Promise.all(saves);
    }
  }

  private async runDesktopCloseSyncFlow(win: ElectronBrowserWindowLike): Promise<void> {
    this.closeModalOpen = true;
    this.closeCanceled = false;

    const modal = new CloseSyncModal(this.app, {
      onForceClose: () => {
        this.isForceClosing = true;
        this.closeModalOpen = false;
        win.close();
      },
      onCancelClose: () => {
        this.closeCanceled = true;
        this.closeModalOpen = false;
      },
      onRetrySync: () => {
        void attemptSync();
      },
      onReauthenticate: () => {
        new OnboardingModal(this.app, this.auth, {
          reasonMessage:
            'Your Google authorization expired (for example, after 7 days in Google Testing mode). Sign in again to push your pending changes before closing.',
          onSignedIn: () => {
            void attemptSync();
          },
        }).open();
      },
    });
    modal.open();

    const unsub = this.syncService.onStatusChange((snap) => {
      modal.updateStatus(snap);
    });

    const attemptSync = async () => {
      await this.flushAllEditors();
      if (!this.auth.isSignedIn()) {
        modal.showFailure('Google sign-in session expired. Sign in again to sync before closing.', true);
        return;
      }
      const res = await this.syncService.runSync('close-guard');
      if (this.closeCanceled || this.isForceClosing) {
        return;
      }
      if (res.success) {
        unsub();
        modal.completeAndClose();
        this.closeModalOpen = false;
        this.isForceClosing = true;
        win.close();
      } else {
        modal.showFailure(res.error || 'Unable to sync with Google Drive.', !this.auth.isSignedIn());
      }
    };

    await attemptSync();
    if (this.closeCanceled || this.isForceClosing) {
      unsub();
    }
  }

  private async handleMobileBackgroundPush(): Promise<void> {
    await this.flushAllEditors();
    if (this.syncService.getHasUnsyncedChanges()) {
      await this.syncService.runSync('mobile-background');
    }
  }

  private async onWorkspaceReady(): Promise<void> {
    await this.syncService.refreshConflictCount();

    if (!this.auth.isSignedIn()) {
      const vaultId = (this.app as { appId?: string }).appId || this.app.vault.getName();
      const promptKey = `one-tap-drive-sync:${vaultId}:onboarded`;
      if (!this.auth.hasCredentials() && !window.localStorage.getItem(promptKey)) {
        window.localStorage.setItem(promptKey, '1');
        this.openOnboardingModal(false);
      }
      return;
    }

    await this.runStartupSyncGate();
  }

  private async runStartupSyncGate(): Promise<void> {
    let continuedOffline = false;
    let gateModal: StartupGateModal | null = null;
    let unsub: (() => void) | null = null;

    this.setEditorsReadOnly(true);

    gateModal = new StartupGateModal(this.app, () => {
      continuedOffline = true;
      this.syncService.abortActiveSync();
      this.syncService.markForceFullCheckNextSync();
      this.setEditorsReadOnly(false);
      new Notice('Continuing offline. Local edits will undergo a full 3-way check on next sync.');
    });
    gateModal.open();

    unsub = this.syncService.onStatusChange((snap) => {
      gateModal?.updateFromStatus(snap);
    });

    try {
      const result = await this.syncService.runSync('startup-gate');
      if (!continuedOffline) {
        if (result.conflictsCreated > 0) {
          new Notice(
            `Google Drive sync found ${result.conflictsCreated} conflict(s). Click the warning icon to review.`,
            6000
          );
        } else if (result.offline) {
          new Notice('Offline at startup — continuing with local vault.');
        } else if (!result.success && !result.aborted && !this.auth.isSignedIn()) {
          const reason =
            result.error ||
            'Google authorization expired (for example, 7-day Testing mode expiry). Please sign in again to resume syncing.';
          new Notice(reason, 8000);
          this.openOnboardingModal(false, reason);
        } else if (!result.success && !result.aborted && result.error) {
          new Notice(`Startup sync warning: ${result.error}`, 6000);
        }
      }
    } finally {
      unsub?.();
      this.setEditorsReadOnly(false);
      gateModal?.completeAndClose();
    }
  }

  private setEditorsReadOnly(locked: boolean): void {
    this.isReadOnlyLocked = locked;
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.view instanceof MarkdownView) {
        const cm = (leaf.view.editor as unknown as { cm?: EditorView })?.cm;
        if (cm && typeof cm.dispatch === 'function') {
          try {
            cm.dispatch({
              effects: this.readOnlyCompartment.reconfigure(EditorState.readOnly.of(locked)),
            });
          } catch {
            // Safely ignore if editor view is in legacy/preview state
          }
        }
      }
    });
  }

  private scheduleAutoSyncIfNeeded(): void {
    this.clearAutoSyncTimer();
    const delayMs = autoSyncIntervalToMs(this.settings.autoSyncInterval);
    if (!delayMs || !this.auth.isSignedIn()) {
      return;
    }
    this.autoSyncTimer = setTimeout(() => {
      this.autoSyncTimer = null;
      if (this.syncService.getHasUnsyncedChanges() && this.auth.isSignedIn()) {
        void this.syncService.runSync('auto-idle');
      }
    }, delayMs);
  }

  private clearAutoSyncTimer(): void {
    if (this.autoSyncTimer !== null) {
      clearTimeout(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
  }

  private async handleOneTapSyncClick(): Promise<void> {
    if (!this.auth.isSignedIn()) {
      this.openOnboardingModal(false);
      return;
    }
    await this.flushAllEditors();
    const res = await this.syncService.runSync('manual');
    if (res.success) {
      if (res.conflictsCreated > 0) {
        new Notice(
          `Sync finished with ${res.conflictsCreated} conflict(s). Open Version History to resolve.`,
          6000
        );
      } else {
        const parts: string[] = [];
        if (res.uploaded) parts.push(`${res.uploaded} uploaded`);
        if (res.downloaded) parts.push(`${res.downloaded} downloaded`);
        if (res.renamed) parts.push(`${res.renamed} renamed`);
        if (res.deleted) parts.push(`${res.deleted} deleted`);
        const summary = parts.length > 0 ? ` (${parts.join(', ')})` : ' (up to date)';
        new Notice(`Drive sync complete${summary}.`);
      }
    } else if (!res.aborted) {
      if (!this.auth.isSignedIn()) {
        const reason =
          res.error ||
          'Google authorization expired. Sign in again to resume syncing (your notes and mappings are preserved).';
        new Notice(reason, 7000);
        this.openOnboardingModal(false, reason);
      } else {
        new Notice(`Drive sync failed: ${res.error || 'Unknown error'}`);
      }
    }
  }

  private hasConfiguredSyncAccount(): boolean {
    if (this.auth.isSignedIn()) {
      return true;
    }
    const st = this.store.getSyncState();
    return Boolean(this.auth.hasCredentials() && (st.lastSyncAt || Object.keys(st.manifest).length > 0));
  }

  private openOnboardingModal(isAccountSwitch = false, reasonMessage?: string): void {
    new OnboardingModal(this.app, this.auth, {
      isAccountSwitch,
      reasonMessage,
      onSignedIn: () => {
        void this.handleOneTapSyncClick();
      },
    }).open();
  }

  private openHistoryDiffModal(filePath?: string): void {
    new HistoryDiffModal(this.app, this.versionStore, this.syncService, this.fs, filePath).open();
  }

  private updateStatusIndicators(snapshot: SyncStatusSnapshot): void {
    if (this.ribbonEl) {
      this.ribbonEl.removeClass(
        'otds-state-synced',
        'otds-state-syncing',
        'otds-state-dirty',
        'otds-state-offline',
        'otds-state-conflict',
        'otds-state-unauthenticated'
      );
      this.ribbonEl.addClass(`otds-state-${snapshot.state}`);

      let iconId = 'otds-cloud-check';
      let tooltip = 'One-Tap Google Drive Sync: Synced';

      switch (snapshot.state) {
        case 'syncing':
          iconId = 'otds-cloud-sync';
          tooltip = snapshot.progressMessage || 'One-Tap Google Drive Sync: Syncing...';
          break;
        case 'dirty':
          iconId = 'otds-cloud-dirty';
          tooltip = 'One-Tap Google Drive Sync: Unsynced local changes (Click to sync)';
          break;
        case 'offline':
          iconId = 'otds-cloud-offline';
          tooltip = 'One-Tap Google Drive Sync: Offline';
          break;
        case 'conflict':
          iconId = 'otds-cloud-conflict';
          tooltip = `One-Tap Google Drive Sync: ${snapshot.conflictCount} unresolved conflict(s)`;
          break;
        case 'unauthenticated':
          iconId = 'otds-cloud-offline';
          tooltip = 'One-Tap Google Drive Sync: Sign in to Google Drive';
          break;
        default:
          iconId = 'otds-cloud-check';
          tooltip = snapshot.lastSyncAt
            ? `One-Tap Google Drive Sync: Synced (${new Date(snapshot.lastSyncAt).toLocaleTimeString()})`
            : 'One-Tap Google Drive Sync: Synced';
          break;
      }

      // Preserve badge element across setIcon() DOM replacement
      setIcon(this.ribbonEl, iconId);
      if (this.ribbonBadgeEl) {
        this.ribbonEl.appendChild(this.ribbonBadgeEl);
        this.ribbonBadgeEl.removeClass('is-hidden', 'otds-badge-dot', 'otds-badge-conflict');
        this.ribbonBadgeEl.setText('');

        if (snapshot.conflictCount > 0) {
          this.ribbonBadgeEl.addClass('otds-badge-conflict');
          this.ribbonBadgeEl.setText(String(snapshot.conflictCount));
        } else if (snapshot.state === 'dirty') {
          this.ribbonBadgeEl.addClass('otds-badge-dot');
        } else {
          this.ribbonBadgeEl.addClass('is-hidden');
        }
      }

      this.ribbonEl.setAttribute('aria-label', tooltip);
      this.ribbonEl.setAttribute('title', tooltip);
    }

    if (this.statusBarEl) {
      let label = 'Drive: Synced';
      if (snapshot.state === 'unauthenticated') label = 'Drive: Not signed in';
      else if (snapshot.state === 'syncing') label = 'Drive: Syncing...';
      else if (snapshot.state === 'offline') label = 'Drive: Offline';
      else if (snapshot.conflictCount > 0) label = `Drive: ${snapshot.conflictCount} conflict(s)`;
      else if (snapshot.state === 'dirty') label = 'Drive: Unsynced changes';
      this.statusBarEl.setText(label);
    }
  }
}
