import { readSync } from "node:fs";
import * as zlib from "node:zlib";

// The regular ZIP helper needs the whole archive in memory. These dumps have thousands of
// independent JSON pages: read the central directory and seek to a page only when requested.
export type DumpPage = {
  order: number;
  size: number;
  read: (prefix?: boolean) => Buffer | undefined;
};

type Pages = Record<"Albums" | "Songs" | "Artists", DumpPage[]>;
const MAX_PAGE = 6 * 1024 * 1024;

function read(fd: number, at: number, size: number): Buffer {
  const buffer = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const n = readSync(fd, buffer, offset, size - offset, at + offset);
    if (!n) throw new Error("Truncated ZIP");
    offset += n;
  }
  return buffer;
}

function directory(fd: number, size: number): { data: Buffer; count: number; start: number } {
  const length = Math.min(size, 22 + 0xffff);
  const tail = read(fd, size - length, length);
  for (let i = length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) !== 0x06054b50 || i + 22 + tail.readUInt16LE(i + 20) !== length) continue;
    const count = tail.readUInt16LE(i + 10);
    const bytes = tail.readUInt32LE(i + 12);
    const start = tail.readUInt32LE(i + 16);
    if (count > 4096 || bytes > 1024 * 1024 || start + bytes !== size - length + i) break;
    if (tail.readUInt32LE(i + 4) || tail.readUInt16LE(i + 8) !== count) break;
    return { data: read(fd, start, bytes), count, start };
  }
  throw new Error("Missing or unsupported ZIP directory");
}

// Node 20 releases before zlib.crc32 still need to reject damaged stored and deflated pages.
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

function crc32(data: Buffer): number {
  if (typeof zlib.crc32 === "function") return zlib.crc32(data);
  let crc = 0xffffffff;
  for (const byte of data) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

export function dumpPages(fd: number, fileSize: number): Pages {
  const { data, count, start } = directory(fd, fileSize);
  const pages: Pages = { Albums: [], Songs: [], Artists: [] };
  let next = 0;
  let total = 0;
  for (let i = 0; i < count; i++) {
    const at = next;
    if (data.readUInt32LE(at) !== 0x02014b50) throw new Error("Invalid ZIP directory");
    const flags = data.readUInt16LE(at + 8);
    const method = data.readUInt16LE(at + 10);
    const checksum = data.readUInt32LE(at + 16);
    const compressed = data.readUInt32LE(at + 20);
    const size = data.readUInt32LE(at + 24);
    const nameLength = data.readUInt16LE(at + 28);
    const local = data.readUInt32LE(at + 42);
    next = at + 46 + nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
    if (next > data.length) throw new Error("Truncated ZIP directory");
    const name = data.toString("utf8", at + 46, at + 46 + nameLength);
    const match = /^(Albums|Songs|Artists)\/(\d{1,9})\.json$/u.exec(name);
    if (!match || flags & 1 || (method !== 0 && method !== 8)) continue;
    if (!compressed || !size || compressed > MAX_PAGE || size > MAX_PAGE || local + 30 + compressed > start) continue;
    total += size;
    if (total > 3 * 1024 ** 3) throw new Error("Oversized dump");
    pages[match[1] as keyof Pages].push({
      order: Number(match[2]),
      size,
      read(prefix = false) {
        try {
          const header = read(fd, local, 30 + nameLength);
          if (header.readUInt32LE(0) !== 0x04034b50 || header.readUInt16LE(8) !== method) return;
          if (header.readUInt16LE(26) !== nameLength || header.toString("utf8", 30) !== name) return;
          const offset = local + header.length + header.readUInt16LE(28);
          if (offset + compressed > start) return;
          const raw = read(fd, offset, prefix ? Math.min(4096, compressed) : compressed);
          if (prefix) {
            // Only a routing hint. Evidence always comes from a fully checked page below.
            return method === 0
              ? raw
              : zlib.inflateRawSync(raw, { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: 128 * 1024 });
          }
          const bytes = method === 0 ? raw : zlib.inflateRawSync(raw, { maxOutputLength: size });
          if (bytes.length === size && crc32(bytes) === checksum) return bytes;
        } catch {
          // Keep unrelated pages usable on a short read, corrupt stream or expansion limit.
        }
      }
    });
  }
  for (const group of Object.values(pages)) group.sort((a, b) => a.order - b.order);
  return pages;
}
