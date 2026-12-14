export type AutoSyncInterval = 'off' | '15s' | '30s' | '2m';
export type HistoryRetention = '50' | '90d' | 'forever';

export interface PluginSettings {
  syncObsidianConfig: boolean;
  autoSyncInterval: AutoSyncInterval;
  historyRetention: HistoryRetention;
  createConflictCopy: boolean;
}

export const DEFAULT_SETTINGS: PluginSettings = {
  syncObsidianConfig: false,
  autoSyncInterval: 'off',
  historyRetention: '50',
  createConflictCopy: false,
};

export interface OAuthCredentials {
  clientId: string;
  clientSecret: string;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  tokenType: string;
  scope: string;
}

export interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_url?: string;
  verification_uri?: string;
  expires_in: number;
  interval: number;
}

export interface ManifestEntry {
  path: string;
  fileId: string;
  hash: string;
  size: number;
  modifiedTime?: string;
}

export interface LocalSyncState {
  rootFolderId: string | null;
  vaultFolderId: string | null;
  startPageToken: string | null;
  deviceId: string;
  deviceName: string;
  lastSyncAt: number | null;
  manifest: Record<string, ManifestEntry>;
  offlineEditedPaths: string[];
  pendingRenames: Record<string, string>; // newPath -> oldPath
}

export type SyncVisualState =
  | 'synced'
  | 'syncing'
  | 'dirty'
  | 'offline'
  | 'conflict'
  | 'unauthenticated';

export type SyncReason =
  | 'startup-gate'
  | 'manual'
  | 'auto-idle'
  | 'close-guard'
  | 'mobile-background'
  | 'post-resolution';

export interface SyncStatusSnapshot {
  state: SyncVisualState;
  conflictCount: number;
  hasUnsyncedChanges: boolean;
  isOnline: boolean;
  lastSyncAt: number | null;
  lastError: string | null;
  progressMessage: string | null;
}

export type HistoryEntryKind = 'push' | 'pre-pull' | 'conflict';

export interface HistoryEntry {
  id: string;
  timestamp: number;
  deviceName: string;
  filePath: string;
  contentHash: string;
  parentHash: string | null;
  kind: HistoryEntryKind;
}

export type ConflictResolutionKind =
  | 'keep-local'
  | 'keep-remote'
  | 'restore-version'
  | 'manual-merge';

export interface ConflictRecord {
  id: string;
  filePath: string;
  createdAt: number;
  localHash: string | null;
  remoteHash: string | null;
  baseHash: string | null;
  localDevice: string;
  remoteDevice?: string;
  remoteFileId?: string;
  status: 'unresolved' | 'resolved';
  resolvedAt?: number;
  resolution?: ConflictResolutionKind;
}

export interface HttpRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
  contentType?: string;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
  json: unknown;
  arrayBuffer: ArrayBuffer;
}

export interface HttpClient {
  request(req: HttpRequest): Promise<HttpResponse>;
}

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ListedFilesResult {
  files: string[];
  folders: string[];
}

export interface FileStat {
  type: 'file' | 'folder';
  size: number;
  mtime: number;
}

export interface VaultFileSystem {
  getVaultName(): string;
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<FileStat | null>;
  list(folderPath: string): Promise<ListedFilesResult>;
  readBinary(path: string): Promise<ArrayBuffer>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  readText(path: string): Promise<string>;
  writeText(path: string, text: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
}

export interface SyncResult {
  success: boolean;
  offline: boolean;
  aborted: boolean;
  uploaded: number;
  downloaded: number;
  deleted: number;
  renamed: number;
  linked: number;
  conflictsCreated: number;
  error?: string;
}
