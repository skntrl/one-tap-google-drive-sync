import { AuthSessionExpiredError, DeviceAuthService } from '../auth/deviceAuth';
import { DriveApiError, DriveClient, guessMimeType, RemoteVaultSnapshot } from '../drive/driveClient';
import {
  mergeConflictRecords,
  mergeHistoryEntries,
  serializeConflictsJson,
  serializeHistoryIndexJsonl,
  VersionStore,
} from '../history/versionStore';
import {
  ConflictRecord,
  ConflictResolutionKind,
  LocalSyncState,
  ManifestEntry,
  PluginSettings,
  SyncReason,
  SyncResult,
  SyncStatusSnapshot,
  SyncVisualState,
  VaultFileSystem,
} from '../types';
import { sha256Hex, toExactArrayBuffer } from '../utils/hash';
import { OfflineError } from '../utils/network';
import {
  buildConflictCopyPath,
  CONFLICTS_PATH,
  HISTORY_INDEX_PATH,
  isPathExcluded,
  isSyncHistoryPath,
  normalizeVaultPath,
} from '../utils/paths';
import { LocalStorageStore } from '../utils/storage';
import { LocalFileState, planThreeWaySync, RemoteFileState, SyncOperation } from './diffEngine';

const CONCURRENCY_LIMIT = 4;
const textDecoder = new TextDecoder('utf-8');
const textEncoder = new TextEncoder();

export async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const workerCount = Math.min(Math.max(1, limit), items.length);
  let nextIndex = 0;
  let firstError: unknown = null;

  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      if (firstError) {
        return;
      }
      const idx = nextIndex++;
      if (idx >= items.length) {
        return;
      }
      try {
        await worker(items[idx]);
      } catch (err) {
        if (!firstError) {
          firstError = err;
        }
        return;
      }
    }
  });

  await Promise.all(workers);
  if (firstError) {
    throw firstError;
  }
}

export class SyncService {
  private activeSyncPromise: Promise<SyncResult> | null = null;
  private activeSyncController: AbortController | null = null;
  private isSyncing = false;
  private hasUnsyncedChanges = false;
  private isOnline = true;
  private lastError: string | null = null;
  private progressMessage: string | null = null;
  private conflictCount = 0;
  private editEpoch = 0;
  private suppressedPaths = new Set<string>();
  private listeners = new Set<(snapshot: SyncStatusSnapshot) => void>();

  constructor(
    private readonly fs: VaultFileSystem,
    private readonly drive: DriveClient,
    private readonly auth: DeviceAuthService,
    private readonly store: LocalStorageStore,
    private readonly versionStore: VersionStore,
    private readonly getSettings: () => PluginSettings,
    private readonly options: {
      isNavigatorOnline?: () => boolean;
      now?: () => number;
    } = {}
  ) {
    const state = this.store.getSyncState();
    this.hasUnsyncedChanges =
      state.offlineEditedPaths.some((p) => p !== '__force_full_check__') ||
      Object.keys(state.pendingRenames).length > 0;
    this.isOnline = this.checkNavigatorOnline();
  }

  private checkNavigatorOnline(): boolean {
    if (this.options.isNavigatorOnline) {
      return this.options.isNavigatorOnline();
    }
    if (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean') {
      return navigator.onLine;
    }
    return true;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  onStatusChange(listener: (snapshot: SyncStatusSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getStatusSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitStatus(): void {
    const snap = this.getStatusSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  getHasUnsyncedChanges(): boolean {
    return this.hasUnsyncedChanges;
  }

  isSyncInProgress(): boolean {
    return this.isSyncing;
  }

  isPathSuppressed(rawPath: string): boolean {
    return this.suppressedPaths.has(normalizeVaultPath(rawPath));
  }

  private async withSuppressedPath<T>(paths: string[], fn: () => Promise<T>): Promise<T> {
    const normalized = paths.map((p) => normalizeVaultPath(p)).filter(Boolean);
    for (const p of normalized) {
      this.suppressedPaths.add(p);
    }
    try {
      return await fn();
    } finally {
      for (const p of normalized) {
        this.suppressedPaths.delete(p);
      }
    }
  }

  markLocalChange(rawPath: string, persistAsOfflineEdit = true): void {
    const path = normalizeVaultPath(rawPath);
    if (!path || this.isPathSuppressed(path)) {
      return;
    }
    const settings = this.getSettings();
    if (isPathExcluded(path, settings) || isSyncHistoryPath(path)) {
      return;
    }

    this.editEpoch++;
    this.hasUnsyncedChanges = true;

    if (persistAsOfflineEdit) {
      const state = this.store.getSyncState();
      if (!state.offlineEditedPaths.includes(path)) {
        state.offlineEditedPaths.push(path);
        this.store.setSyncState(state);
      }
    }

    this.emitStatus();
  }

  markLocalRename(rawOldPath: string, rawNewPath: string): void {
    const oldPath = normalizeVaultPath(rawOldPath);
    const newPath = normalizeVaultPath(rawNewPath);
    if (!oldPath || !newPath || oldPath === newPath) {
      return;
    }
    if (this.isPathSuppressed(oldPath) || this.isPathSuppressed(newPath)) {
      return;
    }
    const settings = this.getSettings();
    if (isSyncHistoryPath(oldPath) || isSyncHistoryPath(newPath)) {
      return;
    }

    this.editEpoch++;
    this.hasUnsyncedChanges = true;

    const state = this.store.getSyncState();
    const rootOld = state.pendingRenames[oldPath] ?? oldPath;
    delete state.pendingRenames[oldPath];

    if (!isPathExcluded(newPath, settings)) {
      state.pendingRenames[newPath] = rootOld;
      if (!state.offlineEditedPaths.includes(newPath)) {
        state.offlineEditedPaths.push(newPath);
      }
    }
    state.offlineEditedPaths = state.offlineEditedPaths.filter((p) => p !== oldPath);
    this.store.setSyncState(state);
    this.emitStatus();
  }

  markForceFullCheckNextSync(): void {
    const state = this.store.getSyncState();
    if (!state.offlineEditedPaths.includes('__force_full_check__')) {
      state.offlineEditedPaths.push('__force_full_check__');
      this.store.setSyncState(state);
    }
    this.emitStatus();
  }

  setOnlineStatus(online: boolean): void {
    if (this.isOnline !== online) {
      this.isOnline = online;
      this.emitStatus();
    }
  }

  async refreshConflictCount(): Promise<number> {
    try {
      const unresolved = await this.versionStore.getUnresolvedConflicts();
      this.conflictCount = unresolved.length;
    } catch {
      // Ignore if fs not ready yet
    }
    this.emitStatus();
    return this.conflictCount;
  }

  getStatusSnapshot(): SyncStatusSnapshot {
    const stateObj = this.store.getSyncState();
    let visual: SyncVisualState;
    if (!this.auth.isSignedIn()) {
      visual = 'unauthenticated';
    } else if (this.isSyncing) {
      visual = 'syncing';
    } else if (!this.isOnline) {
      visual = 'offline';
    } else if (this.conflictCount > 0) {
      visual = 'conflict';
    } else if (this.hasUnsyncedChanges) {
      visual = 'dirty';
    } else {
      visual = 'synced';
    }

    return {
      state: visual,
      conflictCount: this.conflictCount,
      hasUnsyncedChanges: this.hasUnsyncedChanges,
      isOnline: this.isOnline,
      lastSyncAt: stateObj.lastSyncAt,
      lastError: this.lastError,
      progressMessage: this.progressMessage,
    };
  }

  abortActiveSync(): void {
    this.activeSyncController?.abort();
  }

  async runSync(reason: SyncReason): Promise<SyncResult> {
    if (this.activeSyncPromise) {
      const firstResult = await this.activeSyncPromise;
      if (reason === 'manual' || reason === 'close-guard' || reason === 'post-resolution') {
        if (this.hasUnsyncedChanges && firstResult.success) {
          return this.runSync(reason);
        }
      }
      return firstResult;
    }

    const controller = new AbortController();
    this.activeSyncController = controller;
    this.isSyncing = true;
    this.lastError = null;
    this.progressMessage = 'Connecting to Google Drive...';
    this.emitStatus();

    const promise = this.executeSync(reason, controller.signal).finally(() => {
      this.activeSyncPromise = null;
      this.activeSyncController = null;
      this.isSyncing = false;
      this.progressMessage = null;
      this.emitStatus();
    });

    this.activeSyncPromise = promise;
    return promise;
  }

  private emptyResult(partial: Partial<SyncResult>): SyncResult {
    return {
      success: false,
      offline: false,
      aborted: false,
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      renamed: 0,
      linked: 0,
      conflictsCreated: 0,
      ...partial,
    };
  }

  private async executeSync(reason: SyncReason, signal: AbortSignal): Promise<SyncResult> {
    if (!this.auth.isSignedIn()) {
      return this.emptyResult({ error: 'Not signed in to Google Drive.' });
    }

    if (!this.checkNavigatorOnline()) {
      this.isOnline = false;
      this.lastError = 'Device appears to be offline.';
      this.emitStatus();
      return this.emptyResult({ offline: true, error: this.lastError });
    }

    const epochAtStart = this.editEpoch;
    let state = this.store.getSyncState();
    const settings = this.getSettings();

    const result: SyncResult = {
      success: false,
      offline: false,
      aborted: false,
      uploaded: 0,
      downloaded: 0,
      deleted: 0,
      renamed: 0,
      linked: 0,
      conflictsCreated: 0,
    };

    try {
      const ensureAbort = () => {
        if (signal.aborted) {
          throw new Error('__SYNC_ABORTED__');
        }
      };

      ensureAbort();
      this.progressMessage = 'Checking isolated Drive vault folder...';
      this.emitStatus();

      const folderInfo = await this.drive.ensureVaultFolder(
        this.fs.getVaultName(),
        state.rootFolderId,
        state.vaultFolderId
      );
      state.rootFolderId = folderInfo.rootFolderId;
      state.vaultFolderId = folderInfo.vaultFolderId;
      this.store.setSyncState(state);

      this.isOnline = true;
      ensureAbort();

      const hasPendingOfflineWork =
        state.offlineEditedPaths.length > 0 ||
        Object.keys(state.pendingRenames).length > 0 ||
        this.hasUnsyncedChanges;

      let nextStartPageToken = state.startPageToken;
      let hasRemoteChanges = true;

      if (state.startPageToken) {
        this.progressMessage = 'Checking remote Drive deltas...';
        this.emitStatus();
        try {
          const delta = await this.drive.listChanges(state.startPageToken);
          nextStartPageToken = delta.newStartPageToken;
          hasRemoteChanges = delta.changes.length > 0;
        } catch (err) {
          if (err instanceof DriveApiError && (err.status === 410 || err.status === 400)) {
            state.startPageToken = null;
            nextStartPageToken = null;
            hasRemoteChanges = true;
          } else {
            throw err;
          }
        }
      } else {
        nextStartPageToken = await this.drive.getStartPageToken();
      }

      ensureAbort();

      // Fast-path for startup gate when Drive has 0 changes and no offline/local work is queued
      if (
        reason === 'startup-gate' &&
        state.startPageToken &&
        !hasRemoteChanges &&
        !hasPendingOfflineWork &&
        Object.keys(state.manifest).length > 0
      ) {
        state.startPageToken = nextStartPageToken;
        state.lastSyncAt = this.now();
        this.store.setSyncState(state);
        await this.refreshConflictCount();
        result.success = true;
        return result;
      }

      // Full remote snapshot + local scan for complete 3-way diffing
      this.progressMessage = 'Scanning Google Drive vault...';
      this.emitStatus();
      const remoteSnapshot = await this.drive.listAllVaultFiles(folderInfo.vaultFolderId);
      ensureAbort();

      this.progressMessage = 'Scanning local vault files...';
      this.emitStatus();
      const { userFiles: localUserFiles, historyFiles: localHistoryFiles } =
        await this.scanLocalVault(settings);
      ensureAbort();

      // Ensure remote hashes are populated for user files (fallback download check if hash missing)
      await this.resolveMissingRemoteHashes(remoteSnapshot);
      ensureAbort();

      const { userRemote, historyRemote } = this.splitRemoteByHistory(remoteSnapshot, settings);
      const { userManifest, historyManifest } = this.splitManifestByHistory(state.manifest, settings);
      const unresolvedPaths = await this.versionStore.getUnresolvedConflictPaths();

      const userPlan = planThreeWaySync({
        localFiles: localUserFiles,
        remoteFiles: userRemote,
        manifest: userManifest,
        pendingRenames: state.pendingRenames,
        unresolvedConflictPaths: unresolvedPaths,
      });

      await this.executeOperations(
        userPlan,
        state,
        folderInfo.vaultFolderId,
        remoteSnapshot.folders,
        settings,
        result,
        signal
      );

      ensureAbort();

      // Prune version history according to settings (retaining unresolved conflict blobs)
      await this.versionStore.pruneHistory(settings.historyRetention, this.now());

      // Phase 2: Sync .sync-history/ so all newly created snapshots & conflict records travel to Drive
      this.progressMessage = 'Syncing version history...';
      this.emitStatus();
      const { historyFiles: updatedLocalHistory } = await this.scanLocalHistoryOnly();
      const mergedLocalHistory = updatedLocalHistory.size > 0 ? updatedLocalHistory : localHistoryFiles;

      const historyPlan = planThreeWaySync({
        localFiles: mergedLocalHistory,
        remoteFiles: historyRemote,
        manifest: historyManifest,
      });

      await this.executeOperations(
        historyPlan,
        state,
        folderInfo.vaultFolderId,
        remoteSnapshot.folders,
        settings,
        result,
        signal,
        true
      );

      // Capture latest startPageToken after our own writes so next startup check sees no stale self-deltas
      const finalStartPageToken = await this.drive.getStartPageToken();
      state = this.store.getSyncState();
      state.startPageToken = finalStartPageToken || nextStartPageToken;
      state.lastSyncAt = this.now();

      if (this.editEpoch === epochAtStart) {
        this.hasUnsyncedChanges = false;
        state.offlineEditedPaths = [];
        state.pendingRenames = {};
      }
      this.store.setSyncState(state);

      await this.refreshConflictCount();
      result.success = true;
      return result;
    } catch (err) {
      if (err instanceof Error && err.message === '__SYNC_ABORTED__') {
        result.aborted = true;
        return result;
      }
      if (err instanceof OfflineError) {
        this.isOnline = false;
        this.lastError = err.message;
        result.offline = true;
        result.error = err.message;
        return result;
      }
      if (err instanceof AuthSessionExpiredError) {
        this.lastError = err.message;
        result.error = err.message;
        return result;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.lastError = message;
      result.error = message;
      return result;
    } finally {
      this.emitStatus();
    }
  }

  private async resolveMissingRemoteHashes(remoteSnapshot: RemoteVaultSnapshot): Promise<void> {
    const missing = Array.from(remoteSnapshot.files.values()).filter((f) => f.hash === null);
    if (missing.length === 0) {
      return;
    }
    await runWithConcurrency(missing, CONCURRENCY_LIMIT, async (file) => {
      const bytes = await this.drive.downloadFile(file.fileId);
      file.hash = await sha256Hex(bytes);
    });
  }

  private splitRemoteByHistory(
    snapshot: RemoteVaultSnapshot,
    settings: PluginSettings
  ): { userRemote: Map<string, RemoteFileState>; historyRemote: Map<string, RemoteFileState> } {
    const userRemote = new Map<string, RemoteFileState>();
    const historyRemote = new Map<string, RemoteFileState>();

    for (const [path, file] of snapshot.files) {
      if (isPathExcluded(path, settings)) {
        continue;
      }
      const entry: RemoteFileState = {
        path: file.path,
        fileId: file.fileId,
        parentId: file.parentId,
        hash: file.hash,
        size: file.size,
        modifiedTime: file.modifiedTime,
      };
      if (isSyncHistoryPath(path)) {
        historyRemote.set(path, entry);
      } else {
        userRemote.set(path, entry);
      }
    }

    return { userRemote, historyRemote };
  }

  private splitManifestByHistory(
    manifest: Record<string, ManifestEntry>,
    settings: PluginSettings
  ): { userManifest: Record<string, ManifestEntry>; historyManifest: Record<string, ManifestEntry> } {
    const userManifest: Record<string, ManifestEntry> = {};
    const historyManifest: Record<string, ManifestEntry> = {};

    for (const [path, entry] of Object.entries(manifest)) {
      if (isPathExcluded(path, settings)) {
        continue;
      }
      if (isSyncHistoryPath(path)) {
        historyManifest[path] = entry;
      } else {
        userManifest[path] = entry;
      }
    }

    return { userManifest, historyManifest };
  }

  private async scanLocalVault(settings: PluginSettings): Promise<{
    userFiles: Map<string, LocalFileState>;
    historyFiles: Map<string, LocalFileState>;
  }> {
    const userFiles = new Map<string, LocalFileState>();
    const historyFiles = new Map<string, LocalFileState>();
    const pathsToScan: string[] = [];

    const walk = async (dirPath: string) => {
      const listed = await this.fs.list(dirPath);
      for (const filePath of listed.files) {
        const norm = normalizeVaultPath(filePath);
        if (!isPathExcluded(norm, settings)) {
          pathsToScan.push(norm);
        }
      }
      for (const subFolder of listed.folders) {
        const normFolder = normalizeVaultPath(subFolder);
        if (!isPathExcluded(`${normFolder}/__probe__`, settings)) {
          await walk(normFolder);
        }
      }
    };

    await walk('');

    await runWithConcurrency(pathsToScan, CONCURRENCY_LIMIT * 2, async (filePath) => {
      const [bytes, stat] = await Promise.all([
        this.fs.readBinary(filePath),
        this.fs.stat(filePath),
      ]);
      const hash = await sha256Hex(bytes);
      const item: LocalFileState = {
        path: filePath,
        hash,
        size: stat?.size ?? bytes.byteLength,
        mtime: stat?.mtime ?? 0,
      };
      if (isSyncHistoryPath(filePath)) {
        historyFiles.set(filePath, item);
      } else {
        userFiles.set(filePath, item);
      }
    });

    return { userFiles, historyFiles };
  }

  private async scanLocalHistoryOnly(): Promise<{ historyFiles: Map<string, LocalFileState> }> {
    const historyFiles = new Map<string, LocalFileState>();
    if (!(await this.fs.exists('.sync-history'))) {
      return { historyFiles };
    }

    const paths: string[] = [];
    const walk = async (dirPath: string) => {
      const listed = await this.fs.list(dirPath);
      for (const f of listed.files) {
        const norm = normalizeVaultPath(f);
        if (!norm.endsWith('.tmp')) {
          paths.push(norm);
        }
      }
      for (const sub of listed.folders) {
        await walk(normalizeVaultPath(sub));
      }
    };
    await walk('.sync-history');

    await runWithConcurrency(paths, CONCURRENCY_LIMIT * 2, async (filePath) => {
      const [bytes, stat] = await Promise.all([
        this.fs.readBinary(filePath),
        this.fs.stat(filePath),
      ]);
      const hash = await sha256Hex(bytes);
      historyFiles.set(filePath, {
        path: filePath,
        hash,
        size: stat?.size ?? bytes.byteLength,
        mtime: stat?.mtime ?? 0,
      });
    });

    return { historyFiles };
  }

  private persistManifestEntry(state: LocalSyncState, entry: ManifestEntry): void {
    state.manifest[entry.path] = entry;
    this.store.setSyncState(state);
  }

  private removeManifestEntry(state: LocalSyncState, path: string): void {
    delete state.manifest[path];
    this.store.setSyncState(state);
  }

  private async executeOperations(
    operations: SyncOperation[],
    state: LocalSyncState,
    vaultFolderId: string,
    folderCache: Map<string, string>,
    settings: PluginSettings,
    result: SyncResult,
    signal: AbortSignal,
    isHistoryPhase = false
  ): Promise<void> {
    const actionable: SyncOperation[] = [];

    // 1. Metadata-only manifest reconciliations first
    for (const op of operations) {
      if (op.type === 'NOOP' || op.type === 'SKIP_UNRESOLVED_CONFLICT') {
        continue;
      }
      if (op.type === 'LINK_MANIFEST' || op.type === 'CONVERGED_MANIFEST') {
        this.persistManifestEntry(state, {
          path: op.path,
          fileId: op.remote.fileId,
          hash: op.local.hash,
          size: op.local.size,
          modifiedTime: op.remote.modifiedTime,
        });
        if (op.type === 'LINK_MANIFEST' && !isHistoryPhase) {
          result.linked++;
        }
      } else if (op.type === 'REMOVE_MANIFEST') {
        this.removeManifestEntry(state, op.path);
      } else {
        actionable.push(op);
      }
    }

    if (actionable.length === 0) {
      return;
    }

    let completed = 0;

    await runWithConcurrency(actionable, CONCURRENCY_LIMIT, async (op) => {
      if (signal.aborted) {
        throw new Error('__SYNC_ABORTED__');
      }

      if (!isHistoryPhase) {
        completed++;
        this.progressMessage = `Syncing (${completed}/${actionable.length}): ${
          'path' in op ? op.path : op.newPath
        }`;
        this.emitStatus();
      }

      await this.executeSingleOperation(
        op,
        state,
        vaultFolderId,
        folderCache,
        settings,
        result,
        isHistoryPhase
      );
    });
  }

  private async executeSingleOperation(
    op: SyncOperation,
    state: LocalSyncState,
    vaultFolderId: string,
    folderCache: Map<string, string>,
    settings: PluginSettings,
    result: SyncResult,
    isHistoryPhase: boolean
  ): Promise<void> {
    switch (op.type) {
      case 'UPLOAD_CREATE': {
        const bytes = await this.fs.readBinary(op.path);
        const hash = await sha256Hex(bytes);
        if (!isHistoryPhase) {
          await this.versionStore.recordSnapshot({
            filePath: op.path,
            data: bytes,
            deviceName: state.deviceName,
            parentHash: null,
            kind: 'push',
            timestamp: this.now(),
          });
        }
        const uploaded = await this.drive.uploadFileAtPath(
          vaultFolderId,
          op.path,
          bytes,
          folderCache,
          hash
        );
        this.persistManifestEntry(state, {
          path: op.path,
          fileId: uploaded.id,
          hash,
          size: bytes.byteLength,
          modifiedTime: uploaded.modifiedTime,
        });
        if (!isHistoryPhase) result.uploaded++;
        break;
      }

      case 'UPLOAD_UPDATE': {
        const bytes = await this.fs.readBinary(op.path);
        const hash = await sha256Hex(bytes);
        if (!isHistoryPhase) {
          await this.versionStore.recordSnapshot({
            filePath: op.path,
            data: bytes,
            deviceName: state.deviceName,
            parentHash: op.base.hash,
            kind: 'push',
            timestamp: this.now(),
          });
        }
        const updated = await this.drive.updateFileContent(
          op.remote.fileId,
          bytes,
          guessMimeType(op.path),
          hash
        );
        this.persistManifestEntry(state, {
          path: op.path,
          fileId: updated.id,
          hash,
          size: bytes.byteLength,
          modifiedTime: updated.modifiedTime,
        });
        if (!isHistoryPhase) result.uploaded++;
        break;
      }

      case 'DOWNLOAD_CREATE': {
        const bytes = await this.drive.downloadFile(op.remote.fileId);
        const hash = await sha256Hex(bytes);
        if (!isHistoryPhase) {
          await this.versionStore.saveBlob(bytes);
        }
        await this.withSuppressedPath([op.path], async () => {
          await this.fs.writeBinary(op.path, bytes);
        });
        this.persistManifestEntry(state, {
          path: op.path,
          fileId: op.remote.fileId,
          hash,
          size: bytes.byteLength,
          modifiedTime: op.remote.modifiedTime,
        });
        if (!isHistoryPhase) result.downloaded++;
        break;
      }

      case 'DOWNLOAD_UPDATE': {
        if (!isHistoryPhase) {
          const oldLocalBytes = await this.fs.readBinary(op.path);
          await this.versionStore.recordSnapshot({
            filePath: op.path,
            data: oldLocalBytes,
            deviceName: state.deviceName,
            parentHash: op.base.hash,
            kind: 'pre-pull',
            timestamp: this.now(),
          });
        }
        const remoteBytes = await this.drive.downloadFile(op.remote.fileId);
        const hash = await sha256Hex(remoteBytes);
        await this.withSuppressedPath([op.path], async () => {
          await this.fs.writeBinary(op.path, remoteBytes);
        });
        this.persistManifestEntry(state, {
          path: op.path,
          fileId: op.remote.fileId,
          hash,
          size: remoteBytes.byteLength,
          modifiedTime: op.remote.modifiedTime,
        });
        if (!isHistoryPhase) result.downloaded++;
        break;
      }

      case 'DELETE_REMOTE': {
        await this.drive.trashFile(op.remote.fileId);
        this.removeManifestEntry(state, op.base.path);
        if (!isHistoryPhase) result.deleted++;
        break;
      }

      case 'DELETE_LOCAL': {
        if (!isHistoryPhase) {
          const oldLocalBytes = await this.fs.readBinary(op.path);
          await this.versionStore.recordSnapshot({
            filePath: op.path,
            data: oldLocalBytes,
            deviceName: state.deviceName,
            parentHash: op.base.hash,
            kind: 'pre-pull',
            timestamp: this.now(),
          });
        }
        await this.withSuppressedPath([op.path], async () => {
          await this.fs.remove(op.path);
        });
        this.removeManifestEntry(state, op.path);
        if (!isHistoryPhase) result.deleted++;
        break;
      }

      case 'RENAME_REMOTE': {
        const slashIdx = op.newPath.lastIndexOf('/');
        const newDir = slashIdx === -1 ? '' : op.newPath.slice(0, slashIdx);
        const newName = slashIdx === -1 ? op.newPath : op.newPath.slice(slashIdx + 1);
        const targetParentId = await this.drive.ensureFolderPath(vaultFolderId, newDir, folderCache);

        let updated;
        let finalHash = op.local.hash;
        let finalSize = op.local.size;

        if (op.uploadContent) {
          const bytes = await this.fs.readBinary(op.newPath);
          finalHash = await sha256Hex(bytes);
          finalSize = bytes.byteLength;
          await this.versionStore.recordSnapshot({
            filePath: op.newPath,
            data: bytes,
            deviceName: state.deviceName,
            parentHash: op.base.hash,
            kind: 'push',
            timestamp: this.now(),
          });
          updated = await this.drive.updateFileContent(
            op.remote.fileId,
            bytes,
            guessMimeType(op.newPath),
            finalHash,
            {
              name: newName,
              addParentId: targetParentId,
              removeParentId: op.remote.parentId,
            }
          );
        } else {
          updated = await this.drive.moveOrRenameFile(
            op.remote.fileId,
            newName,
            op.remote.parentId,
            targetParentId
          );
        }

        this.removeManifestEntry(state, op.oldPath);
        this.persistManifestEntry(state, {
          path: op.newPath,
          fileId: updated.id,
          hash: finalHash,
          size: finalSize,
          modifiedTime: updated.modifiedTime,
        });
        result.renamed++;
        break;
      }

      case 'RENAME_LOCAL': {
        if (op.action === 'pull') {
          const oldBytes = await this.fs.readBinary(op.oldPath);
          await this.versionStore.recordSnapshot({
            filePath: op.oldPath,
            data: oldBytes,
            deviceName: state.deviceName,
            parentHash: op.base.hash,
            kind: 'pre-pull',
            timestamp: this.now(),
          });
        }

        await this.withSuppressedPath([op.oldPath, op.newPath], async () => {
          await this.fs.rename(op.oldPath, op.newPath);
        });

        let finalHash = op.local.hash;
        let finalSize = op.local.size;
        let modifiedTime = op.remote.modifiedTime;

        if (op.action === 'pull') {
          const remoteBytes = await this.drive.downloadFile(op.remote.fileId);
          finalHash = await sha256Hex(remoteBytes);
          finalSize = remoteBytes.byteLength;
          await this.withSuppressedPath([op.newPath], async () => {
            await this.fs.writeBinary(op.newPath, remoteBytes);
          });
        } else if (op.action === 'push') {
          const localBytes = await this.fs.readBinary(op.newPath);
          finalHash = await sha256Hex(localBytes);
          finalSize = localBytes.byteLength;
          await this.versionStore.recordSnapshot({
            filePath: op.newPath,
            data: localBytes,
            deviceName: state.deviceName,
            parentHash: op.base.hash,
            kind: 'push',
            timestamp: this.now(),
          });
          const updated = await this.drive.updateFileContent(
            op.remote.fileId,
            localBytes,
            guessMimeType(op.newPath),
            finalHash
          );
          modifiedTime = updated.modifiedTime;
        }

        this.removeManifestEntry(state, op.oldPath);
        this.persistManifestEntry(state, {
          path: op.newPath,
          fileId: op.remote.fileId,
          hash: finalHash,
          size: finalSize,
          modifiedTime,
        });
        result.renamed++;
        break;
      }

      case 'MERGE_HISTORY_INDEX': {
        const [localText, remoteBuffer] = await Promise.all([
          this.fs.readText(HISTORY_INDEX_PATH),
          this.drive.downloadFile(op.remote.fileId),
        ]);
        const remoteText = textDecoder.decode(new Uint8Array(remoteBuffer));
        const merged = mergeHistoryEntries(null, localText, remoteText);
        const mergedText = serializeHistoryIndexJsonl(merged);
        const mergedBytes = toExactArrayBuffer(textEncoder.encode(mergedText));
        const mergedHash = await sha256Hex(mergedBytes);

        await this.withSuppressedPath([HISTORY_INDEX_PATH], async () => {
          await this.fs.writeBinary(HISTORY_INDEX_PATH, mergedBytes);
        });
        const updated = await this.drive.updateFileContent(
          op.remote.fileId,
          mergedBytes,
          guessMimeType(HISTORY_INDEX_PATH),
          mergedHash
        );
        this.persistManifestEntry(state, {
          path: HISTORY_INDEX_PATH,
          fileId: updated.id,
          hash: mergedHash,
          size: mergedBytes.byteLength,
          modifiedTime: updated.modifiedTime,
        });
        break;
      }

      case 'MERGE_CONFLICTS_JSON': {
        const [localText, remoteBuffer] = await Promise.all([
          this.fs.readText(CONFLICTS_PATH),
          this.drive.downloadFile(op.remote.fileId),
        ]);
        const remoteText = textDecoder.decode(new Uint8Array(remoteBuffer));
        const merged = mergeConflictRecords(null, localText, remoteText);
        const mergedText = serializeConflictsJson(merged);
        const mergedBytes = toExactArrayBuffer(textEncoder.encode(mergedText));
        const mergedHash = await sha256Hex(mergedBytes);

        await this.withSuppressedPath([CONFLICTS_PATH], async () => {
          await this.fs.writeBinary(CONFLICTS_PATH, mergedBytes);
        });
        const updated = await this.drive.updateFileContent(
          op.remote.fileId,
          mergedBytes,
          guessMimeType(CONFLICTS_PATH),
          mergedHash
        );
        this.persistManifestEntry(state, {
          path: CONFLICTS_PATH,
          fileId: updated.id,
          hash: mergedHash,
          size: mergedBytes.byteLength,
          modifiedTime: updated.modifiedTime,
        });
        break;
      }

      case 'CONFLICT': {
        const localData = op.local ? await this.fs.readBinary(op.localPath ?? op.path) : null;
        const remoteData = op.remote ? await this.drive.downloadFile(op.remote.fileId) : null;

        await this.versionStore.recordConflict({
          filePath: op.path,
          localData,
          remoteData,
          baseHash: op.base?.hash ?? null,
          localDevice: state.deviceName,
          remoteDevice: 'Google Drive (Remote)',
          remoteFileId: op.remote?.fileId,
          timestamp: this.now(),
        });

        if (settings.createConflictCopy && remoteData) {
          const copyPath = buildConflictCopyPath(op.path, this.now());
          await this.withSuppressedPath([copyPath], async () => {
            await this.fs.writeBinary(copyPath, remoteData);
          });
        }

        // Keep current device's file active and leave manifest untouched until conflict is resolved
        result.conflictsCreated++;
        break;
      }
    }
  }

  async resolveConflictAction(params: {
    conflict: ConflictRecord;
    resolution: ConflictResolutionKind;
    restoreHash?: string;
    mergedText?: string;
  }): Promise<void> {
    const { conflict, resolution } = params;
    const filePath = normalizeVaultPath(conflict.filePath);
    const state = this.store.getSyncState();

    if (resolution === 'keep-local') {
      if (await this.fs.exists(filePath)) {
        const bytes = await this.fs.readBinary(filePath);
        await this.versionStore.recordSnapshot({
          filePath,
          data: bytes,
          deviceName: state.deviceName,
          parentHash: conflict.localHash ?? conflict.baseHash,
          kind: 'push',
          timestamp: this.now(),
        });
      }
      if (conflict.remoteHash && conflict.remoteFileId) {
        state.manifest[filePath] = {
          path: filePath,
          fileId: conflict.remoteFileId,
          hash: conflict.remoteHash,
          size: 0,
        };
      } else {
        delete state.manifest[filePath];
      }
    } else if (resolution === 'keep-remote') {
      if (conflict.remoteHash) {
        const remoteBytes = await this.versionStore.readBlob(conflict.remoteHash);
        if (!remoteBytes) {
          throw new Error(`Remote conflict snapshot ${conflict.remoteHash} could not be read.`);
        }
        const buf = toExactArrayBuffer(remoteBytes);
        await this.withSuppressedPath([filePath], async () => {
          await this.fs.writeBinary(filePath, buf);
        });
        await this.versionStore.recordSnapshot({
          filePath,
          data: remoteBytes,
          deviceName: state.deviceName,
          parentHash: conflict.localHash ?? conflict.baseHash,
          kind: 'push',
          timestamp: this.now(),
        });
        if (conflict.remoteFileId) {
          state.manifest[filePath] = {
            path: filePath,
            fileId: conflict.remoteFileId,
            hash: conflict.remoteHash,
            size: remoteBytes.byteLength,
          };
        } else {
          delete state.manifest[filePath];
        }
      } else {
        await this.withSuppressedPath([filePath], async () => {
          await this.fs.remove(filePath);
        });
        delete state.manifest[filePath];
      }
    } else if (resolution === 'restore-version') {
      if (!params.restoreHash) {
        throw new Error('Missing restoreHash for restore-version resolution.');
      }
      const bytes = await this.versionStore.readBlob(params.restoreHash);
      if (!bytes) {
        throw new Error(`Selected version snapshot ${params.restoreHash} could not be read.`);
      }
      await this.withSuppressedPath([filePath], async () => {
        await this.fs.writeBinary(filePath, toExactArrayBuffer(bytes));
      });
      await this.versionStore.recordSnapshot({
        filePath,
        data: bytes,
        deviceName: state.deviceName,
        parentHash: conflict.localHash ?? conflict.baseHash,
        kind: 'push',
        timestamp: this.now(),
      });
      if (conflict.remoteHash && conflict.remoteFileId) {
        state.manifest[filePath] = {
          path: filePath,
          fileId: conflict.remoteFileId,
          hash: conflict.remoteHash,
          size: bytes.byteLength,
        };
      } else {
        delete state.manifest[filePath];
      }
    } else if (resolution === 'manual-merge') {
      if (typeof params.mergedText !== 'string') {
        throw new Error('Missing mergedText for manual-merge resolution.');
      }
      const bytes = textEncoder.encode(params.mergedText);
      await this.withSuppressedPath([filePath], async () => {
        await this.fs.writeBinary(filePath, toExactArrayBuffer(bytes));
      });
      await this.versionStore.recordSnapshot({
        filePath,
        data: bytes,
        deviceName: state.deviceName,
        parentHash: conflict.localHash ?? conflict.baseHash,
        kind: 'push',
        timestamp: this.now(),
      });
      if (conflict.remoteHash && conflict.remoteFileId) {
        state.manifest[filePath] = {
          path: filePath,
          fileId: conflict.remoteFileId,
          hash: conflict.remoteHash,
          size: bytes.byteLength,
        };
      } else {
        delete state.manifest[filePath];
      }
    }

    await this.versionStore.resolveConflict(conflict.id, resolution);
    this.store.setSyncState(state);

    if (resolution !== 'keep-remote' || !conflict.remoteFileId) {
      this.markLocalChange(filePath, true);
    }
    await this.refreshConflictCount();
  }

  async restoreHistoryVersion(rawFilePath: string, contentHash: string): Promise<void> {
    const filePath = normalizeVaultPath(rawFilePath);
    const state = this.store.getSyncState();
    const targetBytes = await this.versionStore.readBlob(contentHash);
    if (!targetBytes) {
      throw new Error(`Version snapshot ${contentHash} could not be read.`);
    }

    let prevHash: string | null = null;
    if (await this.fs.exists(filePath)) {
      const currentBytes = await this.fs.readBinary(filePath);
      prevHash = await sha256Hex(currentBytes);
      if (prevHash !== contentHash) {
        await this.versionStore.recordSnapshot({
          filePath,
          data: currentBytes,
          deviceName: state.deviceName,
          parentHash: state.manifest[filePath]?.hash ?? null,
          kind: 'pre-pull',
          timestamp: this.now(),
        });
      }
    }

    await this.withSuppressedPath([filePath], async () => {
      await this.fs.writeBinary(filePath, toExactArrayBuffer(targetBytes));
    });
    await this.versionStore.recordSnapshot({
      filePath,
      data: targetBytes,
      deviceName: state.deviceName,
      parentHash: prevHash,
      kind: 'push',
      timestamp: this.now(),
    });

    this.markLocalChange(filePath, true);
  }
}
