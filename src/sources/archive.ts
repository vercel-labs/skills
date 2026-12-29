import { isUtf8 } from 'node:buffer';
import { crc32, inflateRawSync } from 'node:zlib';
import { diagnostics } from '../diagnostics.ts';

const ZIP_LOCAL_FILE_HEADER = 0x04034b50;
const ZIP_CENTRAL_DIRECTORY_HEADER = 0x02014b50;
const ZIP_END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP64_END_OF_CENTRAL_DIRECTORY = 0x06064b50;
const ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR = 0x07064b50;
const ZIP_END_MIN_SIZE = 22;
const ZIP_MAX_COMMENT_SIZE = 0xffff;
const ZIP_HOST_UNIX = 3;

const CP437_HIGH_BYTES =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';

export interface ArchiveLimits {
  maxExtractedBytes: number;
  maxEntries: number;
}

const MAX_ARCHIVE_PATH_LENGTH = 4096;
const MAX_ARCHIVE_PATH_DEPTH = 128;

type PathTrieNode =
  | { kind: 'file'; path: string }
  | { kind: 'dir'; path: string; children: Map<string, PathTrieNode> };

/** Reject duplicate, case-colliding, file/dir-colliding, and excessively deep/long archive paths in linear time. */
export class ArchivePathTracker {
  private readonly root = new Map<string, PathTrieNode>();

  addFile(normalizedPath: string): void {
    if (normalizedPath.length > MAX_ARCHIVE_PATH_LENGTH) {
      throw diagnostics.SKILLS_ARCHIVE_UNSAFE_PATH({
        path: `${normalizedPath.slice(0, 128)}... (path too long)`,
      });
    }

    const parts = normalizedPath.split('/');
    if (parts.length > MAX_ARCHIVE_PATH_DEPTH) {
      throw diagnostics.SKILLS_ARCHIVE_UNSAFE_PATH({
        path: `${parts.slice(0, 8).join('/')}/... (path too deep)`,
      });
    }

    let children = this.root;
    for (let i = 0; i < parts.length; i++) {
      const key = parts[i]!.toLowerCase();
      const isLast = i === parts.length - 1;
      const existing = children.get(key);

      if (isLast) {
        if (existing) {
          const detail =
            existing.kind === 'file' && existing.path === normalizedPath
              ? `${normalizedPath} (duplicate archive entry)`
              : `${normalizedPath} (collides with ${existing.path})`;
          throw diagnostics.SKILLS_ARCHIVE_UNSAFE_PATH({ path: detail });
        }
        children.set(key, { kind: 'file', path: normalizedPath });
        return;
      }

      if (!existing) {
        const next: PathTrieNode = { kind: 'dir', path: normalizedPath, children: new Map() };
        children.set(key, next);
        children = next.children;
      } else if (existing.kind === 'file') {
        throw diagnostics.SKILLS_ARCHIVE_UNSAFE_PATH({
          path: `${normalizedPath} (collides with ${existing.path})`,
        });
      } else {
        children = existing.children;
      }
    }
  }
}

const invalidArchive = (reason: string) => diagnostics.SKILLS_ARCHIVE_INVALID({ reason });

function ensureRange(buffer: Buffer, offset: number, length: number, label: string): void {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length < 0 ||
    offset + length > buffer.length
  ) {
    throw invalidArchive(`Invalid zip archive: ${label} is out of bounds`);
  }
}

function readUInt64AsNumber(buffer: Buffer, offset: number, label: string): number {
  ensureRange(buffer, offset, 8, label);
  const value = buffer.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw invalidArchive(`Invalid zip archive: ${label} exceeds the safe integer range`);
  }
  return Number(value);
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.length - ZIP_MAX_COMMENT_SIZE - ZIP_END_MIN_SIZE);
  for (let offset = buffer.length - ZIP_END_MIN_SIZE; offset >= minOffset; offset--) {
    if (buffer.readUInt32LE(offset) !== ZIP_END_OF_CENTRAL_DIRECTORY) continue;
    const commentLength = buffer.readUInt16LE(offset + 20);
    if (offset + ZIP_END_MIN_SIZE + commentLength === buffer.length) return offset;
  }
  return -1;
}

function readCentralDirectory(
  buffer: Buffer,
  endOffset: number
): { entries: number; offset: number; size: number; trailerOffset: number } {
  const diskNumber = buffer.readUInt16LE(endOffset + 4);
  const centralDirectoryDisk = buffer.readUInt16LE(endOffset + 6);
  const entriesOnDisk = buffer.readUInt16LE(endOffset + 8);
  const totalEntries = buffer.readUInt16LE(endOffset + 10);
  const size = buffer.readUInt32LE(endOffset + 12);
  const offset = buffer.readUInt32LE(endOffset + 16);
  const usesZip64 =
    entriesOnDisk === 0xffff ||
    totalEntries === 0xffff ||
    size === 0xffffffff ||
    offset === 0xffffffff;

  if (
    diskNumber !== 0 ||
    centralDirectoryDisk !== 0 ||
    (!usesZip64 && entriesOnDisk !== totalEntries)
  ) {
    throw diagnostics.SKILLS_ARCHIVE_MULTI_DISK_ZIP();
  }
  if (!usesZip64) {
    return { entries: totalEntries, offset, size, trailerOffset: endOffset };
  }

  const locatorOffset = endOffset - 20;
  ensureRange(buffer, locatorOffset, 20, 'zip64 locator');
  if (buffer.readUInt32LE(locatorOffset) !== ZIP64_END_OF_CENTRAL_DIRECTORY_LOCATOR) {
    throw invalidArchive('Invalid zip64 locator');
  }
  if (
    buffer.readUInt32LE(locatorOffset + 4) !== 0 ||
    buffer.readUInt32LE(locatorOffset + 16) !== 1
  ) {
    throw diagnostics.SKILLS_ARCHIVE_MULTI_DISK_ZIP();
  }

  const zip64EndOffset = readUInt64AsNumber(buffer, locatorOffset + 8, 'zip64 end offset');
  const invalidZip64End = 'Invalid zip64 end of central directory';
  ensureRange(buffer, zip64EndOffset, 56, 'zip64 end of central directory');
  if (buffer.readUInt32LE(zip64EndOffset) !== ZIP64_END_OF_CENTRAL_DIRECTORY) {
    throw invalidArchive(invalidZip64End);
  }

  const recordSize = readUInt64AsNumber(buffer, zip64EndOffset + 4, 'zip64 end size');
  if (recordSize < 44) throw invalidArchive(invalidZip64End);
  ensureRange(buffer, zip64EndOffset, recordSize + 12, 'zip64 end of central directory');
  if (zip64EndOffset + recordSize + 12 !== locatorOffset) throw invalidArchive(invalidZip64End);
  if (
    buffer.readUInt32LE(zip64EndOffset + 16) !== 0 ||
    buffer.readUInt32LE(zip64EndOffset + 20) !== 0
  ) {
    throw diagnostics.SKILLS_ARCHIVE_MULTI_DISK_ZIP();
  }

  const zip64EntriesOnDisk = readUInt64AsNumber(
    buffer,
    zip64EndOffset + 24,
    'zip64 entries on disk'
  );
  const zip64TotalEntries = readUInt64AsNumber(buffer, zip64EndOffset + 32, 'zip64 total entries');
  if (zip64EntriesOnDisk !== zip64TotalEntries) {
    throw diagnostics.SKILLS_ARCHIVE_MULTI_DISK_ZIP();
  }

  return {
    entries: zip64TotalEntries,
    size: readUInt64AsNumber(buffer, zip64EndOffset + 40, 'zip64 central directory size'),
    offset: readUInt64AsNumber(buffer, zip64EndOffset + 48, 'zip64 central directory offset'),
    trailerOffset: zip64EndOffset,
  };
}

function normalizeArchivePath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes('\0')) return null;
  const path = rawPath.replace(/\\/g, '/');
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return null;
  const parts = path.split('/');
  if (parts.includes('..')) return null;
  const normalized = parts.filter((part) => part && part !== '.').join('/');
  if (!normalized && !path.endsWith('/')) return null;
  if (/^[A-Za-z]:/.test(normalized)) return null;
  return path.endsWith('/') && normalized ? `${normalized}/` : normalized;
}

function findExtraField(
  buffer: Buffer,
  extraOffset: number,
  extraLength: number,
  targetId: number
): Buffer | null {
  const extraEnd = extraOffset + extraLength;
  for (let offset = extraOffset; offset < extraEnd;) {
    if (offset + 4 > extraEnd) throw invalidArchive('Invalid zip extra field');
    const id = buffer.readUInt16LE(offset);
    const size = buffer.readUInt16LE(offset + 2);
    const dataOffset = offset + 4;
    ensureRange(buffer, dataOffset, size, 'zip extra field');
    if (dataOffset + size > extraEnd) throw invalidArchive('Invalid zip extra field');
    if (id === targetId) return buffer.subarray(dataOffset, dataOffset + size);
    offset = dataOffset + size;
  }
  return null;
}

function decodeFileName(
  bytes: Buffer,
  hasUtf8Flag: boolean,
  hostSystem: number,
  unicodePathExtra: Buffer | null
): string {
  if (hasUtf8Flag) {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }
  // Info-ZIP Unicode Path extra field (0x7075): version 1 + CRC32 of raw name + UTF-8 bytes.
  if (
    unicodePathExtra &&
    unicodePathExtra.length >= 5 &&
    unicodePathExtra[0] === 1 &&
    unicodePathExtra.readUInt32LE(1) === crc32(bytes)
  ) {
    return new TextDecoder('utf-8', { fatal: true }).decode(unicodePathExtra.subarray(5));
  }
  // `ditto` and `zip` on macOS write UTF-8 names without setting the UTF-8 flag.
  if (hostSystem === ZIP_HOST_UNIX && isUtf8(bytes)) return bytes.toString('utf-8');
  let decoded = '';
  for (const byte of bytes) {
    decoded += byte < 0x80 ? String.fromCharCode(byte) : CP437_HIGH_BYTES[byte - 0x80]!;
  }
  return decoded;
}

function readZip64EntryValues(
  buffer: Buffer,
  extraOffset: number,
  extraLength: number,
  values: {
    compressedSize: number;
    uncompressedSize: number;
    localHeaderOffset: number;
    diskStart: number;
  }
) {
  let { compressedSize, uncompressedSize, localHeaderOffset, diskStart } = values;
  const needsZip64 =
    uncompressedSize === 0xffffffff ||
    compressedSize === 0xffffffff ||
    localHeaderOffset === 0xffffffff ||
    diskStart === 0xffff;

  if (!needsZip64) {
    if (diskStart !== 0) throw diagnostics.SKILLS_ARCHIVE_MULTI_DISK_ZIP();
    return { compressedSize, uncompressedSize, localHeaderOffset };
  }

  const zip64Extra = findExtraField(buffer, extraOffset, extraLength, 0x0001);
  if (!zip64Extra) throw invalidArchive('Invalid zip64 extra field');

  let valueOffset = 0;
  const readNextUInt64 = (label: string): number => {
    if (valueOffset + 8 > zip64Extra.length) {
      throw invalidArchive(`Invalid zip64 extra field: missing ${label}`);
    }
    const value = readUInt64AsNumber(zip64Extra, valueOffset, `zip64 ${label}`);
    valueOffset += 8;
    return value;
  };

  if (uncompressedSize === 0xffffffff) uncompressedSize = readNextUInt64('uncompressed size');
  if (compressedSize === 0xffffffff) compressedSize = readNextUInt64('compressed size');
  if (localHeaderOffset === 0xffffffff) localHeaderOffset = readNextUInt64('local header offset');
  if (diskStart === 0xffff) {
    if (valueOffset + 4 > zip64Extra.length) {
      throw invalidArchive('Invalid zip64 extra field: missing disk start');
    }
    diskStart = zip64Extra.readUInt32LE(valueOffset);
  }
  if (diskStart !== 0) throw diagnostics.SKILLS_ARCHIVE_MULTI_DISK_ZIP();
  return { compressedSize, uncompressedSize, localHeaderOffset };
}

/** Parse and validate a ZIP in memory (entry/size caps, path safety, no links, header/CRC32 checks). */
export function readZipArchive(
  bytes: Uint8Array,
  limits: ArchiveLimits
): { files: Map<string, Uint8Array>; executables: Set<string> } {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const endOffset = findEndOfCentralDirectory(buffer);
  if (endOffset < 0) throw invalidArchive('Invalid zip archive');

  const centralDirectory = readCentralDirectory(buffer, endOffset);
  if (centralDirectory.entries > limits.maxEntries) {
    throw diagnostics.SKILLS_ARCHIVE_TOO_MANY_FILES({
      count: centralDirectory.entries,
      max: limits.maxEntries,
    });
  }

  ensureRange(buffer, centralDirectory.offset, centralDirectory.size, 'central directory');
  if (centralDirectory.offset + centralDirectory.size > centralDirectory.trailerOffset) {
    throw invalidArchive('Invalid zip archive: central directory overlaps archive trailer');
  }

  const files = new Map<string, Uint8Array>();
  const executables = new Set<string>();
  const pathTracker = new ArchivePathTracker();
  let extractedBytes = 0;
  let offset = centralDirectory.offset;

  for (let index = 0; index < centralDirectory.entries; index++) {
    ensureRange(buffer, offset, 46, 'central directory entry');
    if (buffer.readUInt32LE(offset) !== ZIP_CENTRAL_DIRECTORY_HEADER) {
      throw invalidArchive('Invalid zip central directory entry');
    }

    const hostSystem = buffer[offset + 5]!;
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const expectedChecksum = buffer.readUInt32LE(offset + 16);
    const fileNameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const externalAttributes = buffer.readUInt32LE(offset + 38);
    const variableSize = fileNameLength + extraLength + commentLength;
    ensureRange(buffer, offset + 46, variableSize, 'central directory entry data');

    const nameStart = offset + 46;
    const extraOffset = nameStart + fileNameLength;
    const { compressedSize, uncompressedSize, localHeaderOffset } = readZip64EntryValues(
      buffer,
      extraOffset,
      extraLength,
      {
        compressedSize: buffer.readUInt32LE(offset + 20),
        uncompressedSize: buffer.readUInt32LE(offset + 24),
        diskStart: buffer.readUInt16LE(offset + 34),
        localHeaderOffset: buffer.readUInt32LE(offset + 42),
      }
    );

    const centralFileName = buffer.subarray(nameStart, extraOffset);
    const rawFileName = decodeFileName(
      centralFileName,
      Boolean(flags & 0x800),
      hostSystem,
      findExtraField(buffer, extraOffset, extraLength, 0x7075)
    );
    const fileName = normalizeArchivePath(rawFileName);
    if (fileName === null) throw diagnostics.SKILLS_ARCHIVE_UNSAFE_PATH({ path: rawFileName });
    if (flags & 0x1) throw diagnostics.SKILLS_ARCHIVE_ENCRYPTED_ENTRY();

    // Reject symlinks and special Unix file types.
    const fileType = (externalAttributes >>> 16) & 0o170000;
    if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
      throw diagnostics.SKILLS_ARCHIVE_LINK_ENTRY();
    }

    offset += 46 + variableSize;
    extractedBytes += uncompressedSize;
    if (extractedBytes > limits.maxExtractedBytes) {
      throw diagnostics.SKILLS_ARCHIVE_TOO_LARGE({ maxBytes: limits.maxExtractedBytes });
    }

    const isDirectory = rawFileName.replace(/\\/g, '/').endsWith('/') || fileType === 0o040000;
    if (isDirectory) continue;

    pathTracker.addFile(fileName);

    ensureRange(buffer, localHeaderOffset, 30, 'local file header');
    if (buffer.readUInt32LE(localHeaderOffset) !== ZIP_LOCAL_FILE_HEADER) {
      throw invalidArchive('Invalid zip local file header');
    }

    const localFlags = buffer.readUInt16LE(localHeaderOffset + 6);
    const localMethod = buffer.readUInt16LE(localHeaderOffset + 8);
    const localFileNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
    const localNameOffset = localHeaderOffset + 30;
    ensureRange(
      buffer,
      localNameOffset,
      localFileNameLength + localExtraLength,
      'local file header data'
    );
    const localFileName = buffer.subarray(localNameOffset, localNameOffset + localFileNameLength);
    if (localFlags !== flags || localMethod !== method || !localFileName.equals(centralFileName)) {
      throw invalidArchive('Zip local header does not match central directory');
    }

    const dataOffset = localNameOffset + localFileNameLength + localExtraLength;
    ensureRange(buffer, dataOffset, compressedSize, 'file data');
    if (dataOffset + compressedSize > centralDirectory.offset) {
      throw invalidArchive('Invalid zip archive: file data overlaps central directory');
    }

    const compressed = buffer.subarray(dataOffset, dataOffset + compressedSize);
    let contents: Buffer;
    if (method === 0) {
      contents = compressed;
    } else if (method === 8) {
      // Bound inflate output against zip bombs.
      contents = inflateRawSync(compressed, { maxOutputLength: uncompressedSize + 1 });
    } else {
      throw diagnostics.SKILLS_ARCHIVE_UNSUPPORTED_COMPRESSION({ method });
    }

    if (contents.byteLength !== uncompressedSize) throw invalidArchive('Zip entry size mismatch');
    if (crc32(contents) !== expectedChecksum) throw invalidArchive('Zip entry checksum mismatch');

    files.set(fileName, new Uint8Array(contents));
    if ((externalAttributes >>> 16) & 0o111) executables.add(fileName);
  }

  if (offset !== centralDirectory.offset + centralDirectory.size) {
    throw invalidArchive('Invalid zip central directory size');
  }
  return { files, executables };
}
