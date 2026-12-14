import { App, Modal, Notice, Setting } from 'obsidian';
import { AuthCancelledError, DeviceAuthService, getVerificationUrl } from '../auth/deviceAuth';
import { DeviceCodeResponse } from '../types';

export interface OnboardingModalOptions {
  isAccountSwitch?: boolean;
  reasonMessage?: string;
  onSignedIn?: () => void;
}

export class OnboardingModal extends Modal {
  private clientId: string;
  private clientSecret: string;
  private showSecret = false;
  private pollAbortController: AbortController | null = null;
  private activeDeviceCode: DeviceCodeResponse | null = null;
  private statusEl: HTMLElement | null = null;
  private codeSectionEl: HTMLElement | null = null;
  private startButtonEl: HTMLButtonElement | null = null;

  constructor(
    app: App,
    private readonly auth: DeviceAuthService,
    private readonly options: OnboardingModalOptions = {}
  ) {
    super(app);
    const existing = this.auth.getCredentials();
    this.clientId = existing?.clientId ?? '';
    this.clientSecret = existing?.clientSecret ?? '';
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('otds-modal');

    const heading = this.options.isAccountSwitch
      ? 'Switch Google Account'
      : 'Connect Google Drive (One-Tap Drive Sync)';
    contentEl.createEl('h2', { text: heading });

    const intro = contentEl.createDiv({ cls: 'otds-info-banner' });
    intro.createEl('p', {
      text: this.options.reasonMessage
        ? this.options.reasonMessage
        : this.options.isAccountSwitch
          ? 'Your local notes and .sync-history/ are untouched. Enter your OAuth credentials (if using a new Google Cloud project) and sign in with your new Google account.'
          : '100% free, zero-server sync using your own Google Cloud OAuth credentials (type "TVs and Limited Input devices") and the isolated drive.file scope (ObsidianSync/<VaultName>/).',
    });

    const formWrap = contentEl.createDiv({ cls: 'otds-section' });

    new Setting(formWrap)
      .setName('Google OAuth Client ID')
      .setDesc('Stored locally on this device only (never in vault files or data.json).')
      .addText((text) => {
        text
          .setPlaceholder('123456789-xxxx.apps.googleusercontent.com')
          .setValue(this.clientId)
          .onChange((val) => {
            this.clientId = val.trim();
          });
        text.inputEl.addClass('otds-wide-input');
      });

    const secretSetting = new Setting(formWrap)
      .setName('Google OAuth Client Secret')
      .setDesc('Required by Google Device Flow. Stored in device localStorage only.');

    let secretInputEl: HTMLInputElement | null = null;
    secretSetting
      .addText((text) => {
        secretInputEl = text.inputEl;
        text.inputEl.type = this.showSecret ? 'text' : 'password';
        text
          .setPlaceholder('GOCSPX-...')
          .setValue(this.clientSecret)
          .onChange((val) => {
            this.clientSecret = val.trim();
          });
        text.inputEl.addClass('otds-wide-input');
      })
      .addExtraButton((btn) => {
        btn
          .setIcon('eye')
          .setTooltip('Show or hide Client Secret')
          .onClick(() => {
            this.showSecret = !this.showSecret;
            if (secretInputEl) {
              secretInputEl.type = this.showSecret ? 'text' : 'password';
            }
          });
      });

    const actionsEl = contentEl.createDiv({ cls: 'otds-actions-row' });
    this.startButtonEl = actionsEl.createEl('button', {
      text: 'Sign in with Google',
      cls: 'mod-cta',
    });
    this.startButtonEl.addEventListener('click', () => {
      void this.beginDeviceFlow();
    });

    const laterBtn = actionsEl.createEl('button', { text: 'Close' });
    laterBtn.addEventListener('click', () => {
      this.close();
    });

    this.codeSectionEl = contentEl.createDiv({ cls: 'otds-device-code-box is-hidden' });
    this.statusEl = contentEl.createDiv({ cls: 'otds-status-line' });
  }

  private setStatus(message: string, isError = false): void {
    if (!this.statusEl) return;
    this.statusEl.empty();
    this.statusEl.removeClass('otds-error-text');
    if (isError) {
      this.statusEl.addClass('otds-error-text');
    }
    this.statusEl.setText(message);
  }

  private async beginDeviceFlow(): Promise<void> {
    if (!this.clientId || !this.clientSecret) {
      this.setStatus('Please enter both your Google OAuth Client ID and Client Secret.', true);
      return;
    }

    this.pollAbortController?.abort();
    this.pollAbortController = new AbortController();
    const signal = this.pollAbortController.signal;

    const creds = { clientId: this.clientId, clientSecret: this.clientSecret };
    this.auth.saveCredentials(creds);

    if (this.startButtonEl) {
      this.startButtonEl.disabled = true;
    }
    this.setStatus('Requesting device verification code from Google...');

    try {
      const deviceRes = await this.auth.requestDeviceCode(creds);
      this.activeDeviceCode = deviceRes;
      this.renderDeviceCodeBox(deviceRes);
      this.setStatus('Waiting for you to complete sign-in in your browser...');

      await this.auth.pollForToken(deviceRes, creds, {
        signal,
        onPollUpdate: (info) => {
          if (info.status === 'slow_down') {
            this.setStatus(
              `Waiting for Google approval (polling adjusted to every ${info.intervalSeconds}s)...`
            );
          }
        },
      });

      new Notice('Signed in to Google Drive!');
      this.close();
      this.options.onSignedIn?.();
    } catch (err) {
      if (err instanceof AuthCancelledError && signal.aborted) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.setStatus(message, true);
    } finally {
      if (this.startButtonEl) {
        this.startButtonEl.disabled = false;
      }
    }
  }

  private renderDeviceCodeBox(deviceRes: DeviceCodeResponse): void {
    if (!this.codeSectionEl) return;
    this.codeSectionEl.empty();
    this.codeSectionEl.removeClass('is-hidden');

    this.codeSectionEl.createEl('div', {
      text: 'Enter this verification code on Google:',
      cls: 'otds-device-label',
    });

    this.codeSectionEl.createEl('div', {
      text: deviceRes.user_code,
      cls: 'otds-user-code',
    });

    const verificationUrl = getVerificationUrl(deviceRes);

    const btnRow = this.codeSectionEl.createDiv({ cls: 'otds-actions-row' });
    const openBtn = btnRow.createEl('button', {
      text: 'Copy Code & Open Google Sign-In',
      cls: 'mod-cta',
    });
    openBtn.addEventListener('click', async () => {
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(deviceRes.user_code);
          new Notice(`Code ${deviceRes.user_code} copied to clipboard!`);
        }
      } catch {
        new Notice(`Code: ${deviceRes.user_code}`);
      }
      window.open(verificationUrl, '_blank', 'noopener');
    });

    const cancelBtn = btnRow.createEl('button', { text: 'Cancel Sign-In' });
    cancelBtn.addEventListener('click', () => {
      this.pollAbortController?.abort();
      this.codeSectionEl?.addClass('is-hidden');
      this.setStatus('Sign-in cancelled.');
    });

    this.codeSectionEl.createEl('div', {
      text: `Verification URL: ${verificationUrl}`,
      cls: 'otds-muted-small',
    });

    this.codeSectionEl.createEl('div', {
      text: 'Tip: If Google displays "Google hasn\'t verified this app", click Advanced → Go to [Your App Name] to approve your own Google Cloud project.',
      cls: 'otds-muted-small',
    });
  }

  onClose(): void {
    this.pollAbortController?.abort();
    this.pollAbortController = null;
    this.activeDeviceCode = null;
    this.contentEl.empty();
  }
}
