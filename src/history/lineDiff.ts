export type DiffLineType = 'context' | 'added' | 'removed';

export interface DiffLine {
  type: DiffLineType;
  text: string;
  leftLine?: number;
  rightLine?: number;
}

const MAX_LCS_MATRIX_CELLS = 250_000;

function splitLines(text: string): string[] {
  if (text === '') {
    return [];
  }
  return text.replace(/\r\n/g, '\n').split('\n');
}

export function computeLineDiff(leftText: string, rightText: string): DiffLine[] {
  const left = splitLines(leftText);
  const right = splitLines(rightText);

  let prefix = 0;
  const minLen = Math.min(left.length, right.length);
  while (prefix < minLen && left[prefix] === right[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < left.length - prefix &&
    suffix < right.length - prefix &&
    left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) {
    suffix++;
  }

  const result: DiffLine[] = [];
  for (let i = 0; i < prefix; i++) {
    result.push({
      type: 'context',
      text: left[i],
      leftLine: i + 1,
      rightLine: i + 1,
    });
  }

  const midLeft = left.slice(prefix, left.length - suffix);
  const midRight = right.slice(prefix, right.length - suffix);
  const m = midLeft.length;
  const n = midRight.length;

  if (m === 0 && n === 0) {
    // Only suffix remains
  } else if (m === 0) {
    for (let j = 0; j < n; j++) {
      result.push({
        type: 'added',
        text: midRight[j],
        rightLine: prefix + j + 1,
      });
    }
  } else if (n === 0) {
    for (let i = 0; i < m; i++) {
      result.push({
        type: 'removed',
        text: midLeft[i],
        leftLine: prefix + i + 1,
      });
    }
  } else if (m * n <= MAX_LCS_MATRIX_CELLS) {
    // Classic bottom-up LCS DP table
    const stride = n + 1;
    const dp = new Uint32Array((m + 1) * stride);

    for (let i = m - 1; i >= 0; i--) {
      const rowOffset = i * stride;
      const nextRowOffset = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j--) {
        if (midLeft[i] === midRight[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + (j + 1)] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const rightVal = dp[rowOffset + (j + 1)];
          dp[rowOffset + j] = down >= rightVal ? down : rightVal;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midLeft[i] === midRight[j]) {
        result.push({
          type: 'context',
          text: midLeft[i],
          leftLine: prefix + i + 1,
          rightLine: prefix + j + 1,
        });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        result.push({
          type: 'removed',
          text: midLeft[i],
          leftLine: prefix + i + 1,
        });
        i++;
      } else {
        result.push({
          type: 'added',
          text: midRight[j],
          rightLine: prefix + j + 1,
        });
        j++;
      }
    }

    while (i < m) {
      result.push({
        type: 'removed',
        text: midLeft[i],
        leftLine: prefix + i + 1,
      });
      i++;
    }
    while (j < n) {
      result.push({
        type: 'added',
        text: midRight[j],
        rightLine: prefix + j + 1,
      });
      j++;
    }
  } else {
    // Fallback for huge changed blocks so UI never stalls
    for (let i = 0; i < m; i++) {
      result.push({
        type: 'removed',
        text: midLeft[i],
        leftLine: prefix + i + 1,
      });
    }
    for (let j = 0; j < n; j++) {
      result.push({
        type: 'added',
        text: midRight[j],
        rightLine: prefix + j + 1,
      });
    }
  }

  for (let k = 0; k < suffix; k++) {
    const leftIdx = left.length - suffix + k;
    const rightIdx = right.length - suffix + k;
    result.push({
      type: 'context',
      text: left[leftIdx],
      leftLine: leftIdx + 1,
      rightLine: rightIdx + 1,
    });
  }

  return result;
}

export function buildConflictMarkerText(
  localText: string,
  remoteText: string,
  localLabel = 'LOCAL (This Device)',
  remoteLabel = 'REMOTE (Google Drive)'
): string {
  const diff = computeLineDiff(localText, remoteText);
  const out: string[] = [];
  let pendingRemoved: string[] = [];
  let pendingAdded: string[] = [];

  const flushHunk = () => {
    if (pendingRemoved.length === 0 && pendingAdded.length === 0) {
      return;
    }
    out.push(`<<<<<<< ${localLabel}`);
    out.push(...pendingRemoved);
    out.push('=======');
    out.push(...pendingAdded);
    out.push(`>>>>>>> ${remoteLabel}`);
    pendingRemoved = [];
    pendingAdded = [];
  };

  for (const line of diff) {
    if (line.type === 'context') {
      flushHunk();
      out.push(line.text);
    } else if (line.type === 'removed') {
      pendingRemoved.push(line.text);
    } else {
      pendingAdded.push(line.text);
    }
  }
  flushHunk();

  return out.join('\n');
}

export function isProbablyBinary(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) {
      return true;
    }
  }
  return false;
}
