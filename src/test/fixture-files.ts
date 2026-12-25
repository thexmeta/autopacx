// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * Fixture files for the stubbed `execFileSync` in `./probe-stub`.
 *
 * `execFileSync` cannot fork outside the allowlist any more, so the suites that
 * used to build an archive with real `tar`/`zip` ask the stub for bytes instead.
 * Those bytes are reproducible: the same spec always lands on the same path, so
 * a wipe of the cache costs one rebuild and never a different artifact. Paths
 * are content-addressed and written atomically (temp file + rename), which keeps
 * parallel vitest workers safe.
 *
 * Format details stay in this module; the stub only knows "ask for a spec, get a
 * file back". Adding a format means extending the `switch` below, not the stub.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { deflateRawSync } from 'node:zlib'

// Only -resolved bindings of  are used here; see
//  for why a static import would be wrong.

/**
 * The `fixture` option the stubbed `execFileSync`/`spawnSync` accept.
 *
 * Declared here rather than in `./probe-stub` so suites can type their calls
 * without importing the stub, and so the option is a test-only contract: Node's
 * real `execFileSync` ignores unknown options, which is exactly what happens if
 * the stub is ever uninstalled.
 */
declare module 'node:child_process' {
  interface ExecFileSyncOptions {
    readonly fixture?: FixtureArchiveSpec
  }
  interface SpawnSyncOptions {
    readonly fixture?: FixtureArchiveSpec
  }
}

/** Container/compressor for one fixture archive. */
export type FixtureArchiveFormat = 'tar.gz' | 'tar.xz' | 'tar.bz2' | 'tar.zst' | 'zip'

/** One stored file inside a fixture archive. */
export interface FixtureArchiveEntry {
  /** Path inside the archive, always relative with `/` separators. */
  readonly path: string
  /** Bytes of the entry. */
  readonly content: string | Uint8Array
  /** Whether extracted copies carry an execute bit. */
  readonly mode?: number
  readonly modified?: Date
  /** POSIX tar typeflag; defaults to a regular file (`'0'`). */
  readonly type?: string
  /** Symlink target for a `'2'` tar member. */
  readonly linkname?: string
}

/** What to build. `tarball` shells out to an allowlisted tool; the rest is written here. */
export type FixtureArchiveSpec =
  | {
      /** Real GNU tar creates the archive (needs the matching compressor binary). */
      readonly kind: 'tarball'
      readonly format: 'tar.gz' | 'tar.xz' | 'tar.bz2' | 'tar.zst'
      readonly entries: readonly FixtureArchiveEntry[]
    }
  | {
      /** Written in-process as an uncompressed tar: no external tool needed. */
      readonly kind: 'tar'
      readonly entries: readonly FixtureArchiveEntry[]
    }
  | {
      /** Written in-process as a deflate zip: unique to this spec. */
      readonly kind: 'zip'
      readonly entries: readonly FixtureArchiveEntry[]
    }

/** Cache directory for generated fixture files, inside `node_modules`. */
export function fixtureCacheDir(): string {
  const pkgRoot = dirname(createRequire(import.meta.url).resolve('vitest/package.json'))
  return join(pkgRoot, '..', '.cache', 'autopacx-test-fixtures')
}

/**
 * The spec kinds whose bytes are a tar stream.
 *
 * Named because the `zip` variant has no tar form at all: without the alias the
 * union's `kind` cannot narrow for `tarFile`.
 */
export type TarSpec = FixtureArchiveSpec & { kind: 'tar' | 'tarball' }

/** A fixture file on disk, plus how to finish a compressed variant. */
export interface WrittenFixture {
  /** Path of the file a test should install from. */
  readonly archivePath: string
  /** The uncompressed tar stream a compressed variant is built from. */
  readonly tarPath: string
  /** Allowlisted tool that must run next, or `null` when the file is final. */
  readonly compressor: string | null
  /** Writes the compressed copy; call only when `compressor` is set. */
  compress(): void
}

/**
 * Writes every file a spec needs and describes how to finish it.
 *
 * A `tarball` spec first lands as an uncompressed `.tar` so the allowlisted
 * compressor can read it as a real file; `compress()` then writes the
 * compressed copy beside it, which is the path `archivePath` names.
 */
export function createFixtureArchive(spec: FixtureArchiveSpec): WrittenFixture {
  if (spec.kind === 'zip') {
    const zip = materialize(zipFile(spec))
    return { archivePath: zip, tarPath: zip, compressor: null, compress() {} }
  }
  const tar = materialize(tarFile(spec))
  if (spec.kind === 'tar') {
    return { archivePath: tar, tarPath: tar, compressor: null, compress() {} }
  }

  const extension = `.${spec.format}`
  const archivePath = `${tar.slice(0, -'.tar'.length)}${extension}`
  const compressor = COMPRESSOR_TOOL[spec.format]
  return {
    archivePath,
    tarPath: tar,
    compressor,
    compress: () => compressTarFile(compressor, tar, archivePath)
  }
}

interface FixtureFile {
  readonly suffix: string
  readonly bytes: Uint8Array
}

function tarFile(spec: TarSpec): FixtureFile {
  const bytes = buildTar(spec.entries)
  return { suffix: '.tar', bytes }
}

function zipFile(spec: FixtureArchiveSpec & { kind: 'zip' }): FixtureFile {
  const bytes = buildZip(spec.entries)
  return { suffix: '.zip', bytes }
}

/** Content-addressed write: same bytes, same path, reproduced after a cache wipe. */
function materialize(file: FixtureFile): string {
  const hash = createHash('sha256').update(file.bytes).digest('hex').slice(0, 32)
  const target = join(fixtureCacheDir(), `${hash}${file.suffix}`)
  mkdirSync(dirname(target), { recursive: true })
  writeAtomic(target, file.bytes)
  return target
}

/** Allowlisted compressor paired with each tarball format. */
const COMPRESSOR_TOOL: Readonly<Record<Exclude<FixtureArchiveFormat, 'zip' | 'tar'>, string>> = {
  'tar.gz': 'gzip',
  'tar.xz': 'xz',
  'tar.bz2': 'bzip2',
  'tar.zst': 'zstd'
}

/**
 * Compressed copy of a tar file, produced by a forked allowlisted tool. The
 * fork itself is recorded `real` by the stub, so the guard can still see it.
 */
function compressTarFile(tool: string, source: string, destination: string): void {
  if (tool === 'zstd') {
    runAllowlisted(tool, ['-q', '-f', source, '-o', destination])
    return
  }
  const args = tool === 'gzip' ? ['-9', '-c', source] : ['-c', source]
  writeAtomic(destination, runAllowlisted(tool, args))
}

function runAllowlisted(tool: string, args: readonly string[]): Buffer {
  // Resolved per call from `node:child_process`: at call time the setup file has
  // already installed the stub, so this deliberately gets the SAME function the
  // suites see, and the allowlist check inside it decides about a real fork.
  const { execFileSync } = createRequire(import.meta.url)(
    'node:child_process'
  ) as typeof import('node:child_process')
  return execFileSync(tool, [...args], { maxBuffer: 256 * 1024 * 1024 }) as Buffer
}

function toBuffer(content: string | Uint8Array): Buffer {
  return typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
}

function writeAtomic(target: string, bytes: Uint8Array): void {
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temp, bytes)
  renameSync(temp, target)
}

// --- tar --------------------------------------------------------------------

/** POSIX tar header: name(100) mode(8) uid(8) gid(8) size(12) mtime(12) chksum(8) type(1) ... */
const TAR_BLOCK = 512

function buildTar(entries: readonly FixtureArchiveEntry[]): Uint8Array {
  const chunks: Buffer[] = []
  for (const entry of entries) {
    const type = entry.type ?? '0'
    // Only a regular file carries a body; a symlink or special member is size 0.
    const body = type === '0' ? toBuffer(entry.content) : Buffer.alloc(0)
    const header = Buffer.alloc(TAR_BLOCK)
    writeString(header, entry.path, 0, 100)
    writeOctal(header, entry.mode ?? 0o644, 100, 8)
    writeOctal(header, 0, 108, 8)
    writeOctal(header, 0, 116, 8)
    writeOctal(header, body.length, 124, 12)
    writeOctal(
      header,
      Math.floor((entry.modified ?? new Date(2026, 0, 1)).getTime() / 1000),
      136,
      12
    )
    header[156] = type.charCodeAt(0)
    if (entry.linkname !== undefined) writeString(header, entry.linkname, 157, 100)
    writeString(header, 'ustar\0', 257, 6)
    writeString(header, '00', 263, 2)
    // Checksum is computed with the field itself filled with spaces.
    header.fill(0x20, 148, 156)
    let sum = 0
    for (const byte of header) sum += byte
    writeString(header, `${sum.toString(8).padStart(6, '0')}\0 `, 148, 8)

    chunks.push(header, body)
    const padding = (TAR_BLOCK - (body.length % TAR_BLOCK)) % TAR_BLOCK
    if (padding > 0) chunks.push(Buffer.alloc(padding))
  }
  // End-of-archive marker: two zero blocks.
  chunks.push(Buffer.alloc(TAR_BLOCK * 2))
  return Buffer.concat(chunks)
}

function writeString(header: Buffer, value: string, offset: number, length: number): void {
  header.write(value, offset, Math.min(length, Buffer.byteLength(value)), 'utf8')
}

function writeOctal(header: Buffer, value: number, offset: number, length: number): void {
  writeString(header, `${value.toString(8).padStart(length - 1, '0')}\0`, offset, length)
}

// --- zip --------------------------------------------------------------------

/** Minimal deflate zip with local headers, central directory and EOCD. */
function buildZip(entries: readonly FixtureArchiveEntry[]): Uint8Array {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8')
    const raw = toBuffer(entry.content)
    const body = deflateRawSync(raw)
    const crc = crc32(raw)
    const mtime = zipTime(entry.modified ?? new Date(2026, 0, 1))

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0x0800, 6) // UTF-8 name
    local.writeUInt16LE(8, 8) // deflate
    local.writeUInt16LE(mtime.time, 10)
    local.writeUInt16LE(mtime.date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(0x031e, 4) // made by: unix, 3.0
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt16LE(mtime.time, 12)
    central.writeUInt16LE(mtime.date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30) // extra
    central.writeUInt16LE(0, 32) // comment
    central.writeUInt16LE(0, 34) // disk
    central.writeUInt16LE(0, 36) // internal attrs
    central.writeUInt32LE((((entry.mode ?? 0o644) & 0xffff) << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)

    locals.push(local, name, body)
    centrals.push(central, name)
    offset += local.length + name.length + body.length
  }

  const centralBytes = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBytes.length, 12)
  end.writeUInt32LE(offset, 16)

  return Buffer.concat([...locals, centralBytes, end])
}

/** DOS timestamp for a zip directory entry. */
function zipTime(when: Date): { time: number; date: number } {
  const time = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1)
  const date = ((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate()
  return { time, date }
}

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
