import { PluginSettings } from '../types';

export const PLUGIN_ID = 'one-tap-drive-sync';
export const DRIVE_ROOT_FOLDER = 'ObsidianSync';
export const DRIVE_READ_ME_NAME = '_READ_ME.txt';

export const SYNC_HISTORY_DIR = '.sync-history';
export const SYNC_HISTORY_OBJECTS_DIR = '.sync-history/objects';
export const HISTORY_INDEX_PATH = '.sync-history/history-index.jsonl';
export const CONFLICTS_PATH = '.sync-history/conflicts.json';

const PERMANENT_EXACT_EXCLUSIONS = new Set([
  '.obsidian/workspace.json',
  '.obsidian/workspace-mobile.json',
  DRIVE_READ_ME_NAME,
]);

const PERMANENT_PREFIX_EXCLUSIONS = [
  `.obsidian/plugins/${PLUGIN_ID}`,
  '.trash',
  '.git',
];

export function normalizeVaultPath(rawPath: string): string {
  return rawPath
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+|\/+$/g, '');
}

export function isSyncHistoryPath(rawPath: string): boolean {
  const path = normalizeVaultPath(rawPath);
  return path === SYNC_HISTORY_DIR || path.startsWith(`${SYNC_HISTORY_DIR}/`);
}

export function isSyncHistoryObjectPath(rawPath: string): boolean {
  const path = normalizeVaultPath(rawPath);
  return path.startsWith(`${SYNC_HISTORY_OBJECTS_DIR}/`) && path.endsWith('.gz');
}

export function isObsidianConfigPath(rawPath: string): boolean {
  const path = normalizeVaultPath(rawPath);
  return path === '.obsidian' || path.startsWith('.obsidian/');
}

export function isPathExcluded(rawPath: string, settings: Pick<PluginSettings, 'syncObsidianConfig'>): boolean {
  const path = normalizeVaultPath(rawPath);
  if (!path) {
    return true;
  }

  if (PERMANENT_EXACT_EXCLUSIONS.has(path)) {
    return true;
  }

  for (const prefix of PERMANENT_PREFIX_EXCLUSIONS) {
    if (path === prefix || path.startsWith(`${prefix}/`)) {
      return true;
    }
  }

  const segments = path.split('/');
  for (const segment of segments) {
    if (segment === '.DS_Store' || segment.toLowerCase() === 'thumbs.db') {
      return true;
    }
  }

  if (isSyncHistoryPath(path) && path.endsWith('.tmp')) {
    return true;
  }

  if (!settings.syncObsidianConfig && isObsidianConfigPath(path)) {
    return true;
  }

  return false;
}

export function splitParentAndName(rawPath: string): { dir: string; name: string } {
  const path = normalizeVaultPath(rawPath);
  const idx = path.lastIndexOf('/');
  if (idx === -1) {
    return { dir: '', name: path };
  }
  return {
    dir: path.slice(0, idx),
    name: path.slice(idx + 1),
  };
}

export function joinVaultPath(dir: string, name: string): string {
  const cleanDir = normalizeVaultPath(dir);
  const cleanName = normalizeVaultPath(name);
  if (!cleanDir) {
    return cleanName;
  }
  if (!cleanName) {
    return cleanDir;
  }
  return `${cleanDir}/${cleanName}`;
}

export function buildConflictCopyPath(rawPath: string, timestamp: number): string {
  const { dir, name } = splitParentAndName(rawPath);
  const date = new Date(timestamp);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp =
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;

  const dotIdx = name.lastIndexOf('.');
  let conflictName: string;
  if (dotIdx > 0) {
    conflictName = `${name.slice(0, dotIdx)}.conflict-${stamp}${name.slice(dotIdx)}`;
  } else {
    conflictName = `${name}.conflict-${stamp}`;
  }

  return joinVaultPath(dir, conflictName);
}

export function sanitizeDriveFolderName(vaultName: string): string {
  const cleaned = vaultName.replace(/[\\/:*?"<>|]/g, '_').trim();
  return cleaned || 'ObsidianVault';
}
