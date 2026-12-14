import { describe, expect, it } from 'vitest';
import { LocalFileState, planThreeWaySync, RemoteFileState } from '../src/sync/diffEngine';
import { ManifestEntry } from '../src/types';
import { CONFLICTS_PATH, HISTORY_INDEX_PATH, SYNC_HISTORY_OBJECTS_DIR } from '../src/utils/paths';

function local(path: string, hash: string): [string, LocalFileState] {
  return [path, { path, hash, size: 100, mtime: 1000 }];
}

function remote(path: string, fileId: string, hash: string | null): [string, RemoteFileState] {
  return [path, { path, fileId, hash, size: 100, parentId: 'root' }];
}

function base(path: string, fileId: string, hash: string): [string, ManifestEntry] {
  return [path, { path, fileId, hash, size: 100 }];
}

describe('planThreeWaySync - Full 3-Way Diff Matrix', () => {
  it('handles create locally and create remotely', () => {
    const ops = planThreeWaySync({
      localFiles: new Map([local('local-only.md', 'h1')]),
      remoteFiles: new Map([remote('remote-only.md', 'f2', 'h2')]),
      manifest: {},
    });

    expect(ops).toEqual([
      { type: 'UPLOAD_CREATE', path: 'local-only.md', local: { path: 'local-only.md', hash: 'h1', size: 100, mtime: 1000 } },
      { type: 'DOWNLOAD_CREATE', path: 'remote-only.md', remote: { path: 'remote-only.md', fileId: 'f2', hash: 'h2', size: 100, parentId: 'root' } },
    ]);
  });

  it('handles unchanged, local edit, remote edit, and converged identical edits', () => {
    const ops = planThreeWaySync({
      localFiles: new Map([
        local('same.md', 'h0'),
        local('local-edit.md', 'h1'),
        local('remote-edit.md', 'h0'),
        local('converged.md', 'h2'),
      ]),
      remoteFiles: new Map([
        remote('same.md', 'f1', 'h0'),
        remote('local-edit.md', 'f2', 'h0'),
        remote('remote-edit.md', 'f3', 'h1'),
        remote('converged.md', 'f4', 'h2'),
      ]),
      manifest: Object.fromEntries([
        base('same.md', 'f1', 'h0'),
        base('local-edit.md', 'f2', 'h0'),
        base('remote-edit.md', 'f3', 'h0'),
        base('converged.md', 'f4', 'h0'),
      ]),
    });

    const byPath = new Map(ops.map((o) => ['path' in o ? o.path : o.newPath, o.type]));
    expect(byPath.get('same.md')).toBe('NOOP');
    expect(byPath.get('local-edit.md')).toBe('UPLOAD_UPDATE');
    expect(byPath.get('remote-edit.md')).toBe('DOWNLOAD_UPDATE');
    expect(byPath.get('converged.md')).toBe('CONVERGED_MANIFEST');
  });

  it('handles delete locally, delete remotely, and delete on both sides', () => {
    const ops = planThreeWaySync({
      localFiles: new Map([local('del-remote.md', 'h0')]),
      remoteFiles: new Map([remote('del-local.md', 'f1', 'h0')]),
      manifest: Object.fromEntries([
        base('del-local.md', 'f1', 'h0'),
        base('del-remote.md', 'f2', 'h0'),
        base('del-both.md', 'f3', 'h0'),
      ]),
    });

    const byPath = new Map(ops.map((o) => ['path' in o ? o.path : o.newPath, o.type]));
    expect(byPath.get('del-local.md')).toBe('DELETE_REMOTE');
    expect(byPath.get('del-remote.md')).toBe('DELETE_LOCAL');
    expect(byPath.get('del-both.md')).toBe('REMOVE_MANIFEST');
  });

  it('detects conflicts on divergent edits, divergent creation, and edit-vs-delete', () => {
    const ops = planThreeWaySync({
      localFiles: new Map([
        local('both-edited.md', 'h_local'),
        local('both-created.md', 'h_local'),
        local('edit-vs-remote-del.md', 'h_local'),
      ]),
      remoteFiles: new Map([
        remote('both-edited.md', 'f1', 'h_remote'),
        remote('both-created.md', 'f2', 'h_remote'),
        remote('del-vs-remote-edit.md', 'f4', 'h_remote'),
      ]),
      manifest: Object.fromEntries([
        base('both-edited.md', 'f1', 'h_base'),
        base('edit-vs-remote-del.md', 'f3', 'h_base'),
        base('del-vs-remote-edit.md', 'f4', 'h_base'),
      ]),
    });

    for (const path of ['both-edited.md', 'both-created.md', 'edit-vs-remote-del.md', 'del-vs-remote-edit.md']) {
      const op = ops.find((o) => 'path' in o && o.path === path);
      expect(op?.type).toBe('CONFLICT');
    }
  });

  it('links matching SHA-256 files without uploading or duplicating (account switch / secondary device)', () => {
    const ops = planThreeWaySync({
      localFiles: new Map([local('notes/existing.md', 'sha_same')]),
      remoteFiles: new Map([remote('notes/existing.md', 'new_drive_id', 'sha_same')]),
      manifest: {}, // Empty manifest after switching Gmail accounts
    });

    expect(ops).toHaveLength(1);
    expect(ops[0].type).toBe('LINK_MANIFEST');
  });

  it('detects explicit local rename (including content edit) and implicit hash-matched rename', () => {
    const ops = planThreeWaySync({
      localFiles: new Map([
        local('renamed-explicit.md', 'h_edited'),
        local('renamed-offline.md', 'h_offline'),
        local('dup-new-1.md', 'h_dup'),
        local('dup-new-2.md', 'h_dup'),
      ]),
      remoteFiles: new Map([
        remote('old-explicit.md', 'f1', 'h1'),
        remote('old-offline.md', 'f2', 'h_offline'),
        remote('dup-old-1.md', 'f3', 'h_dup'),
        remote('dup-old-2.md', 'f4', 'h_dup'),
      ]),
      manifest: Object.fromEntries([
        base('old-explicit.md', 'f1', 'h1'),
        base('old-offline.md', 'f2', 'h_offline'),
        base('dup-old-1.md', 'f3', 'h_dup'),
        base('dup-old-2.md', 'f4', 'h_dup'),
      ]),
      pendingRenames: {
        'renamed-explicit.md': 'old-explicit.md',
      },
    });

    const explicitRename = ops.find((o) => o.type === 'RENAME_REMOTE' && o.oldPath === 'old-explicit.md');
    expect(explicitRename).toBeDefined();
    if (explicitRename?.type === 'RENAME_REMOTE') {
      expect(explicitRename.newPath).toBe('renamed-explicit.md');
      expect(explicitRename.uploadContent).toBe(true);
    }

    const offlineRename = ops.find((o) => o.type === 'RENAME_REMOTE' && o.oldPath === 'old-offline.md');
    expect(offlineRename).toBeDefined();
    if (offlineRename?.type === 'RENAME_REMOTE') {
      expect(offlineRename.newPath).toBe('renamed-offline.md');
      expect(offlineRename.uploadContent).toBe(false);
    }

    // Ambiguous duplicates with identical hash must NOT be cross-renamed blindly
    const falseDupRename = ops.find((o) => o.type === 'RENAME_REMOTE' && o.oldPath.startsWith('dup-old'));
    expect(falseDupRename).toBeUndefined();
  });

  it('detects remote rename via Drive fileId across unchanged, pull, push, and conflict variants', () => {
    const ops = planThreeWaySync({
      localFiles: new Map([
        local('a-old.md', 'ha'),
        local('b-old.md', 'hb'),
        local('c-old.md', 'hc_edited'),
        local('d-old.md', 'hd_local'),
      ]),
      remoteFiles: new Map([
        remote('a-new.md', 'fa', 'ha'),
        remote('b-new.md', 'fb', 'hb_remote'),
        remote('c-new.md', 'fc', 'hc'),
        remote('d-new.md', 'fd', 'hd_remote'),
      ]),
      manifest: Object.fromEntries([
        base('a-old.md', 'fa', 'ha'),
        base('b-old.md', 'fb', 'hb'),
        base('c-old.md', 'fc', 'hc'),
        base('d-old.md', 'fd', 'hd'),
      ]),
    });

    const opA = ops.find((o) => o.type === 'RENAME_LOCAL' && o.oldPath === 'a-old.md');
    expect(opA && opA.type === 'RENAME_LOCAL' ? opA.action : null).toBe('none');

    const opB = ops.find((o) => o.type === 'RENAME_LOCAL' && o.oldPath === 'b-old.md');
    expect(opB && opB.type === 'RENAME_LOCAL' ? opB.action : null).toBe('pull');

    const opC = ops.find((o) => o.type === 'RENAME_LOCAL' && o.oldPath === 'c-old.md');
    expect(opC && opC.type === 'RENAME_LOCAL' ? opC.action : null).toBe('push');

    const opD = ops.find((o) => o.type === 'CONFLICT' && o.path === 'd-old.md');
    expect(opD?.type).toBe('CONFLICT');
  });

  it('skips files with unresolved conflicts and merges .sync-history metadata files', () => {
    const objPath = `${SYNC_HISTORY_OBJECTS_DIR}/abc123.gz`;
    const ops = planThreeWaySync({
      localFiles: new Map([
        local('conflicted.md', 'hl'),
        local(objPath, 'hobj'),
        local(HISTORY_INDEX_PATH, 'hidx_l'),
        local(CONFLICTS_PATH, 'hconf_l'),
      ]),
      remoteFiles: new Map([
        remote('conflicted.md', 'fc', 'hr'),
        remote(objPath, 'fobj', 'hobj'),
        remote(HISTORY_INDEX_PATH, 'fidx', 'hidx_r'),
        remote(CONFLICTS_PATH, 'fconf', 'hconf_r'),
      ]),
      manifest: Object.fromEntries([
        base('conflicted.md', 'fc', 'hb'),
        base(HISTORY_INDEX_PATH, 'fidx', 'hidx_b'),
        base(CONFLICTS_PATH, 'fconf', 'hconf_b'),
      ]),
      unresolvedConflictPaths: new Set(['conflicted.md']),
    });

    expect(ops.find((o) => 'path' in o && o.path === 'conflicted.md')?.type).toBe('SKIP_UNRESOLVED_CONFLICT');
    expect(ops.find((o) => 'path' in o && o.path === objPath)?.type).toBe('LINK_MANIFEST');
    expect(ops.find((o) => 'path' in o && o.path === HISTORY_INDEX_PATH)?.type).toBe('MERGE_HISTORY_INDEX');
    expect(ops.find((o) => 'path' in o && o.path === CONFLICTS_PATH)?.type).toBe('MERGE_CONFLICTS_JSON');
  });
});
