import { ManifestEntry } from '../types';
import {
  CONFLICTS_PATH,
  HISTORY_INDEX_PATH,
  isSyncHistoryObjectPath,
} from '../utils/paths';

export interface LocalFileState {
  path: string;
  hash: string;
  size: number;
  mtime: number;
}

export interface RemoteFileState {
  path: string;
  fileId: string;
  parentId?: string;
  hash: string | null;
  size: number;
  modifiedTime?: string;
}

export type SyncOperation =
  | { type: 'NOOP'; path: string }
  | { type: 'SKIP_UNRESOLVED_CONFLICT'; path: string }
  | { type: 'LINK_MANIFEST'; path: string; local: LocalFileState; remote: RemoteFileState }
  | { type: 'CONVERGED_MANIFEST'; path: string; local: LocalFileState; remote: RemoteFileState }
  | { type: 'REMOVE_MANIFEST'; path: string }
  | { type: 'UPLOAD_CREATE'; path: string; local: LocalFileState }
  | { type: 'UPLOAD_UPDATE'; path: string; local: LocalFileState; remote: RemoteFileState; base: ManifestEntry }
  | { type: 'DOWNLOAD_CREATE'; path: string; remote: RemoteFileState }
  | { type: 'DOWNLOAD_UPDATE'; path: string; local: LocalFileState; remote: RemoteFileState; base: ManifestEntry }
  | { type: 'DELETE_REMOTE'; path: string; remote: RemoteFileState; base: ManifestEntry }
  | { type: 'DELETE_LOCAL'; path: string; local: LocalFileState; base: ManifestEntry }
  | {
      type: 'RENAME_REMOTE';
      oldPath: string;
      newPath: string;
      local: LocalFileState;
      remote: RemoteFileState;
      base: ManifestEntry;
      uploadContent: boolean;
    }
  | {
      type: 'RENAME_LOCAL';
      oldPath: string;
      newPath: string;
      local: LocalFileState;
      remote: RemoteFileState;
      base: ManifestEntry;
      action: 'none' | 'pull' | 'push';
    }
  | {
      type: 'MERGE_HISTORY_INDEX';
      path: string;
      local: LocalFileState;
      remote: RemoteFileState;
      base?: ManifestEntry;
    }
  | {
      type: 'MERGE_CONFLICTS_JSON';
      path: string;
      local: LocalFileState;
      remote: RemoteFileState;
      base?: ManifestEntry;
    }
  | {
      type: 'CONFLICT';
      path: string;
      localPath?: string;
      remotePath?: string;
      local: LocalFileState | null;
      remote: RemoteFileState | null;
      base: ManifestEntry | null;
    };

export interface DiffPlanInput {
  localFiles: Map<string, LocalFileState>;
  remoteFiles: Map<string, RemoteFileState>;
  manifest: Record<string, ManifestEntry>;
  pendingRenames?: Record<string, string>; // newPath -> oldPath
  unresolvedConflictPaths?: Set<string>;
}

export function planThreeWaySync(input: DiffPlanInput): SyncOperation[] {
  const { localFiles, remoteFiles, manifest } = input;
  const pendingRenames = input.pendingRenames ?? {};
  const unresolvedConflictPaths = input.unresolvedConflictPaths ?? new Set<string>();

  const operations: SyncOperation[] = [];
  const handledLocal = new Set<string>();
  const handledRemote = new Set<string>();
  const handledManifest = new Set<string>();

  // 0. Skip files with unresolved conflicts so automated sync never overwrites them
  for (const path of unresolvedConflictPaths) {
    if (localFiles.has(path) || remoteFiles.has(path) || manifest[path]) {
      operations.push({ type: 'SKIP_UNRESOLVED_CONFLICT', path });
      handledLocal.add(path);
      handledRemote.add(path);
      handledManifest.add(path);
    }
  }

  // 1. Detect Remote Renames via Drive fileId
  const remoteByFileId = new Map<string, RemoteFileState>();
  for (const remote of remoteFiles.values()) {
    remoteByFileId.set(remote.fileId, remote);
  }

  for (const base of Object.values(manifest)) {
    const oldPath = base.path;
    if (handledManifest.has(oldPath)) continue;

    const remote = remoteByFileId.get(base.fileId);
    if (!remote || remote.path === oldPath) continue;
    if (handledRemote.has(remote.path)) continue;

    // Only treat as remote rename if target path wasn't an independent manifest entry or local file
    const newPath = remote.path;
    if (manifest[newPath] || localFiles.has(newPath) || unresolvedConflictPaths.has(newPath)) {
      continue;
    }

    const localOld = localFiles.get(oldPath);
    const remoteChanged = remote.hash === null || remote.hash !== base.hash;

    if (localOld && !handledLocal.has(oldPath)) {
      const localChanged = localOld.hash !== base.hash;
      if (!localChanged && !remoteChanged) {
        operations.push({
          type: 'RENAME_LOCAL',
          oldPath,
          newPath,
          local: localOld,
          remote,
          base,
          action: 'none',
        });
      } else if (!localChanged && remoteChanged) {
        operations.push({
          type: 'RENAME_LOCAL',
          oldPath,
          newPath,
          local: localOld,
          remote,
          base,
          action: 'pull',
        });
      } else if (localChanged && !remoteChanged) {
        operations.push({
          type: 'RENAME_LOCAL',
          oldPath,
          newPath,
          local: localOld,
          remote,
          base,
          action: 'push',
        });
      } else if (remote.hash !== null && localOld.hash === remote.hash) {
        operations.push({
          type: 'RENAME_LOCAL',
          oldPath,
          newPath,
          local: localOld,
          remote,
          base,
          action: 'none',
        });
      } else {
        operations.push({
          type: 'CONFLICT',
          path: oldPath,
          localPath: oldPath,
          remotePath: newPath,
          local: localOld,
          remote,
          base,
        });
      }

      handledLocal.add(oldPath);
      handledRemote.add(newPath);
      handledManifest.add(oldPath);
    } else if (!localOld && !remoteFiles.has(oldPath)) {
      // Local deleted oldPath while Remote renamed oldPath -> newPath
      if (!remoteChanged) {
        operations.push({
          type: 'DELETE_REMOTE',
          path: newPath,
          remote,
          base,
        });
      } else {
        operations.push({
          type: 'CONFLICT',
          path: newPath,
          localPath: oldPath,
          remotePath: newPath,
          local: null,
          remote,
          base,
        });
      }
      handledRemote.add(newPath);
      handledManifest.add(oldPath);
    }
  }

  // 2a. Explicit Local Renames recorded by vault.on('rename')
  for (const [newPath, oldPath] of Object.entries(pendingRenames)) {
    if (handledLocal.has(newPath) || handledManifest.has(oldPath) || handledRemote.has(oldPath)) {
      continue;
    }
    const base = manifest[oldPath];
    const localNew = localFiles.get(newPath);
    const remoteOld = remoteFiles.get(oldPath);
    if (!base || !localNew || localFiles.has(oldPath) || !remoteOld) {
      continue;
    }
    if (remoteFiles.has(newPath) || manifest[newPath]) {
      continue;
    }

    const remoteChanged = remoteOld.hash === null || remoteOld.hash !== base.hash;
    if (!remoteChanged) {
      operations.push({
        type: 'RENAME_REMOTE',
        oldPath,
        newPath,
        local: localNew,
        remote: remoteOld,
        base,
        uploadContent: localNew.hash !== base.hash,
      });
      handledLocal.add(newPath);
      handledRemote.add(oldPath);
      handledManifest.add(oldPath);
    }
  }

  // 2b. Implicit Hash-Matched Local Renames (e.g. renamed offline before plugin loaded)
  const deletedLocalBasesByHash = new Map<string, ManifestEntry[]>();
  for (const base of Object.values(manifest)) {
    const oldPath = base.path;
    if (handledManifest.has(oldPath) || localFiles.has(oldPath)) continue;
    const remoteOld = remoteFiles.get(oldPath);
    if (!remoteOld || handledRemote.has(oldPath)) continue;
    if (remoteOld.hash === null || remoteOld.hash !== base.hash) continue;

    const list = deletedLocalBasesByHash.get(base.hash) ?? [];
    list.push(base);
    deletedLocalBasesByHash.set(base.hash, list);
  }

  const createdLocalByHash = new Map<string, LocalFileState[]>();
  for (const local of localFiles.values()) {
    if (handledLocal.has(local.path)) continue;
    if (manifest[local.path] || remoteFiles.has(local.path)) continue;
    const list = createdLocalByHash.get(local.hash) ?? [];
    list.push(local);
    createdLocalByHash.set(local.hash, list);
  }

  for (const [hash, bases] of deletedLocalBasesByHash) {
    const locals = createdLocalByHash.get(hash);
    if (bases.length === 1 && locals && locals.length === 1) {
      const base = bases[0];
      const localNew = locals[0];
      const remoteOld = remoteFiles.get(base.path)!;
      operations.push({
        type: 'RENAME_REMOTE',
        oldPath: base.path,
        newPath: localNew.path,
        local: localNew,
        remote: remoteOld,
        base,
        uploadContent: false,
      });
      handledLocal.add(localNew.path);
      handledRemote.add(base.path);
      handledManifest.add(base.path);
    }
  }

  // 3. Remaining 3-way path comparison
  const allPaths = new Set<string>([
    ...localFiles.keys(),
    ...remoteFiles.keys(),
    ...Object.keys(manifest),
  ]);

  const sortedPaths = Array.from(allPaths).sort();

  for (const path of sortedPaths) {
    const local = handledLocal.has(path) ? undefined : localFiles.get(path);
    const remote = handledRemote.has(path) ? undefined : remoteFiles.get(path);
    const base = handledManifest.has(path) ? undefined : manifest[path];

    if (!local && !remote && !base) {
      continue;
    }

    // Content-addressed immutable history blobs never conflict
    if (isSyncHistoryObjectPath(path)) {
      if (local && remote) {
        operations.push(
          base && base.fileId === remote.fileId && base.hash === local.hash
            ? { type: 'NOOP', path }
            : { type: 'LINK_MANIFEST', path, local, remote }
        );
      } else if (local && !remote && !base) {
        operations.push({ type: 'UPLOAD_CREATE', path, local });
      } else if (!local && remote && !base) {
        operations.push({ type: 'DOWNLOAD_CREATE', path, remote });
      } else if (base && !local && remote) {
        operations.push({ type: 'DELETE_REMOTE', path, remote, base });
      } else if (base && local && !remote) {
        operations.push({ type: 'DELETE_LOCAL', path, local, base });
      } else if (base && !local && !remote) {
        operations.push({ type: 'REMOVE_MANIFEST', path });
      }
      continue;
    }

    // Append-only / structured history metadata files merge instead of conflicting
    if (path === HISTORY_INDEX_PATH || path === CONFLICTS_PATH) {
      if (local && remote) {
        const localChanged = !base || local.hash !== base.hash;
        const remoteChanged = !base || remote.hash === null || remote.hash !== base.hash;

        if (!localChanged && !remoteChanged) {
          operations.push({ type: 'NOOP', path });
        } else if (remote.hash !== null && local.hash === remote.hash) {
          operations.push(
            base
              ? { type: 'CONVERGED_MANIFEST', path, local, remote }
              : { type: 'LINK_MANIFEST', path, local, remote }
          );
        } else if (localChanged && !remoteChanged && base) {
          operations.push({ type: 'UPLOAD_UPDATE', path, local, remote, base });
        } else if (!localChanged && remoteChanged && base) {
          operations.push({ type: 'DOWNLOAD_UPDATE', path, local, remote, base });
        } else {
          operations.push({
            type: path === HISTORY_INDEX_PATH ? 'MERGE_HISTORY_INDEX' : 'MERGE_CONFLICTS_JSON',
            path,
            local,
            remote,
            base,
          });
        }
        continue;
      }
    }

    if (!base) {
      if (local && !remote) {
        operations.push({ type: 'UPLOAD_CREATE', path, local });
      } else if (!local && remote) {
        operations.push({ type: 'DOWNLOAD_CREATE', path, remote });
      } else if (local && remote) {
        if (remote.hash !== null && local.hash === remote.hash) {
          operations.push({ type: 'LINK_MANIFEST', path, local, remote });
        } else {
          operations.push({
            type: 'CONFLICT',
            path,
            local,
            remote,
            base: null,
          });
        }
      }
      continue;
    }

    // Base exists
    if (local && remote) {
      const localChanged = local.hash !== base.hash;
      const remoteChanged = remote.hash === null || remote.hash !== base.hash;

      if (!localChanged && !remoteChanged) {
        operations.push({ type: 'NOOP', path });
      } else if (localChanged && !remoteChanged) {
        operations.push({ type: 'UPLOAD_UPDATE', path, local, remote, base });
      } else if (!localChanged && remoteChanged) {
        operations.push({ type: 'DOWNLOAD_UPDATE', path, local, remote, base });
      } else if (remote.hash !== null && local.hash === remote.hash) {
        operations.push({ type: 'CONVERGED_MANIFEST', path, local, remote });
      } else {
        operations.push({
          type: 'CONFLICT',
          path,
          local,
          remote,
          base,
        });
      }
    } else if (!local && remote) {
      const remoteChanged = remote.hash === null || remote.hash !== base.hash;
      if (!remoteChanged) {
        operations.push({ type: 'DELETE_REMOTE', path, remote, base });
      } else {
        operations.push({
          type: 'CONFLICT',
          path,
          local: null,
          remote,
          base,
        });
      }
    } else if (local && !remote) {
      const localChanged = local.hash !== base.hash;
      if (!localChanged) {
        operations.push({ type: 'DELETE_LOCAL', path, local, base });
      } else {
        operations.push({
          type: 'CONFLICT',
          path,
          local,
          remote: null,
          base,
        });
      }
    } else {
      operations.push({ type: 'REMOVE_MANIFEST', path });
    }
  }

  return operations;
}
