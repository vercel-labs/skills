import { crc32, inflateRawSync } from 'node:zlib';
import { diagnostics as D } from '../diagnostics.ts';

const CP437 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';

export interface ArchiveLimits {
  maxExtractedBytes: number;
  maxEntries: number;
}

const inv = (reason: string) => D.SKILLS_ARCHIVE_INVALID({ reason });
const u16 = (b: Buffer, o: number) => b.readUInt16LE(o);
const u32 = (b: Buffer, o: number) => b.readUInt32LE(o);

function need(b: Buffer, o: number, len: number, label: string): void {
  if (
    !Number.isSafeInteger(o) ||
    !Number.isSafeInteger(len) ||
    o < 0 ||
    len < 0 ||
    o + len > b.length
  )
    throw inv(`Invalid zip archive: ${label} is out of bounds`);
}

function u64(b: Buffer, o: number, label: string): number {
  need(b, o, 8, label);
  const v = b.readBigUInt64LE(o);
  if (v > BigInt(Number.MAX_SAFE_INTEGER))
    throw inv(`Invalid zip archive: ${label} exceeds the safe integer range`);
  return Number(v);
}

function readCD(b: Buffer, end: number) {
  const [onDisk, total, size, offset] = [
    u16(b, end + 8),
    u16(b, end + 10),
    u32(b, end + 12),
    u32(b, end + 16),
  ];
  const z64Flag =
    onDisk === 0xffff || total === 0xffff || size === 0xffffffff || offset === 0xffffffff;
  if (u16(b, end + 4) || u16(b, end + 6) || (!z64Flag && onDisk !== total))
    throw D.SKILLS_ARCHIVE_MULTI_DISK_ZIP();
  if (!z64Flag) return { entries: total, offset, size, trailerOffset: end };

  const loc = end - 20;
  need(b, loc, 20, 'zip64 locator');
  if (u32(b, loc) !== 0x07064b50) throw inv('Invalid zip64 locator');
  if (u32(b, loc + 4) || u32(b, loc + 16) !== 1) throw D.SKILLS_ARCHIVE_MULTI_DISK_ZIP();

  const z64 = u64(b, loc + 8, 'zip64 end offset');
  const zErr = 'Invalid zip64 end of central directory';
  need(b, z64, 56, zErr.slice(8));
  if (u32(b, z64) !== 0x06064b50) throw inv(zErr);
  const rec = u64(b, z64 + 4, 'zip64 end size');
  if (rec < 44) throw inv(zErr);
  need(b, z64, rec + 12, zErr.slice(8));
  if (z64 + rec + 12 !== loc) throw inv(zErr);
  if (u32(b, z64 + 16) || u32(b, z64 + 20)) throw D.SKILLS_ARCHIVE_MULTI_DISK_ZIP();
  const zTotal = u64(b, z64 + 32, 'zip64 total entries');
  if (u64(b, z64 + 24, 'zip64 entries on disk') !== zTotal) throw D.SKILLS_ARCHIVE_MULTI_DISK_ZIP();
  return {
    entries: zTotal,
    size: u64(b, z64 + 40, 'zip64 central directory size'),
    offset: u64(b, z64 + 48, 'zip64 central directory offset'),
    trailerOffset: z64,
  };
}

function normPath(raw: string): string | null {
  if (!raw || raw.includes('\0')) return null;
  const p = raw.replace(/\\/g, '/');
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return null;
  const parts = p.split('/');
  if (parts.includes('..')) return null;
  const n = parts.filter((s) => s && s !== '.').join('/');
  return !n && !p.endsWith('/') ? null : p.endsWith('/') && n ? `${n}/` : n;
}

function findExtra(b: Buffer, start: number, len: number, targetId: number): Buffer | null {
  for (let o = start, end = start + len; o < end;) {
    if (o + 4 > end) throw inv('Invalid zip extra field');
    const [id, sz] = [u16(b, o), u16(b, o + 2)];
    need(b, o + 4, sz, 'zip extra field');
    if (o + 4 + sz > end) throw inv('Invalid zip extra field');
    if (id === targetId) return b.subarray(o + 4, o + 4 + sz);
    o += 4 + sz;
  }
  return null;
}

function decodeName(bytes: Buffer, utf8: boolean, uni: Buffer | null): string {
  const dec = () => new TextDecoder('utf-8', { fatal: true });
  if (utf8) return dec().decode(bytes);
  if (uni && uni.length >= 5 && uni[0] === 1 && u32(uni, 1) === crc32(bytes))
    return dec().decode(uni.subarray(5));
  let out = '';
  for (const x of bytes) out += x < 0x80 ? String.fromCharCode(x) : CP437[x - 0x80]!;
  return out;
}

function readZip64(
  b: Buffer,
  eOff: number,
  eLen: number,
  c: number,
  u: number,
  l: number,
  disk: number
) {
  if (u !== 0xffffffff && c !== 0xffffffff && l !== 0xffffffff && disk !== 0xffff) {
    if (disk) throw D.SKILLS_ARCHIVE_MULTI_DISK_ZIP();
    return [c, u, l] as const;
  }
  const ex = findExtra(b, eOff, eLen, 0x0001);
  if (!ex) throw inv('Invalid zip64 extra field');
  let o = 0;
  const next64 = (label: string) => {
    if (o + 8 > ex.length) throw inv(`Invalid zip64 extra field: missing ${label}`);
    return u64(ex, (o += 8) - 8, `zip64 ${label}`);
  };
  if (u === 0xffffffff) u = next64('uncompressed size');
  if (c === 0xffffffff) c = next64('compressed size');
  if (l === 0xffffffff) l = next64('local header offset');
  if (disk === 0xffff) {
    if (o + 4 > ex.length) throw inv('Invalid zip64 extra field: missing disk start');
    disk = u32(ex, o);
  }
  if (disk) throw D.SKILLS_ARCHIVE_MULTI_DISK_ZIP();
  return [c, u, l] as const;
}

export function readZipArchive(
  bytes: Uint8Array,
  limits: ArchiveLimits
): { files: Map<string, Uint8Array>; executables: Set<string> } {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let endOffset = -1;
  for (let o = b.length - 22, min = Math.max(0, b.length - 0xffff - 22); o >= min; o--)
    if (u32(b, o) === 0x06054b50 && o + 22 + u16(b, o + 20) === b.length) {
      endOffset = o;
      break;
    }
  if (endOffset < 0) throw inv('Invalid zip archive');
  const cd = readCD(b, endOffset);
  if (cd.entries > limits.maxEntries)
    throw D.SKILLS_ARCHIVE_TOO_MANY_FILES({ count: cd.entries, max: limits.maxEntries });
  need(b, cd.offset, cd.size, 'central directory');
  if (cd.offset + cd.size > cd.trailerOffset)
    throw inv('Invalid zip archive: central directory overlaps archive trailer');

  const files = new Map<string, Uint8Array>();
  const executables = new Set<string>();
  let totalBytes = 0;
  let o = cd.offset;
  for (let i = 0; i < cd.entries; i++) {
    need(b, o, 46, 'central directory entry');
    if (u32(b, o) !== 0x02014b50) throw inv('Invalid zip central directory entry');
    const [flags, method, crc] = [u16(b, o + 8), u16(b, o + 10), u32(b, o + 16)];
    const [nLen, eLen] = [u16(b, o + 28), u16(b, o + 30)];
    const vSize = nLen + eLen + u16(b, o + 32);
    const ext = u32(b, o + 38);
    need(b, o + 46, vSize, 'central directory entry data');
    const [nStart, eOff] = [o + 46, o + 46 + nLen];
    const [cSize, uSize, lOff] = readZip64(
      b,
      eOff,
      eLen,
      u32(b, o + 20),
      u32(b, o + 24),
      u32(b, o + 42),
      u16(b, o + 34)
    );
    const cName = b.subarray(nStart, eOff);
    const rawName = decodeName(cName, Boolean(flags & 0x800), findExtra(b, eOff, eLen, 0x7075));
    const fileName = normPath(rawName);
    if (fileName === null) throw D.SKILLS_ARCHIVE_UNSAFE_PATH({ path: rawName });
    if (flags & 1) throw D.SKILLS_ARCHIVE_ENCRYPTED_ENTRY();
    const fType = (ext >>> 16) & 0o170000;
    if (fType && fType !== 0o100000 && fType !== 0o040000) throw D.SKILLS_ARCHIVE_LINK_ENTRY();
    o += 46 + vSize;
    if ((totalBytes += uSize) > limits.maxExtractedBytes)
      throw D.SKILLS_ARCHIVE_TOO_LARGE({ maxBytes: limits.maxExtractedBytes });
    if (rawName.replace(/\\/g, '/').endsWith('/') || fType === 0o040000) continue;

    need(b, lOff, 30, 'local file header');
    if (u32(b, lOff) !== 0x04034b50) throw inv('Invalid zip local file header');
    const [lNLen, lELen, lNOff] = [u16(b, lOff + 26), u16(b, lOff + 28), lOff + 30];
    need(b, lNOff, lNLen + lELen, 'local file header data');
    if (
      u16(b, lOff + 6) !== flags ||
      u16(b, lOff + 8) !== method ||
      !b.subarray(lNOff, lNOff + lNLen).equals(cName)
    )
      throw inv('Zip local header does not match central directory');
    const dOff = lNOff + lNLen + lELen;
    need(b, dOff, cSize, 'file data');
    if (dOff + cSize > cd.offset)
      throw inv('Invalid zip archive: file data overlaps central directory');
    const raw = b.subarray(dOff, dOff + cSize);
    let data: Buffer;
    if (method === 0) data = raw;
    else if (method === 8) data = inflateRawSync(raw, { maxOutputLength: uSize + 1 });
    else throw D.SKILLS_ARCHIVE_UNSUPPORTED_COMPRESSION({ method });
    if (data.byteLength !== uSize) throw inv('Zip entry size mismatch');
    if (crc32(data) !== crc) throw inv('Zip entry checksum mismatch');
    files.set(fileName, new Uint8Array(data));
    if ((ext >>> 16) & 0o111) executables.add(fileName);
    else executables.delete(fileName);
  }
  if (o !== cd.offset + cd.size) throw inv('Invalid zip central directory size');
  return { files, executables };
}
