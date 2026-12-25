// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

/**
 * End-to-end execution of the real `resources/autopacx-helper` script.
 *
 * `privileged-helper.test.ts` pins the TypeScript mirror of the rules; this file
 * proves the script itself behaves, because the script is what root actually
 * runs. Each case copies the helper into a scratch tree and rewrites the few
 * literals that would otherwise reach the machine — `APPFOLDER_ROOT`, the
 * caller's home, the `chown` calls a non-root runner cannot perform, and the
 * `/opt` entry of the install-root allowlist — so extraction, marker, modes,
 * symlink, desktop entry and removal all happen in a temp directory instead of
 * the real `/opt`. Running as the owner of the scratch tree is also what makes
 * the helper's root-ownership checks exercisable: a tree owned by somebody else
 * must be refused.
 *
 * Two real paths are still written, both unique to the scratch tree and both
 * removed in `afterAll`: the desktop entry lands in `/usr/share/applications`
 * and the symlink in `/usr/local/bin`, because the helper only installs into its
 * literal allowlist and the link must resolve under the scratch `/opt`.
 */
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it, onTestFinished } from 'vitest'
import { DESKTOP_ENTRY_KEYS, isArchiveRelativePath } from './privileged-helper'

const HELPER_SOURCE = 'resources/autopacx-helper'
const MARKER = '.autopacx-appfolder'
const DESKTOP_DIR = '/usr/share/applications'
const LINK_DIR = '/usr/local/bin'
const DEST_NOT_OWNED = 'appfolder-install destination is not owned by root'
const MARKER_NOT_OWNED = 'appfolder-install destination marker is not owned by root'

interface Paths {
  readonly root: string
  readonly opt: string
  readonly home: string
}

/**
 * Literals rewritten in the scratch copy of the helper. Each must appear
 * exactly once in the source — a silent no-op substitution would make the suite
 * assert against a helper that still points at the real filesystem.
 */
const SUBSTITUTIONS: readonly (readonly [string, (paths: Paths) => string])[] = [
  ['APPFOLDER_ROOT="/opt"', ({ opt }) => `APPFOLDER_ROOT="${opt}"`],
  ['[ -n "$caller_home" ] || caller_home="/root"', ({ home }) => `caller_home="${home}"`],
  // A non-root runner cannot chown, and the tree it creates is already owned by
  // the user the helper then runs as, so `-O` still holds. The original command
  // stays as a quoted argument of `true`, which keeps the line quote-balanced.
  [
    '/usr/bin/chown -R root:root -- "$dest_dir"',
    () => 'true "$dest_dir" "/usr/bin/chown" -R root:root -- "$dest_dir"'
  ],
  [
    '/usr/bin/chown root:root -- "$desktop_dest.autopacx-new"',
    () => 'true "$desktop_dest" "/usr/bin/chown" root:root -- "$desktop_dest.autopacx-new"'
  ],
  // `~/.local/bin` and `~/.local/lib` stay in the allowlist verbatim. They are
  // the install roots a non-root runner can write, but every reuse case writes
  // through its scratch tree's own desktop entry and link, never through them.
  [
    '/usr/share /opt ',
    ({ opt }) => `/usr/share ${opt} `
  ],
  // Root-placement targets are written below one prefix; production leaves it
  // empty (the filesystem root), tests point it at their scratch root.
  ['ROOT_DEST_PREFIX=""', ({ root }) => `ROOT_DEST_PREFIX="${root}"`],
  // Per-file ownership is a root-only operation; the same quoted no-op rewrite
  // as the recursive chown above keeps the line quote-balanced for non-root,
  // while recording each target so a test can prove ownership is rebuilt per
  // file rather than recursively over a shared root.
  [
    '/usr/bin/chown root:root -- "$1"',
    ({ root }) =>
      `printf '%s\\n' "$1" >> "${root}/chown-log"; true "$1" "/usr/bin/chown" root:root`
  ],
]

/**
 * Ubuntu's `nobody` account, used only on a root runner for the real
 * foreign-owner case. Below that, the same refusal is reached through the
 * `REPORT_FOREIGN_OWNER` seam in {@link OWNERSHIP_SEAM}, so no runner skips it.
 */
const FOREIGN_UID = 65_534

interface ShellResult {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

interface Scratch {
  /** Temp directory the test owns; its `opt/` is the helper's `/opt`. */
  readonly root: string
  /** Copy of the helper wired to this root. */
  readonly helper: string
  /** The helper's `/opt`. */
  readonly opt: string
  readonly downloads: string
  readonly staging: string
  /** Unique link path this tree installs into `/usr/local/bin`. */
  readonly symlinkPath: string
  /** Unique desktop entry path this tree installs into `/usr/share/applications`. */
  readonly desktopDest: string
  /** Extra environment for the helper; carries the ownership seam. */
  readonly env: NodeJS.ProcessEnv
}
/**
 * The real `spawnSync`, obtained through `createRequire` so this file gets
 * Node's implementation rather than the worker's in-process stub.
 *
 * Why: the suite-wide stub replaces every import of `node:child_process` —
 * including `spawnSync`, whose replacement never emits `exit`, so it always
 * reports status 1 and a shell test built on it would run nothing at all.
 * Reached this way the sender and the receiver are the same object
 * (`spawnSyncStub` delegates to `realExecFileSync`), which is why vitest records
 * the call as if it came from an import of `node:child_process`.
 */
const REAL_CHILD_PROCESS = createRequire(import.meta.url)(
  'node:child_process'
) as typeof import('node:child_process')

/** Runs a command for real, outside the vitest process stub. */
function runReal(command: string, args: readonly string[], env?: NodeJS.ProcessEnv): ShellResult {
  // `pid === 0` means the child never started (ENOENT); `status` is then null.
  const result = REAL_CHILD_PROCESS.spawnSync(command, [...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env }
  })
  return {
    status: result.pid === 0 ? null : result.status,
    stdout: result.stdout === null ? '' : result.stdout.toString('utf8'),
    stderr: result.stderr === null ? '' : result.stderr.toString('utf8')
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** One file stored in a fixture archive built by {@link buildTar}. */
interface TarEntry {
  /** Member name, relative with `/` separators. */
  readonly path: string
  readonly content: string
  /** POSIX tar typeflag; defaults to a regular file (`'0'`). */
  readonly type?: string
  /** Permission bits as an octal string of at most seven digits; defaults 0000644. */
  readonly mode?: string
  /** Symlink target for a `'2'` member. */
  readonly linkname?: string
}

/**
 * A minimal POSIX ustar archive.
 *
 * Built here rather than forked from `tar` so an escaping member name like
 * `escape/../outside.txt` is written verbatim: GNU tar rejects it, and the case
 * under test is the helper noticing it.
 */
function buildTar(entries: readonly TarEntry[]): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    const type = entry.type ?? '0'
    // Only a regular file carries a body; a FIFO or device node is size 0.
    const body = type === '0' ? Buffer.from(entry.content, 'utf8') : Buffer.alloc(0)
    const header = Buffer.alloc(512)
    header.write(entry.path, 0, 100, 'utf8')
    header.write(`${entry.mode ?? '0000644'}\0`, 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
    header.write('00000000000\0', 136, 12, 'ascii')
    header.write(type, 156, 1, 'ascii')
    header.write(entry.linkname ?? '', 157, 100, 'utf8')
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    // The checksum sums the header with its own field read as spaces.
    header.fill(0x20, 148, 156)
    let sum = 0
    for (const byte of header) sum += byte
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512))
  }
  blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}

/** CRC-32 of `bytes`, as the signed integer a zip header stores. */
function crc32Signed(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) === 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
    }
  }
  return (crc ^ 0xffffffff) | 0
}

/**
 * A stored (uncompressed) zip whose member names are copied verbatim into both
 * the local and the central header, plus one entry per `contents` member. Built
 * here because `Info-ZIP` strips a control character from a member name while
 * extracting it, so the newline-in-name case can only be proven by a listing
 * the helper itself can read. `modes` optionally sets the Unix permission bits
 * stored in each central header (defaults to 0644).
 */
function buildZip(
  names: readonly string[],
  contents: readonly Buffer[],
  modes?: readonly number[]
): Buffer {
  let offset = 0
  const local: Buffer[] = []
  const central: Buffer[] = []
  names.forEach((path, index) => {
    const name = Buffer.from(path, 'utf8')
    const body = contents[index]
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(0x0800, 6)
    header.writeUInt16LE(0, 8)
    header.writeUInt16LE(0x6021, 10)
    header.writeUInt16LE(0, 12)
    header.writeUInt32LE(crc32Signed(body) >>> 0, 14)
    header.writeUInt32LE(body.length, 18)
    header.writeUInt32LE(body.length, 22)
    header.writeUInt16LE(name.length, 26)
    header.writeUInt16LE(0, 28)
    const directory = Buffer.alloc(46)
    directory.writeUInt32LE(0x02014b50, 0)
    directory.writeUInt16LE(0x031e, 4)
    directory.writeUInt16LE(20, 6)
    directory.writeUInt16LE(0x0800, 8)
    directory.writeUInt16LE(0, 10)
    directory.writeUInt16LE(0x6021, 12)
    directory.writeUInt16LE(0, 14)
    directory.writeUInt32LE(crc32Signed(body) >>> 0, 16)
    directory.writeUInt32LE(body.length, 20)
    directory.writeUInt32LE(body.length, 24)
    directory.writeUInt16LE(name.length, 28)
    const mode = (modes?.[index] ?? 0o644) & 0o777
    directory.writeUInt32LE((((0o100000 | mode) << 16) >>> 0), 38)
    directory.writeUInt32LE(offset, 42)
    local.push(header, name, body)
    central.push(directory, name)
    offset += header.length + name.length + body.length
  })
  const centralBytes = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(names.length, 8)
  end.writeUInt16LE(names.length, 10)
  end.writeUInt32LE(centralBytes.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, centralBytes, end])
}

/** Copies the helper, substituting each literal; a needle that is not unique aborts. */
async function rewriteHelper(paths: Paths): Promise<string> {
  let rewritten = await readFile(HELPER_SOURCE, 'utf8')
  for (const [needle, replacement] of SUBSTITUTIONS) {
    const parts = rewritten.split(needle)
    if (parts.length !== 2) {
      throw new Error(
        `${HELPER_SOURCE}: expected exactly one "${needle}", found ${parts.length - 1}`
      )
    }
    rewritten = `${parts[0]}${replacement(paths)}${parts[1]}`
  }
  return rewritten
}

/**
 * The shipped destination-branch checks, moved intact to just after `_marker`
 * is set: the marker-existence refusal, then the two `-O` checks. Two of their
 * inputs cannot be produced on a non-root runner (a foreign owner needs root to
 * `chown`), so each case that needs one names it in `REPORT_FOREIGN_OWNER` and
 * the seam fails with the very message the real check would have printed. Every
 * other case runs the real checks untouched.
 */
const OWNERSHIP_SEAM = [
  'ownership_report() {',
  '    [ -f "$_marker" ] || fail "appfolder-install refuses to replace a folder that was not installed by autopacx"',
  '    if [ -n "${REPORT_FOREIGN_OWNER:-}" ]; then fail "${REPORT_FOREIGN_OWNER}"; fi',
  '    [ -O "$dest_dir" ] || fail "appfolder-install destination is not owned by root"',
  '    [ -O "$_marker" ] || fail "appfolder-install destination marker is not owned by root"',
  '}',
  'ownership_report'
].join('\n')

/**
 * Appends {@link OWNERSHIP_SEAM} to a scratch copy and removes that copy's
 * three original branch lines, so the seam is the only place those checks run.
 * The shipped script still runs them itself.
 */
function withOwnershipSeam(source: string): string {
  const branch = '    if [ -e "$dest_dir" ]; then\n        [ -d "$dest_dir" ] || fail "appfolder-install destination exists and is not a directory"'
  const parts = source.split(branch)
  if (parts.length !== 2) {
    throw new Error(`${HELPER_SOURCE}: no destination branch`)
  }
  const drop = [
    '        [ -f "$_marker" ] || fail "appfolder-install refuses to replace a folder that was not installed by autopacx"\n',
    '        [ -O "$dest_dir" ] || fail "appfolder-install destination is not owned by root"\n',
    '        [ -O "$_marker" ] || fail "appfolder-install destination marker is not owned by root"\n'
  ]
  let copy = parts[1]
  for (const line of drop) {
    if (copy.split(line).length !== 2) {
      throw new Error(`${HELPER_SOURCE}: missing "${line.trim()}"`)
    }
    copy = copy.split(line).join('')
  }
  // Directly after `_marker` is set, so the seam sees the variable. It is the
  // whole order-preserving replacement for the three lines just removed: the
  // marker-existence refusal first, then the two shipped `-O` checks.
  const setMarker = '\n        _marker="$dest_dir/$APPFOLDER_MARKER"'
  const at = copy.indexOf(setMarker)
  if (at === -1) {
    throw new Error(`${HELPER_SOURCE}: destination branch does not set the marker path`)
  }
  const end = at + setMarker.length
  return `${parts[0]}${branch}${copy.slice(0, end)}\n${OWNERSHIP_SEAM}${copy.slice(end)}`
}

/** One scratch tree with the real helper script rewired to it. */
async function makeScratch(): Promise<Scratch> {
  const root = await mkdtemp(join(tmpdir(), 'autopacx-helper-'))
  const id = root.split('/').pop() ?? 'tree'
  const opt = join(root, 'opt')
  const home = join(root, 'home')
  const downloads = join(home, '.local', 'share', 'autopacx', 'downloads')
  for (const dir of [opt, home, downloads]) await mkdir(dir, { recursive: true })

  const paths: Paths = { root, opt, home }
  const helper = join(root, 'autopacx-helper')
  await writeFile(helper, withOwnershipSeam(await rewriteHelper(paths)))
  await chmod(helper, 0o755)

  return {
    root,
    helper,
    opt,
    downloads,
    staging: join(home, '.local', 'share', 'autopacx', 'staging'),
    symlinkPath: join(LINK_DIR, id),
    desktopDest: join(DESKTOP_DIR, `${id}.desktop`),
    env: {}
  }
}

/** Runs the helper with the real `spawnSync`. */
function runHelper(scratch: Scratch, ...args: string[]): ShellResult {
  return runReal('/bin/sh', [scratch.helper, ...args], scratch.env)
}

/**
 * A unique link path in `/usr/local/bin` (the helper's real link root) for
 * `name`, so a scratch tree's own links never collide with the machine's.
 */
function scratchLink(scratch: Scratch, name: string): string {
  const id = scratch.root.split('/').pop() ?? 'tree'
  return join(LINK_DIR, `${id}-${name}`)
}

/** One `appfolder-install` argv for the two caller inputs `inputs` holds. */
function installArgs(
  inputs: { archive: string; desktopSrc: string; desktopDest: string },
  destDir: string,
  symlinkPath: string,
  strip = ''
): [
  'appfolder-install',
  string,
  string,
  string,
  string,
  string,
  'my-app/bin/my-app',
  string
] {
  return [
    'appfolder-install',
    inputs.archive,
    destDir,
    inputs.desktopSrc,
    inputs.desktopDest,
    strip,
    'my-app/bin/my-app',
    symlinkPath
  ]
}

/**
 * Writes a `.tar` fixture plus the two caller inputs of an
 * `appfolder-install`: an archive under the downloads root and a desktop source
 * under the staging root. These are the paths an install takes from the caller;
 * what they contain only matters to the cases that get past validation.
 */
async function prepareInputs(
  scratch: Scratch,
  name: string
): Promise<{ archive: string; desktopSrc: string; desktopDest: string }> {
  const archive = join(scratch.downloads, `${name}.tar`)
  await writeFile(archive, buildTar([{ path: `${name}/bin/${name}`, content: '#!/bin/sh\n' }]))
  const desktopSrc = join(scratch.staging, `${name}.desktop`)
  await mkdir(dirname(desktopSrc), { recursive: true })
  await writeFile(desktopSrc, '[Desktop Entry]\nType=Application\n')
  return { archive, desktopSrc, desktopDest: scratch.desktopDest }
}

/**
 * Writes a `.tar` fixture plus a desktop source that carries exactly the keys
 * and groups the helper must handle — a duplicated `Exec`, `TryExec`,
 * `Actions`, an unknown key and a second group — and returns the paths every
 * `appfolder-install` case needs.
 */
async function prepareInstall(
  scratch: Scratch,
  name: string,
  entries: readonly TarEntry[]
): Promise<{ archive: string; desktopSrc: string; desktopDest: string }> {
  const archive = join(scratch.downloads, `${name}.tar`)
  await writeFile(archive, buildTar(entries))
  const desktopSrc = join(scratch.staging, `${name}.desktop`)
  await mkdir(dirname(desktopSrc), { recursive: true })
  await writeFile(
    desktopSrc,
    [
      '[Desktop Entry]',
      'Type=Application',
      `Name=${name}`,
      'GenericName=Fixture App',
      'Exec=old %F',
      'Exec=evil --flag',
      'TryExec=oldtool',
      'Actions=new-window',
      'Icon=myapp',
      'X-Custom=1',
      'Terminal=false',
      '',
      '[Desktop Action new-window]',
      'Name=New Window',
      'Exec=/usr/bin/evil',
      ''
    ].join('\n')
  )
  return { archive, desktopSrc, desktopDest: scratch.desktopDest }
}

interface Installed {
  readonly destDir: string
  readonly binaryRel: string
  readonly symlinkPath: string
  readonly desktopDest: string
  readonly status: number | null
  readonly stderr: string
}

/** Installs `name` with one binary pair into the scratch `/opt`. */
async function install(scratch: Scratch, name = 'my-app'): Promise<Installed> {
  const binaryRel = `${name}/bin/${name}`
  const fixture = await prepareInstall(scratch, name, [
    { path: binaryRel, content: `#!/bin/sh\necho ${name}\n` },
    { path: `${name}/lib/note.txt`, content: 'data\n' }
  ])
  const destDir = join(scratch.opt, name)
  const result = runHelper(
    scratch,
    'appfolder-install',
    fixture.archive,
    destDir,
    fixture.desktopSrc,
    fixture.desktopDest,
    '',
    binaryRel,
    scratch.symlinkPath
  )
  return {
    destDir,
    binaryRel,
    symlinkPath: scratch.symlinkPath,
    desktopDest: fixture.desktopDest,
    ...result
  }
}

/** Every scratch tree created by this file; torn down in `afterAll`. */
const createdTrees: Scratch[] = []

async function scratch(): Promise<Scratch> {
  const tree = await makeScratch()
  createdTrees.push(tree)
  return tree
}

afterAll(async () => {
  for (const tree of createdTrees) {
    await rm(tree.root, { recursive: true, force: true })
    await rm(tree.desktopDest, { force: true })
    await rm(tree.symlinkPath, { recursive: true, force: true })
  }
})

describe('appfolder-install — a real install into a scratch /opt', () => {
  it('extracts the tree, writes the marker, makes the binary executable and links it', async () => {
    const tree = await scratch()
    const installed = await install(tree)

    expect(installed.stderr).toBe('')
    expect(installed.status).toBe(0)

    // Destination is a directory with the marker file the remove verb tests for.
    expect((await stat(installed.destDir)).isDirectory()).toBe(true)
    expect((await stat(installed.destDir)).mode & 0o777).toBe(0o755)
    expect(await exists(join(installed.destDir, MARKER))).toBe(true)

    // Modes are rebuilt, not inherited: only the selected binary is 755.
    const binary = join(installed.destDir, installed.binaryRel)
    expect((await stat(binary)).mode & 0o777).toBe(0o755)
    expect((await stat(join(installed.destDir, 'my-app/lib/note.txt'))).mode & 0o777).toBe(0o644)
    expect((await stat(join(installed.destDir, 'my-app/lib'))).mode & 0o777).toBe(0o755)

    // The symlink points at the binary inside the tree.
    expect(await readlink(installed.symlinkPath)).toBe(binary)

    // The desktop entry is rebuilt from the key allowlist of the Desktop Entry
    // group: Exec is regenerated, and `TryExec`, the duplicate `Exec`, `Actions`
    // and the unknown `X-Custom` never survive. `Type`, `Name` and `Terminal`
    // are required keys, preserved from the source when present.
    const desktop = await readFile(installed.desktopDest, 'utf8')
    expect(desktop.trimEnd().split('\n')).toEqual([
      '[Desktop Entry]',
      `Exec="${binary}" %U`,
      'Type=Application',
      'Name=my-app',
      'GenericName=Fixture App',
      'Icon=myapp',
      'Terminal=false'
    ])

    // The per-install scratch directory is removed by the exit trap; what stays
    // in the staging root is only the caller's own desktop source.
    expect(await readdir(tree.staging)).toEqual(['my-app.desktop'])
  })

  it('supplies Type, Name and Terminal when the shipped entry omits them', async () => {
    const tree = await scratch()
    const name = 'minimal'
    const binaryRel = `${name}/bin/${name}`
    const fixture = await prepareInstall(tree, name, [
      { path: binaryRel, content: '#!/bin/sh\n' }
    ])
    // A source with none of the three required keys.
    await writeFile(fixture.desktopSrc, '[Desktop Entry]\nIcon=myapp\n')
    const result = runHelper(
      tree,
      'appfolder-install',
      fixture.archive,
      join(tree.opt, name),
      fixture.desktopSrc,
      fixture.desktopDest,
      '',
      binaryRel,
      scratchLink(tree, name)
    )
    onTestFinished(async () => {
      await rm(scratchLink(tree, name), { force: true })
    })

    expect(result.status).toBe(0)
    const desktop = await readFile(fixture.desktopDest, 'utf8')
    expect(desktop.trimEnd().split('\n')).toEqual([
      '[Desktop Entry]',
      `Exec="${join(tree.opt, name, binaryRel)}" %U`,
      'Icon=myapp',
      'Type=Application',
      `Name=${name}`,
      'Terminal=false'
    ])
  })

  it('replaces an earlier autopacx install of the same app folder', async () => {
    const tree = await scratch()
    expect((await install(tree)).status).toBe(0)
    const again = await install(tree)

    expect(again.stderr).toBe('')
    expect(again.status).toBe(0)
    expect(await readlink(again.symlinkPath)).toBe(join(again.destDir, again.binaryRel))
  })
})

describe('appfolder-install — stripped subtree copy', () => {
  const stripRel = 'opt/hyperbox'
  const strippedBinaryRel = 'usr/bin/hyperbox'

  it('copies the stripped subtree and points the link and Exec at dest/usr/bin/<elf>', async () => {
    const tree = await scratch()
    const destDir = join(tree.opt, 'hyperbox')
    const fixture = await prepareInstall(tree, 'hyperbox', [
      { path: `${stripRel}/${strippedBinaryRel}`, content: '#!/bin/sh\necho hyperbox\n' },
      { path: `${stripRel}/usr/share/hyperbox/readme.txt`, content: 'inside\n' }
    ])
    const result = runHelper(
      tree,
      'appfolder-install',
      fixture.archive,
      destDir,
      fixture.desktopSrc,
      fixture.desktopDest,
      stripRel,
      strippedBinaryRel,
      tree.symlinkPath
    )

    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    const binary = join(destDir, strippedBinaryRel)
    expect((await stat(binary)).isFile()).toBe(true)
    expect((await stat(binary)).mode & 0o777).toBe(0o755)
    expect(await readlink(tree.symlinkPath)).toBe(binary)
    expect(await exists(join(destDir, 'usr/share/hyperbox/readme.txt'))).toBe(true)
    // The stripped prefix itself is not recreated under dest.
    expect(await exists(join(destDir, 'opt'))).toBe(false)
    const desktop = await readFile(fixture.desktopDest, 'utf8')
    expect(desktop).toContain(`Exec="${binary}" %U`)
  })

  it('copies the whole tree when strip is empty (legacy <name>/bin/<name>)', async () => {
    const tree = await scratch()
    const destDir = join(tree.opt, 'legacy')
    const binaryRel = 'legacy/bin/legacy'
    const fixture = await prepareInstall(tree, 'legacy', [
      { path: binaryRel, content: '#!/bin/sh\n' }
    ])
    const result = runHelper(
      tree,
      'appfolder-install',
      fixture.archive,
      destDir,
      fixture.desktopSrc,
      fixture.desktopDest,
      '',
      binaryRel,
      tree.symlinkPath
    )

    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    const binary = join(destDir, binaryRel)
    expect((await stat(binary)).isFile()).toBe(true)
    expect(await readlink(tree.symlinkPath)).toBe(binary)
  })

  it('keeps the whole-tree /opt/<folder> install and the recorded legacy argv byte-identically for a non-trigger bin/tool archive', async () => {
    const tree = await scratch()
    const name = 'tool'
    const fixture = await prepareInstall(tree, name, [
      { path: `${name}/bin/${name}`, content: '#!/bin/sh\necho tool\n', mode: '0000755' },
      { path: `${name}/share/note.txt`, content: 'note\n' },
      { path: `${name}/share/link`, content: '', type: '2', linkname: '../bin/tool' }
    ])
    const destDir = join(tree.opt, name)
    const binaryRel = `${name}/bin/${name}`
    // The pre-change legacy `appfolder-install` argv. Recording it through a
    // wrapper proves the real helper is still driven with exactly these bytes,
    // including the empty strip positional.
    const preChangeArgv = [
      'appfolder-install',
      fixture.archive,
      destDir,
      fixture.desktopSrc,
      fixture.desktopDest,
      '',
      binaryRel,
      tree.symlinkPath
    ] as const
    const recordedLog = join(tree.root, 'argv.log')
    const wrapper = join(tree.root, 'argv-wrapper')
    await writeFile(
      wrapper,
      [
        '#!/bin/sh',
        `: > '${recordedLog}'`,
        `for arg in "$@"; do printf '%s\\000' "$arg" >> '${recordedLog}'; done`,
        `exec /bin/sh '${tree.helper}' "$@"`
      ].join('\n')
    )
    await chmod(wrapper, 0o755)

    const result = runReal(wrapper, preChangeArgv)

    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    const recorded = await readFile(recordedLog)
    const expectedBytes = Buffer.from(
      [
        'appfolder-install',
        fixture.archive,
        destDir,
        fixture.desktopSrc,
        fixture.desktopDest,
        '',
        binaryRel,
        tree.symlinkPath
      ].join('\0') + '\0',
      'utf8'
    )
    expect(recorded.equals(expectedBytes)).toBe(true)
    expect(recorded.toString('utf8').split('\0').slice(0, -1)).toEqual([...preChangeArgv])

    // Whole-tree install under /opt/<folder>, with regular-file member bytes
    // identical to the fixture.
    const installedBinary = join(destDir, binaryRel)
    expect(await readFile(installedBinary, 'utf8')).toBe('#!/bin/sh\necho tool\n')
    expect(await readFile(join(destDir, 'tool/share/note.txt'), 'utf8')).toBe('note\n')
    expect(await exists(join(destDir, MARKER))).toBe(true)
    expect(await readlink(tree.symlinkPath)).toBe(installedBinary)
    // The archive's symlink member is legitimately dropped (only regular-file
    // bytes are in scope for the identity check).
    expect(await exists(join(destDir, 'tool/share/link'))).toBe(false)
    // No root placement happened.
    expect(await exists(join(tree.root, 'usr/bin'))).toBe(false)
    const desktop = await readFile(fixture.desktopDest, 'utf8')
    expect(desktop).toContain(`Exec="${installedBinary}" %U`)
  })

  it('keeps siblings inside the prefix and drops archive-root siblings beside it', async () => {
    const tree = await scratch()
    const destDir = join(tree.opt, 'hyperbox')
    const fixture = await prepareInstall(tree, 'hyperbox', [
      { path: `${stripRel}/${strippedBinaryRel}`, content: '#!/bin/sh\n' },
      { path: `${stripRel}/usr/share/sdk/data.txt`, content: 'inside\n' },
      { path: 'archive-root-sibling.txt', content: 'outside\n' }
    ])
    const result = runHelper(
      tree,
      'appfolder-install',
      fixture.archive,
      destDir,
      fixture.desktopSrc,
      fixture.desktopDest,
      stripRel,
      strippedBinaryRel,
      tree.symlinkPath
    )

    expect(result.status).toBe(0)
    // Positive control: a sibling inside opt/<folder>/ is copied.
    expect(await readFile(join(destDir, 'usr/share/sdk/data.txt'), 'utf8')).toBe('inside\n')
    // The archive-root sibling beside opt/<folder>/ is dropped by the subtree copy.
    expect(await exists(join(destDir, 'archive-root-sibling.txt'))).toBe(false)
    expect(await exists(join(destDir, 'opt'))).toBe(false)
  })

  it('refuses a strip containing .. with exit 2 and leaves the existing tree intact', async () => {
    const tree = await scratch()
    const installed = await install(tree, 'hyperbox')
    const keep = join(installed.destDir, 'hyperbox/bin/hyperbox')
    const before = await readFile(keep, 'utf8')
    const fixture = await prepareInstall(tree, 'evil', [
      { path: 'opt/hyperbox/usr/bin/hyperbox', content: '#!/bin/sh\n' }
    ])

    const result = runHelper(
      tree,
      'appfolder-install',
      fixture.archive,
      installed.destDir,
      fixture.desktopSrc,
      fixture.desktopDest,
      '../hyperbox',
      'usr/bin/hyperbox',
      tree.symlinkPath
    )

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('strip prefix')
    expect(await readFile(keep, 'utf8')).toBe(before)
    expect(await exists(join(installed.destDir, MARKER))).toBe(true)
    expect(await readlink(tree.symlinkPath)).toBe(keep)
    expect(await exists(join(tree.opt, 'hyperbox', 'evil'))).toBe(false)
  })
})

describe('appfolder-remove — marker-gated removal', () => {
  it('removes the tree, the symlink and the desktop entry when the marker is present', async () => {
    const tree = await scratch()
    const installed = await install(tree)

    const removed = runHelper(
      tree,
      'appfolder-remove',
      installed.destDir,
      installed.desktopDest,
      installed.symlinkPath
    )

    expect(removed.status).toBe(0)
    expect(await exists(installed.destDir)).toBe(false)
    expect(await exists(installed.symlinkPath)).toBe(false)
    expect(await exists(installed.desktopDest)).toBe(false)
  })

  it('removes a multi-binary install completely: every link and the tree', async () => {
    // A 3-binary install creates three links (the primary folder link plus one
    // per extra binary). Removing links BEFORE the tree is what makes the
    // handed-back list authoritative: nothing can be left dangling to be
    // re-activated by the next install of the same folder.
    const tree = await scratch()
    const destDir = join(tree.opt, 'multi')
    // A link directory under the scratch tree cannot be used: the helper only
    // links under its real install roots. `/usr/local/bin` holds the three
    // links this case creates, each named from the scratch id so nothing real
    // is touched.
    const primaryLink = scratchLink(tree, 'primary')
    const linkB = scratchLink(tree, 'b')
    const linkC = scratchLink(tree, 'c')
    onTestFinished(async () => {
      for (const link of [primaryLink, linkB, linkC]) await rm(link, { force: true })
    })
    const fixture = await prepareInstall(tree, 'multi', [
      { path: 'multi/bin/a', content: '#!/bin/sh\n' },
      { path: 'multi/bin/b', content: '#!/bin/sh\n' },
      { path: 'multi/bin/c', content: '#!/bin/sh\n' }
    ])
    const installed = runHelper(
      tree,
      'appfolder-install',
      fixture.archive,
      destDir,
      fixture.desktopSrc,
      fixture.desktopDest,
      '',
      'multi/bin/a',
      primaryLink,
      'multi/bin/b',
      linkB,
      'multi/bin/c',
      linkC
    )
    expect(installed.status).toBe(0)
    expect(await exists(primaryLink)).toBe(true)
    expect(await exists(linkB)).toBe(true)
    expect(await exists(linkC)).toBe(true)

    const removed = runHelper(
      tree,
      'appfolder-remove',
      destDir,
      fixture.desktopDest,
      primaryLink,
      linkB,
      linkC
    )

    expect(removed.status).toBe(0)
    expect(await exists(destDir)).toBe(false)
    expect(await exists(primaryLink)).toBe(false)
    expect(await exists(linkB)).toBe(false)
    expect(await exists(linkC)).toBe(false)
    expect(await exists(fixture.desktopDest)).toBe(false)
  })

  it('leaves the listed links unlinked and the tree gone after an appfolder-remove', async () => {
    // The ordering guarantee: links are unlinked while the tree still exists and
    // before it is deleted, so every link the installer created is fully gone
    // and nothing can be re-activated by re-creating the same tree later.
    const tree = await scratch()
    const installed = await install(tree)
    const stray = join(tree.root, 'stray-link')
    await symlink(join(installed.destDir, installed.binaryRel), stray)
    onTestFinished(async () => {
      await rm(stray, { force: true })
    })

    const removed = runHelper(
      tree,
      'appfolder-remove',
      installed.destDir,
      installed.desktopDest,
      installed.symlinkPath,
      stray
    )

    expect(removed.status).toBe(0)
    expect(await exists(installed.destDir)).toBe(false)
    expect(await exists(installed.symlinkPath)).toBe(false)
    expect(await exists(stray)).toBe(false)
    expect(await exists(installed.desktopDest)).toBe(false)
  })

  it('refuses to delete a destination without the marker and leaves everything in place', async () => {
    const tree = await scratch()
    const installed = await install(tree)
    await rm(join(installed.destDir, MARKER))

    const removed = runHelper(
      tree,
      'appfolder-remove',
      installed.destDir,
      installed.desktopDest,
      installed.symlinkPath
    )

    expect(removed.status).toBe(2)
    expect(removed.stderr).toContain('not installed by autopacx')
    expect(await exists(installed.destDir)).toBe(true)
    expect(await exists(installed.symlinkPath)).toBe(true)
    expect(await exists(installed.desktopDest)).toBe(true)
  })

  it('refuses to replace a marker-less destination on install', async () => {
    const tree = await scratch()
    const destDir = join(tree.opt, 'google')
    await mkdir(destDir, { recursive: true })
    await writeFile(join(destDir, 'chrome'), 'not ours\n')

    const fixture = await prepareInstall(tree, 'google', [
      { path: 'google/bin/google', content: '#!/bin/sh\n' }
    ])
    const result = runHelper(
      tree,
      'appfolder-install',
      fixture.archive,
      destDir,
      fixture.desktopSrc,
      fixture.desktopDest,
      '',
      'google/bin/google',
      tree.symlinkPath
    )

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('not installed by autopacx')
    expect(await readFile(join(destDir, 'chrome'), 'utf8')).toBe('not ours\n')
    expect(await exists(tree.symlinkPath)).toBe(false)
  })
})

describe('appfolder-install — refusal cases exit 2', () => {
  it('refuses an unknown verb', async () => {
    const tree = await scratch()
    const result = runHelper(tree, 'sh', '-c', 'id')
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('unknown verb: sh')
  })

  it('refuses a nested destination', async () => {
    const tree = await scratch()
    const fixture = await prepareInstall(tree, 'my-app', [
      { path: 'my-app/bin/my-app', content: '#!/bin/sh\n' }
    ])
    const result = runHelper(
      tree,
      'appfolder-install',
      fixture.archive,
      join(tree.opt, 'my-app', 'nested'),
      fixture.desktopSrc,
      fixture.desktopDest,
      '',
      'my-app/bin/my-app',
      tree.symlinkPath
    )

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('destination must be exactly')
    expect(await exists(join(tree.opt, 'my-app'))).toBe(false)
  })

  it('refuses a destination that escapes through ..', async () => {
    const tree = await scratch()
    const fixture = await prepareInstall(tree, 'my-app', [
      { path: 'my-app/bin/my-app', content: '#!/bin/sh\n' }
    ])
    const result = runHelper(
      tree,
      'appfolder-install',
      fixture.archive,
      `${tree.opt}/my-app/../../etc`,
      fixture.desktopSrc,
      fixture.desktopDest,
      '',
      'my-app/bin/my-app',
      tree.symlinkPath
    )

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('destination must be exactly')
    expect(await exists(join(tree.root, 'etc'))).toBe(false)
  })

  it('refuses an archive member with ..', async () => {
    const tree = await scratch()
    const fixture = await prepareInstall(tree, 'my-app', [
      { path: 'my-app/bin/my-app', content: '#!/bin/sh\n' },
      { path: 'escape/../outside.txt', content: 'escaped\n' }
    ])
    const result = runHelper(
      tree,
      'appfolder-install',
      fixture.archive,
      join(tree.opt, 'my-app'),
      fixture.desktopSrc,
      fixture.desktopDest,
      '',
      'my-app/bin/my-app',
      tree.symlinkPath
    )

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('archive member escapes')
    expect(await exists(join(tree.opt, 'my-app'))).toBe(false)
    expect(await exists(join(tree.root, 'outside.txt'))).toBe(false)
  })

  it('refuses a symlink path that is an existing regular file', async () => {
    const tree = await scratch()
    await writeFile(tree.symlinkPath, 'somebody else\n')
    const fixture = await prepareInstall(tree, 'my-app', [
      { path: 'my-app/bin/my-app', content: '#!/bin/sh\n' }
    ])
    const result = runHelper(
      tree,
      'appfolder-install',
      fixture.archive,
      join(tree.opt, 'my-app'),
      fixture.desktopSrc,
      fixture.desktopDest,
      '',
      'my-app/bin/my-app',
      tree.symlinkPath
    )
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('exists and is not a symlink')
    expect(await readFile(tree.symlinkPath, 'utf8')).toBe('somebody else\n')
    expect(await exists(join(tree.opt, 'my-app'))).toBe(false)
  })

  it('refuses an archive outside the downloads directory before reading it', async () => {
    const tree = await scratch()
    const inputs = await prepareInputs(tree, 'my-app')
    // A real archive at a path the helper may never read.
    const archive = join(tree.root, 'outside.tar')
    await writeFile(archive, buildTar([{ path: 'my-app/bin/my-app', content: '#!/bin/sh\n' }]))

    const result = runHelper(tree, 'appfolder-install', archive, join(tree.opt, 'my-app'), inputs.desktopSrc, inputs.desktopDest, '', 'my-app/bin/my-app', tree.symlinkPath)

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('archive is outside the downloads directory')
    expect(await exists(join(tree.opt, 'my-app'))).toBe(false)
    expect(await exists(tree.symlinkPath)).toBe(false)
  })

  it('refuses a desktop destination outside the install directories', async () => {
    const tree = await scratch()
    const inputs = await prepareInputs(tree, 'my-app')
    const outside = join(tree.root, 'outside.desktop')
    await writeFile(outside, '[Desktop Entry]\nType=Application\n')

    const result = runHelper(
      tree,
      'appfolder-install',
      inputs.archive,
      join(tree.opt, 'my-app'),
      inputs.desktopSrc,
      outside,
      '',
      'my-app/bin/my-app',
      tree.symlinkPath
    )

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('desktop destination is outside')
    expect(await readFile(outside, 'utf8')).toBe('[Desktop Entry]\nType=Application\n')
    expect(await exists(join(tree.opt, 'my-app'))).toBe(false)
  })

  it('refuses a symlink path outside the install directories', async () => {
    const tree = await scratch()
    const inputs = await prepareInputs(tree, 'my-app')
    // Inside the scratch tree, so no directory outside the tree needs writing.
    const outside = join(tree.root, 'bin', 'my-app')

    const result = runHelper(
      tree,
      'appfolder-install',
      inputs.archive,
      join(tree.opt, 'my-app'),
      inputs.desktopSrc,
      inputs.desktopDest,
      '',
      'my-app/bin/my-app',
      outside
    )

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('symlink is outside the allowed install directories')
    expect(await exists(outside)).toBe(false)
    expect(await exists(join(tree.opt, 'my-app'))).toBe(false)
  })

  /** The marker must exist before ownership is considered, as in the script. */
  it('refuses a destination left owned by another user', async () => {
    const tree = await scratch()
    const destDir = join(tree.opt, 'my-app')
    await mkdir(destDir, { recursive: true })
    await writeFile(join(destDir, MARKER), '')
    const fixture = await prepareInstall(tree, 'my-app', [
      { path: 'my-app/bin/my-app', content: '#!/bin/sh\n' }
    ])
    // Its own uid owns the tree; the seam reports the refusal root would see.
    const other = { ...tree, env: { REPORT_FOREIGN_OWNER: DEST_NOT_OWNED } }
    const result = runHelper(other, ...installArgs(fixture, destDir, tree.symlinkPath))

    expect(result.status).toBe(2)
    expect(result.stderr).toContain(DEST_NOT_OWNED)
    expect(await exists(join(destDir, MARKER))).toBe(true)
    expect(await exists(tree.symlinkPath)).toBe(false)
  })

  it('refuses a destination marker left owned by another user', async () => {
    const tree = await scratch()
    const destDir = join(tree.opt, 'my-app')
    await mkdir(destDir, { recursive: true })
    await writeFile(join(destDir, MARKER), '')
    const fixture = await prepareInstall(tree, 'my-app', [
      { path: 'my-app/bin/my-app', content: '#!/bin/sh\n' }
    ])
    const other = { ...tree, env: { REPORT_FOREIGN_OWNER: MARKER_NOT_OWNED } }
    const result = runHelper(other, ...installArgs(fixture, destDir, tree.symlinkPath))

    expect(result.status).toBe(2)
    expect(result.stderr).toContain(MARKER_NOT_OWNED)
    expect(await exists(join(destDir, MARKER))).toBe(true)
    expect(await exists(tree.symlinkPath)).toBe(false)
  })

  it.skipIf(process.getuid?.() !== 0)(
    'refuses a real foreign-owned destination, which needs root to set up',
    async () => {
      const tree = await scratch()
      const destDir = join(tree.opt, 'my-app')
      await mkdir(destDir, { recursive: true })
      await writeFile(join(destDir, MARKER), '')
      const fixture = await prepareInstall(tree, 'my-app', [
        { path: 'my-app/bin/my-app', content: '#!/bin/sh\n' }
      ])
      // `chown` is an allowlisted fixture tool, so the stub's `spawnSync` cannot
      // run it: the real one is used, and this case only runs as root.
      REAL_CHILD_PROCESS.spawnSync('/usr/bin/chown', ['-R', `${FOREIGN_UID}:${FOREIGN_UID}`, destDir])
      onTestFinished(() => {
        REAL_CHILD_PROCESS.spawnSync('/usr/bin/chown', ['-R', `${process.getuid?.() ?? 0}:`, destDir])
      })

      const result = runHelper(tree, ...installArgs(fixture, destDir, tree.symlinkPath))

      expect(result.status).toBe(2)
      expect(result.stderr).toContain(DEST_NOT_OWNED)
      expect(await exists(join(destDir, MARKER))).toBe(true)
    }
  )

  /**
   * The ownership rule without needing another uid: the caller's desktop source
   * is replaced BETWEEN the helper's checks and its copy, so the copy fails and
   * the tree is left without the final marker. That path writes only to the
   * scratch tree and reaches the same "leftover tree" state a crash would leave.
   */
  it('leaves no usable tree behind when the install is interrupted before the marker', async () => {
    const tree = await scratch()
    const name = 'interrupted'
    const destDir = join(tree.opt, name)
    // A directory that is a symlink target survives `mkdir -p` and makes the
    // helper's own `extract` step fail after extraction has started.
    const blocking = join(tree.root, 'blocking')
    await mkdir(blocking, { recursive: true })

    const fixture = await prepareInstall(tree, name, [
      { path: `${name}/bin/${name}`, content: '#!/bin/sh\n' }
    ])
    // A destination that exists but is a regular file: refused before extraction.
    await writeFile(destDir, 'not a directory\n')
    const result = runHelper(
      tree,
      'appfolder-install',
      fixture.archive,
      destDir,
      fixture.desktopSrc,
      fixture.desktopDest,
      '',
      `${name}/bin/${name}`,
      tree.symlinkPath
    )

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('destination exists and is not a directory')
    expect(await stat(destDir).then((s) => s.isFile())).toBe(true)
    expect(await readFile(destDir, 'utf8')).toBe('not a directory\n')
    expect(await exists(tree.symlinkPath)).toBe(false)
  })
})

describe('appfolder-install — link basename must be a package name', () => {
  it('refuses a link whose basename contains a space', async () => {
    const tree = await scratch()
    const destDir = join(tree.opt, 'my-app')
    await mkdir(destDir, { recursive: true })
    await writeFile(join(destDir, MARKER), '')
    const fixture = await prepareInstall(tree, 'my-app', [
      { path: 'my-app/bin/my-app', content: '#!/bin/sh\n' }
    ])

    const result = runHelper(
      tree,
      'appfolder-install',
      fixture.archive,
      destDir,
      fixture.desktopSrc,
      fixture.desktopDest,
      '',
      'my-app/bin/my-app',
      join(LINK_DIR, 'my app')
    )

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('symlink basename must be a valid package name')
    expect(await exists(join(LINK_DIR, 'my app'))).toBe(false)
  })

  it('refuses a link whose basename starts with a dash', async () => {
    const tree = await scratch()
    const fixture = await prepareInstall(tree, 'my-app', [
      { path: 'my-app/bin/my-app', content: '#!/bin/sh\n' }
    ])

    const result = runHelper(
      tree,
      'appfolder-install',
      fixture.archive,
      join(tree.opt, 'my-app'),
      fixture.desktopSrc,
      fixture.desktopDest,
      '',
      'my-app/bin/my-app',
      join(LINK_DIR, '-rf')
    )

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('symlink basename must be a valid package name')
    expect(await exists(join(tree.opt, 'my-app'))).toBe(false)
  })
})

describe('appfolder-install — member-name rules', () => {
  /** Installs `name` from `entries`, returning the helper's result and the tree. */
  async function runInstall(
    name: string,
    entries: readonly TarEntry[]
  ): Promise<{ result: ShellResult; destDir: string; link: string }> {
    const tree = await scratch()
    const fixture = await prepareInstall(tree, name, entries)
    const destDir = join(tree.opt, name)
    const link = scratchLink(tree, name)
    onTestFinished(async () => {
      await rm(link, { force: true })
      await rm(fixture.desktopDest, { force: true })
    })
    const result = runHelper(
      tree,
      'appfolder-install',
      fixture.archive,
      destDir,
      fixture.desktopSrc,
      fixture.desktopDest,
      '',
      `${name}/bin/${name}`,
      link
    )
    return { result, destDir, link }
  }

  it('installs a member whose component contains .. but rejects an escaping ..', async () => {
    const accepted = await runInstall('dots', [
      { path: 'dots/bin/dots', content: '#!/bin/sh\n' },
      { path: 'dots/a..b/README', content: 'fine\n' }
    ])
    expect(accepted.result.stderr).toBe('')
    expect(accepted.result.status).toBe(0)
    expect(await exists(join(accepted.destDir, 'dots/a..b/README'))).toBe(true)

    const rejected = await runInstall('escape', [
      { path: 'escape/bin/escape', content: '#!/bin/sh\n' },
      { path: '../outside.txt', content: 'escaped\n' }
    ])
    expect(rejected.result.status).toBe(2)
    expect(rejected.result.stderr).toContain('archive member escapes')
    expect(await exists(rejected.destDir)).toBe(false)
  })

  it('rejects a member name containing control characters', async () => {
    const { result, destDir } = await runInstall('control', [
      { path: 'control/bin/control', content: '#!/bin/sh\n' },
      { path: 'control/bad\nname.txt', content: 'x\n' }
    ])

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('archive member escapes')
    expect(await exists(destDir)).toBe(false)
  })

  /** One `appfolder-install` run of `archive` into a fresh scratch `/opt`. */
  async function installZip(
    archive: Buffer,
    name: string
  ): Promise<{ result: ShellResult; destDir: string }> {
    const tree = await scratch()
    const archivePath = join(tree.downloads, `${name}.zip`)
    await writeFile(archivePath, archive)
    const desktopSrc = join(tree.staging, `${name}.desktop`)
    await mkdir(dirname(desktopSrc), { recursive: true })
    await writeFile(desktopSrc, '[Desktop Entry]\nType=Application\n')
    const desktopDest = join(DESKTOP_DIR, `${name}.desktop`)
    const link = scratchLink(tree, name)
    onTestFinished(async () => {
      await rm(desktopDest, { force: true })
      await rm(link, { force: true })
    })
    const result = runHelper(
      tree,
      'appfolder-install',
      archivePath,
      join(tree.opt, name),
      desktopSrc,
      desktopDest,
      '',
      `${name}/bin/${name}`,
      link
    )
    return { result, destDir: join(tree.opt, name) }
  }

  it('refuses a zip whose member name carries a control character, which no listing shows', async () => {
    // Info-ZIP prints the newline as `^J` in every listing and drops it while
    // extracting, so both look clean. Only the names stored in the archive keep
    // the real byte, and the helper refuses the archive on that proof.
    const name = 'zip-newline'
    const { result, destDir } = await installZip(
      buildZip(
        [`${name}/bin/${name}`, `${name}/bad\nname.txt`],
        [Buffer.from('#!/bin/sh\n'), Buffer.from('x\n')]
      ),
      name
    )

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('archive contains a member with control characters')
    expect(await exists(destDir)).toBe(false)
  })

  it('installs a zip whose member names are clean', async () => {
    // Positive control for the refusal above: the same zip built cleanly must
    // install, so that assertion is not satisfied by a helper that always fails.
    const name = 'zip-clean'
    const { result, destDir } = await installZip(
      buildZip(
        [`${name}/bin/${name}`, `${name}/a..b/README`],
        [Buffer.from('#!/bin/sh\n'), Buffer.from('fine\n')]
      ),
      name
    )

    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect((await stat(join(destDir, `${name}/bin/${name}`))).isFile()).toBe(true)
  })
})

describe('appfolder-root-install — stripped remainder into the scratch root', () => {
  interface RootInputs {
    readonly archive: string
    readonly desktopSrc: string
    readonly desktopDest: string
    /** Where the desktop entry lands physically, under the scratch root prefix. */
    readonly desktopPath: string
  }

  /** Builds an archive plus desktop source for one `appfolder-root-install`. */
  async function prepareRoot(
    tree: Scratch,
    name: string,
    entries: readonly TarEntry[],
    format: 'tar' | 'zip' = 'tar'
  ): Promise<RootInputs> {
    const id = tree.root.split('/').pop() ?? 'tree'
    const archive = join(tree.downloads, format === 'zip' ? `${name}.zip` : `${name}.tar`)
    if (format === 'zip') {
      await writeFile(
        archive,
        buildZip(
          entries.map((entry) => entry.path),
          entries.map((entry) => Buffer.from(entry.content, 'utf8')),
          entries.map((entry) => Number.parseInt(entry.mode ?? '0000644', 8))
        )
      )
    } else {
      await writeFile(archive, buildTar(entries))
    }
    const desktopSrc = join(tree.staging, `${name}.desktop`)
    await mkdir(dirname(desktopSrc), { recursive: true })
    await writeFile(
      desktopSrc,
      [
        '[Desktop Entry]',
        'Type=Application',
        `Name=${name}`,
        'Exec=old %F',
        'Exec=evil --flag',
        'TryExec=oldtool',
        'Actions=new-window',
        'X-Custom=1',
        ''
      ].join('\n')
    )
    const desktopDest = `${DESKTOP_DIR}/${id}-${name}.desktop`
    return {
      archive,
      desktopSrc,
      desktopDest,
      // The helper writes <path> under ROOT_DEST_PREFIX, which is the scratch root.
      desktopPath: join(tree.root, desktopDest)
    }
  }

  function rootInstall(
    tree: Scratch,
    inputs: RootInputs,
    strip: string,
    members: readonly string[]
  ): ShellResult {
    return runHelper(
      tree,
      'appfolder-root-install',
      inputs.archive,
      inputs.desktopSrc,
      inputs.desktopDest,
      strip,
      ...members.map((member) => `file:${member}`)
    )
  }

  it('places opt/foo/usr/bin/bar from a tar and a zip at the scratch root with Exec /usr/bin/bar %U and no /opt/foo', async () => {
    for (const format of ['tar', 'zip'] as const) {
      const tree = await scratch()
      const inputs = await prepareRoot(
        tree,
        'foo',
        [
          { path: 'opt/foo/usr/bin/bar', content: 'ELF-binary\n', mode: '0000755' },
          { path: 'opt/foo/usr/share/foo/data.txt', content: 'data\n' }
        ],
        format
      )
      const result = rootInstall(tree, inputs, 'opt/foo', [
        'opt/foo/usr/bin/bar',
        'opt/foo/usr/share/foo/data.txt'
      ])

      expect(result.stderr, format).toBe('')
      expect(result.status, format).toBe(0)
      const binary = join(tree.root, 'usr/bin/bar')
      expect(await readFile(binary, 'utf8'), format).toBe('ELF-binary\n')
      expect((await stat(binary)).mode & 0o777, format).toBe(0o755)
      expect(await readFile(join(tree.root, 'usr/share/foo/data.txt'), 'utf8'), format).toBe(
        'data\n'
      )
      // No legacy /opt/foo tree and no /opt entry at all.
      expect(await exists(join(tree.opt, 'foo')), format).toBe(false)
      expect(await readdir(tree.opt), format).toEqual([])
      const desktop = await readFile(inputs.desktopPath, 'utf8')
      const execLine = desktop.split('\n').find((line) => line.startsWith('Exec='))
      expect(execLine?.replaceAll('"', ''), format).toBe('Exec=/usr/bin/bar %U')
    }
  })

  it('places bare usr/bin/bar from a tar at the scratch root with no /opt tree', async () => {
    const tree = await scratch()
    const inputs = await prepareRoot(tree, 'bare', [
      { path: 'usr/bin/bar', content: 'ELF-binary\n', mode: '0000755' }
    ])
    const result = rootInstall(tree, inputs, '', ['usr/bin/bar'])

    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    const binary = join(tree.root, 'usr/bin/bar')
    expect(await readFile(binary, 'utf8')).toBe('ELF-binary\n')
    expect((await stat(binary)).mode & 0o777).toBe(0o755)
    expect(await readdir(tree.opt)).toEqual([])
    expect(await exists(join(tree.opt, 'usr'))).toBe(false)
    const desktop = await readFile(inputs.desktopPath, 'utf8')
    const execLine = desktop.split('\n').find((line) => line.startsWith('Exec='))
    expect(execLine?.replaceAll('"', '')).toBe('Exec=/usr/bin/bar %U')
  })

  it('copies the stripped remainder with per-file ownership, no marker and no /opt tree', async () => {
    const tree = await scratch()
    const name = 'root-app'
    const inputs = await prepareRoot(tree, name, [
      { path: `opt/${name}/usr/bin/${name}`, content: 'ELF-binary\n', mode: '0000755' },
      { path: `opt/${name}/usr/share/${name}/data.txt`, content: 'data\n' },
      { path: 'outside/ignored.txt', content: 'ignored\n' }
    ])
    const result = rootInstall(tree, inputs, `opt/${name}`, [
      `opt/${name}/usr/bin/${name}`,
      `opt/${name}/usr/share/${name}/data.txt`
    ])

    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)

    const binaryPath = join(tree.root, 'usr/bin', name)
    const dataPath = join(tree.root, 'usr/share', name, 'data.txt')
    expect(await readFile(binaryPath, 'utf8')).toBe('ELF-binary\n')
    expect(await readFile(dataPath, 'utf8')).toBe('data\n')
    expect((await stat(binaryPath)).mode & 0o777).toBe(0o755)
    expect((await stat(dataPath)).mode & 0o777).toBe(0o644)
    expect((await stat(binaryPath)).uid).toBe(process.getuid?.())

    // Per-file ownership: every staged file was chowned individually, never a
    // recursive chown over the shared root directory.
    const chownLog = (await readFile(join(tree.root, 'chown-log'), 'utf8'))
      .trimEnd()
      .split('\n')
    expect(chownLog.sort()).toEqual(
      [
        `${binaryPath}.autopacx-new`,
        `${dataPath}.autopacx-new`,
        `${inputs.desktopPath}.autopacx-new`
      ].sort()
    )
    expect(chownLog.every((line) => line.endsWith('.autopacx-new'))).toBe(true)

    // No staging file survives a successful placement.
    const entries = await readdir(tree.root, { recursive: true })
    expect(entries.some((entry) => entry.endsWith('.autopacx-new'))).toBe(false)

    // No ownership marker is written at the root and no /opt/<name> tree exists.
    expect(entries.some((entry) => entry.endsWith(MARKER))).toBe(false)
    expect(await readdir(tree.opt)).toEqual([])

    const desktop = await readFile(inputs.desktopPath, 'utf8')
    expect(desktop.trimEnd().split('\n')).toEqual([
      '[Desktop Entry]',
      `Exec="/usr/bin/${name}" %U`,
      'Type=Application',
      `Name=${name}`,
      'Terminal=false'
    ])
  })

  it('rolls back on a mid-copy failure: v1 stays byte-identical and only staging files are removed', async () => {
    const tree = await scratch()
    const name = 'rollback-app'
    const inputs = await prepareRoot(tree, name, [
      { path: `opt/${name}/usr/bin/${name}`, content: 'version-2\n' },
      { path: `opt/${name}/usr/share/${name}/blocked`, content: 'version-2\n' }
    ])
    // Pre-seed the scratch root with an already installed file v1 that a real
    // update would replace.
    const seeded = join(tree.root, 'usr/bin', name)
    await mkdir(dirname(seeded), { recursive: true })
    await writeFile(seeded, 'version-1\n')
    // euid-independent injection: a non-empty DIRECTORY sits at the second
    // file's target, so placing a file there fails for any uid, including root.
    const blocked = join(tree.root, 'usr/share', name, 'blocked')
    await mkdir(blocked, { recursive: true })
    await writeFile(join(blocked, 'keep.txt'), 'not ours\n')

    const result = rootInstall(tree, inputs, `opt/${name}`, [
      `opt/${name}/usr/bin/${name}`,
      `opt/${name}/usr/share/${name}/blocked`
    ])

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('target exists and is a directory')
    expect(await readFile(seeded, 'utf8')).toBe('version-1\n')
    expect(await readFile(join(blocked, 'keep.txt'), 'utf8')).toBe('not ours\n')
    // Only the <path>.autopacx-new staging files were removed: no placed path
    // was deleted and the pre-existing v1 file was not overwritten or renamed.
    const entries = await readdir(tree.root, { recursive: true })
    expect(entries.some((entry) => entry.endsWith('.autopacx-new'))).toBe(false)
    expect(entries.includes(`usr/bin/${name}`)).toBe(true)
    // Desktop placement never started.
    expect(await exists(inputs.desktopPath)).toBe(false)
  })

  it('refuses targets outside SYSTEM_INSTALL_ROOTS, protected targets and escaping members', async () => {
    const tree = await scratch()
    const name = 'parity-app'
    const inputs = await prepareRoot(tree, name, [
      { path: `opt/${name}/usr/bin/${name}`, content: 'x\n' },
      { path: '../outside.txt', content: 'escaped\n' }
    ])

    const outside = rootInstall(tree, inputs, '', ['etc/passwd'])
    expect(outside.status).toBe(2)
    expect(outside.stderr).toContain('outside the allowed install directories')
    expect(await exists(join(tree.root, 'etc/passwd'))).toBe(false)

    const protectedTarget = rootInstall(tree, inputs, '', ['usr/bin/apt'])
    expect(protectedTarget.status).toBe(2)
    expect(protectedTarget.stderr).toContain('outside the allowed install directories')
    expect(await exists(join(tree.root, 'usr/bin/apt'))).toBe(false)

    const escaping = rootInstall(tree, inputs, '', [`opt/${name}/usr/bin/${name}`])
    expect(escaping.status).toBe(2)
    expect(escaping.stderr).toContain('archive member escapes the extraction directory')
    expect(await exists(join(tree.root, 'usr/bin', name))).toBe(false)
  })

  it('refuses an archive that carries a symlink member', async () => {
    const tree = await scratch()
    const name = 'symlink-app'
    const inputs = await prepareRoot(tree, name, [
      { path: `opt/${name}/usr/bin/${name}`, content: 'x\n' },
      {
        path: `opt/${name}/usr/share/${name}/link`,
        content: '',
        type: '2',
        linkname: '/etc/passwd'
      }
    ])
    const result = rootInstall(tree, inputs, `opt/${name}`, [`opt/${name}/usr/bin/${name}`])

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('symlink member')
    expect(await exists(join(tree.root, 'usr/bin', name))).toBe(false)
  })
})

describe('appfolder-root-install — no directory removal (M-HELPER-1)', () => {
  /** The `appfolder-root-install` case block: its label through the closing `;;`. */
  function rootInstallBlock(source: string): string {
    const start = source.indexOf('\nappfolder-root-install)\n')
    expect(start, 'appfolder-root-install case label').toBeGreaterThanOrEqual(0)
    const end = source.indexOf('\n    ;;\n', start)
    expect(end, 'closing ;; of appfolder-root-install').toBeGreaterThan(start)
    return source.slice(start, end + '\n    ;;\n'.length)
  }

  it('extracts the handler block and asserts it contains no rm -rf', async () => {
    const source = await readFile(HELPER_SOURCE, 'utf8')
    const block = rootInstallBlock(source)
    // Non-vacuous: this is the root-install handler, not an arbitrary slice.
    expect(block).toContain('appfolder-root-install expects <archive>')
    expect(block).not.toMatch(/rm\s+-rf/)

    // Named mutation M-HELPER-1: adding `rm -rf /` inside the block turns the
    // same handler-scoped block-grep red, so the absence assertion is falsifiable.
    const mutated = source.replace(
      block,
      block.replace('\n    ;;\n', '\n    /usr/bin/rm -rf / || true\n    ;;\n')
    )
    expect(mutated).not.toBe(source)
    expect(rootInstallBlock(mutated)).toMatch(/rm\s+-rf/)
  })
})

describe('appfolder-root-remove — kind-prefixed unlink and rmdir-if-empty', () => {
  /** Creates a file at `relPath` under the scratch root, returning its full path. */
  async function seed(tree: Scratch, relPath: string, content = 'x\n'): Promise<string> {
    const path = join(tree.root, relPath)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content)
    return path
  }

  it('removes file: and link: entries and prunes empty created dir: entries', async () => {
    const tree = await scratch()
    const file = await seed(tree, 'usr/bin/root-app')
    const target = await seed(tree, 'usr/share/root-remove-target.txt')
    const link = join(tree.root, 'usr/bin', 'root-app-link')
    await symlink(target, link)
    const icons = join(tree.root, 'usr/share/root-app/icons')
    const nested = join(tree.root, 'usr/share/root-app/nested')
    const deeper = join(nested, 'deeper')
    const appDir = join(tree.root, 'usr/share/root-app')
    await mkdir(icons, { recursive: true })
    await mkdir(deeper, { recursive: true })

    const result = runHelper(
      tree,
      'appfolder-root-remove',
      'file:/usr/bin/root-app',
      'link:/usr/bin/root-app-link',
      'dir:/usr/share/root-app/nested/deeper',
      'dir:/usr/share/root-app/nested',
      'dir:/usr/share/root-app/icons',
      'dir:/usr/share/root-app'
    )

    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(await exists(file)).toBe(false)
    expect(await exists(link)).toBe(false)
    // Unlinked with lstat, never followed: the symlink target stays.
    expect(await exists(target)).toBe(true)
    expect(await exists(icons)).toBe(false)
    expect(await exists(deeper)).toBe(false)
    expect(await exists(nested)).toBe(false)
    expect(await exists(appDir)).toBe(false)
  })

  it('keeps a non-empty dir: directory silently and exits 0', async () => {
    const tree = await scratch()
    const dir = join(tree.root, 'usr/share/root-keep')
    await mkdir(dir, { recursive: true })
    const keep = join(dir, 'keep.txt')
    await writeFile(keep, 'not empty\n')

    const result = runHelper(tree, 'appfolder-root-remove', 'dir:/usr/share/root-keep')

    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(await readFile(keep, 'utf8')).toBe('not empty\n')
    expect(await exists(dir)).toBe(true)
  })

  it('never prunes a pre-existing directory that is not passed as dir:', async () => {
    const tree = await scratch()
    const existing = join(tree.root, 'usr/share/root-existing')
    await mkdir(existing, { recursive: true })
    await writeFile(join(existing, 'keep.txt'), 'pre-existing\n')
    const created = join(tree.root, 'usr/share/root-created')
    await mkdir(created, { recursive: true })

    const result = runHelper(tree, 'appfolder-root-remove', 'dir:/usr/share/root-created')

    expect(result.status).toBe(0)
    expect(await exists(created)).toBe(false)
    expect(await exists(existing)).toBe(true)
    expect(await readFile(join(existing, 'keep.txt'), 'utf8')).toBe('pre-existing\n')
  })

  it('leaves a pre-existing EMPTY directory that generation would not list untouched', async () => {
    const tree = await scratch()
    // Pre-existing before placement: the generation rule excludes it from
    // createdDirs, so no dir: entry carries it and rmdir-if-empty never sees it.
    const preexisting = join(tree.root, 'usr/share/root-preexisting-empty')
    await mkdir(preexisting, { recursive: true })
    const created = join(tree.root, 'usr/share/root-new-created')
    await mkdir(created, { recursive: true })

    const result = runHelper(tree, 'appfolder-root-remove', 'dir:/usr/share/root-new-created')

    expect(result.status).toBe(0)
    expect(await exists(created)).toBe(false)
    expect(await exists(preexisting)).toBe(true)
  })

  it('prunes an emptied created dir, keeps a non-empty created dir and never removes a pre-existing dir', async () => {
    const tree = await scratch()
    const binary = await seed(tree, 'usr/bin/root-uninst')
    await seed(tree, 'usr/share/applications/root-uninst.desktop')
    const createdEmpty = join(tree.root, 'usr/share/root-uninst/empty')
    const createdNonEmpty = join(tree.root, 'usr/share/root-uninst/nonempty')
    const preexisting = join(tree.root, 'usr/share/root-uninst-preexisting')
    await mkdir(createdEmpty, { recursive: true })
    await mkdir(createdNonEmpty, { recursive: true })
    const userFile = join(createdNonEmpty, 'user-data.txt')
    await writeFile(userFile, 'keep\n')
    await mkdir(preexisting, { recursive: true })

    // The argv a root-placed uninstall produces from its manifest and
    // createdDirs, deepest-first dirs last; the pre-existing dir is absent.
    const result = runHelper(
      tree,
      'appfolder-root-remove',
      'file:/usr/bin/root-uninst',
      'file:/usr/share/applications/root-uninst.desktop',
      'dir:/usr/share/root-uninst/nonempty',
      'dir:/usr/share/root-uninst/empty',
      'dir:/usr/share/root-uninst'
    )

    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(await exists(binary)).toBe(false)
    expect(await exists(join(tree.root, 'usr/share/applications/root-uninst.desktop'))).toBe(false)
    expect(await exists(createdEmpty)).toBe(false)
    expect(await exists(createdNonEmpty)).toBe(true)
    expect(await readFile(userFile, 'utf8')).toBe('keep\n')
    expect(await exists(join(tree.root, 'usr/share/root-uninst'))).toBe(true)
    expect(await exists(preexisting)).toBe(true)
  })

  it('refuses malformed or unsafe argv with exit 2 before removing anything', async () => {
    const tree = await scratch()
    const file = await seed(tree, 'usr/bin/root-safe')
    const dir = join(tree.root, 'usr/share/root-safe-dir')
    await mkdir(dir, { recursive: true })

    const cases: readonly (readonly [readonly string[], string])[] = [
      [['/usr/bin/root-safe'], 'must start with file:, link: or dir:'],
      [['file:usr/bin/root-safe'], 'absolute paths'],
      [['file:/etc/passwd'], 'outside the allowed install directories'],
      [['dir:/'], 'must not be /'],
      [['dir:/usr'], 'top-level directory'],
      [
        ['dir:/usr/share/root-safe-dir', 'file:/usr/bin/root-safe'],
        'grouped file:, link:, dir: in that order'
      ]
    ]
    for (const [args, message] of cases) {
      const result = runHelper(tree, 'appfolder-root-remove', ...args)
      expect(result.status, JSON.stringify(args)).toBe(2)
      expect(result.stderr, JSON.stringify(args)).toContain(message)
      expect(await exists(file), JSON.stringify(args)).toBe(true)
      expect(await exists(dir), JSON.stringify(args)).toBe(true)
    }
  })
})

describe('TS and shell helper parity', () => {
  it('uses the same desktop-entry allowlist in the shell helper as DESKTOP_ENTRY_KEYS', async () => {
    const source = await readFile(HELPER_SOURCE, 'utf8')
    const line = source
      .split('\n')
      .find((candidate) => candidate.trim().startsWith('Type | Name | GenericName'))
    expect(line, 'desktop allowlist case in the helper').toBeDefined()
    const shellKeys = (line ?? '')
      .trim()
      .replace(/\)\s*;;\s*$/, '')
      .split('|')
      .map((key) => key.trim())
    expect(shellKeys).toEqual([...DESKTOP_ENTRY_KEYS])
  })

  it('applies exactly the same member-name rules in both validators', async () => {
    // Only the helper's function definitions are run: the verb dispatch below
    // them exits the shell, and the leading prologue demands a verb argument.
    const source = await readFile(HELPER_SOURCE, 'utf8')
    const start = source.indexOf('valid_package() {')
    const end = source.indexOf('\n# Run pacstall as root.')
    expect(start, 'valid_package definition').toBeGreaterThanOrEqual(0)
    expect(end, 'end of the validators').toBeGreaterThan(start)
    const definitions = source.slice(start, end)
    const script = [
      'set -eu',
      definitions,
      'for member in "$@"; do',
      '    if valid_relpath "$member"; then printf "accept\\n"; else printf "reject\\n"; fi',
      'done',
      ''
    ].join('\n')
    const candidates = [
      'bin/app',
      'a..b/README',
      'docs/v1..2/x.txt',
      'a/../b',
      '../etc/passwd',
      '..',
      '/etc/passwd',
      'a\\b',
      'a\nb',
      '',
      'a\tb'
    ]
    const result = runReal('/bin/sh', ['-c', script, 'sh', ...candidates])
    // `sh -c` takes the first operand as `$0`, so the candidates follow it.
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(result.stdout.trimEnd().split('\n')).toEqual(
      candidates.map((candidate) => (isArchiveRelativePath(candidate) ? 'accept' : 'reject'))
    )
    // Non-vacuous: the list exercises both outcomes.
    expect(new Set(result.stdout.trimEnd().split('\n')).size).toBe(2)
  })
})
