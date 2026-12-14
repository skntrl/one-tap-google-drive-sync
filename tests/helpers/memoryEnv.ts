import {
  HttpClient,
  HttpRequest,
  HttpResponse,
  KeyValueStorage,
  ListedFilesResult,
  FileStat,
  VaultFileSystem,
} from '../../src/types';
import { sha256Hex, toExactArrayBuffer } from '../../src/utils/hash';
import { normalizeVaultPath, splitParentAndName } from '../../src/utils/paths';

const textDecoder = new TextDecoder('utf-8');
const textEncoder = new TextEncoder();

export class MemoryKeyValueStorage implements KeyValueStorage {
  private readonly map = new Map<string, string>();

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  dump(): Record<string, string> {
    return Object.fromEntries(this.map.entries());
  }
}

export class MemoryVaultFs implements VaultFileSystem {
  private readonly files = new Map<string, { data: Uint8Array; mtime: number }>();
  private readonly folders = new Set<string>(['']);
  private clock = 1000;

  constructor(private readonly vaultName = 'TestVault') {}

  getVaultName(): string {
    return this.vaultName;
  }

  private nextMtime(): number {
    this.clock += 10;
    return this.clock;
  }

  private ensureParent(path: string): void {
    const { dir } = splitParentAndName(path);
    if (!dir) return;
    const parts = dir.split('/');
    let cur = '';
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      this.folders.add(cur);
    }
  }

  async exists(rawPath: string): Promise<boolean> {
    const path = normalizeVaultPath(rawPath);
    if (!path) return true;
    return this.files.has(path) || this.folders.has(path);
  }

  async stat(rawPath: string): Promise<FileStat | null> {
    const path = normalizeVaultPath(rawPath);
    const f = this.files.get(path);
    if (f) {
      return { type: 'file', size: f.data.byteLength, mtime: f.mtime };
    }
    if (this.folders.has(path)) {
      return { type: 'folder', size: 0, mtime: 0 };
    }
    return null;
  }

  async list(rawFolderPath: string): Promise<ListedFilesResult> {
    const folder = normalizeVaultPath(rawFolderPath);
    const prefix = folder ? `${folder}/` : '';
    const files: string[] = [];
    const subFolders = new Set<string>();

    for (const path of this.files.keys()) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const slashIdx = rest.indexOf('/');
      if (slashIdx === -1) {
        files.push(path);
      } else {
        subFolders.add(`${prefix}${rest.slice(0, slashIdx)}`);
      }
    }

    for (const f of this.folders) {
      if (!f || !f.startsWith(prefix) || f === folder) continue;
      const rest = f.slice(prefix.length);
      if (!rest.includes('/')) {
        subFolders.add(f);
      }
    }

    return {
      files: files.sort(),
      folders: Array.from(subFolders).sort(),
    };
  }

  async readBinary(rawPath: string): Promise<ArrayBuffer> {
    const path = normalizeVaultPath(rawPath);
    const f = this.files.get(path);
    if (!f) {
      throw new Error(`File not found: ${path}`);
    }
    return toExactArrayBuffer(f.data);
  }

  async writeBinary(rawPath: string, data: ArrayBuffer): Promise<void> {
    const path = normalizeVaultPath(rawPath);
    this.ensureParent(path);
    this.files.set(path, {
      data: new Uint8Array(toExactArrayBuffer(data)),
      mtime: this.nextMtime(),
    });
  }

  async readText(rawPath: string): Promise<string> {
    const buf = await this.readBinary(rawPath);
    return textDecoder.decode(new Uint8Array(buf));
  }

  async writeText(rawPath: string, text: string): Promise<void> {
    await this.writeBinary(rawPath, toExactArrayBuffer(textEncoder.encode(text)));
  }

  async mkdir(rawPath: string): Promise<void> {
    const path = normalizeVaultPath(rawPath);
    if (!path) return;
    const parts = path.split('/').filter(Boolean);
    let cur = '';
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      this.folders.add(cur);
    }
  }

  async remove(rawPath: string): Promise<void> {
    const path = normalizeVaultPath(rawPath);
    this.files.delete(path);
  }

  async rename(rawOldPath: string, rawNewPath: string): Promise<void> {
    const oldPath = normalizeVaultPath(rawOldPath);
    const newPath = normalizeVaultPath(rawNewPath);
    const f = this.files.get(oldPath);
    if (!f) {
      throw new Error(`Cannot rename missing file: ${oldPath}`);
    }
    this.ensureParent(newPath);
    this.files.delete(oldPath);
    this.files.set(newPath, {
      data: f.data,
      mtime: this.nextMtime(),
    });
  }

  listAllPaths(): string[] {
    return Array.from(this.files.keys()).sort();
  }
}

interface MockDriveItem {
  id: string;
  name: string;
  parents: string[];
  mimeType: string;
  trashed: boolean;
  createdTime: string;
  modifiedTime: string;
  content: Uint8Array;
  sha256Checksum?: string;
  appProperties?: Record<string, string>;
}

function parseMultipartBody(
  body: ArrayBuffer,
  contentType: string
): { metadata: Record<string, unknown>; contentBytes: Uint8Array } {
  const match = /boundary=([^\s;]+)/i.exec(contentType);
  if (!match) {
    throw new Error(`Missing multipart boundary in ${contentType}`);
  }
  const boundary = match[1];
  const bytes = new Uint8Array(body);
  const raw = Buffer.from(bytes);

  const marker = Buffer.from(`--${boundary}`);
  const firstIdx = raw.indexOf(marker);
  const secondIdx = raw.indexOf(marker, firstIdx + marker.length);
  const endIdx = raw.indexOf(Buffer.from(`--${boundary}--`), secondIdx + marker.length);

  const part1 = raw.subarray(firstIdx + marker.length, secondIdx);
  const part1Str = part1.toString('utf8');
  const part1BodyStart = part1Str.indexOf('\r\n\r\n');
  const metadata = JSON.parse(part1Str.slice(part1BodyStart + 4).trim()) as Record<string, unknown>;

  const part2 = raw.subarray(secondIdx + marker.length, endIdx);
  const headerEndIdx = part2.indexOf(Buffer.from('\r\n\r\n'));
  // Strip trailing \r\n before --boundary--
  const contentSlice = part2.subarray(headerEndIdx + 4, part2.length - 2);

  return {
    metadata,
    contentBytes: new Uint8Array(contentSlice),
  };
}

export class MockGoogleDriveHttp implements HttpClient {
  private items = new Map<string, MockDriveItem>();
  private changes: Array<{ token: number; fileId: string }> = [];
  private changeSeq = 1;
  private idCounter = 1;
  public activeRequests = 0;
  public maxConcurrentRequests = 0;
  public requestLog: Array<{ method: string; url: string }> = [];

  private nextId(prefix = 'drv'): string {
    return `${prefix}_${this.idCounter++}`;
  }

  private recordChange(fileId: string): void {
    this.changes.push({ token: this.changeSeq++, fileId });
  }

  private toResource(item: MockDriveItem) {
    return {
      id: item.id,
      name: item.name,
      parents: item.parents,
      mimeType: item.mimeType,
      size: String(item.content.byteLength),
      createdTime: item.createdTime,
      modifiedTime: item.modifiedTime,
      trashed: item.trashed,
      sha256Checksum: item.sha256Checksum,
      appProperties: item.appProperties,
    };
  }

  getAllItems(): MockDriveItem[] {
    return Array.from(this.items.values());
  }

  private jsonResponse(status: number, obj: unknown, headers: Record<string, string> = {}): HttpResponse {
    const text = JSON.stringify(obj);
    const bytes = textEncoder.encode(text);
    return {
      status,
      headers,
      text,
      json: obj,
      arrayBuffer: toExactArrayBuffer(bytes),
    };
  }

  async request(req: HttpRequest): Promise<HttpResponse> {
    this.activeRequests++;
    if (this.activeRequests > this.maxConcurrentRequests) {
      this.maxConcurrentRequests = this.activeRequests;
    }
    this.requestLog.push({ method: req.method ?? 'GET', url: req.url });

    try {
      // Simulate microtask/async I/O yield so concurrency can actually overlap
      await Promise.resolve();

      const parsed = new URL(req.url);
      const method = (req.method ?? 'GET').toUpperCase();

      // OAuth token refresh mock
      if (parsed.hostname === 'oauth2.googleapis.com' && parsed.pathname === '/token') {
        return this.jsonResponse(200, {
          access_token: 'mock-access-token',
          refresh_token: 'mock-refresh-token',
          expires_in: 3600,
          token_type: 'Bearer',
        });
      }

      // changes/startPageToken
      if (parsed.pathname === '/drive/v3/changes/startPageToken' && method === 'GET') {
        return this.jsonResponse(200, { startPageToken: String(this.changeSeq) });
      }

      // changes.list
      if (parsed.pathname === '/drive/v3/changes' && method === 'GET') {
        const pageToken = Number(parsed.searchParams.get('pageToken') || '1');
        const relevant = this.changes.filter((c) => c.token >= pageToken);
        const dedup = new Map<string, MockDriveItem>();
        for (const c of relevant) {
          const item = this.items.get(c.fileId);
          if (item) dedup.set(c.fileId, item);
        }
        return this.jsonResponse(200, {
          newStartPageToken: String(this.changeSeq),
          changes: Array.from(dedup.values()).map((item) => ({
            fileId: item.id,
            removed: item.trashed,
            file: this.toResource(item),
          })),
        });
      }

      // files.list
      if (parsed.pathname === '/drive/v3/files' && method === 'GET') {
        const q = parsed.searchParams.get('q') || '';
        let list = Array.from(this.items.values());

        if (q.includes('trashed = false')) {
          list = list.filter((i) => !i.trashed);
        }
        const nameMatch = /name = '([^']+)'/.exec(q);
        if (nameMatch) {
          list = list.filter((i) => i.name === nameMatch[1]);
        }
        const mimeMatch = /mimeType = '([^']+)'/.exec(q);
        if (mimeMatch) {
          list = list.filter((i) => i.mimeType === mimeMatch[1]);
        }
        const parentMatch = /'([^']+)' in parents/.exec(q);
        if (parentMatch) {
          list = list.filter((i) => i.parents.includes(parentMatch[1]));
        }

        return this.jsonResponse(200, {
          files: list.map((i) => this.toResource(i)),
        });
      }

      // files.create metadata (folders)
      if (parsed.pathname === '/drive/v3/files' && method === 'POST') {
        const meta = JSON.parse(String(req.body || '{}')) as {
          name: string;
          mimeType: string;
          parents?: string[];
        };
        const nowIso = new Date().toISOString();
        const item: MockDriveItem = {
          id: this.nextId('fld'),
          name: meta.name,
          mimeType: meta.mimeType,
          parents: meta.parents ?? ['root'],
          trashed: false,
          createdTime: nowIso,
          modifiedTime: nowIso,
          content: new Uint8Array(0),
        };
        this.items.set(item.id, item);
        this.recordChange(item.id);
        return this.jsonResponse(200, this.toResource(item));
      }

      // multipart upload create
      if (parsed.pathname === '/upload/drive/v3/files' && method === 'POST') {
        const ct = req.contentType || req.headers?.['Content-Type'] || '';
        const { metadata, contentBytes } = parseMultipartBody(req.body as ArrayBuffer, ct);
        const hash = await sha256Hex(contentBytes);
        const nowIso = new Date().toISOString();
        const item: MockDriveItem = {
          id: this.nextId('fil'),
          name: String(metadata.name),
          parents: (metadata.parents as string[]) ?? ['root'],
          mimeType: 'application/octet-stream',
          trashed: false,
          createdTime: nowIso,
          modifiedTime: nowIso,
          content: contentBytes,
          sha256Checksum: hash,
          appProperties: metadata.appProperties as Record<string, string> | undefined,
        };
        this.items.set(item.id, item);
        this.recordChange(item.id);
        return this.jsonResponse(200, this.toResource(item));
      }

      // multipart upload update
      if (parsed.pathname.startsWith('/upload/drive/v3/files/') && method === 'PATCH') {
        const fileId = decodeURIComponent(parsed.pathname.replace('/upload/drive/v3/files/', ''));
        const existing = this.items.get(fileId);
        if (!existing) {
          return this.jsonResponse(404, { error: { message: 'Not found' } });
        }
        const ct = req.contentType || req.headers?.['Content-Type'] || '';
        const { metadata, contentBytes } = parseMultipartBody(req.body as ArrayBuffer, ct);
        const hash = await sha256Hex(contentBytes);
        if (metadata.name) existing.name = String(metadata.name);
        if (metadata.appProperties) {
          existing.appProperties = metadata.appProperties as Record<string, string>;
        }
        const addP = parsed.searchParams.get('addParents');
        const remP = parsed.searchParams.get('removeParents');
        if (addP || remP) {
          const nextParents = new Set(existing.parents);
          if (remP) nextParents.delete(remP);
          if (addP) nextParents.add(addP);
          existing.parents = Array.from(nextParents);
        }
        existing.content = contentBytes;
        existing.sha256Checksum = hash;
        existing.modifiedTime = new Date().toISOString();
        this.recordChange(existing.id);
        return this.jsonResponse(200, this.toResource(existing));
      }

      // files.get & files.get?alt=media & files.patch
      if (parsed.pathname.startsWith('/drive/v3/files/')) {
        const fileId = decodeURIComponent(parsed.pathname.replace('/drive/v3/files/', ''));
        const existing = this.items.get(fileId);
        if (!existing) {
          return this.jsonResponse(404, { error: { message: 'Not found' } });
        }

        if (method === 'GET' && parsed.searchParams.get('alt') === 'media') {
          const buf = toExactArrayBuffer(existing.content);
          return {
            status: 200,
            headers: {},
            text: textDecoder.decode(existing.content),
            json: null,
            arrayBuffer: buf,
          };
        }

        if (method === 'GET') {
          return this.jsonResponse(200, this.toResource(existing));
        }

        if (method === 'PATCH') {
          const patch = JSON.parse(String(req.body || '{}')) as {
            name?: string;
            trashed?: boolean;
          };
          if (typeof patch.name === 'string') existing.name = patch.name;
          if (typeof patch.trashed === 'boolean') existing.trashed = patch.trashed;
          const addP = parsed.searchParams.get('addParents');
          const remP = parsed.searchParams.get('removeParents');
          if (addP || remP) {
            const nextParents = new Set(existing.parents);
            if (remP) nextParents.delete(remP);
            if (addP) nextParents.add(addP);
            existing.parents = Array.from(nextParents);
          }
          existing.modifiedTime = new Date().toISOString();
          this.recordChange(existing.id);
          return this.jsonResponse(200, this.toResource(existing));
        }
      }

      return this.jsonResponse(400, { error: { message: `Unhandled mock request ${method} ${req.url}` } });
    } finally {
      this.activeRequests--;
    }
  }
}
