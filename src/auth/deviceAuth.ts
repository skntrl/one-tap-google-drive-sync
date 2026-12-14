import { DeviceCodeResponse, HttpClient, OAuthCredentials, OAuthTokens } from '../types';
import { OfflineError, redactSecrets } from '../utils/network';
import { LocalStorageStore } from '../utils/storage';

export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const DEVICE_CODE_URL = 'https://oauth2.googleapis.com/device/code';
export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const DEFAULT_VERIFICATION_URL = 'https://www.google.com/device';

const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
const REFRESH_SKEW_MS = 60_000;

export class AuthError extends Error {
  constructor(message: string, public readonly code?: string) {
    super(message);
    this.name = 'AuthError';
  }
}

export class AuthCancelledError extends AuthError {
  constructor(message = 'Google sign-in was cancelled or denied.') {
    super(message, 'access_denied');
    this.name = 'AuthCancelledError';
  }
}

export class AuthExpiredError extends AuthError {
  constructor(message = 'Device verification code expired. Please try again.') {
    super(message, 'expired_token');
    this.name = 'AuthExpiredError';
  }
}

export class AuthSessionExpiredError extends AuthError {
  constructor(message = 'Google sign-in session expired or was revoked. Please sign in again.') {
    super(message, 'invalid_grant');
    this.name = 'AuthSessionExpiredError';
  }
}

export interface PollTokenOptions {
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  onPollUpdate?: (info: { intervalSeconds: number; status: 'pending' | 'slow_down' }) => void;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AuthCancelledError('Sign-in aborted.'));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new AuthCancelledError('Sign-in aborted.'));
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function encodeForm(params: Record<string, string>): string {
  return Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

export function getVerificationUrl(res: Pick<DeviceCodeResponse, 'verification_url' | 'verification_uri'>): string {
  return res.verification_url || res.verification_uri || DEFAULT_VERIFICATION_URL;
}

export class DeviceAuthService {
  private refreshPromise: Promise<OAuthTokens> | null = null;
  private readonly now: () => number;

  constructor(
    private readonly http: HttpClient,
    private readonly store: LocalStorageStore,
    now?: () => number
  ) {
    this.now = now ?? (() => Date.now());
  }

  getCredentials(): OAuthCredentials | null {
    return this.store.getCredentials();
  }

  saveCredentials(credentials: OAuthCredentials): void {
    this.store.setCredentials(credentials);
  }

  hasCredentials(): boolean {
    const creds = this.store.getCredentials();
    return Boolean(creds?.clientId && creds?.clientSecret);
  }

  getTokens(): OAuthTokens | null {
    return this.store.getTokens();
  }

  isSignedIn(): boolean {
    return Boolean(this.hasCredentials() && this.getTokens()?.refreshToken);
  }

  signOut(clearMappings = false): void {
    if (clearMappings) {
      this.store.clearAccountSession();
    } else {
      this.store.clearTokens();
    }
  }

  async requestDeviceCode(credentials?: OAuthCredentials): Promise<DeviceCodeResponse> {
    const creds = credentials ?? this.store.getCredentials();
    if (!creds?.clientId || !creds?.clientSecret) {
      throw new AuthError('Please enter your Google OAuth Client ID and Client Secret first.');
    }

    const body = encodeForm({
      client_id: creds.clientId.trim(),
      scope: DRIVE_FILE_SCOPE,
    });

    const response = await this.http.request({
      url: DEVICE_CODE_URL,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
    });

    const payload = (response.json ?? {}) as Partial<DeviceCodeResponse> & {
      error?: string;
      error_description?: string;
    };

    if (response.status < 200 || response.status >= 300) {
      const detail = payload.error_description || payload.error || `HTTP ${response.status}`;
      throw new AuthError(
        `Failed to start Google Device Sign-In: ${redactSecrets(detail, [creds.clientSecret])}`,
        payload.error
      );
    }

    if (!payload.device_code || !payload.user_code) {
      throw new AuthError('Google did not return a device verification code.');
    }

    return {
      device_code: payload.device_code,
      user_code: payload.user_code,
      verification_url: payload.verification_url,
      verification_uri: payload.verification_uri,
      expires_in: typeof payload.expires_in === 'number' && payload.expires_in > 0 ? payload.expires_in : 1800,
      interval: typeof payload.interval === 'number' && payload.interval > 0 ? payload.interval : 5,
    };
  }

  async pollForToken(
    deviceResponse: DeviceCodeResponse,
    credentials?: OAuthCredentials,
    options: PollTokenOptions = {}
  ): Promise<OAuthTokens> {
    const creds = credentials ?? this.store.getCredentials();
    if (!creds?.clientId || !creds?.clientSecret) {
      throw new AuthError('Missing Google OAuth Client ID or Client Secret.');
    }

    const sleepFn = options.sleep ?? defaultSleep;
    const nowFn = options.now ?? this.now;
    const deadline = nowFn() + deviceResponse.expires_in * 1000;
    let intervalSeconds = Math.max(1, deviceResponse.interval || 5);

    while (nowFn() < deadline) {
      if (options.signal?.aborted) {
        throw new AuthCancelledError('Sign-in cancelled.');
      }

      await sleepFn(intervalSeconds * 1000, options.signal);

      if (options.signal?.aborted) {
        throw new AuthCancelledError('Sign-in cancelled.');
      }

      const body = encodeForm({
        client_id: creds.clientId.trim(),
        client_secret: creds.clientSecret.trim(),
        device_code: deviceResponse.device_code,
        grant_type: DEVICE_GRANT_TYPE,
      });

      const response = await this.http.request({
        url: TOKEN_URL,
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      });

      const payload = (response.json ?? {}) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        token_type?: string;
        scope?: string;
        error?: string;
        error_description?: string;
      };

      if (response.status >= 200 && response.status < 300 && payload.access_token) {
        if (!payload.refresh_token) {
          throw new AuthError('Google OAuth response did not include a refresh_token.');
        }
        const tokens: OAuthTokens = {
          accessToken: payload.access_token,
          refreshToken: payload.refresh_token,
          expiresAt: nowFn() + (payload.expires_in ?? 3600) * 1000,
          tokenType: payload.token_type ?? 'Bearer',
          scope: payload.scope ?? DRIVE_FILE_SCOPE,
        };
        this.store.setTokens(tokens);
        return tokens;
      }

      const errCode = payload.error;
      if (errCode === 'authorization_pending') {
        options.onPollUpdate?.({ intervalSeconds, status: 'pending' });
        continue;
      }
      if (errCode === 'slow_down') {
        intervalSeconds += 5;
        options.onPollUpdate?.({ intervalSeconds, status: 'slow_down' });
        continue;
      }
      if (errCode === 'access_denied') {
        throw new AuthCancelledError();
      }
      if (errCode === 'expired_token') {
        throw new AuthExpiredError();
      }

      const detail = payload.error_description || errCode || `HTTP ${response.status}`;
      throw new AuthError(
        `Google sign-in failed: ${redactSecrets(detail, [creds.clientSecret])}`,
        errCode
      );
    }

    throw new AuthExpiredError();
  }

  async getValidAccessToken(forceRefresh = false): Promise<string> {
    const tokens = this.store.getTokens();
    if (!tokens) {
      throw new AuthSessionExpiredError('Not signed in to Google Drive.');
    }

    if (!forceRefresh && this.now() < tokens.expiresAt - REFRESH_SKEW_MS) {
      return tokens.accessToken;
    }

    const refreshed = await this.refreshAccessToken();
    return refreshed.accessToken;
  }

  async refreshAccessToken(): Promise<OAuthTokens> {
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    this.refreshPromise = this.performRefresh().finally(() => {
      this.refreshPromise = null;
    });

    return this.refreshPromise;
  }

  private async performRefresh(): Promise<OAuthTokens> {
    const creds = this.store.getCredentials();
    const existing = this.store.getTokens();

    if (!creds?.clientId || !creds?.clientSecret || !existing?.refreshToken) {
      throw new AuthSessionExpiredError();
    }

    const body = encodeForm({
      client_id: creds.clientId.trim(),
      client_secret: creds.clientSecret.trim(),
      refresh_token: existing.refreshToken,
      grant_type: 'refresh_token',
    });

    const response = await this.http.request({
      url: TOKEN_URL,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
    });

    const payload = (response.json ?? {}) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      token_type?: string;
      scope?: string;
      error?: string;
      error_description?: string;
    };

    if (response.status >= 200 && response.status < 300 && payload.access_token) {
      const updated: OAuthTokens = {
        accessToken: payload.access_token,
        refreshToken: payload.refresh_token || existing.refreshToken,
        expiresAt: this.now() + (payload.expires_in ?? 3600) * 1000,
        tokenType: payload.token_type ?? existing.tokenType ?? 'Bearer',
        scope: payload.scope ?? existing.scope ?? DRIVE_FILE_SCOPE,
      };
      this.store.setTokens(updated);
      return updated;
    }

    if (payload.error === 'invalid_grant' || payload.error === 'invalid_client') {
      this.store.clearTokens();
      throw new AuthSessionExpiredError(
        `Google authorization expired or was revoked (${payload.error}). Please sign in again.`
      );
    }

    if (response.status >= 500 || response.status === 429) {
      throw new OfflineError(`Temporary error refreshing Google token (HTTP ${response.status}).`);
    }

    const detail = payload.error_description || payload.error || `HTTP ${response.status}`;
    throw new AuthError(
      `Failed to refresh Google access token: ${redactSecrets(detail, [creds.clientSecret])}`,
      payload.error
    );
  }
}
