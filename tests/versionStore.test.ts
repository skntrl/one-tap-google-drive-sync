import { describe, expect, it } from 'vitest';
import { buildConflictMarkerText, computeLineDiff } from '../src/history/lineDiff';
import {
  compressGzip,
  decompressGzip,
  mergeConflictRecords,
  mergeHistoryEntries,
  objectPathForHash,
  VersionStore,
} from '../src/history/versionStore';
import { MemoryVaultFs } from './helpers/memoryEnv';

describe('VersionStore & CompressionStream content-addressed storage', () => {
  it('round-trips empty, text, binary, and large (>128KB) payloads with Web CompressionStream', async () => {
    const payloads = [
      new Uint8Array(0),
      new TextEncoder().encode('# Hello Obsidian\n\nLine 2'),
      new Uint8Array([0, 1, 2, 255, 128, 64, 0, 42]),
      new Uint8Array(200_000).map((_, i) => (i * 31) % 251),
    ];

    for (const original of payloads) {
      const gz = await compressGzip(original);
      const restored = await decompressGzip(gz);
      expect(restored).toEqual(original);
    }
  });

  it('deduplicates blobs by SHA-256 and safely serializes concurrent snapshot writes', async () => {
    const fs = new MemoryVaultFs('HistoryVault');
    const store = new VersionStore(fs);

    const content = new TextEncoder().encode('Same note content');
    const [e1, e2, e3, e4] = await Promise.all([
      store.recordSnapshot({
        filePath: 'a.md',
        data: content,
        deviceName: 'Device 1',
        parentHash: null,
        kind: 'push',
        timestamp: 100,
      }),
      store.recordSnapshot({
        filePath: 'b.md',
        data: content,
        deviceName: 'Device 1',
        parentHash: null,
        kind: 'push',
        timestamp: 200,
      }),
      store.recordSnapshot({
        filePath: 'c.md',
        data: new TextEncoder().encode('Different content C'),
        deviceName: 'Device 1',
        parentHash: null,
        kind: 'push',
        timestamp: 300,
      }),
      store.recordSnapshot({
        filePath: 'd.md',
        data: new TextEncoder().encode('Different content D'),
        deviceName: 'Device 1',
        parentHash: null,
        kind: 'push',
        timestamp: 400,
      }),
    ]);

    expect(e1.contentHash).toBe(e2.contentHash);
    const entries = await store.readHistoryEntries();
    expect(entries).toHaveLength(4);

    // Same content is stored only once in objects/<sha256>.gz
    const objFiles = fs.listAllPaths().filter((p) => p.startsWith('.sync-history/objects/'));
    expect(objFiles).toHaveLength(3);
    expect(await store.readBlobAsText(e1.contentHash)).toBe('Same note content');
    expect(await store.readBlobAsText(e3.contentHash)).toBe('Different content C');
  });

  it('prunes old history by count (50) and age (90d) while ALWAYS preserving unresolved conflict snapshots', async () => {
    const fs = new MemoryVaultFs('PruneVault');
    const store = new VersionStore(fs);

    const baseTime = 1_700_000_000_000;
    const conflict = await store.recordConflict({
      filePath: 'important.md',
      localData: new TextEncoder().encode('old conflict local'),
      remoteData: new TextEncoder().encode('old conflict remote'),
      baseHash: null,
      localDevice: 'Laptop',
      remoteDevice: 'Phone',
      timestamp: baseTime - 200 * 24 * 60 * 60 * 1000, // 200 days old
    });

    // Add 55 newer revisions to push the conflict entries past the latest 50
    for (let i = 0; i < 55; i++) {
      await store.recordSnapshot({
        filePath: 'important.md',
        data: new TextEncoder().encode(`version ${i}`),
        deviceName: 'Laptop',
        parentHash: null,
        kind: 'push',
        timestamp: baseTime + i * 1000,
      });
    }

    const prune50 = await store.pruneHistory('50', baseTime + 100_000);
    expect(prune50.removedEntries).toBe(5); // 57 total - (50 recent + 2 unresolved conflict snapshots)
    expect(await store.readBlobAsText(conflict.localHash!)).toBe('old conflict local');
    expect(await store.readBlobAsText(conflict.remoteHash!)).toBe('old conflict remote');

    // Also verify 90d retention retains unresolved conflict snapshots older than 90 days
    const prune90d = await store.pruneHistory('90d', baseTime + 200_000);
    expect(prune90d.removedEntries).toBe(0);
    expect(await fs.exists(objectPathForHash(conflict.localHash!))).toBe(true);
    expect(await fs.exists(objectPathForHash(conflict.remoteHash!))).toBe(true);

    // Once resolved, pruning by 90d removes old expired snapshots and garbage-collects orphan blobs
    await store.resolveConflict(conflict.id, 'keep-local');
    const pruneAfterResolve = await store.pruneHistory('90d', baseTime + 200_000);
    expect(pruneAfterResolve.removedEntries).toBe(2);
    expect(pruneAfterResolve.removedBlobs).toBe(2);
    expect(await fs.exists(objectPathForHash(conflict.localHash!))).toBe(false);
  });

  it('merges history-index.jsonl and conflicts.json across concurrent devices cleanly', () => {
    const baseHist = [
      JSON.stringify({ id: '1', timestamp: 100, deviceName: 'A', filePath: 'a.md', contentHash: 'h1', parentHash: null, kind: 'push' }),
      JSON.stringify({ id: '2', timestamp: 200, deviceName: 'A', filePath: 'a.md', contentHash: 'h2', parentHash: 'h1', kind: 'push' }),
    ].join('\n');
    const localHist = [
      JSON.stringify({ id: '2', timestamp: 200, deviceName: 'A', filePath: 'a.md', contentHash: 'h2', parentHash: 'h1', kind: 'push' }),
      JSON.stringify({ id: '3', timestamp: 300, deviceName: 'A', filePath: 'a.md', contentHash: 'h3', parentHash: 'h2', kind: 'push' }),
    ].join('\n');
    const remoteHist = [
      JSON.stringify({ id: '1', timestamp: 100, deviceName: 'A', filePath: 'a.md', contentHash: 'h1', parentHash: null, kind: 'push' }),
      JSON.stringify({ id: '2', timestamp: 200, deviceName: 'A', filePath: 'a.md', contentHash: 'h2', parentHash: 'h1', kind: 'push' }),
      JSON.stringify({ id: '4', timestamp: 400, deviceName: 'B', filePath: 'b.md', contentHash: 'h4', parentHash: null, kind: 'push' }),
    ].join('\n');

    const merged = mergeHistoryEntries(baseHist, localHist, remoteHist);
    expect(merged.map((e) => e.id)).toEqual(['2', '3', '4']);

    const localConf = JSON.stringify({
      version: 1,
      conflicts: [
        { id: 'c1', filePath: 'a.md', createdAt: 10, localHash: 'l', remoteHash: 'r', baseHash: 'b', localDevice: 'A', status: 'resolved', resolvedAt: 50, resolution: 'manual-merge' },
      ],
    });
    const remoteConf = JSON.stringify({
      version: 1,
      conflicts: [
        { id: 'c1', filePath: 'a.md', createdAt: 10, localHash: 'l', remoteHash: 'r', baseHash: 'b', localDevice: 'A', status: 'unresolved' },
        { id: 'c2', filePath: 'b.md', createdAt: 20, localHash: 'l2', remoteHash: 'r2', baseHash: 'b2', localDevice: 'B', status: 'unresolved' },
      ],
    });

    const mergedConf = mergeConflictRecords(null, localConf, remoteConf);
    expect(mergedConf).toHaveLength(2);
    expect(mergedConf.find((c) => c.id === 'c1')?.status).toBe('resolved');
    expect(mergedConf.find((c) => c.id === 'c2')?.status).toBe('unresolved');
  });
});

describe('Pure TypeScript LCS line diff', () => {
  it('computes accurate line-level additions, removals, context, and conflict markers', () => {
    const left = 'line 1\nold line 2\nline 3\nline 4';
    const right = 'line 1\nnew line 2\ninserted line\nline 3\nline 4';
    const diff = computeLineDiff(left, right);

    expect(diff).toEqual([
      { type: 'context', text: 'line 1', leftLine: 1, rightLine: 1 },
      { type: 'removed', text: 'old line 2', leftLine: 2 },
      { type: 'added', text: 'new line 2', rightLine: 2 },
      { type: 'added', text: 'inserted line', rightLine: 3 },
      { type: 'context', text: 'line 3', leftLine: 3, rightLine: 4 },
      { type: 'context', text: 'line 4', leftLine: 4, rightLine: 5 },
    ]);

    const conflictText = buildConflictMarkerText(left, right, 'DeviceA', 'Drive');
    expect(conflictText).toContain('<<<<<<< DeviceA');
    expect(conflictText).toContain('old line 2');
    expect(conflictText).toContain('=======');
    expect(conflictText).toContain('new line 2');
    expect(conflictText).toContain('>>>>>>> Drive');
  });
});
