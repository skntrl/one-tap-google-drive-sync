import { App, normalizePath, TAbstractFile, TFile } from 'obsidian';
import { FileStat, ListedFilesResult, VaultFileSystem } from '../types';
import { normalizeVaultPath, splitParentAndName } from './paths';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

function hasHiddenSegment(path: string): boolean {
  return path.split('/').some((seg) => seg.startsWith('.'));
}

export class ObsidianVaultFileSystem implements VaultFileSystem {
  constructor(private readonly app: App) {}

  getVaultName(): string {
    return this.app.vault.getName();
  }

  private norm(path: string): string {
    return normalizePath(normalizeVaultPath(path));
  }

  private getTFile(path: string): TFile | null {
    const abs: TAbstractFile | null = this.app.vault.getAbstractFileByPath(path);
    return abs instanceof TFile ? abs : null;
  }

  private async ensureParentDirs(filePath: string): Promise<void> {
    const { dir } = splitParentAndName(filePath);
    if (!dir) {
      return;
    }
    await this.mkdir(dir);
  }

  async exists(rawPath: string): Promise<boolean> {
    const path = this.norm(rawPath);
    if (!path) {
      return true;
    }
    return this.app.vault.adapter.exists(path);
  }

  async stat(rawPath: string): Promise<FileStat | null> {
    const path = this.norm(rawPath);
    const s = await this.app.vault.adapter.stat(path);
    if (!s) {
      return null;
    }
    return {
      type: s.type,
      size: s.size,
      mtime: s.mtime,
    };
  }

  async list(rawFolderPath: string): Promise<ListedFilesResult> {
    const folder = this.norm(rawFolderPath);
    const res = await this.app.vault.adapter.list(folder);
    return {
      files: res.files.map((f) => normalizeVaultPath(f)),
      folders: res.folders.map((f) => normalizeVaultPath(f)),
    };
  }

  async readBinary(rawPath: string): Promise<ArrayBuffer> {
    const path = this.norm(rawPath);
    if (!hasHiddenSegment(path)) {
      const tfile = this.getTFile(path);
      if (tfile) {
        return this.app.vault.readBinary(tfile);
      }
    }
    return this.app.vault.adapter.readBinary(path);
  }

  async writeBinary(rawPath: string, data: ArrayBuffer): Promise<void> {
    const path = this.norm(rawPath);
    await this.ensureParentDirs(path);
    if (!hasHiddenSegment(path)) {
      const tfile = this.getTFile(path);
      if (tfile) {
        await this.app.vault.modifyBinary(tfile, data);
        return;
      }
      try {
        await this.app.vault.createBinary(path, data);
        return;
      } catch {
        // Fallback to adapter writeBinary if file already exists outside index
      }
    }
    await this.app.vault.adapter.writeBinary(path, data);
  }

  async readText(rawPath: string): Promise<string> {
    const path = this.norm(rawPath);
    if (!hasHiddenSegment(path)) {
      const tfile = this.getTFile(path);
      if (tfile) {
        return this.app.vault.read(tfile);
      }
    }
    const buf = await this.app.vault.adapter.readBinary(path);
    return textDecoder.decode(new Uint8Array(buf));
  }

  async writeText(rawPath: string, text: string): Promise<void> {
    const bytes = textEncoder.encode(text);
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    await this.writeBinary(rawPath, buffer);
  }

  async mkdir(rawPath: string): Promise<void> {
    const path = this.norm(rawPath);
    if (!path) {
      return;
    }
    const segments = path.split('/').filter(Boolean);
    let current = '';
    for (const seg of segments) {
      current = current ? `${current}/${seg}` : seg;
      const exists = await this.app.vault.adapter.exists(current);
      if (!exists) {
        try {
          await this.app.vault.adapter.mkdir(current);
        } catch {
          // Ignore race if folder was just created concurrently
          if (!(await this.app.vault.adapter.exists(current))) {
            throw new Error(`Failed to create directory: ${current}`);
          }
        }
      }
    }
  }

  async remove(rawPath: string): Promise<void> {
    const path = this.norm(rawPath);
    if (!(await this.exists(path))) {
      return;
    }
    if (!hasHiddenSegment(path)) {
      const tfile = this.getTFile(path);
      if (tfile) {
        await this.app.vault.delete(tfile, true);
        return;
      }
    }
    await this.app.vault.adapter.remove(path);
  }

  async rename(rawOldPath: string, rawNewPath: string): Promise<void> {
    const oldPath = this.norm(rawOldPath);
    const newPath = this.norm(rawNewPath);
    if (oldPath === newPath) {
      return;
    }
    await this.ensureParentDirs(newPath);
    if (!hasHiddenSegment(oldPath) && !hasHiddenSegment(newPath)) {
      const tfile = this.getTFile(oldPath);
      if (tfile) {
        await this.app.vault.rename(tfile, newPath);
        return;
      }
    }
    await this.app.vault.adapter.rename(oldPath, newPath);
  }
}
