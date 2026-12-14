import { describe, expect, it } from 'vitest';
import { DeviceAuthService, DRIVE_FILE_SCOPE } from '../src/auth/deviceAuth';
import { DriveClient } from '../src/drive/driveClient';
import { VersionStore } from '../src/history/versionStore';
import { SyncService } from '../src/sync/syncService';
import { DEFAULT_SETTINGS, PluginSettings } from '../src/types';
import { DRIVE_READ_ME_NAME, DRIVE_ROOT_FOLDER } from '../src/utils/paths';
import { LocalStorageStore } from '../src/utils/storage';
import { MemoryKeyValueStorage, MemoryVaultFs, MockGoogleDriveHttp } from './helpers/memoryEnv';

function createDevice(
  deviceName: string,
  driveHttp: MockGoogleDriveHttp,
  vaultName = 'MyNotes',
  settingsOverride: Partial<PluginSettings> = {}
) {
  const fs = new MemoryVaultFs(vaultName);
  const kv = new MemoryKeyValueStorage();
  const store = new LocalStorageStore(`vault-${deviceName}`, kv);
  const state = store.getSyncState(deviceName);
  state.deviceName = deviceName;
  store.setSyncState(state);

  const auth = new DeviceAuthService(driveHttp, store);
  auth.saveCredentials({ clientId: 'cid', clientSecret: 'csec' });
  store.setTokens({
    accessToken: `acc-${deviceName}`,
    refreshToken: `ref-${deviceName}`,
    expiresAt: Date.now() + 3_600_000,
    tokenType: 'Bearer',
    scope: DRIVE_FILE_SCOPE,
  });

  const drive = new DriveClient(driveHttp, auth, { sleep: async () => undefined, random: () => 0 });
  const versionStore = new VersionStore(fs);
  const settings: PluginSettings = { ...DEFAULT_SETTINGS, ...settingsOverride };
  const syncService = new SyncService(fs, drive, auth, store, versionStore, () => settings, {
    isNavigatorOnline: () => true,
  });

  return { fs, kv, store, auth, drive, versionStore, syncService, settings };
}

describe('SyncService end-to-end lifecycle, conflicts & account switching', () => {
  it('isolates Drive storage in ObsidianSync/<VaultName>/ with _READ_ME.txt and syncs notes + .sync-history across two devices', async () => {
    const cloud = new MockGoogleDriveHttp();
    const deviceA = createDevice('Linux Laptop', cloud);
    const deviceB = createDevice('Android Phone', cloud);

    await deviceA.fs.writeText('Daily/2026-12-14.md', '# Today\n- Sync works\n');
    await deviceA.fs.writeText('.obsidian/workspace.json', '{"secret":"local-only"}');
    await deviceA.fs.writeText('.obsidian/plugins/one-tap-drive-sync/data.json', '{"bad":true}');

    const resA = await deviceA.syncService.runSync('manual');
    expect(resA.success).toBe(true);
    expect(resA.uploaded).toBe(1);

    // Verify Drive created ObsidianSync/<VaultName>/_READ_ME.txt and excluded workspace/plugin files
    const driveNames = cloud
      .getAllItems()
      .filter((i) => !i.trashed)
      .map((i) => i.name);
    expect(driveNames).toContain(DRIVE_ROOT_FOLDER);
    expect(driveNames).toContain('MyNotes');
    expect(driveNames).toContain(DRIVE_READ_ME_NAME);
    expect(driveNames).toContain('2026-12-14.md');
    expect(driveNames).not.toContain('workspace.json');
    expect(driveNames).not.toContain('data.json');

    // Device B startup gate pulls note + portable .sync-history/, ignores _READ_ME.txt locally
    const resB = await deviceB.syncService.runSync('startup-gate');
    expect(resB.success).toBe(true);
    expect(resB.downloaded).toBe(1);
    expect(await deviceB.fs.readText('Daily/2026-12-14.md')).toBe('# Today\n- Sync works\n');
    expect(await deviceB.fs.exists(DRIVE_READ_ME_NAME)).toBe(false);

    // Portable history arrived on Device B!
    const historyB = await deviceB.versionStore.getHistoryForFile('Daily/2026-12-14.md');
    expect(historyB).toHaveLength(1);
    expect(historyB[0].deviceName).toBe('Linux Laptop');
    expect(historyB[0].kind).toBe('push');
  });

  it('detects conflicts without overwriting, keeps unresolved conflicts safe, and resolves via Manual Merge, Keep Local, Keep Remote, and Restore Version', async () => {
    const cloud = new MockGoogleDriveHttp();
    const deviceA = createDevice('Desktop', cloud);
    const deviceB = createDevice('Mobile', cloud);

    await deviceA.fs.writeText('Spec.md', 'Line 1\nBase Line 2\nLine 3');
    await deviceA.syncService.runSync('manual');
    await deviceB.syncService.runSync('startup-gate');

    // Divergent edits on both devices
    await deviceA.fs.writeText('Spec.md', 'Line 1\nDesktop Edit\nLine 3');
    await deviceB.fs.writeText('Spec.md', 'Line 1\nMobile Edit\nLine 3');

    await deviceA.syncService.runSync('manual');
    const conflictResB = await deviceB.syncService.runSync('manual');

    expect(conflictResB.success).toBe(true);
    expect(conflictResB.conflictsCreated).toBe(1);

    // Device B keeps its own active file untouched
    expect(await deviceB.fs.readText('Spec.md')).toBe('Line 1\nMobile Edit\nLine 3');

    const conflicts = await deviceB.versionStore.getUnresolvedConflicts();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].baseHash).toBeTruthy();
    expect(await deviceB.versionStore.readBlobAsText(conflicts[0].localHash!)).toBe('Line 1\nMobile Edit\nLine 3');
    expect(await deviceB.versionStore.readBlobAsText(conflicts[0].remoteHash!)).toBe('Line 1\nDesktop Edit\nLine 3');

    // Re-running automated sync skips overwriting the unresolved conflict file
    const resB2 = await deviceB.syncService.runSync('manual');
    expect(resB2.conflictsCreated).toBe(0);
    expect(await deviceB.fs.readText('Spec.md')).toBe('Line 1\nMobile Edit\nLine 3');

    // Resolve via Manual Merge on Device B -> pushes merged revision cleanly to Drive and Device A!
    await deviceB.syncService.resolveConflictAction({
      conflict: conflicts[0],
      resolution: 'manual-merge',
      mergedText: 'Line 1\nDesktop + Mobile Merged\nLine 3',
    });

    expect(await deviceB.versionStore.getUnresolvedConflicts()).toHaveLength(0);
    const pushMerged = await deviceB.syncService.runSync('post-resolution');
    expect(pushMerged.success).toBe(true);
    expect(pushMerged.conflictsCreated).toBe(0);

    const pullA = await deviceA.syncService.runSync('manual');
    expect(pullA.success).toBe(true);
    expect(await deviceA.fs.readText('Spec.md')).toBe('Line 1\nDesktop + Mobile Merged\nLine 3');

    // Now test Keep Remote and Keep Local resolutions on new conflicts
    await deviceA.fs.writeText('KeepTest.md', 'V0');
    await deviceA.syncService.runSync('manual');
    await deviceB.syncService.runSync('manual');

    await deviceA.fs.writeText('KeepTest.md', 'V1-A');
    await deviceB.fs.writeText('KeepTest.md', 'V1-B');
    await deviceA.syncService.runSync('manual');
    await deviceB.syncService.runSync('manual');

    const cKeepRemote = (await deviceB.versionStore.getUnresolvedConflicts())[0];
    await deviceB.syncService.resolveConflictAction({
      conflict: cKeepRemote,
      resolution: 'keep-remote',
    });
    expect(await deviceB.fs.readText('KeepTest.md')).toBe('V1-A');
    const syncAfterKeepRemote = await deviceB.syncService.runSync('post-resolution');
    expect(syncAfterKeepRemote.conflictsCreated).toBe(0);

    // Test Keep Local
    await deviceA.fs.writeText('KeepTest.md', 'V2-A');
    await deviceB.fs.writeText('KeepTest.md', 'V2-B');
    await deviceA.syncService.runSync('manual');
    await deviceB.syncService.runSync('manual');

    const cKeepLocal = (await deviceB.versionStore.getUnresolvedConflicts())[0];
    await deviceB.syncService.resolveConflictAction({
      conflict: cKeepLocal,
      resolution: 'keep-local',
    });
    await deviceB.syncService.runSync('post-resolution');
    await deviceA.syncService.runSync('manual');
    expect(await deviceA.fs.readText('KeepTest.md')).toBe('V2-B');

    // Test Restore Selected Version (back to V0)
    const histKeep = await deviceB.versionStore.getHistoryForFile('KeepTest.md');
    const v0Entry = histKeep.find((h) => h.parentHash === null);
    expect(v0Entry).toBeDefined();
    await deviceB.syncService.restoreHistoryVersion('KeepTest.md', v0Entry!.contentHash);
    expect(await deviceB.fs.readText('KeepTest.md')).toBe('V0');
  });

  it('switches Gmail accounts seamlessly and matches unchanged files on secondary device by SHA-256 without duplicating', async () => {
    const oldCloud = new MockGoogleDriveHttp();
    const newCloud = new MockGoogleDriveHttp();

    // Device A & Device B initially synced on old Gmail
    const devA = createDevice('Laptop', oldCloud, 'SharedVault');
    await devA.fs.writeText('Notes/Alpha.md', '# Alpha');
    await devA.fs.writeText('Notes/Beta.md', '# Beta');
    await devA.syncService.runSync('manual');

    const devB = createDevice('Tablet', oldCloud, 'SharedVault');
    await devB.syncService.runSync('manual');
    expect(await devB.fs.readText('Notes/Beta.md')).toBe('# Beta');

    // Switch Google Account on Device A -> clears tokens/fileIds/startPageToken, keeps notes & .sync-history/
    devA.auth.signOut(true);
    devA.store.setTokens({
      accessToken: 'new-gmail-acc-a',
      refreshToken: 'new-gmail-ref-a',
      expiresAt: Date.now() + 3_600_000,
      tokenType: 'Bearer',
      scope: DRIVE_FILE_SCOPE,
    });
    const devAOnNewCloud = new SyncService(
      devA.fs,
      new DriveClient(newCloud, devA.auth, { sleep: async () => undefined, random: () => 0 }),
      devA.auth,
      devA.store,
      devA.versionStore,
      () => devA.settings,
      { isNavigatorOnline: () => true }
    );

    const migrateResA = await devAOnNewCloud.runSync('manual');
    expect(migrateResA.success).toBe(true);
    expect(migrateResA.uploaded).toBe(2);

    // Switch Device B to the same new Gmail -> should LINK both files by SHA-256 without uploading or downloading or duplicating!
    devB.auth.signOut(true);
    devB.store.setTokens({
      accessToken: 'new-gmail-acc-b',
      refreshToken: 'new-gmail-ref-b',
      expiresAt: Date.now() + 3_600_000,
      tokenType: 'Bearer',
      scope: DRIVE_FILE_SCOPE,
    });
    const devBOnNewCloud = new SyncService(
      devB.fs,
      new DriveClient(newCloud, devB.auth, { sleep: async () => undefined, random: () => 0 }),
      devB.auth,
      devB.store,
      devB.versionStore,
      () => devB.settings,
      { isNavigatorOnline: () => true }
    );

    const switchResB = await devBOnNewCloud.runSync('manual');
    expect(switchResB.success).toBe(true);
    expect(switchResB.linked).toBe(2);
    expect(switchResB.uploaded).toBe(0);
    expect(switchResB.downloaded).toBe(0);
    expect(switchResB.conflictsCreated).toBe(0);
  });

  it('enforces single-flight sync lock and bounded concurrency of at most 4 parallel Drive operations', async () => {
    const cloud = new MockGoogleDriveHttp();
    const dev = createDevice('BatchDevice', cloud);

    for (let i = 0; i < 12; i++) {
      await dev.fs.writeText(`Batch/Note-${i}.md`, `Content #${i}`);
    }

    // Trigger overlapping sync calls concurrently
    const [r1, r2] = await Promise.all([
      dev.syncService.runSync('manual'),
      dev.syncService.runSync('auto-idle'),
    ]);

    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);
    expect(r1.uploaded).toBe(12);
    expect(cloud.maxConcurrentRequests).toBeLessThanOrEqual(4);
  });

  it('fast-paths startup-gate via changes.list when no changes exist, and runs full 3-way check when offline edits were marked', async () => {
    const cloud = new MockGoogleDriveHttp();
    const devA = createDevice('Primary', cloud);
    const devB = createDevice('Secondary', cloud);

    await devA.fs.writeText('Guide.md', 'Initial content');
    await devA.syncService.runSync('manual');
    await devB.syncService.runSync('startup-gate');

    // Clear request log and run startup-gate with zero changes -> should NOT call files.list full scan!
    cloud.requestLog = [];
    const fastRes = await devB.syncService.runSync('startup-gate');
    expect(fastRes.success).toBe(true);
    expect(cloud.requestLog.some((r) => r.url.includes('/drive/v3/changes?'))).toBe(true);
    expect(cloud.requestLog.some((r) => r.url.includes('/drive/v3/files?q=trashed'))).toBe(false);

    // Simulate offline edit on devB -> marks offlineEditedPaths -> next startup-gate runs full 3-way check!
    await devB.fs.writeText('Guide.md', 'Edited offline');
    devB.syncService.markLocalChange('Guide.md', true);

    cloud.requestLog = [];
    const fullCheckRes = await devB.syncService.runSync('startup-gate');
    expect(fullCheckRes.success).toBe(true);
    expect(fullCheckRes.uploaded).toBe(1);
    expect(cloud.requestLog.some((r) => r.url.includes('/drive/v3/files?q=trashed'))).toBe(true);
  });

  it('supports optional .conflict copy files and local/remote renames without duplicate Drive files', async () => {
    const cloud = new MockGoogleDriveHttp();
    const devA = createDevice('Laptop', cloud);
    const devB = createDevice('Phone', cloud, 'MyNotes', { createConflictCopy: true });

    await devA.fs.writeText('Folder/Idea.md', 'Original Idea');
    await devA.syncService.runSync('manual');
    await devB.syncService.runSync('manual');

    // Rename on devA and sync
    await devA.fs.rename('Folder/Idea.md', 'Archive/RenamedIdea.md');
    devA.syncService.markLocalRename('Folder/Idea.md', 'Archive/RenamedIdea.md');
    const renameResA = await devA.syncService.runSync('manual');
    expect(renameResA.renamed).toBe(1);

    // devB pulls remote rename via fileId
    const renameResB = await devB.syncService.runSync('manual');
    expect(renameResB.renamed).toBe(1);
    expect(await devB.fs.exists('Folder/Idea.md')).toBe(false);
    expect(await devB.fs.readText('Archive/RenamedIdea.md')).toBe('Original Idea');

    // Trigger conflict with createConflictCopy: true on devB
    await devA.fs.writeText('Archive/RenamedIdea.md', 'Remote Idea');
    await devB.fs.writeText('Archive/RenamedIdea.md', 'Local Phone Idea');
    await devA.syncService.runSync('manual');
    const confRes = await devB.syncService.runSync('manual');
    expect(confRes.conflictsCreated).toBe(1);
    expect(await devB.fs.readText('Archive/RenamedIdea.md')).toBe('Local Phone Idea');

    const conflictCopy = devB.fs
      .listAllPaths()
      .find((p) => p.startsWith('Archive/RenamedIdea.conflict-'));
    expect(conflictCopy).toBeDefined();
    expect(await devB.fs.readText(conflictCopy!)).toBe('Remote Idea');
  });
});
