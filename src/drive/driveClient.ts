import { AuthSessionExpiredError, DeviceAuthService } from '../auth/deviceAuth';
import { HttpClient, HttpResponse } from '../types';
import { generateId, sha256Hex } from '../utils/hash';
import { OfflineError, redactSecrets } from '../utils/network';
import {
  DRIVE_READ_ME_NAME,
  DRIVE_ROOT_FOLDER,
  joinVaultPath,
  normalizeVaultPath,
  sanitizeDriveFolderName,
  splitParentAndName,
} from '../utils/paths';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const FILE_FIELDS =
  'id,name,parents,mimeType,size,modifiedTime,createdTime,trashed,sha256Checksum,md5Checksum,appProperties';
const MULTIPART_THRESHOLD_BYTES = 4 * 1024 * 1024;
const MAX_RETRIES = 4;

const textEncoder = new TextEncoder();

export interface DriveFileResource {
  id: string;
  name: string;
  parents?: string[];
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  createdTime?: string;
  trashed?: boolean;
  sha256Checksum?: string;
  md5Checksum?: string;
  appProperties?: Record<string, string>;
}

export interface DriveChangeItem {
  fileId: string;
  removed?: boolean;
  file?: DriveFileResource;
}

export interface RemoteVaultFile {
  path: string;
  fileId: string;
  parentId: string;
  name: string;
  hash: string | null;
  size: number;
  modifiedTime?: string;
}

export interface RemoteVaultSnapshot {
  files: Map<string, RemoteVaultFile>;
  folders: Map<string, string>; // dirPath -> folderId
  filePathsById: Map<string, string>; // fileId -> path
  folderPathsById: Map<string, string>; // folderId -> dirPath
}

export class DriveApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string
  ) {
    super(message);
    this.name = 'DriveApiError';
  }
}

export interface DriveClientOptions {
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

function escapeQueryValue(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export function guessMimeType(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.md')) return 'text/markdown';
  if (lower.endsWith('.txt') || lower.endsWith('.jsonl')) return 'text/plain';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.css')) return 'text/css';
  if (lower.endsWith('.js')) return 'application/javascript';
  if (lower.endsWith('.gz')) return 'application/gzip';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  return 'application/octet-stream';
}

function buildMultipartRelatedBody(
  metadata: Record<string, unknown>,
  contentBytes: Uint8Array,
  mimeType: string
): { contentType: string; body: ArrayBuffer } {
  const boundary = `onetap-${generateId().replace(/-/g, '')}`;
  const preamble =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: ${mimeType}\r\n\r\n`;
  const epilogue = `\r\n--${boundary}--`;

  const preambleBytes = textEncoder.encode(preamble);
  const epilogueBytes = textEncoder.encode(epilogue);
  const total = new Uint8Array(preambleBytes.byteLength + contentBytes.byteLength + epilogueBytes.byteLength);
  total.set(preambleBytes, 0);
  total.set(contentBytes, preambleBytes.byteLength);
  total.set(epilogueBytes, preambleBytes.byteLength + contentBytes.byteLength);

  return {
    contentType: `multipart/related; boundary=${boundary}`,
    body: total.buffer,
  };
}

export function extractDriveSha256(resource: DriveFileResource): string | null {
  if (resource.sha256Checksum && /^[a-f0-9]{64}$/i.test(resource.sha256Checksum)) {
    return resource.sha256Checksum.toLowerCase();
  }
  const appHash = resource.appProperties?.obsidianSha256;
  if (appHash && /^[a-f0-9]{64}$/i.test(appHash)) {
    return appHash.toLowerCase();
  }
  return null;
}

const READ_ME_CONTENT = [
  'One-Tap Google Drive Sync — Isolated Vault Folder',
  '================================================',
  '',
  'This folder is managed automatically by the One-Tap Google Drive Sync plugin for Obsidian.',
  '',
  'IMPORTANT PRIVACY & ISOLATION NOTICE:',
  'This plugin uses Google Drive\'s privacy-preserving `drive.file` OAuth scope.',
  'Because of this scope, the plugin can ONLY see, read, modify, or delete files',
  'and folders that were created by this plugin itself.',
  '',
  'Any files you manually upload, copy, or create inside this folder via the',
  'Google Drive web interface or mobile app will NOT be visible to the plugin and',
  'will NOT sync down to your Obsidian vault.',
  '',
  'Your existing personal files outside ObsidianSync/ remain completely inaccessible',
  'to this plugin.',
].join('\n');

export class DriveClient {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly inFlightFolders = new Map<string, Promise<string>>();

  constructor(
    private readonly http: HttpClient,
    private readonly auth: DeviceAuthService,
    options: DriveClientOptions = {}
  ) {
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? (() => Math.random());
  }

  private async requestWithRetry(
    buildReq: (token: string) => {
      url: string;
      method?: string;
      headers?: Record<string, string>;
      body?: string | ArrayBuffer;
      contentType?: string;
    },
    includeAuth = true
  ): Promise<HttpResponse> {
    let forceRefresh = false;
    let authRetried = false;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      const token = includeAuth ? await this.auth.getValidAccessToken(forceRefresh) : '';
      forceRefresh = false;

      const req = buildReq(token);
      const headers = { ...(req.headers ?? {}) };
      if (includeAuth && token && !headers.Authorization) {
        headers.Authorization = `Bearer ${token}`;
      }

      const res = await this.http.request({
        url: req.url,
        method: req.method,
        headers,
        body: req.body,
        contentType: req.contentType,
      });

      if (res.status === 401 && includeAuth && !authRetried) {
        authRetried = true;
        forceRefresh = true;
        continue;
      }

      if ((res.status === 429 || (res.status >= 500 && res.status <= 599)) && attempt < MAX_RETRIES) {
        const retryAfterRaw = res.headers['retry-after'];
        let delayMs = Math.min(30_000, 500 * Math.pow(2, attempt) + Math.floor(this.random() * 250));
        if (retryAfterRaw) {
          const parsedSec = Number(retryAfterRaw);
          if (!Number.isNaN(parsedSec) && parsedSec > 0) {
            delayMs = Math.min(60_000, parsedSec * 1000);
          }
        }
        await this.sleep(delayMs);
        continue;
      }

      if (res.status === 401) {
        throw new AuthSessionExpiredError('Google Drive rejected authorization after token refresh.');
      }

      if (res.status < 200 || res.status >= 300) {
        const errBody = res.json as { error?: { message?: string; status?: string; code?: number } } | null;
        const msg = errBody?.error?.message || res.text || `Drive API error HTTP ${res.status}`;
        throw new DriveApiError(redactSecrets(msg), res.status, errBody?.error?.status);
      }

      return res;
    }

    throw new OfflineError('Exceeded retry limit communicating with Google Drive.');
  }

  async getFileMetadata(fileId: string): Promise<DriveFileResource | null> {
    try {
      const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?fields=${encodeURIComponent(FILE_FIELDS)}`;
      const res = await this.requestWithRetry(() => ({ url, method: 'GET' }));
      return res.json as DriveFileResource;
    } catch (err) {
      if (err instanceof DriveApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  async findFolder(name: string, parentId: string): Promise<DriveFileResource | null> {
    const q =
      `name = '${escapeQueryValue(name)}' and mimeType = '${FOLDER_MIME}' ` +
      `and '${escapeQueryValue(parentId)}' in parents and trashed = false`;
    const url =
      `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}` +
      `&spaces=drive&orderBy=createdTime&pageSize=10&fields=${encodeURIComponent(`files(${FILE_FIELDS})`)}`;
    const res = await this.requestWithRetry(() => ({ url, method: 'GET' }));
    const data = (res.json ?? {}) as { files?: DriveFileResource[] };
    return data.files?.[0] ?? null;
  }

  async createFolder(name: string, parentId: string): Promise<DriveFileResource> {
    const url = `${DRIVE_API_BASE}/files?fields=${encodeURIComponent(FILE_FIELDS)}`;
    const res = await this.requestWithRetry(() => ({
      url,
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({
        name,
        mimeType: FOLDER_MIME,
        parents: [parentId],
      }),
    }));
    return res.json as DriveFileResource;
  }

  async ensureVaultFolder(
    vaultName: string,
    cachedRootFolderId?: string | null,
    cachedVaultFolderId?: string | null
  ): Promise<{ rootFolderId: string; vaultFolderId: string; createdNewVaultFolder: boolean }> {
    let rootFolderId = cachedRootFolderId ?? null;
    if (rootFolderId) {
      const existing = await this.getFileMetadata(rootFolderId);
      if (!existing || existing.trashed || existing.mimeType !== FOLDER_MIME) {
        rootFolderId = null;
      }
    }
    if (!rootFolderId) {
      const foundRoot = await this.findFolder(DRIVE_ROOT_FOLDER, 'root');
      if (foundRoot) {
        rootFolderId = foundRoot.id;
      } else {
        const createdRoot = await this.createFolder(DRIVE_ROOT_FOLDER, 'root');
        rootFolderId = createdRoot.id;
      }
    }

    const cleanVaultName = sanitizeDriveFolderName(vaultName);
    let vaultFolderId = cachedVaultFolderId ?? null;
    let createdNewVaultFolder = false;

    if (vaultFolderId) {
      const existingVault = await this.getFileMetadata(vaultFolderId);
      if (
        !existingVault ||
        existingVault.trashed ||
        existingVault.mimeType !== FOLDER_MIME ||
        !(existingVault.parents ?? []).includes(rootFolderId)
      ) {
        vaultFolderId = null;
      }
    }

    if (!vaultFolderId) {
      const foundVault = await this.findFolder(cleanVaultName, rootFolderId);
      if (foundVault) {
        vaultFolderId = foundVault.id;
      } else {
        const createdVault = await this.createFolder(cleanVaultName, rootFolderId);
        vaultFolderId = createdVault.id;
        createdNewVaultFolder = true;
      }
    }

    if (createdNewVaultFolder) {
      const readmeBytes = textEncoder.encode(READ_ME_CONTENT);
      await this.createFile(
        vaultFolderId,
        DRIVE_READ_ME_NAME,
        readmeBytes.buffer.slice(readmeBytes.byteOffset, readmeBytes.byteOffset + readmeBytes.byteLength),
        'text/plain'
      );
    }

    return { rootFolderId, vaultFolderId, createdNewVaultFolder };
  }

  async ensureFolderPath(
    vaultFolderId: string,
    rawDirPath: string,
    folderCache: Map<string, string>
  ): Promise<string> {
    const dirPath = normalizeVaultPath(rawDirPath);
    if (!dirPath) {
      return vaultFolderId;
    }

    const cached = folderCache.get(dirPath);
    if (cached) {
      return cached;
    }

    const existingPromise = this.inFlightFolders.get(dirPath);
    if (existingPromise) {
      return existingPromise;
    }

    const promise = (async () => {
      const segments = dirPath.split('/').filter(Boolean);
      let currentParentId = vaultFolderId;
      let currentPath = '';

      for (const segment of segments) {
        currentPath = joinVaultPath(currentPath, segment);
        const hit = folderCache.get(currentPath);
        if (hit) {
          currentParentId = hit;
          continue;
        }

        const singleKey = `${currentParentId}/${segment}`;
        let stepPromise = this.inFlightFolders.get(singleKey);
        if (!stepPromise) {
          stepPromise = (async () => {
            const found = await this.findFolder(segment, currentParentId);
            if (found) {
              return found.id;
            }
            const created = await this.createFolder(segment, currentParentId);
            return created.id;
          })().finally(() => {
            this.inFlightFolders.delete(singleKey);
          });
          this.inFlightFolders.set(singleKey, stepPromise);
        }
        currentParentId = await stepPromise;
        folderCache.set(currentPath, currentParentId);
      }

      return currentParentId;
    })().finally(() => {
      this.inFlightFolders.delete(dirPath);
    });

    this.inFlightFolders.set(dirPath, promise);
    return promise;
  }

  async listAllVaultFiles(vaultFolderId: string): Promise<RemoteVaultSnapshot> {
    const allItems: DriveFileResource[] = [];
    let pageToken: string | undefined;

    do {
      const params = new URLSearchParams({
        q: 'trashed = false',
        spaces: 'drive',
        pageSize: '1000',
        fields: `nextPageToken,files(${FILE_FIELDS})`,
      });
      if (pageToken) {
        params.set('pageToken', pageToken);
      }
      const url = `${DRIVE_API_BASE}/files?${params.toString()}`;
      const res = await this.requestWithRetry(() => ({ url, method: 'GET' }));
      const payload = (res.json ?? {}) as { files?: DriveFileResource[]; nextPageToken?: string };
      if (Array.isArray(payload.files)) {
        allItems.push(...payload.files);
      }
      pageToken = payload.nextPageToken;
    } while (pageToken);

    const childrenByParent = new Map<string, DriveFileResource[]>();
    for (const item of allItems) {
      if (item.trashed) continue;
      for (const parentId of item.parents ?? []) {
        const list = childrenByParent.get(parentId) ?? [];
        list.push(item);
        childrenByParent.set(parentId, list);
      }
    }

    const files = new Map<string, RemoteVaultFile>();
    const folders = new Map<string, string>();
    const filePathsById = new Map<string, string>();
    const folderPathsById = new Map<string, string>();
    folderPathsById.set(vaultFolderId, '');

    const queue: Array<{ folderId: string; dirPath: string }> = [
      { folderId: vaultFolderId, dirPath: '' },
    ];
    const visitedFolders = new Set<string>([vaultFolderId]);

    while (queue.length > 0) {
      const current = queue.shift()!;
      const children = childrenByParent.get(current.folderId) ?? [];
      for (const child of children) {
        const childPath = joinVaultPath(current.dirPath, child.name);
        if (child.mimeType === FOLDER_MIME) {
          if (!visitedFolders.has(child.id)) {
            visitedFolders.add(child.id);
            folders.set(childPath, child.id);
            folderPathsById.set(child.id, childPath);
            queue.push({ folderId: child.id, dirPath: childPath });
          }
          continue;
        }

        if (childPath === DRIVE_READ_ME_NAME) {
          continue;
        }

        const hash = extractDriveSha256(child);
        files.set(childPath, {
          path: childPath,
          fileId: child.id,
          parentId: current.folderId,
          name: child.name,
          hash,
          size: child.size ? Number(child.size) || 0 : 0,
          modifiedTime: child.modifiedTime,
        });
        filePathsById.set(child.id, childPath);
      }
    }

    return { files, folders, filePathsById, folderPathsById };
  }

  async getStartPageToken(): Promise<string> {
    const url = `${DRIVE_API_BASE}/changes/startPageToken`;
    const res = await this.requestWithRetry(() => ({ url, method: 'GET' }));
    const data = (res.json ?? {}) as { startPageToken?: string };
    if (!data.startPageToken) {
      throw new DriveApiError('Drive API did not return startPageToken.', res.status);
    }
    return data.startPageToken;
  }

  async listChanges(startPageToken: string): Promise<{
    changes: DriveChangeItem[];
    newStartPageToken: string;
  }> {
    const changes: DriveChangeItem[] = [];
    let pageToken: string | undefined = startPageToken;
    let newStartPageToken = startPageToken;

    while (pageToken) {
      const params = new URLSearchParams({
        pageToken,
        pageSize: '1000',
        includeItemsFromAllDrives: 'false',
        supportsAllDrives: 'false',
        fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FILE_FIELDS}))`,
      });
      const url = `${DRIVE_API_BASE}/changes?${params.toString()}`;
      const res = await this.requestWithRetry(() => ({ url, method: 'GET' }));
      const payload = (res.json ?? {}) as {
        changes?: DriveChangeItem[];
        nextPageToken?: string;
        newStartPageToken?: string;
      };

      if (Array.isArray(payload.changes)) {
        changes.push(...payload.changes);
      }
      if (payload.newStartPageToken) {
        newStartPageToken = payload.newStartPageToken;
      }
      pageToken = payload.nextPageToken;
    }

    return { changes, newStartPageToken };
  }

  async downloadFile(fileId: string): Promise<ArrayBuffer> {
    const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`;
    const res = await this.requestWithRetry(() => ({ url, method: 'GET' }));
    return res.arrayBuffer;
  }

  async createFile(
    parentId: string,
    name: string,
    data: ArrayBuffer,
    mimeType: string,
    knownSha256?: string
  ): Promise<DriveFileResource> {
    const sha = knownSha256 ?? (await sha256Hex(data));
    const metadata = {
      name,
      parents: [parentId],
      appProperties: {
        obsidianSha256: sha,
      },
    };

    if (data.byteLength <= MULTIPART_THRESHOLD_BYTES) {
      const { contentType, body } = buildMultipartRelatedBody(metadata, new Uint8Array(data), mimeType);
      const url = `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=${encodeURIComponent(FILE_FIELDS)}`;
      const res = await this.requestWithRetry(() => ({
        url,
        method: 'POST',
        contentType,
        body,
      }));
      return res.json as DriveFileResource;
    }

    return this.uploadResumable('POST', `${DRIVE_UPLOAD_BASE}/files`, metadata, data, mimeType);
  }

  async updateFileContent(
    fileId: string,
    data: ArrayBuffer,
    mimeType: string,
    knownSha256?: string,
    renameMove?: { name: string; addParentId?: string; removeParentId?: string }
  ): Promise<DriveFileResource> {
    const sha = knownSha256 ?? (await sha256Hex(data));
    const metadata: Record<string, unknown> = {
      appProperties: {
        obsidianSha256: sha,
      },
    };
    if (renameMove?.name) {
      metadata.name = renameMove.name;
    }

    const queryParams = new URLSearchParams({
      fields: FILE_FIELDS,
    });
    if (renameMove?.addParentId && renameMove.removeParentId && renameMove.addParentId !== renameMove.removeParentId) {
      queryParams.set('addParents', renameMove.addParentId);
      queryParams.set('removeParents', renameMove.removeParentId);
    }

    if (data.byteLength <= MULTIPART_THRESHOLD_BYTES) {
      queryParams.set('uploadType', 'multipart');
      const { contentType, body } = buildMultipartRelatedBody(metadata, new Uint8Array(data), mimeType);
      const url = `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(fileId)}?${queryParams.toString()}`;
      const res = await this.requestWithRetry(() => ({
        url,
        method: 'PATCH',
        contentType,
        body,
      }));
      return res.json as DriveFileResource;
    }

    return this.uploadResumable(
      'PATCH',
      `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(fileId)}`,
      metadata,
      data,
      mimeType,
      queryParams
    );
  }

  private async uploadResumable(
    method: 'POST' | 'PATCH',
    baseUrl: string,
    metadata: Record<string, unknown>,
    data: ArrayBuffer,
    mimeType: string,
    extraParams?: URLSearchParams
  ): Promise<DriveFileResource> {
    const initParams = extraParams ? new URLSearchParams(extraParams) : new URLSearchParams();
    initParams.set('uploadType', 'resumable');
    initParams.set('fields', FILE_FIELDS);

    const initUrl = `${baseUrl}?${initParams.toString()}`;
    const initRes = await this.requestWithRetry(() => ({
      url: initUrl,
      method,
      contentType: 'application/json; charset=UTF-8',
      headers: {
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(data.byteLength),
      },
      body: JSON.stringify(metadata),
    }));

    const uploadLocation = initRes.headers['location'];
    if (!uploadLocation) {
      throw new DriveApiError('Drive resumable upload did not return a Location header.', initRes.status);
    }

    const uploadRes = await this.requestWithRetry(
      () => ({
        url: uploadLocation,
        method: 'PUT',
        contentType: mimeType,
        body: data,
      }),
      true
    );

    return uploadRes.json as DriveFileResource;
  }

  async moveOrRenameFile(
    fileId: string,
    newName: string,
    oldParentId?: string,
    newParentId?: string
  ): Promise<DriveFileResource> {
    const params = new URLSearchParams({
      fields: FILE_FIELDS,
    });
    if (oldParentId && newParentId && oldParentId !== newParentId) {
      params.set('addParents', newParentId);
      params.set('removeParents', oldParentId);
    }
    const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?${params.toString()}`;
    const res = await this.requestWithRetry(() => ({
      url,
      method: 'PATCH',
      contentType: 'application/json',
      body: JSON.stringify({ name: newName }),
    }));
    return res.json as DriveFileResource;
  }

  async trashFile(fileId: string): Promise<void> {
    const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?fields=id,trashed`;
    await this.requestWithRetry(() => ({
      url,
      method: 'PATCH',
      contentType: 'application/json',
      body: JSON.stringify({ trashed: true }),
    }));
  }

  async uploadFileAtPath(
    vaultFolderId: string,
    vaultPath: string,
    data: ArrayBuffer,
    folderCache: Map<string, string>,
    knownSha256?: string
  ): Promise<DriveFileResource> {
    const { dir, name } = splitParentAndName(vaultPath);
    const parentId = await this.ensureFolderPath(vaultFolderId, dir, folderCache);
    return this.createFile(parentId, name, data, guessMimeType(vaultPath), knownSha256);
  }
}
