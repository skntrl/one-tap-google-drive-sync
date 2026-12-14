import { App, Modal } from 'obsidian';
import { SyncStatusSnapshot } from '../types';

export interface CloseSyncModalCallbacks {
  onForceClose: () => void;
  onCancelClose: () => void;
  onRetrySync: () => void;
  onReauthenticate?: () => void;
}

export class CloseSyncModal extends Modal {
  private statusEl: HTMLElement | null = null;
  private retryBtnEl: HTMLButtonElement | null = null;
  private reauthBtnEl: HTMLButtonElement | null = null;
  private spinnerEl: HTMLElement | null = null;
  private finished = false;

  constructor(
    app: App,
    private readonly callbacks: CloseSyncModalCallbacks
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, modalEl } = this;
    contentEl.empty();
    contentEl.addClass('otds-modal');
    modalEl.addClass('otds-non-dismissible');

    this.scope.register([], 'Escape', () => {
      this.handleCancel();
      return false;
    });

    const header = contentEl.createDiv({ cls: 'otds-gate-header' });
    this.spinnerEl = header.createDiv({ cls: 'otds-spinner' });
    header.createEl('h3', {
      text: 'Unsynced changes detected — syncing to Google Drive before closing...',
    });

    this.statusEl = contentEl.createDiv({
      cls: 'otds-status-line',
      text: 'Flushing active editors and uploading changes...',
    });

    const actions = contentEl.createDiv({ cls: 'otds-actions-row' });

    this.reauthBtnEl = actions.createEl('button', {
      text: 'Sign in with Google',
      cls: 'mod-cta is-hidden',
    });
    this.reauthBtnEl.addEventListener('click', () => {
      if (this.finished) return;
      this.reauthBtnEl?.addClass('is-hidden');
      this.retryBtnEl?.addClass('is-hidden');
      this.spinnerEl?.removeClass('is-hidden');
      this.statusEl?.removeClass('otds-error-text');
      this.statusEl?.setText('Waiting for Google sign-in...');
      this.callbacks.onReauthenticate?.();
    });

    this.retryBtnEl = actions.createEl('button', {
      text: 'Retry Sync',
      cls: 'mod-cta is-hidden',
    });
    this.retryBtnEl.addEventListener('click', () => {
      this.reauthBtnEl?.addClass('is-hidden');
      this.retryBtnEl?.addClass('is-hidden');
      this.spinnerEl?.removeClass('is-hidden');
      this.statusEl?.removeClass('otds-error-text');
      this.statusEl?.setText('Retrying sync with Google Drive...');
      this.callbacks.onRetrySync();
    });

    const skipBtn = actions.createEl('button', {
      text: 'Close Anyway (Skip Sync)',
      cls: 'mod-warning',
    });
    skipBtn.addEventListener('click', () => {
      if (this.finished) return;
      this.finished = true;
      this.close();
      this.callbacks.onForceClose();
    });

    const cancelBtn = actions.createEl('button', { text: 'Cancel' });
    cancelBtn.addEventListener('click', () => {
      this.handleCancel();
    });
  }

  private handleCancel(): void {
    if (this.finished) return;
    this.finished = true;
    this.close();
    this.callbacks.onCancelClose();
  }

  updateStatus(snapshot: SyncStatusSnapshot): void {
    if (this.finished || !this.statusEl) return;
    if (snapshot.progressMessage) {
      this.statusEl.setText(snapshot.progressMessage);
    }
  }

  showFailure(errorMessage: string, needsReauth = false): void {
    if (this.finished) return;
    this.spinnerEl?.addClass('is-hidden');
    if (this.statusEl) {
      this.statusEl.addClass('otds-error-text');
      this.statusEl.setText(`Sync failed: ${errorMessage}`);
    }
    if (needsReauth && this.callbacks.onReauthenticate) {
      this.reauthBtnEl?.removeClass('is-hidden');
      this.retryBtnEl?.addClass('is-hidden');
    } else {
      this.reauthBtnEl?.addClass('is-hidden');
      this.retryBtnEl?.removeClass('is-hidden');
    }
  }

  completeAndClose(): void {
    if (this.finished) return;
    this.finished = true;
    this.close();
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
