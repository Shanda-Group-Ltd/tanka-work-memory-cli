import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { constants, zstdDecompressSync } from 'node:zlib';

const HEAD_BYTES = 64 * 1024;
// A decoder may need an entire Zstandard block before it emits any bytes.
// Leave room for the frame and block headers ahead of a 128 KiB block.
const ZSTD_HEAD_BYTES = 128 * 1024 + 32;

function readPrefix(fd: number, length: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  const n = readSync(fd, buf, 0, length, 0);
  return buf.subarray(0, n);
}

/** Best-effort fixed-size probe of a plain Claude Code transcript. */
export function readHead(file: string): string {
  try {
    const fd = openSync(file, 'r');
    try {
      return readPrefix(fd, HEAD_BYTES).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}

// A small prefix of repetitive text can expand to many MiB. Narrow the input
// if needed so each attempt stays within its output budget. A partial decode
// may still have more output even when all compressed bytes fit in memory.
function zstdHead(bytes: Buffer, atEof: boolean, target: number) {
  let low = 0;
  let high = bytes.length;
  let n = high;
  while (n > low) {
    const complete = atEof && n === bytes.length;
    try {
      const head = zstdDecompressSync(bytes.subarray(0, n), {
        finishFlush: complete
          ? constants.ZSTD_e_end
          : constants.ZSTD_e_continue,
        maxOutputLength: Math.max(2 * 1024 * 1024, target + ZSTD_HEAD_BYTES),
      });
      if (head.length >= target || n === bytes.length)
        return { head, complete };
      low = n;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ERR_BUFFER_TOO_LARGE') throw e;
      high = n;
    }
    n = Math.floor((low + high) / 2);
  }
  throw new Error('cannot decode Zstandard session header');
}

/** Codex embeds instructions in the first JSONL record. Grow the probe only
 * while that line is incomplete, including a final line with no newline.
 * Let the caller distinguish a failed scan from a deleted session. */
export function readCodexHead(file: string, sizeBytes: number): string {
  const compressed = file.endsWith('.jsonl.zst');
  const fd = openSync(file, 'r');
  try {
    for (let target = HEAD_BYTES; ; target *= 2) {
      const length = compressed ? Math.max(ZSTD_HEAD_BYTES, target) : target;
      const bytes = readPrefix(fd, Math.min(length, sizeBytes));
      const atEof = bytes.length === sizeBytes;
      if (!atEof && bytes.length < length) throw new Error('short read');
      const { head, complete } = compressed
        ? zstdHead(bytes, atEof, target)
        : { head: bytes, complete: atEof };
      const end = head.indexOf(10);
      if (end >= 0) return head.toString('utf8', 0, Math.max(HEAD_BYTES, end));
      if (complete) return head.toString('utf8');
    }
  } finally {
    closeSync(fd);
  }
}

/** Both the viewer and the upload protocol consume the original JSONL.
 * Propagate read/decompression errors so a failed upload remains pending. */
export function readSessionBytes(file: string): Buffer {
  const bytes = readFileSync(file);
  return file.endsWith('.jsonl.zst') ? Bun.zstdDecompressSync(bytes) : bytes;
}
