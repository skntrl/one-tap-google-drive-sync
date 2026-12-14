import { describe, expect, it } from 'vitest';
import {
  buildConflictCopyPath,
  isPathExcluded,
  isSyncHistoryPath,
  normalizeVaultPath,
} from '../src/utils/paths';
import { LocalStorageStore } from '../src/utils/storage';
import { MemoryKeyValueStorage } from './helpers/memoryEnv';

describe('Exclusion rules & path isolation', () => {
  it('permanently excludes workspace, plugin folder, .trash, .git, .DS_Store, Thumbs.db, and _READ_ME.txt even when syncObsidianConfig is true', () => {
    const permanent = [
      '.obsidian/workspace.json',
      '.obsidian/workspace-mobile.json',
      '.obsidian/plugins/one-tap-drive-sync/data.json',
      '.obsidian/plugins/one-tap-drive-sync/main.js',
      '.obsidian/plugins/one-tap-drive-sync/manifest.json',
      '.trash/deleted-note.md',
      '.trash/sub/file.md',
      '.git/HEAD',
      '.git/objects/ab/cdef',
      '.DS_Store',
      'Notes/.DS_Store',
      'Thumbs.db',
      'Attachments/thumbs.db',
      '_READ_ME.txt',
    ];

    for (const p of permanent) {
      expect(isPathExcluded(p, { syncObsidianConfig: false }), p).toBe(true);
      expect(isPathExcluded(p, { syncObsidianConfig: true }), p).toBe(true);
    }
  });

  it('excludes .obsidian themes/snippets/other plugins by default and allows them only when opt-in is enabled', () => {
    const configPaths = [
      '.obsidian/appearance.json',
      '.obsidian/snippets/custom.css',
      '.obsidian/themes/Minimal/theme.css',
      '.obsidian/plugins/dataview/main.js',
    ];

    for (const p of configPaths) {
      expect(isPathExcluded(p, { syncObsidianConfig: false }), p).toBe(true);
      expect(isPathExcluded(p, { syncObsidianConfig: true }), p).toBe(false);
    }
  });

  it('always includes normal notes and portable .sync-history files (except .tmp)', () => {
    const synced = [
      'Inbox/Daily Note.md',
      'Assets/diagram.png',
      '.sync-history/history-index.jsonl',
      '.sync-history/conflicts.json',
      '.sync-history/objects/abcdef012345.gz',
    ];

    for (const p of synced) {
      expect(isPathExcluded(p, { syncObsidianConfig: false }), p).toBe(false);
    }
    expect(isSyncHistoryPath('.sync-history/history-index.jsonl')).toBe(true);
    expect(isPathExcluded('.sync-history/write.tmp', { syncObsidianConfig: false })).toBe(true);
  });

  it('normalizes paths and builds conflict copy filenames cleanly', () => {
    expect(normalizeVaultPath('\\Notes\\\\sub\\file.md')).toBe('Notes/sub/file.md');
    expect(normalizeVaultPath('./Notes/file.md/')).toBe('Notes/file.md');

    const ts = new Date(2026, 0, 15, 9, 5, 7).getTime();
    expect(buildConflictCopyPath('Folder/Note.md', ts)).toBe('Folder/Note.conflict-20260115-090507.md');
    expect(buildConflictCopyPath('README', ts)).toBe('README.conflict-20260115-090507');
  });
});

describe('LocalStorageStore device-local isolation', () => {
  it('namespaces credentials, tokens, fileId mappings, and startPageToken by vaultId and supports account switching', () => {
    const backing = new MemoryKeyValueStorage();
    const storeA = new LocalStorageStore('vault-alpha', backing);
    const storeB = new LocalStorageStore('vault-beta', backing);

    storeA.setCredentials({ clientId: 'cid-a', clientSecret: 'sec-a' });
    storeA.setTokens({
      accessToken: 'tok-a',
      refreshToken: 'ref-a',
      expiresAt: 999999999,
      tokenType: 'Bearer',
      scope: 'https://www.googleapis.com/auth/drive.file',
    });

    const stateA = storeA.getSyncState('Linux Laptop');
    stateA.rootFolderId = 'root-id';
    stateA.vaultFolderId = 'vault-id';
    stateA.startPageToken = 'page-42';
    stateA.manifest['Note.md'] = {
      path: 'Note.md',
      fileId: 'drive-file-1',
      hash: 'abc',
      size: 10,
    };
    storeA.setSyncState(stateA);

    // Vault B remains completely isolated
    expect(storeB.getCredentials()).toBeNull();
    expect(storeB.getTokens()).toBeNull();
    expect(storeB.getSyncState().manifest).toEqual({});

    // Keys exist in device-local storage under vault namespace
    const keys = Object.keys(backing.dump());
    expect(keys.every((k) => k.startsWith('one-tap-drive-sync:'))).toBe(true);

    // Account switch clears tokens, Drive fileIds, and startPageToken while preserving deviceId & deviceName
    const prevDeviceId = stateA.deviceId;
    storeA.clearAccountSession();

    expect(storeA.getTokens()).toBeNull();
    const afterSwitch = storeA.getSyncState();
    expect(afterSwitch.rootFolderId).toBeNull();
    expect(afterSwitch.vaultFolderId).toBeNull();
    expect(afterSwitch.startPageToken).toBeNull();
    expect(afterSwitch.manifest).toEqual({});
    expect(afterSwitch.deviceId).toBe(prevDeviceId);
    expect(afterSwitch.deviceName).toBe('Linux Laptop');
  });
});
