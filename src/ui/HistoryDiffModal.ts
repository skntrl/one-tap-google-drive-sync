import { App, Modal, Notice } from 'obsidian';
import { buildConflictMarkerText, computeLineDiff, isProbablyBinary } from '../history/lineDiff';
import { VersionStore } from '../history/versionStore';
import { SyncService } from '../sync/syncService';
import { ConflictRecord, HistoryEntry, VaultFileSystem } from '../types';
import { toExactArrayBuffer } from '../utils/hash';
import { normalizeVaultPath } from '../utils/paths';

const textDecoder = new TextDecoder('utf-8');

type DiffCompareMode = 'conflict-pair' | 'local-vs-base' | 'remote-vs-base' | 'version-vs-current' | 'version-vs-parent';

export class HistoryDiffModal extends Modal {
  private selectedFilePath: string | null = null;
  private allFiles: string[] = [];
  private unresolvedConflicts: ConflictRecord[] = [];
  private currentConflict: ConflictRecord | null = null;
  private timeline: HistoryEntry[] = [];
  private selectedEntry: HistoryEntry | null = null;
  private compareMode: DiffCompareMode = 'version-vs-current';
  private isManualMergeOpen = false;
  private mergeTextareaEl: HTMLTextAreaElement | null = null;
  private bodyEl: HTMLElement | null = null;
  private busy = false;

  constructor(
    app: App,
    private readonly versionStore: VersionStore,
    private readonly syncService: SyncService,
    private readonly fs: VaultFileSystem,
    initialFilePath?: string
  ) {
    super(app);
    if (initialFilePath) {
      this.selectedFilePath = normalizeVaultPath(initialFilePath);
    }
  }

  async onOpen(): Promise<void> {
    const { contentEl, modalEl } = this;
    contentEl.empty();
    contentEl.addClass('otds-modal');
    modalEl.addClass('otds-history-modal');

    contentEl.createEl('h2', { text: 'Drive Version History & Conflict Diff' });
    this.bodyEl = contentEl.createDiv({ cls: 'otds-history-body' });

    await this.reloadData();
    await this.render();
  }

  private async reloadData(): Promise<void> {
    this.unresolvedConflicts = await this.versionStore.getUnresolvedConflicts();
    const historyFiles = await this.versionStore.getAllTrackedHistoryFiles();
    const conflictPaths = this.unresolvedConflicts.map((c) => c.filePath);
    const mergedSet = new Set<string>([...conflictPaths, ...historyFiles]);
    if (this.selectedFilePath) {
      mergedSet.add(this.selectedFilePath);
    }
    this.allFiles = Array.from(mergedSet);

    if (!this.selectedFilePath && this.allFiles.length > 0) {
      this.selectedFilePath = this.allFiles[0];
    }

    if (this.selectedFilePath) {
      this.currentConflict =
        this.unresolvedConflicts.find((c) => c.filePath === this.selectedFilePath) ?? null;
      this.timeline = await this.versionStore.getHistoryForFile(this.selectedFilePath);

      if (this.selectedEntry) {
        this.selectedEntry =
          this.timeline.find((e) => e.id === this.selectedEntry!.id) ?? this.timeline[0] ?? null;
      } else {
        this.selectedEntry = this.timeline[0] ?? null;
      }

      if (this.currentConflict) {
        if (this.compareMode === 'version-vs-current' || this.compareMode === 'version-vs-parent') {
          this.compareMode = 'conflict-pair';
        }
      } else if (
        this.compareMode === 'conflict-pair' ||
        this.compareMode === 'local-vs-base' ||
        this.compareMode === 'remote-vs-base'
      ) {
        this.compareMode = 'version-vs-current';
      }
    } else {
      this.currentConflict = null;
      this.timeline = [];
      this.selectedEntry = null;
    }
  }

  private async readCurrentLocalBytes(filePath: string): Promise<Uint8Array | null> {
    if (!(await this.fs.exists(filePath))) {
      return null;
    }
    const buf = await this.fs.readBinary(filePath);
    return new Uint8Array(buf);
  }

  private async render(): Promise<void> {
    if (!this.bodyEl) return;
    this.bodyEl.empty();

    if (this.unresolvedConflicts.length > 0) {
      const alertBanner = this.bodyEl.createDiv({ cls: 'otds-conflict-banner' });
      alertBanner.createEl('strong', {
        text: `${this.unresolvedConflicts.length} unresolved conflict${
          this.unresolvedConflicts.length === 1 ? '' : 's'
        } awaiting resolution`,
      });
      const chips = alertBanner.createDiv({ cls: 'otds-conflict-chips' });
      for (const c of this.unresolvedConflicts) {
        const chip = chips.createEl('button', {
          text: c.filePath,
          cls: c.filePath === this.selectedFilePath ? 'mod-cta' : '',
        });
        chip.addEventListener('click', () => {
          this.selectedFilePath = c.filePath;
          this.selectedEntry = null;
          this.isManualMergeOpen = false;
          this.compareMode = 'conflict-pair';
          void this.reloadData().then(() => this.render());
        });
      }
    }

    if (this.allFiles.length === 0) {
      this.bodyEl.createEl('p', {
        cls: 'otds-muted-small',
        text: 'No saved Drive version history found yet. Revisions are recorded automatically when you sync.',
      });
      return;
    }

    // File selector bar
    const topBar = this.bodyEl.createDiv({ cls: 'otds-history-topbar' });
    topBar.createEl('label', { text: 'File:' });
    const selectEl = topBar.createEl('select', { cls: 'dropdown otds-file-select' });
    const conflictPathSet = new Set(this.unresolvedConflicts.map((c) => c.filePath));
    for (const filePath of this.allFiles) {
      const opt = selectEl.createEl('option', {
        value: filePath,
        text: conflictPathSet.has(filePath) ? `[CONFLICT] ${filePath}` : filePath,
      });
      if (filePath === this.selectedFilePath) {
        opt.selected = true;
      }
    }
    selectEl.addEventListener('change', () => {
      this.selectedFilePath = selectEl.value;
      this.selectedEntry = null;
      this.isManualMergeOpen = false;
      void this.reloadData().then(() => this.render());
    });

    if (!this.selectedFilePath) {
      return;
    }

    const splitLayout = this.bodyEl.createDiv({ cls: 'otds-history-split' });

    // Left: Chronological Timeline
    const timelinePane = splitLayout.createDiv({ cls: 'otds-timeline-pane' });
    timelinePane.createEl('h4', { text: 'Saved Revisions' });

    if (this.timeline.length === 0) {
      timelinePane.createEl('div', {
        cls: 'otds-muted-small',
        text: 'No revisions recorded for this file yet.',
      });
    } else {
      const listEl = timelinePane.createDiv({ cls: 'otds-timeline-list' });
      for (const entry of this.timeline) {
        const item = listEl.createDiv({
          cls: `otds-timeline-item${this.selectedEntry?.id === entry.id ? ' is-selected' : ''}`,
        });
        const topRow = item.createDiv({ cls: 'otds-timeline-row' });
        topRow.createSpan({
          text: new Date(entry.timestamp).toLocaleString(),
          cls: 'otds-timeline-date',
        });
        topRow.createSpan({
          text: entry.kind,
          cls: `otds-kind-pill otds-kind-${entry.kind}`,
        });
        item.createDiv({
          text: `${entry.deviceName} · ${entry.contentHash.slice(0, 8)}`,
          cls: 'otds-muted-small',
        });
        item.addEventListener('click', () => {
          this.selectedEntry = entry;
          if (!this.currentConflict && this.compareMode === 'conflict-pair') {
            this.compareMode = 'version-vs-current';
          }
          if (this.currentConflict) {
            // Allow inspecting a historical snapshot directly when clicked
            this.compareMode = 'version-vs-current';
          }
          void this.render();
        });
      }
    }

    // Right: Diff / Merge Pane
    const diffPane = splitLayout.createDiv({ cls: 'otds-diff-pane' });
    await this.renderDiffAndActions(diffPane);
  }

  private async resolveComparePair(): Promise<{
    leftLabel: string;
    rightLabel: string;
    leftBytes: Uint8Array | null;
    rightBytes: Uint8Array | null;
  }> {
    const filePath = this.selectedFilePath!;
    const conflict = this.currentConflict;

    if (conflict && this.compareMode === 'conflict-pair') {
      const leftBytes = conflict.localHash
        ? await this.versionStore.readBlob(conflict.localHash)
        : await this.readCurrentLocalBytes(filePath);
      const rightBytes = conflict.remoteHash
        ? await this.versionStore.readBlob(conflict.remoteHash)
        : null;
      return {
        leftLabel: `Local (${conflict.localDevice})`,
        rightLabel: `Remote (${conflict.remoteDevice || 'Google Drive'})`,
        leftBytes,
        rightBytes,
      };
    }

    if (conflict && this.compareMode === 'local-vs-base') {
      const baseBytes = conflict.baseHash ? await this.versionStore.readBlob(conflict.baseHash) : null;
      const localBytes = conflict.localHash
        ? await this.versionStore.readBlob(conflict.localHash)
        : await this.readCurrentLocalBytes(filePath);
      return {
        leftLabel: conflict.baseHash ? `Common Ancestor (${conflict.baseHash.slice(0, 8)})` : 'Common Ancestor (None)',
        rightLabel: `Local (${conflict.localDevice})`,
        leftBytes: baseBytes,
        rightBytes: localBytes,
      };
    }

    if (conflict && this.compareMode === 'remote-vs-base') {
      const baseBytes = conflict.baseHash ? await this.versionStore.readBlob(conflict.baseHash) : null;
      const remoteBytes = conflict.remoteHash ? await this.versionStore.readBlob(conflict.remoteHash) : null;
      return {
        leftLabel: conflict.baseHash ? `Common Ancestor (${conflict.baseHash.slice(0, 8)})` : 'Common Ancestor (None)',
        rightLabel: `Remote (${conflict.remoteDevice || 'Google Drive'})`,
        leftBytes: baseBytes,
        rightBytes: remoteBytes,
      };
    }

    if (this.selectedEntry && this.compareMode === 'version-vs-parent') {
      const parentBytes = this.selectedEntry.parentHash
        ? await this.versionStore.readBlob(this.selectedEntry.parentHash)
        : null;
      const selectedBytes = await this.versionStore.readBlob(this.selectedEntry.contentHash);
      return {
        leftLabel: this.selectedEntry.parentHash
          ? `Parent (${this.selectedEntry.parentHash.slice(0, 8)})`
          : 'Empty (New File)',
        rightLabel: `Selected (${new Date(this.selectedEntry.timestamp).toLocaleString()})`,
        leftBytes: parentBytes,
        rightBytes: selectedBytes,
      };
    }

    // Default: selected version vs current local file
    const selectedBytes = this.selectedEntry
      ? await this.versionStore.readBlob(this.selectedEntry.contentHash)
      : null;
    const currentBytes = await this.readCurrentLocalBytes(filePath);
    return {
      leftLabel: this.selectedEntry
        ? `Selected (${new Date(this.selectedEntry.timestamp).toLocaleString()})`
        : 'Selected Version (None)',
      rightLabel: 'Current Local File',
      leftBytes: selectedBytes,
      rightBytes: currentBytes,
    };
  }

  private async renderDiffAndActions(container: HTMLElement): Promise<void> {
    const filePath = this.selectedFilePath!;
    const conflict = this.currentConflict;

    // Mode selector bar
    const modeRow = container.createDiv({ cls: 'otds-compare-toolbar' });
    const addModeBtn = (mode: DiffCompareMode, label: string) => {
      const btn = modeRow.createEl('button', {
        text: label,
        cls: this.compareMode === mode ? 'mod-cta' : '',
      });
      btn.addEventListener('click', () => {
        this.compareMode = mode;
        void this.render();
      });
    };

    if (conflict) {
      addModeBtn('conflict-pair', 'Local vs Remote');
      if (conflict.baseHash) {
        addModeBtn('local-vs-base', 'Local vs Ancestor');
        addModeBtn('remote-vs-base', 'Remote vs Ancestor');
      }
    }
    if (this.selectedEntry) {
      addModeBtn('version-vs-current', 'Selected vs Current Local');
      addModeBtn('version-vs-parent', 'Selected vs Parent');
    }

    const pair = await this.resolveComparePair();
    const headerRow = container.createDiv({ cls: 'otds-diff-labels' });
    headerRow.createSpan({ text: `- ${pair.leftLabel}`, cls: 'otds-diff-label-left' });
    headerRow.createSpan({ text: `+ ${pair.rightLabel}`, cls: 'otds-diff-label-right' });

    const leftIsBinary = pair.leftBytes ? isProbablyBinary(pair.leftBytes) : false;
    const rightIsBinary = pair.rightBytes ? isProbablyBinary(pair.rightBytes) : false;

    const leftText = pair.leftBytes && !leftIsBinary ? textDecoder.decode(pair.leftBytes) : '';
    const rightText = pair.rightBytes && !rightIsBinary ? textDecoder.decode(pair.rightBytes) : '';

    if (this.isManualMergeOpen) {
      await this.renderManualMergeEditor(container, filePath, conflict);
    } else if (leftIsBinary || rightIsBinary) {
      const binBox = container.createDiv({ cls: 'otds-binary-diff-box' });
      binBox.createEl('p', {
        text: `Binary file comparison (${pair.leftBytes?.byteLength ?? 0} bytes vs ${
          pair.rightBytes?.byteLength ?? 0
        } bytes). Line diff is only shown for text notes.`,
      });
    } else {
      const diffLines = computeLineDiff(leftText, rightText);
      const diffView = container.createDiv({ cls: 'otds-diff-viewer' });
      if (diffLines.length === 0) {
        diffView.createDiv({ cls: 'otds-muted-small', text: '(Both versions are empty)' });
      } else {
        for (const line of diffLines) {
          const row = diffView.createDiv({ cls: `otds-diff-line otds-diff-${line.type}` });
          row.createSpan({
            text: line.leftLine !== undefined ? String(line.leftLine) : '',
            cls: 'otds-diff-gutter',
          });
          row.createSpan({
            text: line.rightLine !== undefined ? String(line.rightLine) : '',
            cls: 'otds-diff-gutter',
          });
          const marker = line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' ';
          row.createSpan({ text: marker, cls: 'otds-diff-marker' });
          row.createSpan({ text: line.text || ' ', cls: 'otds-diff-text' });
        }
      }
    }

    // Action Bar: Keep Local, Keep Remote, Restore Selected Version, Manual Merge
    const actionBar = container.createDiv({ cls: 'otds-actions-row otds-history-actions' });

    if (conflict) {
      const keepLocalBtn = actionBar.createEl('button', {
        text: 'Keep Local',
        cls: 'mod-cta',
      });
      keepLocalBtn.disabled = this.busy;
      keepLocalBtn.addEventListener('click', () => {
        void this.runAction(async () => {
          await this.syncService.resolveConflictAction({
            conflict,
            resolution: 'keep-local',
          });
          new Notice(`Kept local version of ${filePath}`);
        });
      });

      const keepRemoteBtn = actionBar.createEl('button', {
        text: conflict.remoteHash ? 'Keep Remote' : 'Accept Remote Deletion',
      });
      keepRemoteBtn.disabled = this.busy;
      keepRemoteBtn.addEventListener('click', () => {
        void this.runAction(async () => {
          await this.syncService.resolveConflictAction({
            conflict,
            resolution: 'keep-remote',
          });
          new Notice(`Applied remote version of ${filePath}`);
        });
      });
    }

    if (this.selectedEntry) {
      const restoreBtn = actionBar.createEl('button', {
        text: 'Restore Selected Version',
      });
      restoreBtn.disabled = this.busy;
      restoreBtn.addEventListener('click', () => {
        const entry = this.selectedEntry!;
        void this.runAction(async () => {
          if (conflict) {
            await this.syncService.resolveConflictAction({
              conflict,
              resolution: 'restore-version',
              restoreHash: entry.contentHash,
            });
          } else {
            await this.syncService.restoreHistoryVersion(filePath, entry.contentHash);
          }
          new Notice(`Restored ${filePath} to snapshot ${entry.contentHash.slice(0, 8)}`);
        });
      });
    }

    if (!leftIsBinary && !rightIsBinary) {
      const mergeToggleBtn = actionBar.createEl('button', {
        text: this.isManualMergeOpen ? 'Back to Diff View' : 'Manual Merge',
      });
      mergeToggleBtn.disabled = this.busy;
      mergeToggleBtn.addEventListener('click', () => {
        this.isManualMergeOpen = !this.isManualMergeOpen;
        void this.render();
      });
    }
  }

  private async renderManualMergeEditor(
    container: HTMLElement,
    filePath: string,
    conflict: ConflictRecord | null
  ): Promise<void> {
    const mergeBox = container.createDiv({ cls: 'otds-merge-editor-box' });

    const localBytes = conflict?.localHash
      ? await this.versionStore.readBlob(conflict.localHash)
      : await this.readCurrentLocalBytes(filePath);
    const remoteBytes = conflict?.remoteHash
      ? await this.versionStore.readBlob(conflict.remoteHash)
      : this.selectedEntry
        ? await this.versionStore.readBlob(this.selectedEntry.contentHash)
        : null;

    const localText = localBytes ? textDecoder.decode(localBytes) : '';
    const remoteText = remoteBytes ? textDecoder.decode(remoteBytes) : '';

    const helperRow = mergeBox.createDiv({ cls: 'otds-actions-row' });
    const presetConflictBtn = helperRow.createEl('button', { text: 'Insert Conflict Markers' });
    const presetLocalBtn = helperRow.createEl('button', { text: 'Load Local' });
    const presetRemoteBtn = helperRow.createEl('button', { text: 'Load Remote/Selected' });

    this.mergeTextareaEl = mergeBox.createEl('textarea', { cls: 'otds-merge-textarea' });
    this.mergeTextareaEl.value = conflict
      ? buildConflictMarkerText(localText, remoteText)
      : localText || remoteText;

    presetConflictBtn.addEventListener('click', () => {
      if (this.mergeTextareaEl) {
        this.mergeTextareaEl.value = buildConflictMarkerText(localText, remoteText);
      }
    });
    presetLocalBtn.addEventListener('click', () => {
      if (this.mergeTextareaEl) {
        this.mergeTextareaEl.value = localText;
      }
    });
    presetRemoteBtn.addEventListener('click', () => {
      if (this.mergeTextareaEl) {
        this.mergeTextareaEl.value = remoteText;
      }
    });

    const saveRow = mergeBox.createDiv({ cls: 'otds-actions-row' });
    const saveBtn = saveRow.createEl('button', {
      text: 'Save Merged Revision',
      cls: 'mod-cta',
    });
    saveBtn.disabled = this.busy;
    saveBtn.addEventListener('click', () => {
      const mergedText = this.mergeTextareaEl?.value ?? '';
      void this.runAction(async () => {
        if (conflict) {
          await this.syncService.resolveConflictAction({
            conflict,
            resolution: 'manual-merge',
            mergedText,
          });
        } else {
          // Commit manual edit as a new version
          const encoded = this.versionStore.encodeText(mergedText);
          await this.fs.writeBinary(filePath, toExactArrayBuffer(encoded));
          await this.versionStore.recordSnapshot({
            filePath,
            data: encoded,
            deviceName: 'Manual Merge',
            parentHash: this.selectedEntry?.contentHash ?? null,
            kind: 'push',
          });
          this.syncService.markLocalChange(filePath, true);
        }
        this.isManualMergeOpen = false;
        new Notice(`Saved merged revision of ${filePath}`);
      });
    });
  }

  private async runAction(action: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await action();
      await this.reloadData();
      await this.render();
      // Trigger background sync so resolved state & new revision push cleanly if online
      void this.syncService.runSync('post-resolution');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      new Notice(`Failed: ${msg}`);
    } finally {
      this.busy = false;
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
