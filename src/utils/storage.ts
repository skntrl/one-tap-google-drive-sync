import { KeyValueStorage, LocalSyncState, OAuthCredentials, OAuthTokens } from '../types';
import { generateId } from './hash';

const STORAGE_PREFIX = 'one-tap-drive-sync';

export class LocalStorageStore {
  private readonly namespace: string;
  private readonly storage: KeyValueStorage;

  constructor(vaultId: string, storage?: KeyValueStorage) {
    const safeVaultId = (vaultId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
    this.namespace = `${STORAGE_PREFIX}:${safeVaultId}`;
    this.storage = storage ?? window.localStorage;
  }

  private key(suffix: string): string {
    return `${this.namespace}:${suffix}`;
  }

  private readJson<T>(suffix: string): T | null {
    const raw = this.storage.getItem(this.key(suffix));
    if (!raw) {
      return null;
    }
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  private writeJson<T>(suffix: string, value: T): void {
    this.storage.setItem(this.key(suffix), JSON.stringify(value));
  }

  getCredentials(): OAuthCredentials | null {
    const parsed = this.readJson<OAuthCredentials>('credentials');
    if (!parsed || typeof parsed.clientId !== 'string' || typeof parsed.clientSecret !== 'string') {
      return null;
    }
    return {
      clientId: parsed.clientId.trim(),
      clientSecret: parsed.clientSecret.trim(),
    };
  }

  setCredentials(credentials: OAuthCredentials): void {
    this.writeJson('credentials', {
      clientId: credentials.clientId.trim(),
      clientSecret: credentials.clientSecret.trim(),
    });
  }

  getTokens(): OAuthTokens | null {
    const parsed = this.readJson<OAuthTokens>('tokens');
    if (!parsed || !parsed.accessToken || !parsed.refreshToken) {
      return null;
    }
    return parsed;
  }

  setTokens(tokens: OAuthTokens): void {
    this.writeJson('tokens', tokens);
  }

  clearTokens(): void {
    this.storage.removeItem(this.key('tokens'));
  }

  getSyncState(defaultDeviceName = 'Obsidian Device'): LocalSyncState {
    const parsed = this.readJson<Partial<LocalSyncState>>('syncState');
    if (parsed && typeof parsed === 'object') {
      return {
        rootFolderId: parsed.rootFolderId ?? null,
        vaultFolderId: parsed.vaultFolderId ?? null,
        startPageToken: parsed.startPageToken ?? null,
        deviceId: parsed.deviceId || generateId(),
        deviceName: parsed.deviceName || defaultDeviceName,
        lastSyncAt: parsed.lastSyncAt ?? null,
        manifest: parsed.manifest && typeof parsed.manifest === 'object' ? parsed.manifest : {},
        offlineEditedPaths: Array.isArray(parsed.offlineEditedPaths) ? parsed.offlineEditedPaths : [],
        pendingRenames:
          parsed.pendingRenames && typeof parsed.pendingRenames === 'object' ? parsed.pendingRenames : {},
      };
    }

    const fresh: LocalSyncState = {
      rootFolderId: null,
      vaultFolderId: null,
      startPageToken: null,
      deviceId: generateId(),
      deviceName: defaultDeviceName,
      lastSyncAt: null,
      manifest: {},
      offlineEditedPaths: [],
      pendingRenames: {},
    };
    this.setSyncState(fresh);
    return fresh;
  }

  setSyncState(state: LocalSyncState): void {
    this.writeJson('syncState', state);
  }

  clearAccountSession(defaultDeviceName = 'Obsidian Device'): void {
    this.clearTokens();
    const current = this.getSyncState(defaultDeviceName);
    this.setSyncState({
      ...current,
      rootFolderId: null,
      vaultFolderId: null,
      startPageToken: null,
      lastSyncAt: null,
      manifest: {},
    });
  }
}
