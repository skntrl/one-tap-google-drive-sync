import {
  ConflictRecord,
  ConflictResolutionKind,
  HistoryEntry,
  HistoryEntryKind,
  HistoryRetention,
  VaultFileSystem,
} from '../types';
import { generateId, sha256Hex, toExactArrayBuffer } from '../utils/hash';
import {
  CONFLICTS_PATH,
  HISTORY_INDEX_PATH,
  normalizeVaultPath,
  SYNC_HISTORY_DIR,
  SYNC_HISTORY_OBJECTS_DIR,
} from '../utils/paths';

const textDecoder = new TextDecoder('utf-8');
const textEncoder = new TextEncoder();

async function readAllBytesFromStream(readable: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value && value.byteLength > 0) {
      chunks.push(value);
      total += value.byteLength;
    }
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function compressGzip(data: ArrayBuffer | Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === 'undefined') {
    throw new Error('Web CompressionStream API is unavailable in this environment.');
  }
  const input = new Uint8Array(toExactArrayBuffer(data));
  const stream = new CompressionStream('gzip');
  const readPromise = readAllBytesFromStream(stream.readable);
  const writer = stream.writable.getWriter();
  await writer.write(input);
  await writer.close();
  return readPromise;
}

export async function decompressGzip(compressed: ArrayBuffer | Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Web DecompressionStream API is unavailable in this environment.');
  }
  const input = new Uint8Array(toExactArrayBuffer(compressed));
  const stream = new DecompressionStream('gzip');
  const readPromise = readAllBytesFromStream(stream.readable);
  const writer = stream.writable.getWriter();
  await writer.write(input);
  await writer.close();
  return readPromise;
}

export function objectPathForHash(hash: string): string {
  return `${SYNC_HISTORY_OBJECTS_DIR}/${hash}.gz`;
}

export function parseHistoryIndexJsonl(raw: string): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed) as Partial<HistoryEntry>;
      if (parsed && parsed.id && parsed.filePath && parsed.contentHash && parsed.kind) {
        entries.push({
          id: parsed.id,
          timestamp: Number(parsed.timestamp) || 0,
          deviceName: parsed.deviceName || 'Unknown Device',
          filePath: normalizeVaultPath(parsed.filePath),
          contentHash: parsed.contentHash,
          parentHash: parsed.parentHash ?? null,
          kind: parsed.kind,
        });
      }
    } catch {
      // Skip malformed line safely
    }
  }
  return entries;
}

export function serializeHistoryIndexJsonl(entries: HistoryEntry[]): string {
  if (entries.length === 0) {
    return '';
  }
  return entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

export function mergeHistoryEntries(
  baseRaw: string | null,
  localRaw: string,
  remoteRaw: string
): HistoryEntry[] {
  const baseMap = new Map<string, HistoryEntry>();
  if (baseRaw) {
    for (const item of parseHistoryIndexJsonl(baseRaw)) {
      baseMap.set(item.id, item);
    }
  }

  const localMap = new Map<string, HistoryEntry>();
  for (const item of parseHistoryIndexJsonl(localRaw)) {
    localMap.set(item.id, item);
  }

  const remoteMap = new Map<string, HistoryEntry>();
  for (const item of parseHistoryIndexJsonl(remoteRaw)) {
    remoteMap.set(item.id, item);
  }

  const merged = new Map<string, HistoryEntry>();

  // 3-way set merge: survive if in both local & remote, or newly added on either side
  for (const [id, entry] of localMap) {
    if (!baseMap.has(id) || remoteMap.has(id)) {
      merged.set(id, entry);
    }
  }
  for (const [id, entry] of remoteMap) {
    if (!baseMap.has(id) || localMap.has(id)) {
      if (!merged.has(id)) {
        merged.set(id, entry);
      }
    }
  }

  return Array.from(merged.values()).sort((a, b) => {
    if (a.timestamp !== b.timestamp) {
      return a.timestamp - b.timestamp;
    }
    return a.id.localeCompare(b.id);
  });
}

export function parseConflictsJson(raw: string): ConflictRecord[] {
  if (!raw.trim()) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { conflicts?: unknown }).conflicts)
        ? (parsed as { conflicts: unknown[] }).conflicts
        : [];
    return list
      .filter((c): c is ConflictRecord => Boolean(c && typeof c === 'object' && (c as ConflictRecord).id && (c as ConflictRecord).filePath))
      .map((c) => ({
        ...c,
        filePath: normalizeVaultPath(c.filePath),
      }));
  } catch {
    return [];
  }
}

export function serializeConflictsJson(conflicts: ConflictRecord[]): string {
  return JSON.stringify({ version: 1, conflicts }, null, 2) + '\n';
}

export function mergeConflictRecords(
  baseRaw: string | null,
  localRaw: string,
  remoteRaw: string
): ConflictRecord[] {
  const baseMap = new Map(parseConflictsJson(baseRaw ?? '').map((c) => [c.id, c]));
  const localMap = new Map(parseConflictsJson(localRaw).map((c) => [c.id, c]));
  const remoteMap = new Map(parseConflictsJson(remoteRaw).map((c) => [c.id, c]));

  const allIds = new Set([...localMap.keys(), ...remoteMap.keys()]);
  const merged: ConflictRecord[] = [];

  for (const id of allIds) {
    const inBase = baseMap.has(id);
    const localRec = localMap.get(id);
    const remoteRec = remoteMap.get(id);

    if (inBase && (!localRec || !remoteRec)) {
      // Removed by one side after base
      continue;
    }

    if (localRec && remoteRec) {
      if (localRec.status === 'resolved' && remoteRec.status === 'resolved') {
        merged.push((localRec.resolvedAt ?? 0) >= (remoteRec.resolvedAt ?? 0) ? localRec : remoteRec);
      } else if (localRec.status === 'resolved') {
        merged.push(localRec);
      } else if (remoteRec.status === 'resolved') {
        merged.push(remoteRec);
      } else {
        merged.push(localRec.createdAt >= remoteRec.createdAt ? localRec : remoteRec);
      }
    } else if (localRec) {
      merged.push(localRec);
    } else if (remoteRec) {
      merged.push(remoteRec);
    }
  }

  return merged.sort((a, b) => a.createdAt - b.createdAt);
}

export class VersionStore {
  private indexQueue: Promise<unknown> = Promise.resolve();
  private conflictQueue: Promise<unknown> = Promise.resolve();

  constructor(private readonly fs: VaultFileSystem) {}

  private runWithIndexLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.indexQueue.then(fn, fn);
    this.indexQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  private runWithConflictLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.conflictQueue.then(fn, fn);
    this.conflictQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async ensureDirectories(): Promise<void> {
    await this.fs.mkdir(SYNC_HISTORY_DIR);
    await this.fs.mkdir(SYNC_HISTORY_OBJECTS_DIR);
  }

  async saveBlob(data: ArrayBuffer | Uint8Array): Promise<string> {
    await this.ensureDirectories();
    const hash = await sha256Hex(data);
    const objPath = objectPathForHash(hash);
    if (!(await this.fs.exists(objPath))) {
      const compressed = await compressGzip(data);
      await this.fs.writeBinary(objPath, toExactArrayBuffer(compressed));
    }
    return hash;
  }

  async readBlob(hash: string): Promise<Uint8Array | null> {
    const objPath = objectPathForHash(hash);
    if (!(await this.fs.exists(objPath))) {
      return null;
    }
    const compressed = await this.fs.readBinary(objPath);
    return decompressGzip(compressed);
  }

  async readBlobAsText(hash: string): Promise<string | null> {
    const bytes = await this.readBlob(hash);
    if (!bytes) {
      return null;
    }
    return textDecoder.decode(bytes);
  }

  async readHistoryEntries(): Promise<HistoryEntry[]> {
    if (!(await this.fs.exists(HISTORY_INDEX_PATH))) {
      return [];
    }
    const raw = await this.fs.readText(HISTORY_INDEX_PATH);
    return parseHistoryIndexJsonl(raw);
  }

  async writeHistoryEntries(entries: HistoryEntry[]): Promise<void> {
    await this.ensureDirectories();
    await this.fs.writeText(HISTORY_INDEX_PATH, serializeHistoryIndexJsonl(entries));
  }

  async recordSnapshot(params: {
    filePath: string;
    data: ArrayBuffer | Uint8Array;
    deviceName: string;
    parentHash: string | null;
    kind: HistoryEntryKind;
    timestamp?: number;
  }): Promise<HistoryEntry> {
    const filePath = normalizeVaultPath(params.filePath);
    const contentHash = await this.saveBlob(params.data);
    const entry: HistoryEntry = {
      id: generateId(),
      timestamp: params.timestamp ?? Date.now(),
      deviceName: params.deviceName || 'Unknown Device',
      filePath,
      contentHash,
      parentHash: params.parentHash,
      kind: params.kind,
    };

    return this.runWithIndexLock(async () => {
      const existing = await this.readHistoryEntries();
      existing.push(entry);
      await this.writeHistoryEntries(existing);
      return entry;
    });
  }

  async getHistoryForFile(rawFilePath: string): Promise<HistoryEntry[]> {
    const filePath = normalizeVaultPath(rawFilePath);
    const all = await this.readHistoryEntries();
    return all
      .filter((e) => e.filePath === filePath)
      .sort((a, b) => b.timestamp - a.timestamp);
  }

  async getAllTrackedHistoryFiles(): Promise<string[]> {
    const all = await this.readHistoryEntries();
    const latestByFile = new Map<string, number>();
    for (const entry of all) {
      const prev = latestByFile.get(entry.filePath) ?? 0;
      if (entry.timestamp > prev) {
        latestByFile.set(entry.filePath, entry.timestamp);
      }
    }
    return Array.from(latestByFile.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([path]) => path);
  }

  async readConflicts(): Promise<ConflictRecord[]> {
    if (!(await this.fs.exists(CONFLICTS_PATH))) {
      return [];
    }
    const raw = await this.fs.readText(CONFLICTS_PATH);
    return parseConflictsJson(raw);
  }

  async writeConflicts(conflicts: ConflictRecord[]): Promise<void> {
    await this.ensureDirectories();
    await this.fs.writeText(CONFLICTS_PATH, serializeConflictsJson(conflicts));
  }

  async getUnresolvedConflicts(): Promise<ConflictRecord[]> {
    const all = await this.readConflicts();
    return all.filter((c) => c.status === 'unresolved');
  }

  async getUnresolvedConflictPaths(): Promise<Set<string>> {
    const unresolved = await this.getUnresolvedConflicts();
    return new Set(unresolved.map((c) => c.filePath));
  }

  async recordConflict(input: {
    filePath: string;
    localData?: ArrayBuffer | Uint8Array | null;
    remoteData?: ArrayBuffer | Uint8Array | null;
    baseHash: string | null;
    localDevice: string;
    remoteDevice?: string;
    remoteFileId?: string;
    timestamp?: number;
  }): Promise<ConflictRecord> {
    const filePath = normalizeVaultPath(input.filePath);
    const now = input.timestamp ?? Date.now();
    let localHash: string | null = null;
    let remoteHash: string | null = null;

    if (input.localData) {
      const entry = await this.recordSnapshot({
        filePath,
        data: input.localData,
        deviceName: input.localDevice,
        parentHash: input.baseHash,
        kind: 'conflict',
        timestamp: now,
      });
      localHash = entry.contentHash;
    }

    if (input.remoteData) {
      const entry = await this.recordSnapshot({
        filePath,
        data: input.remoteData,
        deviceName: input.remoteDevice || 'Google Drive (Remote)',
        parentHash: input.baseHash,
        kind: 'conflict',
        timestamp: now + 1,
      });
      remoteHash = entry.contentHash;
    }

    return this.runWithConflictLock(async () => {
      const conflicts = await this.readConflicts();
      const existing = conflicts.find(
        (c) =>
          c.status === 'unresolved' &&
          c.filePath === filePath &&
          c.localHash === localHash &&
          c.remoteHash === remoteHash
      );
      if (existing) {
        return existing;
      }

      // Supersede any older unresolved conflict for the same filePath if hashes moved
      for (const item of conflicts) {
        if (item.status === 'unresolved' && item.filePath === filePath) {
          item.status = 'resolved';
          item.resolvedAt = now;
          item.resolution = 'keep-local';
        }
      }

      const record: ConflictRecord = {
        id: generateId(),
        filePath,
        createdAt: now,
        localHash,
        remoteHash,
        baseHash: input.baseHash,
        localDevice: input.localDevice,
        remoteDevice: input.remoteDevice,
        remoteFileId: input.remoteFileId,
        status: 'unresolved',
      };

      conflicts.push(record);
      await this.writeConflicts(conflicts);
      return record;
    });
  }

  async resolveConflict(conflictId: string, resolution: ConflictResolutionKind): Promise<ConflictRecord | null> {
    return this.runWithConflictLock(async () => {
      const conflicts = await this.readConflicts();
      const found = conflicts.find((c) => c.id === conflictId);
      if (!found) {
        return null;
      }
      found.status = 'resolved';
      found.resolvedAt = Date.now();
      found.resolution = resolution;
      await this.writeConflicts(conflicts);
      return found;
    });
  }

  async pruneHistory(retention: HistoryRetention, now = Date.now()): Promise<{ removedEntries: number; removedBlobs: number }> {
    return this.runWithIndexLock(async () => {
      return this.pruneHistoryInternal(retention, now);
    });
  }

  private async pruneHistoryInternal(
    retention: HistoryRetention,
    now: number
  ): Promise<{ removedEntries: number; removedBlobs: number }> {
    if (retention === 'forever') {
      return { removedEntries: 0, removedBlobs: 0 };
    }

    const entries = await this.readHistoryEntries();
    const conflicts = await this.readConflicts();
    const unresolved = conflicts.filter((c) => c.status === 'unresolved');

    const protectedHashes = new Set<string>();
    const unresolvedPaths = new Set<string>();
    for (const conflict of unresolved) {
      unresolvedPaths.add(conflict.filePath);
      if (conflict.localHash) protectedHashes.add(conflict.localHash);
      if (conflict.remoteHash) protectedHashes.add(conflict.remoteHash);
      if (conflict.baseHash) protectedHashes.add(conflict.baseHash);
    }

    let kept: HistoryEntry[] = [];

    if (retention === '50') {
      const byFile = new Map<string, HistoryEntry[]>();
      for (const entry of entries) {
        const list = byFile.get(entry.filePath) ?? [];
        list.push(entry);
        byFile.set(entry.filePath, list);
      }

      for (const [filePath, fileEntries] of byFile) {
        const sorted = [...fileEntries].sort((a, b) => b.timestamp - a.timestamp);
        const recentIds = new Set(sorted.slice(0, 50).map((e) => e.id));
        for (const entry of fileEntries) {
          const isProtected =
            recentIds.has(entry.id) ||
            (unresolvedPaths.has(filePath) && protectedHashes.has(entry.contentHash));
          if (isProtected) {
            kept.push(entry);
          }
        }
      }
      kept.sort((a, b) => a.timestamp - b.timestamp);
    } else if (retention === '90d') {
      const cutoff = now - 90 * 24 * 60 * 60 * 1000;
      kept = entries.filter((entry) => {
        if (entry.timestamp >= cutoff) {
          return true;
        }
        return unresolvedPaths.has(entry.filePath) && protectedHashes.has(entry.contentHash);
      });
    }

    const removedEntries = entries.length - kept.length;
    if (removedEntries > 0) {
      await this.writeHistoryEntries(kept);
    }

    // Garbage collect unreferenced object blobs
    const referencedHashes = new Set<string>(protectedHashes);
    for (const entry of kept) {
      referencedHashes.add(entry.contentHash);
    }

    let removedBlobs = 0;
    if (await this.fs.exists(SYNC_HISTORY_OBJECTS_DIR)) {
      const listed = await this.fs.list(SYNC_HISTORY_OBJECTS_DIR);
      for (const file of listed.files) {
        const fileName = file.split('/').pop() || '';
        if (!fileName.endsWith('.gz')) {
          continue;
        }
        const hash = fileName.slice(0, -3);
        if (!referencedHashes.has(hash)) {
          await this.fs.remove(file);
          removedBlobs++;
        }
      }
    }

    return { removedEntries, removedBlobs };
  }

  encodeText(text: string): Uint8Array {
    return textEncoder.encode(text);
  }
}
