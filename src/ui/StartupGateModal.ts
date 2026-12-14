import { App, Modal } from 'obsidian';
import { SyncStatusSnapshot } from '../types';

const ESCAPE_HATCH_DELAY_MS = 8000;

export class StartupGateModal extends Modal {
  private allowClose = false;
  private escapeTimer: ReturnType<typeof setTimeout> | null = null;
  private statusTextEl: HTMLElement | null = null;
  private offlineBtnEl: HTMLButtonElement | null = null;
  private closedByUserOrSync = false;

  constructor(
    app: App,
    private readonly onContinueOffline: () => void
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, modalEl, containerEl } = this;
    contentEl.empty();
    contentEl.addClass('otds-modal');
    modalEl.addClass('otds-non-dismissible');

    // Prevent Escape key & backdrop click from dismissing the gate prematurely
    this.scope.register([], 'Escape', () => false);
    this.registerBackdropGuard(containerEl);

    const header = contentEl.createDiv({ cls: 'otds-gate-header' });
    header.createDiv({ cls: 'otds-spinner' });
    header.createEl('h3', { text: 'Syncing with Google Drive before editing...' });

    this.statusTextEl = contentEl.createDiv({
      cls: 'otds-status-line',
      text: 'Checking for remote updates...',
    });

    contentEl.createEl('p', {
      cls: 'otds-muted-small',
      text: 'Editors are temporarily read-only to prevent editing stale notes.',
    });

    const actions = contentEl.createDiv({ cls: 'otds-actions-row' });
    this.offlineBtnEl = actions.createEl('button', {
      text: 'Continue Offline',
      cls: 'is-hidden',
    });
    this.offlineBtnEl.addEventListener('click', () => {
      this.triggerOfflineEscape();
    });

    this.escapeTimer = setTimeout(() => {
      this.revealOfflineButton(
        'Sync is taking longer than expected. You can keep waiting or continue offline.'
      );
    }, ESCAPE_HATCH_DELAY_MS);
  }

  private registerBackdropGuard(containerEl: HTMLElement): void {
    const handler = (evt: Event) => {
      if (!this.allowClose && evt.target === containerEl.querySelector('.modal-bg')) {
        evt.stopPropagation();
        evt.preventDefault();
      }
    };
    containerEl.addEventListener('click', handler, true);
  }

  updateFromStatus(snapshot: SyncStatusSnapshot): void {
    if (this.closedByUserOrSync) {
      return;
    }
    if (snapshot.progressMessage && this.statusTextEl) {
      this.statusTextEl.setText(snapshot.progressMessage);
    }
    if (!snapshot.isOnline || snapshot.lastError) {
      this.revealOfflineButton(snapshot.lastError || 'Device appears to be offline.');
    }
  }

  revealOfflineButton(message?: string): void {
    if (message && this.statusTextEl) {
      this.statusTextEl.setText(message);
    }
    this.offlineBtnEl?.removeClass('is-hidden');
  }

  private triggerOfflineEscape(): void {
    if (this.closedByUserOrSync) {
      return;
    }
    this.closedByUserOrSync = true;
    this.allowClose = true;
    this.clearTimer();
    this.onContinueOffline();
    this.close();
  }

  completeAndClose(): void {
    if (this.closedByUserOrSync) {
      return;
    }
    this.closedByUserOrSync = true;
    this.allowClose = true;
    this.clearTimer();
    this.close();
  }

  private clearTimer(): void {
    if (this.escapeTimer !== null) {
      clearTimeout(this.escapeTimer);
      this.escapeTimer = null;
    }
  }

  onClose(): void {
    this.clearTimer();
    this.contentEl.empty();
  }
}
