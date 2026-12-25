// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { execFileSync } from 'node:child_process'
import { copyFileSync } from 'node:fs'
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { Readable } from 'node:stream'
import { EnvHttpProxyAgent } from 'undici'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { InstallType } from '@core/models/install-type'
import { TrackedApp, type InstalledManifestEntry } from '@core/models/tracked-app'
import { TrackedDebPackage } from '@core/models/tracked-deb-package'
import {
  createNodeDownloadClient,
  detectAppFolderStripPrefix,
  DownloadError,
  InstallerService,
  InstallFailure,
  isRetryableFetchError
} from './installer-service'
import { APP_FOLDER_MARKER, AUTOPACX_HELPER_PATH } from './privileged-helper'
import { InstallLocationResolver } from './install-location'
import { AptQueueTimeoutError, FifoAptQueue } from './apt-queue'
import type {
  DetachedProcess,
  DetachedSpawner,
  DownloadHttpClient,
  DownloadStreamedResponse,
  InstallResult,
  LaunchEnvironment
} from './installer-service'
import type { FixtureArchiveEntry, FixtureArchiveSpec } from '../../test/fixture-files'

/**
 * Ported from `test/services/installer_service_test.dart` (41 tests) plus
 * extra coverage for the detached launch and the uninstall argv paths.
 *
 * The privileged runner, the HTTP transport and the app-support directory are
 * injected so no `pkexec` ever runs and no network is touched.
 */

/** The exact wording shown when an archive contains no executable. */
const noBinaryWarning = 'This entry cant be installable. It doesnt include binary/executable.'

/** The installed helper every privileged argv must go through. */
const HELPER = AUTOPACX_HELPER_PATH

function emptyStream(): AsyncIterable<Uint8Array> {
  return Readable.from([]) as AsyncIterable<Uint8Array>
}

async function exists(candidate: string): Promise<boolean> {
  try {
    await readFile(candidate)
    return true
  } catch {
    return false
  }
}

async function chmodRecursive(root: string, mode: number): Promise<void> {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) await chmodRecursive(full, mode)
    try {
      await chmod(full, mode)
    } catch {
      // Best effort.
    }
  }
  try {
    await chmod(root, mode)
  } catch {
    // Best effort.
  }
}

/** Copies a real ELF executable into `dest` and marks it executable. */
async function makeElf(dest: string): Promise<string> {
  await copyFile('/usr/bin/true', dest)
  await chmod(dest, 0o755)
  return dest
}

/** One file the fixture archive should contain. */
type ArchiveEntry = FixtureArchiveEntry

/**
 * Builds a real `.tar.gz`, `.zip` or plain `.tar` through the stubbed
 * `execFileSync`: the stub writes the archive in-process and only forks the
 * allowlisted compressor, so the suite still exercises real extraction without
 * spawning `tar`/`zip` just to create the input.
 */
function makeArchive(
  tmp: string,
  name: string,
  entries: readonly ArchiveEntry[],
  format: 'tar.gz' | 'zip' = 'tar.gz'
): string {
  const spec: FixtureArchiveSpec =
    format === 'zip' ? { kind: 'zip', entries } : { kind: 'tarball', format, entries }
  const source = execFileSync('archive-fixture', [], { encoding: 'utf8', fixture: spec })
  const archive = join(tmp, name)
  copyFileSync(source, archive)
  return archive
}

/** An independent BigInt implementation of FNV-1a 32-bit over UTF-16 code units. */
function referenceFnv1a(input: string): string {
  let hash = 0x811c9dc5n
  for (let index = 0; index < input.length; index++) {
    hash ^= BigInt(input.charCodeAt(index))
    hash = (hash * 0x01000193n) & 0xffffffffn
  }
  return hash.toString(16).padStart(8, '0')
}

describe('InstallerService.identifyAssetType', () => {
  const service = new InstallerService()

  it('maps archive suffixes to appFolder so the install flow can inspect the contents', () => {
    for (const name of [
      'tool.tar.gz',
      'tool.tgz',
      'tool.tar.xz',
      'tool.txz',
      'tool.tar.bz2',
      'tool.tbz2',
      'tool.tar.zst',
      'tool.zip',
      'Tool.ZIP'
    ]) {
      expect(service.identifyAssetType(name), name).toBe(InstallType.appFolder)
    }
  })

  it('maps extension-less release asset names to binary', () => {
    expect(service.identifyAssetType('computer-use-linux-x86_64-unknown-linux-gnu')).toBe(
      InstallType.binary
    )
    expect(service.identifyAssetType('waza-linux-amd64')).toBe(InstallType.binary)
  })

  it('returns null for a script or json so they are never installed as executables', () => {
    expect(service.identifyAssetType('download_cli.sh')).toBeNull()
    expect(service.identifyAssetType('latest.json')).toBeNull()
  })

  it('keeps deb/rpm/appimage detection so package formats still win', () => {
    expect(service.identifyAssetType('tool.deb')).toBe(InstallType.deb)
    expect(service.identifyAssetType('tool.rpm')).toBe(InstallType.rpm)
    expect(service.identifyAssetType('Tool.AppImage')).toBe(InstallType.appImage)
  })

  it('rejects extension-less documentation and metadata so they are never offered as binaries', () => {
    for (const name of [
      'LICENSE',
      'README',
      'SHA256SUMS',
      'CHANGELOG',
      'latest',
      'checksums',
      '.gitignore'
    ]) {
      expect(service.identifyAssetType(name), name).toBeNull()
    }
    expect(service.identifyAssetType('computer-use-linux-x86_64-unknown-linux-gnu')).toBe(
      InstallType.binary
    )
    expect(service.identifyAssetType('waza-linux-amd64')).toBe(InstallType.binary)
  })

  it('refuses an unanticipated extension-less metadata name, which no denylist can enumerate in advance', () => {
    for (const name of [
      'checksums-2026',
      'SHA256SUMS-2026',
      'release-info',
      'build-3',
      'notes',
      'KEYS',
      'SOURCE'
    ]) {
      expect(service.identifyAssetType(name), name).toBeNull()
    }
  })

  it('still accepts an extension-less Linux binary because its name carries a platform token', () => {
    for (const name of [
      'waza-linux-amd64',
      'biome-linux-x64-musl',
      'computer-use-linux-x86_64-unknown-linux-gnu',
      'mytool-linux',
      'mytool-arm64',
      'mytool-musl'
    ]) {
      expect(service.identifyAssetType(name), name).toBe(InstallType.binary)
    }
  })

  it('recognises a bare extension-less asset as the app binary when the name matches the app', () => {
    const app = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'mytool',
      displayName: 'My Tool',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    expect(service.identifyAssetType('mytool', { app })).toBe(InstallType.binary)
    expect(service.identifyAssetType('Mytool', { app })).toBe(InstallType.binary)
    // With no app context there is nothing to match, so it stays unclassified.
    expect(service.identifyAssetType('mytool')).toBeNull()
    expect(service.identifyAssetType('othertool', { app })).toBeNull()
  })

  it('matches the expected executable through the launch command and package name', () => {
    const app = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'Repo',
      launchCommand: '/usr/local/bin/launched-tool --flag',
      packageName: 'pkg-tool',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    expect(service.identifyAssetType('launched-tool', { app })).toBe(InstallType.binary)
    expect(service.identifyAssetType('pkg-tool', { app })).toBe(InstallType.binary)
  })
})

describe('detectAppFolderStripPrefix', () => {
  it("returns '' for usr/bin/<elf> and 'opt/<seg>' for opt/<seg>/usr/bin/<elf>", () => {
    expect(detectAppFolderStripPrefix(['usr/bin/tool'])).toBe('')
    expect(detectAppFolderStripPrefix(['bin/readme', 'usr/bin/tool'])).toBe('')
    expect(detectAppFolderStripPrefix(['opt/hyperbox/usr/bin/hyperbox'])).toBe('opt/hyperbox')
    expect(detectAppFolderStripPrefix(['opt/other/usr/bin/tool'])).toBe('opt/other')
  })

  it('returns null when no binary sits at a trigger position', () => {
    const cases: readonly (readonly string[])[] = [
      ['bin/tool'],
      ['opt/./usr/bin/tool'],
      ['opt/../usr/bin/tool'],
      ['opt//usr/bin/tool'],
      ['Opt/tool/usr/bin/tool'],
      ['OPT/tool/usr/bin/tool'],
      ['opt/tool/USR/bin/tool'],
      ['opt/tool/usr/BIN/tool'],
      ['usr/bin/nested/tool'],
      ['opt/tool/usr/bin/nested/tool'],
      ['usr/bin/'],
      ['opt/tool/usr/bin/'],
      []
    ]
    for (const binaries of cases) {
      expect(detectAppFolderStripPrefix(binaries), binaries.join(',')).toBeNull()
    }
  })

  it('throws InstallFailure naming every match when matches require differing strips', () => {
    const cases: readonly (readonly string[])[] = [
      ['usr/bin/a', 'opt/x/usr/bin/b'],
      ['opt/a/usr/bin/x', 'opt/b/usr/bin/y']
    ]
    for (const binaries of cases) {
      let thrown: unknown
      try {
        detectAppFolderStripPrefix(binaries)
      } catch (error) {
        thrown = error
      }
      expect(thrown, binaries.join(',')).toBeInstanceOf(InstallFailure)
      const message = (thrown as Error).message
      for (const relPath of binaries) {
        expect(message, binaries.join(',')).toContain(relPath)
      }
    }
  })

  it('accepts multiple matches that require the same strip', () => {
    expect(detectAppFolderStripPrefix(['opt/a/usr/bin/x', 'opt/a/usr/bin/y'])).toBe('opt/a')
    expect(detectAppFolderStripPrefix(['usr/bin/x', 'usr/bin/y'])).toBe('')
  })

  it('yields an identical verdict for every permutation of the binaries array', () => {
    const shuffles = <T>(items: readonly T[]): readonly (readonly T[])[] => [
      items,
      [...items].reverse(),
      [...items.slice(1), ...items.slice(0, 1)],
      [...items.slice(2), ...items.slice(0, 2)]
    ]
    const verdicts = (binaries: readonly string[]): readonly string[] =>
      shuffles(binaries).map((order) => {
        try {
          const value = detectAppFolderStripPrefix(order)
          return `value:${String(value)}`
        } catch (error) {
          return `error:${error instanceof Error ? error.message : String(error)}`
        }
      })
    const bare = ['bin/readme', 'usr/bin/tool', 'etc/app.conf']
    const wrapped = ['bin/readme', 'opt/a/usr/bin/x', 'opt/a/usr/bin/y']
    const none = ['bin/readme', 'etc/app.conf', 'docs/readme']
    const conflict = ['usr/bin/a', 'opt/x/usr/bin/b', 'bin/readme']
    for (const binaries of [bare, wrapped, none, conflict]) {
      expect(new Set(verdicts(binaries)).size, binaries.join(',')).toBe(1)
    }
    expect(verdicts(bare)[0]).toBe('value:')
    expect(verdicts(wrapped)[0]).toBe('value:opt/a')
    expect(verdicts(none)[0]).toBe('value:null')
    expect(verdicts(conflict)[0]).toContain('usr/bin/a')
    expect(verdicts(conflict)[0]).toContain('opt/x/usr/bin/b')
  })
})

describe('InstallerService.inspectArchive', () => {
  const service = new InstallerService()
  let tmp: string

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'autopacx-inspect-test-'))
  })

  afterEach(async () => {
    try {
      await chmodRecursive(tmp, 0o755)
      await rm(tmp, { recursive: true, force: true })
    } catch {
      // Best effort cleanup.
    }
  })

  it('classifies a tar archive as appFolder and lists its executable binaries sorted', async () => {
    const tool = await makeElf(join(tmp, 'mytool'))
    const plugin = await makeElf(join(tmp, 'plugin'))
    const archive = makeArchive(tmp, 'app.tar.gz', [
      { path: 'bin/mytool', content: await readFile(tool), mode: 0o755 },
      { path: 'bin/plugin', content: await readFile(plugin), mode: 0o644 },
      { path: 'docs/README', content: 'not a binary', mode: 0o644 }
    ])

    const result = await service.inspectArchive(archive)

    expect(result.installType).toBe(InstallType.appFolder)
    expect(result.binaries).toEqual(['bin/mytool', 'bin/plugin'])
  }, 20_000)

  it('classifies a zip of root-level executable binaries as binary and lists every entry', async () => {
    const tool = await makeElf(join(tmp, 'ztool'))
    const helper = await makeElf(join(tmp, 'zhelper'))
    const archive = makeArchive(
      tmp,
      'bins.zip',
      [
        { path: 'tool', content: await readFile(tool), mode: 0o755 },
        { path: 'helper', content: await readFile(helper), mode: 0o755 }
      ],
      'zip'
    )

    const result = await service.inspectArchive(archive)

    expect(result.installType).toBe(InstallType.binary)
    expect(result.binaries).toEqual(['helper', 'tool'])
  }, 20_000)

  it('classifies a zip holding a directory as appFolder and keeps only the executables', async () => {
    const tool = await makeElf(join(tmp, 'dtool'))
    const archive = makeArchive(
      tmp,
      'nested.zip',
      [{ path: 'bin/tool', content: await readFile(tool), mode: 0o755 }],
      'zip'
    )

    const result = await service.inspectArchive(archive)

    expect(result.installType).toBe(InstallType.appFolder)
    expect(result.binaries).toEqual(['bin/tool'])
  }, 20_000)

  it('classifies a zip holding a non-executable file as appFolder', async () => {
    const tool = await makeElf(join(tmp, 'ntool'))
    const archive = makeArchive(
      tmp,
      'mixed.zip',
      [
        { path: 'tool', content: await readFile(tool), mode: 0o755 },
        { path: 'notes.txt', content: 'release notes', mode: 0o644 }
      ],
      'zip'
    )

    const result = await service.inspectArchive(archive)

    expect(result.installType).toBe(InstallType.appFolder)
    expect(result.binaries).toEqual(['tool'])
  }, 20_000)

  it('falls back to appFolder with no binaries and never throws on a corrupt archive', async () => {
    const archive = join(tmp, 'corrupt.zip')
    await writeFile(archive, 'this is not a zip file at all')

    await expect(service.inspectArchive(archive)).resolves.toEqual({
      installType: InstallType.appFolder,
      binaries: []
    })
  }, 20_000)
})

describe('InstallerService.installPackage appFolder', () => {
  let service: InstallerService
  let tmp: string
  let appData: string
  let recorded: string[][]
  let stagedDesktop: string | null

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'autopacx-appfolder-test-'))
    appData = join(tmp, 'appdata')
    await mkdir(appData)
    recorded = []
    stagedDesktop = null
    service = new InstallerService({
      appSupportDirectory: async () => appData,
      helperInstalled: async () => true,
      rootFilesystemRoot: join(tmp, 'fsroot')
    })
    // No pkexec in a test: record the argv and capture the staged .desktop while
    // the privileged call would have read it.
    service.privilegedProcessRunner = async (executable, args) => {
      recorded.push([executable, ...args])
      if (args[1] === 'appfolder-install') stagedDesktop = await readFile(args[4] ?? '', 'utf8')
      return { exitCode: 0, stdout: '', stderr: '' }
    }
  })

  afterEach(async () => {
    try {
      await chmodRecursive(tmp, 0o755)
      await rm(tmp, { recursive: true, force: true })
    } catch {
      // Best effort cleanup.
    }
  })

  async function appFolderArchive(name: string, entries: readonly ArchiveEntry[]): Promise<string> {
    return makeArchive(tmp, name, entries)
  }

  it('rejects an invalid folder name before any privileged call', async () => {
    const tool = await makeElf(join(tmp, 'app-bin'))
    const archive = await appFolderArchive('app.tar.gz', [
      { path: 'bin/app', content: await readFile(tool), mode: 0o755 }
    ])

    for (const folderName of ['../x', 'a/b', '-foo', '', 'a..b']) {
      await expect(
        service.installPackage(archive, InstallType.appFolder, { folderName })
      ).rejects.toBeInstanceOf(InstallFailure)
      expect(recorded, folderName).toEqual([])
    }
  }, 20_000)

  it('extracts to /opt/<name>, links the primary into /usr/bin and writes the .desktop entry', async () => {
    const tool = await makeElf(join(tmp, 'app-bin'))
    const archive = await appFolderArchive('app.tar.gz', [
      { path: 'bin/my-app', content: await readFile(tool), mode: 0o755 }
    ])

    const result = await service.installPackage(archive, InstallType.appFolder, {
      folderName: 'my-app'
    })

    expect(result).toEqual({
      launchCommand: '/opt/my-app/bin/my-app',
      packageName: null,
      selectedBinaries: ['bin/my-app'],
      linkPaths: ['/usr/bin/my-app']
    })

    const argv = recorded.at(-1)
    expect(argv?.slice(0, 3)).toEqual(['pkexec', HELPER, 'appfolder-install'])
    expect(argv?.[3]).toBe(archive)
    expect(argv?.[4]).toBe('/opt/my-app')
    expect(argv?.[5]?.startsWith(join(appData, 'staging') + '/')).toBe(true)
    expect(argv?.[6]).toBe('/usr/share/applications/my-app.desktop')
    expect(argv?.[7]).toBe('')
    expect(argv?.slice(8)).toEqual(['bin/my-app', '/usr/bin/my-app'])

    expect(stagedDesktop).toContain('Exec=/opt/my-app/bin/my-app %U')
    // The download is consumed once the privileged install succeeded.
    expect(await exists(archive)).toBe(false)
  }, 20_000)

  it('rewrites the first Exec of a shipped .desktop and drops TryExec, keeping other lines', async () => {
    const tool = await makeElf(join(tmp, 'app-bin'))
    const shipped = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=My App',
      'Exec=old %F',
      'TryExec=oldtool',
      'Icon=myapp',
      'Terminal=false',
      ''
    ].join('\n')
    const archive = await appFolderArchive('desktop.tar.gz', [
      { path: 'MyApp/myapp', content: await readFile(tool), mode: 0o755 },
      { path: 'MyApp/myapp.desktop', content: shipped, mode: 0o644 }
    ])

    await service.installPackage(archive, InstallType.appFolder, { folderName: 'my-app' })

    expect(stagedDesktop).toBe(
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=My App',
        'Exec=/opt/my-app/MyApp/myapp %U',
        'Icon=myapp',
        'Terminal=false',
        ''
      ].join('\n')
    )
    expect(stagedDesktop).not.toContain('TryExec=')
  }, 20_000)

  it('fails without extracting or calling the helper when the archive holds no executable', async () => {
    const archive = await appFolderArchive('docs.tar.gz', [
      { path: 'README.md', content: '# docs', mode: 0o644 }
    ])

    await expect(
      service.installPackage(archive, InstallType.appFolder, { folderName: 'docs' })
    ).rejects.toThrow('No executable binary found in archive')

    expect(recorded).toEqual([])
    expect(await exists(archive)).toBe(true)
  }, 20_000)

  it('requires a selection when the archive holds more than one executable', async () => {
    const one = await makeElf(join(tmp, 'one'))
    const two = await makeElf(join(tmp, 'two'))
    const archive = await appFolderArchive('multi.tar.gz', [
      { path: 'bin/one', content: await readFile(one), mode: 0o755 },
      { path: 'bin/two', content: await readFile(two), mode: 0o755 }
    ])

    await expect(
      service.installPackage(archive, InstallType.appFolder, { folderName: 'multi' })
    ).rejects.toThrow('Binary selection required')

    expect(recorded).toEqual([])
    expect(await exists(archive)).toBe(true)
  }, 20_000)

  it('installs the selected binaries with one symlink each, primary driving the folder link', async () => {
    const one = await makeElf(join(tmp, 'one'))
    const two = await makeElf(join(tmp, 'two'))
    const three = await makeElf(join(tmp, 'three'))
    const archive = await appFolderArchive('pick.tar.gz', [
      { path: 'bin/one', content: await readFile(one), mode: 0o755 },
      { path: 'bin/two', content: await readFile(two), mode: 0o755 },
      { path: 'bin/three', content: await readFile(three), mode: 0o755 }
    ])

    const result = await service.installPackage(archive, InstallType.appFolder, {
      folderName: 'pick',
      selectedBinaries: ['bin/three', 'bin/one']
    })

    expect(result.launchCommand).toBe('/opt/pick/bin/one')
    expect(recorded.at(-1)?.[7]).toBe('')
    expect(recorded.at(-1)?.slice(8)).toEqual([
      'bin/one',
      '/usr/bin/pick',
      'bin/three',
      '/usr/bin/three'
    ])
    // The exact on-disk links are returned, so an uninstall can pass them back
    // verbatim instead of re-deriving names that depend on the archive.
    expect(result.linkPaths).toEqual(['/usr/bin/pick', '/usr/bin/three'])
  }, 20_000)

  it('rejects a selection naming a binary the archive does not ship', async () => {
    const one = await makeElf(join(tmp, 'one'))
    const two = await makeElf(join(tmp, 'two'))
    const archive = await appFolderArchive('bad.tar.gz', [
      { path: 'bin/one', content: await readFile(one), mode: 0o755 },
      { path: 'bin/two', content: await readFile(two), mode: 0o755 }
    ])

    await expect(
      service.installPackage(archive, InstallType.appFolder, {
        folderName: 'bad',
        selectedBinaries: ['bin/one', 'bin/missing']
      })
    ).rejects.toBeInstanceOf(InstallFailure)

    expect(recorded).toEqual([])
  }, 20_000)

  it('falls back to the archive selection when a record-sourced selection misses the archive', async () => {
    // An update re-runs install with the PREVIOUS release's relpaths. The new
    // release renamed them, so replaying the stale list must not hard-fail the
    // update: the missing entries are dropped and the rest of the archive is
    // used instead (single-binary archives auto-select).
    const only = await makeElf(join(tmp, 'renamed'))
    const archive = await appFolderArchive('renamed.tar.gz', [
      { path: 'bin/renamed', content: await readFile(only), mode: 0o755 }
    ])

    const result = await service.installPackage(archive, InstallType.appFolder, {
      folderName: 'renamed',
      selectedBinaries: ['bin/old-name'],
      selectionFromRecord: true
    })

    expect(result.launchCommand).toBe('/opt/renamed/bin/renamed')
    expect(result.linkPaths).toEqual(['/usr/bin/renamed'])
  }, 20_000)

  it('strips opt/<x>/ and places the remainder at the filesystem root', async () => {
    const tool = await makeElf(join(tmp, 'hyperbox'))
    const archive = await appFolderArchive('hyperbox.tar.gz', [
      { path: 'opt/hyperbox/usr/bin/hyperbox', content: await readFile(tool), mode: 0o755 },
      { path: 'opt/hyperbox/usr/share/hyperbox/data.txt', content: 'data', mode: 0o644 }
    ])

    const result = await service.installPackage(archive, InstallType.appFolder, {
      folderName: 'hyperbox'
    })

    expect(result).toEqual({
      launchCommand: '/usr/bin/hyperbox',
      packageName: null,
      selectedBinaries: ['usr/bin/hyperbox'],
      linkPaths: [],
      installedManifest: [
        { path: '/usr/bin/hyperbox', kind: 'file' },
        { path: '/usr/share/applications/hyperbox.desktop', kind: 'file' },
        { path: '/usr/share/hyperbox/data.txt', kind: 'file' }
      ],
      createdDirs: ['/usr/share/applications', '/usr/share/hyperbox']
    })
    expect(result.launchCommand).not.toContain('/opt/hyperbox/opt/')

    const argv = recorded.at(-1)
    expect(argv?.slice(0, 3)).toEqual(['pkexec', HELPER, 'appfolder-root-install'])
    expect(argv?.[3]).toBe(archive)
    expect(argv?.[5]).toBe('/usr/share/applications/hyperbox.desktop')
    expect(argv?.[6]).toBe('opt/hyperbox')
    expect(argv?.slice(7)).toEqual([
      'file:opt/hyperbox/usr/bin/hyperbox',
      'file:opt/hyperbox/usr/share/hyperbox/data.txt'
    ])
  }, 20_000)

  it('treats a bare usr/bin archive as an identity trigger with an empty strip positional', async () => {
    const tool = await makeElf(join(tmp, 'tool'))
    const archive = await appFolderArchive('bare-usr.tar.gz', [
      { path: 'usr/bin/tool', content: await readFile(tool), mode: 0o755 }
    ])

    const result = await service.installPackage(archive, InstallType.appFolder, {
      folderName: 'tool'
    })

    expect(result).toEqual({
      launchCommand: '/usr/bin/tool',
      packageName: null,
      selectedBinaries: ['usr/bin/tool'],
      linkPaths: [],
      installedManifest: [
        { path: '/usr/bin/tool', kind: 'file' },
        { path: '/usr/share/applications/tool.desktop', kind: 'file' }
      ],
      createdDirs: ['/usr/share/applications']
    })
    const argv = recorded.at(-1)
    expect(argv?.slice(0, 3)).toEqual(['pkexec', HELPER, 'appfolder-root-install'])
    expect(argv?.[6]).toBe('')
    expect(argv?.slice(7)).toEqual(['file:usr/bin/tool'])
  }, 20_000)

  it('strips a mismatched opt folder because detection is position-only', async () => {
    const tool = await makeElf(join(tmp, 'tool'))
    const archive = await appFolderArchive('mismatch.tar.gz', [
      { path: 'opt/other/usr/bin/tool', content: await readFile(tool), mode: 0o755 }
    ])

    const result = await service.installPackage(archive, InstallType.appFolder, {
      folderName: 'my-app'
    })

    expect(result.launchCommand).toBe('/usr/bin/tool')
    expect(result.selectedBinaries).toEqual(['usr/bin/tool'])
    const argv = recorded.at(-1)
    expect(argv?.[6]).toBe('opt/other')
    expect(argv?.slice(7)).toEqual(['file:opt/other/usr/bin/tool'])
  }, 20_000)

  it('normalizes a ./-prefixed archive member to the same opt-layout strip', async () => {
    const tool = await makeElf(join(tmp, 'dotapp'))
    const archive = await appFolderArchive('dot.tar.gz', [
      { path: './opt/dotapp/usr/bin/dotapp', content: await readFile(tool), mode: 0o755 }
    ])

    const result = await service.installPackage(archive, InstallType.appFolder, {
      folderName: 'dotapp'
    })

    expect(result.launchCommand).toBe('/usr/bin/dotapp')
    expect(result.selectedBinaries).toEqual(['usr/bin/dotapp'])
    expect(recorded.at(-1)?.[6]).toBe('opt/dotapp')
  }, 20_000)

  it('does not treat a denylisted usr/bin basename as a binary or trigger a strip', async () => {
    const fake = await makeElf(join(tmp, 'readme'))
    const real = await makeElf(join(tmp, 'real'))
    const archive = await appFolderArchive('denylisted.tar.gz', [
      { path: 'opt/deny/usr/bin/readme', content: await readFile(fake), mode: 0o755 },
      { path: 'bin/real', content: await readFile(real), mode: 0o755 }
    ])

    const result = await service.installPackage(archive, InstallType.appFolder, {
      folderName: 'deny'
    })

    expect(result.launchCommand).toBe('/opt/deny/bin/real')
    expect(result.selectedBinaries).toEqual(['bin/real'])
    expect(recorded.at(-1)?.[7]).toBe('')
    expect(recorded.at(-1)?.slice(8)).toEqual(['bin/real', '/usr/bin/deny'])
  }, 20_000)

  it('maps a legacy nested record selection onto a stripped two-binary archive and keeps its primary', async () => {
    const alpha = await makeElf(join(tmp, 'alpha'))
    const zeta = await makeElf(join(tmp, 'zeta'))
    const archive = await appFolderArchive('update-nested.tar.gz', [
      { path: 'opt/upd/usr/bin/alpha', content: await readFile(alpha), mode: 0o755 },
      { path: 'opt/upd/usr/bin/zeta', content: await readFile(zeta), mode: 0o755 }
    ])

    const result = await service.installPackage(archive, InstallType.appFolder, {
      folderName: 'upd',
      selectedBinaries: ['opt/upd/usr/bin/zeta'],
      selectionFromRecord: true
    })

    expect(result.launchCommand).toBe('/usr/bin/zeta')
    expect(result.selectedBinaries).toEqual(['usr/bin/zeta'])
    expect(recorded.at(-1)?.[6]).toBe('opt/upd')
    expect(recorded.at(-1)?.slice(7)).toEqual([
      'file:opt/upd/usr/bin/alpha',
      'file:opt/upd/usr/bin/zeta'
    ])
  }, 20_000)

  it('maps a stripped record selection onto a stripped two-binary archive and keeps its primary', async () => {
    const alpha = await makeElf(join(tmp, 'alpha'))
    const zeta = await makeElf(join(tmp, 'zeta'))
    const archive = await appFolderArchive('update-strip.tar.gz', [
      { path: 'opt/upd/usr/bin/alpha', content: await readFile(alpha), mode: 0o755 },
      { path: 'opt/upd/usr/bin/zeta', content: await readFile(zeta), mode: 0o755 }
    ])

    const result = await service.installPackage(archive, InstallType.appFolder, {
      folderName: 'upd',
      selectedBinaries: ['usr/bin/zeta'],
      selectionFromRecord: true
    })

    expect(result.launchCommand).toBe('/usr/bin/zeta')
    expect(result.selectedBinaries).toEqual(['usr/bin/zeta'])
  }, 20_000)
})

describe('InstallerService.installPackage appFolder root placement (REQ-072)', () => {
  let service: InstallerService
  let tmp: string
  let root: string
  let appData: string
  let optRoot: string
  let recorded: string[][]
  let rootStagedDesktop: string | null

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'autopacx-appfolder-root-'))
    root = join(tmp, 'fsroot')
    optRoot = join(tmp, 'opt')
    appData = join(tmp, 'appdata')
    await mkdir(root)
    await mkdir(optRoot)
    await mkdir(appData)
    recorded = []
    rootStagedDesktop = null
    service = new InstallerService({
      appSupportDirectory: async () => appData,
      helperInstalled: async () => true,
      appFolderRoot: optRoot,
      rootFilesystemRoot: root
    })
    service.privilegedProcessRunner = async (executable, args) => {
      recorded.push([executable, ...args])
      if (args[1] === 'appfolder-root-install') {
        rootStagedDesktop = await readFile(args[3] ?? '', 'utf8')
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    }
  })

  afterEach(async () => {
    try {
      await chmodRecursive(tmp, 0o755)
      await rm(tmp, { recursive: true, force: true })
    } catch {
      // Best effort cleanup.
    }
  })

  /** The helper verbs recorded by the privileged runner, in call order. */
  function verbs(): string[] {
    return recorded.map((call) => call[2] ?? '')
  }

  /** Resolves the InstallFailure an install threw, or fails the test. */
  async function failureOf(promise: Promise<unknown>): Promise<InstallFailure> {
    try {
      await promise
    } catch (error) {
      if (error instanceof InstallFailure) return error
      throw error
    }
    throw new Error('expected InstallFailure, but the install resolved')
  }

  it('transforms opt/<x> across binaries, record mapping, selectedBinaries and helper argv', async () => {
    const alpha = await makeElf(join(tmp, 'alpha'))
    const zeta = await makeElf(join(tmp, 'zeta'))
    const archive = makeArchive(tmp, 'transform.tar.gz', [
      { path: 'opt/app/usr/bin/alpha', content: await readFile(alpha), mode: 0o755 },
      { path: 'opt/app/usr/bin/zeta', content: await readFile(zeta), mode: 0o755 }
    ])

    const result = await service.installPackage(archive, InstallType.appFolder, {
      folderName: 'app',
      selectedBinaries: ['opt/app/usr/bin/zeta'],
      selectionFromRecord: true
    })

    expect(result.launchCommand).toBe('/usr/bin/zeta')
    expect(result.selectedBinaries).toEqual(['usr/bin/zeta'])
    const argv = recorded.at(-1)
    expect(argv?.slice(0, 3)).toEqual(['pkexec', HELPER, 'appfolder-root-install'])
    expect(argv?.[5]).toBe('/usr/share/applications/app.desktop')
    expect(argv?.[6]).toBe('opt/app')
    expect(argv?.slice(7)).toEqual([
      'file:opt/app/usr/bin/alpha',
      'file:opt/app/usr/bin/zeta'
    ])
  }, 20_000)

  it('produces the same launchCommand and selectedBinaries for a triggering ZIP and tar', async () => {
    const tool = await makeElf(join(tmp, 'parity'))
    const entries: ArchiveEntry[] = [
      { path: 'usr/bin/parity', content: await readFile(tool), mode: 0o755 }
    ]
    const tarArchive = makeArchive(tmp, 'parity-tar.tar.gz', entries)
    const zipArchive = makeArchive(tmp, 'parity.zip', entries, 'zip')

    const tarResult = await service.installPackage(tarArchive, InstallType.appFolder, {
      folderName: 'parity'
    })
    const zipResult = await service.installPackage(zipArchive, InstallType.appFolder, {
      folderName: 'parity'
    })

    expect(tarResult.launchCommand).toBe('/usr/bin/parity')
    expect(zipResult.launchCommand).toBe(tarResult.launchCommand)
    expect(zipResult.selectedBinaries).toEqual(tarResult.selectedBinaries)
    expect(zipResult.selectedBinaries).toEqual(['usr/bin/parity'])
  }, 20_000)

  it('derives the same opt/foo strip and root argv for a tar and a zip carrying opt/foo/usr/bin/bar', async () => {
    const tool = await makeElf(join(tmp, 'bar'))
    const entries: ArchiveEntry[] = [
      { path: 'opt/foo/usr/bin/bar', content: await readFile(tool), mode: 0o755 },
      { path: 'opt/foo/usr/share/foo/data.txt', content: Buffer.from('data'), mode: 0o644 }
    ]
    for (const [name, format] of [
      ['root-foo.tar.gz', 'tar.gz'],
      ['root-foo.zip', 'zip']
    ] as const) {
      recorded.length = 0
      const archive = makeArchive(tmp, name, entries, format)
      const result = await service.installPackage(archive, InstallType.appFolder, {
        folderName: 'foo'
      })

      expect(result.launchCommand, format).toBe('/usr/bin/bar')
      expect(result.selectedBinaries, format).toEqual(['usr/bin/bar'])
      expect(result.linkPaths, format).toEqual([])
      expect(result.installedManifest, format).toEqual([
        { path: '/usr/bin/bar', kind: 'file' },
        { path: '/usr/share/applications/foo.desktop', kind: 'file' },
        { path: '/usr/share/foo/data.txt', kind: 'file' }
      ])
      const argv = recorded.at(-1)
      expect(argv?.slice(0, 3), format).toEqual(['pkexec', HELPER, 'appfolder-root-install'])
      expect(argv?.[6], format).toBe('opt/foo')
      expect(argv?.slice(7), format).toEqual([
        'file:opt/foo/usr/bin/bar',
        'file:opt/foo/usr/share/foo/data.txt'
      ])
    }
  }, 20_000)

  it('returns a root-placed InstallResult with no installType override', async () => {
    const tool = await makeElf(join(tmp, 'plain'))
    const archive = makeArchive(tmp, 'plain.tar.gz', [
      { path: 'usr/bin/plain', content: await readFile(tool), mode: 0o755 }
    ])

    const result = await service.installPackage(archive, InstallType.appFolder, {
      folderName: 'plain'
    })

    expect(Object.prototype.hasOwnProperty.call(result, 'installType')).toBe(false)
    expect(Object.keys(result).some((key) => key.includes('install_type'))).toBe(false)
    expect(result.launchCommand).toBe('/usr/bin/plain')
  }, 20_000)

  it('removes a stale legacy /opt tree before placing the root layout', async () => {
    const tool = await makeElf(join(tmp, 'switched'))
    const archive = makeArchive(tmp, 'legacy-to-root.tar.gz', [
      { path: 'usr/bin/switched', content: await readFile(tool), mode: 0o755 }
    ])

    const result = await service.installPackage(archive, InstallType.appFolder, {
      folderName: 'switched',
      previousManifest: [],
      previousManifestIncomplete: false,
      previousTargetPath: '/opt/switched',
      previousLaunchCommand: '/opt/switched/bin/switched',
      previousLinkPaths: ['/usr/bin/switched']
    })

    expect(verbs()).toEqual(['appfolder-remove', 'appfolder-root-install'])
    expect(recorded[0]?.slice(3)).toEqual([
      '/opt/switched',
      '/usr/share/applications/switched.desktop',
      '/usr/bin/switched'
    ])
    expect(result.launchCommand).toBe('/usr/bin/switched')
  }, 20_000)

  it('removes a stale root manifest with kind-prefixed argv before placing the legacy layout', async () => {
    const tool = await makeElf(join(tmp, 'switched'))
    const archive = makeArchive(tmp, 'root-to-legacy.tar.gz', [
      { path: 'bin/switched', content: await readFile(tool), mode: 0o755 }
    ])

    const result = await service.installPackage(archive, InstallType.appFolder, {
      folderName: 'switched',
      previousManifest: [
        { path: '/usr/bin/switched', kind: 'file' },
        { path: '/usr/share/applications/switched.desktop', kind: 'file' }
      ],
      previousManifestIncomplete: false,
      previousTargetPath: '/opt/switched',
      previousLaunchCommand: '/usr/bin/switched',
      previousCreatedDirs: ['/usr/share/applications/switched']
    })

    expect(verbs()).toEqual(['appfolder-root-remove', 'appfolder-install'])
    expect(recorded[0]?.slice(3)).toEqual([
      'file:/usr/bin/switched',
      'file:/usr/share/applications/switched.desktop',
      'dir:/usr/share/applications/switched'
    ])
    expect(result.launchCommand).toBe(`${optRoot}/switched/bin/switched`)
  }, 20_000)

  it('replays the same cleanup then placement after a failed root-install', async () => {
    const tool = await makeElf(join(tmp, 'crashed'))
    const archive = makeArchive(tmp, 'crash.tar.gz', [
      { path: 'usr/bin/crashed', content: await readFile(tool), mode: 0o755 }
    ])
    const previous = {
      folderName: 'crashed',
      previousManifest: [],
      previousManifestIncomplete: false,
      previousTargetPath: '/opt/crashed',
      previousLaunchCommand: '/opt/crashed/bin/crashed',
      previousLinkPaths: ['/usr/bin/crashed']
    }
    let failPlacement = true
    service.privilegedProcessRunner = async (executable, args) => {
      recorded.push([executable, ...args])
      if (args[1] === 'appfolder-root-install' && failPlacement) {
        return { exitCode: 1, stdout: '', stderr: 'placement failed' }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    const failure = await failureOf(
      service.installPackage(archive, InstallType.appFolder, previous)
    )

    expect(failure.message).toMatch(/Command failed/)
    expect(verbs()).toEqual(['appfolder-remove', 'appfolder-root-install'])
    expect(await exists(archive)).toBe(true)
    const firstCleanup = recorded[0]
    const firstPlacement = recorded[1]

    failPlacement = false
    recorded.length = 0
    const result = await service.installPackage(archive, InstallType.appFolder, previous)

    expect(verbs()).toEqual(['appfolder-remove', 'appfolder-root-install'])
    expect(recorded[0]).toEqual(firstCleanup)
    expect(recorded[1]?.slice(0, 4)).toEqual(firstPlacement?.slice(0, 4))
    expect(recorded[1]?.slice(5)).toEqual(firstPlacement?.slice(5))
    expect(result.launchCommand).toBe('/usr/bin/crashed')
  }, 20_000)

  it('keeps the byte-identical legacy argv for a non-trigger archive', async () => {
    const tool = await makeElf(join(tmp, 'legacy'))
    const archive = makeArchive(tmp, 'legacy.tar.gz', [
      { path: 'bin/legacy', content: await readFile(tool), mode: 0o755 }
    ])
    let stagedSrc = ''
    service.privilegedProcessRunner = async (executable, args) => {
      recorded.push([executable, ...args])
      if (args[1] === 'appfolder-install') stagedSrc = args[4] ?? ''
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    const result = await service.installPackage(archive, InstallType.appFolder, {
      folderName: 'legacy'
    })

    expect(result).toEqual({
      launchCommand: `${optRoot}/legacy/bin/legacy`,
      packageName: null,
      selectedBinaries: ['bin/legacy'],
      linkPaths: ['/usr/bin/legacy']
    })
    expect(recorded).toEqual([
      [
        'pkexec',
        HELPER,
        'appfolder-install',
        archive,
        `${optRoot}/legacy`,
        stagedSrc,
        '/usr/share/applications/legacy.desktop',
        '',
        'bin/legacy',
        '/usr/bin/legacy'
      ]
    ])
  }, 20_000)

  it('stages the root desktop Exec at /<primary> %U for bare and wrapped archives', async () => {
    const bareTool = await makeElf(join(tmp, 'bare'))
    const bareArchive = makeArchive(tmp, 'desktop-bare.tar.gz', [
      { path: 'usr/bin/bare', content: await readFile(bareTool), mode: 0o755 }
    ])

    await service.installPackage(bareArchive, InstallType.appFolder, { folderName: 'bare' })
    expect(rootStagedDesktop).toContain('Exec=/usr/bin/bare %U')

    const wrappedTool = await makeElf(join(tmp, 'wrapped'))
    const shipped = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Wrapped',
      'Exec=old %F',
      ''
    ].join('\n')
    const wrappedArchive = makeArchive(tmp, 'desktop-wrapped.tar.gz', [
      { path: 'opt/pkg/usr/bin/wrapped', content: await readFile(wrappedTool), mode: 0o755 },
      { path: 'opt/pkg/usr/share/doc/wrapped.desktop', content: shipped, mode: 0o644 }
    ])

    await service.installPackage(wrappedArchive, InstallType.appFolder, { folderName: 'wrapped' })
    expect(rootStagedDesktop).toBe(
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Wrapped',
        'Exec=/usr/bin/wrapped %U',
        ''
      ].join('\n')
    )
  }, 20_000)

  it('returns linkPaths=[] for root placement while legacy keeps /usr/bin/<folderName>', async () => {
    const rootTool = await makeElf(join(tmp, 'rootlinks'))
    const rootArchive = makeArchive(tmp, 'rootlinks.tar.gz', [
      { path: 'usr/bin/rootlinks', content: await readFile(rootTool), mode: 0o755 }
    ])

    const rootResult = await service.installPackage(rootArchive, InstallType.appFolder, {
      folderName: 'rootlinks'
    })
    expect(rootResult.linkPaths).toEqual([])

    const legacyTool = await makeElf(join(tmp, 'legacylinks'))
    const legacyArchive = makeArchive(tmp, 'legacylinks.tar.gz', [
      { path: 'bin/legacylinks', content: await readFile(legacyTool), mode: 0o755 }
    ])

    const legacyResult = await service.installPackage(legacyArchive, InstallType.appFolder, {
      folderName: 'legacylinks'
    })
    expect(legacyResult.linkPaths).toEqual(['/usr/bin/legacylinks'])
  }, 20_000)

  it('refuses sibling members outside the root-placement roots before any privileged call', async () => {
    const tool = await makeElf(join(tmp, 'siblings'))
    const archive = makeArchive(tmp, 'siblings.tar.gz', [
      { path: 'usr/bin/siblings', content: await readFile(tool), mode: 0o755 },
      { path: 'bin/x', content: 'sibling', mode: 0o644 },
      { path: 'etc/y', content: 'sibling', mode: 0o644 }
    ])

    const failure = await failureOf(
      service.installPackage(archive, InstallType.appFolder, { folderName: 'siblings' })
    )

    expect(failure.code).toBe('COLLISION_OUTSIDE_ROOTS')
    expect(failure.collisions).toEqual([
      { path: '/bin/x', reason: 'COLLISION_OUTSIDE_ROOTS' },
      { path: '/etc/y', reason: 'COLLISION_OUTSIDE_ROOTS' }
    ])
    expect(failure.message).toContain('/bin/x')
    expect(failure.message).toContain('/etc/y')
    expect(recorded).toEqual([])
    expect(await exists(archive)).toBe(true)
  }, 20_000)

  it('excludes a symlink member from traversal and drops it from the copied members', async () => {
    const tool = await makeElf(join(tmp, 'symtool'))
    const archive = makeArchive(tmp, 'symlinked.tar.gz', [
      { path: 'usr/bin/symtool', content: await readFile(tool), mode: 0o755 },
      { path: 'usr/bin/alias', content: '', type: '2', linkname: 'symtool' }
    ])

    const result = await service.installPackage(archive, InstallType.appFolder, {
      folderName: 'symtool'
    })

    expect(result.launchCommand).toBe('/usr/bin/symtool')
    expect(result.selectedBinaries).toEqual(['usr/bin/symtool'])
    const argv = recorded.at(-1)
    expect(argv?.slice(7)).toEqual(['file:usr/bin/symtool'])
    expect(result.installedManifest).toEqual([
      { path: '/usr/bin/symtool', kind: 'file' },
      { path: '/usr/share/applications/symtool.desktop', kind: 'file' }
    ])
  }, 20_000)

  it('classifies the previous layout with the pinned truth table', async () => {
    const tool = await makeElf(join(tmp, 'truth'))
    const binary = await readFile(tool)

    // prevIsRoot: a non-empty manifest means the previous layout was root-placed.
    {
      const archive = makeArchive(tmp, 'truth-root.tar.gz', [
        { path: 'bin/truth', content: binary, mode: 0o755 }
      ])
      await service.installPackage(archive, InstallType.appFolder, {
        folderName: 'truth-root',
        previousManifest: [
          { path: '/usr/bin/truth-root', kind: 'file' },
          { path: '/usr/share/applications/truth-root.desktop', kind: 'file' }
        ],
        previousManifestIncomplete: false,
        previousTargetPath: '/opt/truth-root',
        previousLaunchCommand: '/usr/bin/truth-root'
      })
      expect(verbs()).toEqual(['appfolder-root-remove', 'appfolder-install'])
    }

    // prevIsLegacy: empty complete manifest + anchor (+ /opt launch or null launch).
    for (const [name, launchCommand] of [
      ['truth-legacy', '/opt/truth-legacy/bin/truth'],
      ['truth-null', null]
    ] as const) {
      recorded.length = 0
      const archive = makeArchive(tmp, `${name}.tar.gz`, [
        { path: 'bin/truth', content: binary, mode: 0o755 }
      ])
      await service.installPackage(archive, InstallType.appFolder, {
        folderName: name,
        previousManifest: [],
        previousManifestIncomplete: false,
        previousTargetPath: `/opt/${name}`,
        previousLaunchCommand: launchCommand
      })
      expect(verbs(), name).toEqual(['appfolder-install'])
    }

    // Root-shaped records without a complete manifest refuse before any argv.
    const refusals = [
      {
        label: 'empty manifest with root launchCommand',
        previousManifest: [] as readonly InstalledManifestEntry[],
        previousManifestIncomplete: false,
        previousTargetPath: '/opt/truth-refuse',
        previousLaunchCommand: '/usr/bin/truth-refuse'
      },
      {
        label: 'null launchCommand with a non-/opt anchor',
        previousManifest: [] as readonly InstalledManifestEntry[],
        previousManifestIncomplete: false,
        previousTargetPath: '/srv/truth-refuse',
        previousLaunchCommand: null
      },
      {
        label: 'empty incomplete manifest',
        previousManifest: [] as readonly InstalledManifestEntry[],
        previousManifestIncomplete: true,
        previousTargetPath: '/opt/truth-refuse',
        previousLaunchCommand: '/opt/truth-refuse/bin/truth'
      },
      {
        label: 'non-empty incomplete manifest',
        previousManifest: [{ path: '/usr/bin/truth-refuse', kind: 'file' }] as readonly InstalledManifestEntry[],
        previousManifestIncomplete: true,
        previousTargetPath: '/opt/truth-refuse',
        previousLaunchCommand: '/usr/bin/truth-refuse'
      }
    ]
    for (const row of refusals) {
      recorded.length = 0
      const archive = makeArchive(
        tmp,
        `truth-refuse-${row.label.replaceAll(/[^A-Za-z0-9]+/g, '-')}.tar.gz`,
        [{ path: 'bin/truth', content: binary, mode: 0o755 }]
      )
      const failure = await failureOf(
        service.installPackage(archive, InstallType.appFolder, {
          folderName: 'truth-refuse',
          previousManifest: row.previousManifest,
          previousManifestIncomplete: row.previousManifestIncomplete,
          previousTargetPath: row.previousTargetPath,
          previousLaunchCommand: row.previousLaunchCommand
        })
      )
      expect(failure, row.label).toBeInstanceOf(InstallFailure)
      expect(recorded, row.label).toEqual([])
      expect(await exists(archive), row.label).toBe(true)
    }
  }, 20_000)
})

describe('InstallerService.installPackage appFolder collision preflight (Q-ROOT-5)', () => {
  let service: InstallerService
  let tmp: string
  let root: string
  let optRoot: string
  let recorded: string[][]

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'autopacx-appfolder-collision-'))
    root = join(tmp, 'fsroot')
    optRoot = join(tmp, 'opt')
    await mkdir(join(tmp, 'appdata'))
    await mkdir(optRoot)
    recorded = []
    service = new InstallerService({
      appSupportDirectory: async () => join(tmp, 'appdata'),
      helperInstalled: async () => true,
      appFolderRoot: optRoot,
      rootFilesystemRoot: root
    })
    service.privilegedProcessRunner = async (executable, args) => {
      recorded.push([executable, ...args])
      return { exitCode: 0, stdout: '', stderr: '' }
    }
  })

  afterEach(async () => {
    try {
      await chmodRecursive(tmp, 0o755)
      await rm(tmp, { recursive: true, force: true })
    } catch {
      // Best effort cleanup.
    }
  })

  function manifestEntry(path: string): InstalledManifestEntry {
    return { path, kind: 'file' }
  }

  async function rootArchive(name: string, entries: readonly ArchiveEntry[]): Promise<string> {
    return makeArchive(tmp, name, entries)
  }

  async function captureInstallFailure(promise: Promise<unknown>): Promise<InstallFailure> {
    try {
      await promise
    } catch (error) {
      if (error instanceof InstallFailure) return error
      throw error
    }
    throw new Error('expected InstallFailure, but the install resolved')
  }

  const noManifests = async () => ({
    own: [] as InstalledManifestEntry[],
    all: [] as InstalledManifestEntry[][]
  })

  async function stageTarget(relativePath: string, content = 'foreign'): Promise<string> {
    const physical = join(root, relativePath)
    await mkdir(dirname(physical), { recursive: true })
    await writeFile(physical, content)
    return physical
  }

  it('refuses with COLLISION_SYSTEM_PATH when isFileOwnedByPackage owns the target file', async () => {
    const tool = await makeElf(join(tmp, 'owned-tool'))
    const archive = await rootArchive('owned.tar.gz', [
      { path: 'usr/bin/owned-tool', content: await readFile(tool), mode: 0o755 }
    ])
    const owned = vi
      .spyOn(InstallLocationResolver, 'isFileOwnedByPackage')
      .mockImplementation(async (candidate) => candidate === '/usr/bin/owned-tool')
    try {
      const failure = await captureInstallFailure(
        service.installPackage(archive, InstallType.appFolder, {
          folderName: 'owned-tool',
          manifestProvider: noManifests
        })
      )

      expect(failure.code).toBe('COLLISION_SYSTEM_PATH')
      expect(failure.collisions).toEqual([
        { path: '/usr/bin/owned-tool', reason: 'COLLISION_SYSTEM_PATH' }
      ])
      expect(recorded).toEqual([])
      expect(await exists(archive)).toBe(true)
    } finally {
      owned.mockRestore()
    }
  }, 20_000)

  it('refuses with COLLISION_CROSS_APP when another app manifest tracks the target', async () => {
    const tool = await makeElf(join(tmp, 'cross-tool'))
    const archive = await rootArchive('cross.tar.gz', [
      { path: 'usr/bin/cross-tool', content: await readFile(tool), mode: 0o755 }
    ])

    const failure = await captureInstallFailure(
      service.installPackage(archive, InstallType.appFolder, {
        folderName: 'cross-tool',
        manifestProvider: async () => ({
          own: [],
          all: [[manifestEntry('/usr/bin/cross-tool')]]
        })
      })
    )

    expect(failure.code).toBe('COLLISION_CROSS_APP')
    expect(failure.collisions).toEqual([
      { path: '/usr/bin/cross-tool', reason: 'COLLISION_CROSS_APP' }
    ])
    expect(recorded).toEqual([])
  }, 20_000)

  it('refuses with COLLISION_PROTECTED_PATH for /usr/lib/autopacx/* targets', async () => {
    const tool = await makeElf(join(tmp, 'protected-tool'))
    const archive = await rootArchive('protected.tar.gz', [
      { path: 'usr/bin/protected-tool', content: await readFile(tool), mode: 0o755 },
      { path: 'usr/lib/autopacx/pwn', content: 'payload', mode: 0o644 }
    ])

    const failure = await captureInstallFailure(
      service.installPackage(archive, InstallType.appFolder, {
        folderName: 'protected-tool',
        manifestProvider: noManifests
      })
    )

    expect(failure.code).toBe('COLLISION_PROTECTED_PATH')
    expect(failure.collisions).toContainEqual({
      path: '/usr/lib/autopacx/pwn',
      reason: 'COLLISION_PROTECTED_PATH'
    })
    expect(recorded).toEqual([])
  }, 20_000)

  it('allows missing targets and targets present in manifestProvider.own', async () => {
    const missing = await makeElf(join(tmp, 'missing-tool'))
    const missingArchive = await rootArchive('missing.tar.gz', [
      { path: 'usr/bin/missing-tool', content: await readFile(missing), mode: 0o755 }
    ])

    const missingResult = await service.installPackage(missingArchive, InstallType.appFolder, {
      folderName: 'missing-tool',
      manifestProvider: noManifests
    })
    expect(missingResult.launchCommand).toContain('missing-tool')
    expect(recorded.at(-1)?.slice(0, 3)).toEqual(['pkexec', HELPER, 'appfolder-root-install'])

    // A pre-existing untracked file is allowed only because this app's own
    // manifest tracks it (the update-path overwrite rule).
    await stageTarget('usr/bin/own-tool', 'previous-version')
    const own = await makeElf(join(tmp, 'own-tool'))
    const ownArchive = await rootArchive('own.tar.gz', [
      { path: 'usr/bin/own-tool', content: await readFile(own), mode: 0o755 }
    ])

    const ownResult = await service.installPackage(ownArchive, InstallType.appFolder, {
      folderName: 'own-tool',
      manifestProvider: async () => ({
        own: [manifestEntry('/usr/bin/own-tool')],
        all: [[manifestEntry('/usr/bin/own-tool')]]
      })
    })
    expect(ownResult.selectedBinaries).toEqual(['usr/bin/own-tool'])
    expect(recorded).toHaveLength(2)
  }, 20_000)

  it('refuses an untracked regular file with COLLISION_UNTRACKED_PATH by default and proceeds with overwriteUntracked', async () => {
    await stageTarget('usr/bin/untracked-tool', 'foreign-bytes')
    const tool = await makeElf(join(tmp, 'untracked-tool'))
    const archive = await rootArchive('untracked.tar.gz', [
      { path: 'usr/bin/untracked-tool', content: await readFile(tool), mode: 0o755 }
    ])

    const failure = await captureInstallFailure(
      service.installPackage(archive, InstallType.appFolder, {
        folderName: 'untracked-tool',
        manifestProvider: noManifests
      })
    )

    expect(failure.code).toBe('COLLISION_UNTRACKED_PATH')
    expect(failure.collisions).toEqual([
      { path: '/usr/bin/untracked-tool', reason: 'COLLISION_UNTRACKED_PATH' }
    ])
    expect(recorded).toEqual([])
    expect(await exists(archive)).toBe(true)

    const result = await service.installPackage(archive, InstallType.appFolder, {
      folderName: 'untracked-tool',
      manifestProvider: noManifests,
      overwriteUntracked: true
    })
    expect(result.launchCommand).toContain('untracked-tool')
    expect(recorded).toHaveLength(1)
  }, 20_000)

  it('compares paths case-sensitively: Foo does not track foo and different-app Foo does not block foo', async () => {
    await stageTarget('usr/bin/foo', 'untracked-lowercase')
    const tool = await makeElf(join(tmp, 'foo'))
    const archive = await rootArchive('foo-case.tar.gz', [
      { path: 'usr/bin/foo', content: await readFile(tool), mode: 0o755 }
    ])

    const failure = await captureInstallFailure(
      service.installPackage(archive, InstallType.appFolder, {
        folderName: 'foo',
        manifestProvider: async () => ({
          own: [manifestEntry('/usr/bin/Foo')],
          all: [[manifestEntry('/usr/bin/Foo')]]
        })
      })
    )
    expect(failure.code).toBe('COLLISION_UNTRACKED_PATH')
    expect(failure.collisions).toEqual([
      { path: '/usr/bin/foo', reason: 'COLLISION_UNTRACKED_PATH' }
    ])
    expect(recorded).toEqual([])

    const upperTool = await makeElf(join(tmp, 'bar'))
    const upperArchive = await rootArchive('bar-case.tar.gz', [
      { path: 'usr/bin/bar', content: await readFile(upperTool), mode: 0o755 }
    ])
    const result = await service.installPackage(upperArchive, InstallType.appFolder, {
      folderName: 'bar',
      manifestProvider: async () => ({
        own: [],
        all: [[manifestEntry('/usr/bin/Bar')]]
      })
    })
    expect(result.selectedBinaries).toEqual(['usr/bin/bar'])
    expect(recorded).toHaveLength(1)
  }, 20_000)

  it('names every refused path in the InstallFailure message and collisions list', async () => {
    await stageTarget('usr/bin/first', 'foreign-bytes')
    const tool = await makeElf(join(tmp, 'first'))
    const archive = await rootArchive('multi-collision.tar.gz', [
      { path: 'usr/bin/first', content: await readFile(tool), mode: 0o755 },
      { path: 'usr/lib/autopacx/second', content: 'payload', mode: 0o644 }
    ])

    const failure = await captureInstallFailure(
      service.installPackage(archive, InstallType.appFolder, {
        folderName: 'first',
        manifestProvider: noManifests
      })
    )

    expect(failure.collisions.map((collision) => collision.path).sort()).toEqual([
      '/usr/bin/first',
      '/usr/lib/autopacx/second'
    ])
    expect(failure.message).toContain('/usr/bin/first')
    expect(failure.message).toContain('/usr/lib/autopacx/second')
    expect(recorded).toEqual([])
  }, 20_000)
})

describe('InstallerService.installPackage appFolder managed destination', () => {
  let service: InstallerService
  let tmp: string
  let optRoot: string
  let recorded: string[][]

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'autopacx-appfolder-managed-'))
    optRoot = join(tmp, 'opt')
    await mkdir(optRoot)
    await mkdir(join(tmp, 'appdata'))
    recorded = []
    service = new InstallerService({
      appSupportDirectory: async () => join(tmp, 'appdata'),
      helperInstalled: async () => true,
      // Stage `/opt` inside the temp tree so a pre-existing destination can be
      // created without root; production keeps the real `/opt`.
      appFolderRoot: optRoot
    })
    service.privilegedProcessRunner = async (executable, args) => {
      recorded.push([executable, ...args])
      return { exitCode: 0, stdout: '', stderr: '' }
    }
  })

  afterEach(async () => {
    try {
      await chmodRecursive(tmp, 0o755)
      await rm(tmp, { recursive: true, force: true })
    } catch {
      // Best effort cleanup.
    }
  })

  async function appFolderArchive(name: string, entries: readonly ArchiveEntry[]): Promise<string> {
    return makeArchive(tmp, name, entries)
  }

  it('refuses a pre-existing destination that AutoPacX did not install, before any privileged call', async () => {
    const tool = await makeElf(join(tmp, 'app-bin'))
    const archive = await appFolderArchive('foreign.tar.gz', [
      { path: 'bin/app', content: await readFile(tool), mode: 0o755 }
    ])
    await mkdir(join(optRoot, 'foreign'))

    await expect(
      service.installPackage(archive, InstallType.appFolder, { folderName: 'foreign' })
    ).rejects.toBeInstanceOf(InstallFailure)

    expect(recorded).toEqual([])
    // The download is not consumed: nothing was extracted or installed.
    expect(await exists(archive)).toBe(true)
  }, 20_000)

  it('allows a pre-existing destination carrying the AutoPacX ownership marker', async () => {
    const tool = await makeElf(join(tmp, 'app-bin'))
    const archive = await appFolderArchive('mine.tar.gz', [
      { path: 'bin/app', content: await readFile(tool), mode: 0o755 }
    ])
    const destDir = join(optRoot, 'mine')
    await mkdir(destDir)
    await writeFile(join(destDir, APP_FOLDER_MARKER), '')

    const result = await service.installPackage(archive, InstallType.appFolder, {
      folderName: 'mine'
    })

    expect(result.launchCommand).toBe(`${destDir}/bin/app`)
    expect(recorded).toHaveLength(1)
    expect(recorded[0]?.slice(0, 3)).toEqual(['pkexec', HELPER, 'appfolder-install'])
  }, 20_000)

  it('refuses a symlinked destination whose target looks AutoPacX-owned', async () => {
    // `/opt/<name>` as a symlink names some other tree. A marker planted there
    // (or a package-owned target) must not make the link itself look owned:
    // the managed check has to inspect the entry, never what it points at.
    const tool = await makeElf(join(tmp, 'app-bin'))
    const archive = await appFolderArchive('linked.tar.gz', [
      { path: 'bin/app', content: await readFile(tool), mode: 0o755 }
    ])
    const elsewhere = join(tmp, 'elsewhere')
    await mkdir(elsewhere)
    await writeFile(join(elsewhere, APP_FOLDER_MARKER), '')
    await symlink(elsewhere, join(optRoot, 'linked'), 'dir')

    await expect(
      service.installPackage(archive, InstallType.appFolder, { folderName: 'linked' })
    ).rejects.toBeInstanceOf(InstallFailure)

    expect(recorded).toEqual([])
    expect(await exists(archive)).toBe(true)
  }, 20_000)
})

describe('InstallerService.uninstallPackage appFolder', () => {
  let service: InstallerService
  let tmp: string
  let appData: string
  let recorded: string[][]

  function appFolderApp(init: {
    launchCommand?: string | null
    targetPath?: string | null
    linkPaths?: string[]
    selectedBinaries?: string[]
    installedManifest?: InstalledManifestEntry[]
    createdDirs?: string[]
    manifestIncomplete?: boolean
  }): TrackedApp {
    return new TrackedApp({
      repoOwner: 'owner',
      repoName: 'my-app',
      displayName: 'My App',
      installType: InstallType.appFolder,
      launchCommand: init.launchCommand ?? null,
      targetPath: init.targetPath ?? null,
      linkPaths: init.linkPaths,
      selectedBinaries: init.selectedBinaries,
      installedManifest: init.installedManifest,
      createdDirs: init.createdDirs,
      manifestIncomplete: init.manifestIncomplete,
      createdAt: new Date(2024, 0, 1)
    })
  }

  /** Resolves the InstallFailure an uninstall threw, or fails the test. */
  async function refusalOf(promise: Promise<unknown>): Promise<InstallFailure> {
    try {
      await promise
    } catch (error) {
      if (error instanceof InstallFailure) return error
      throw error
    }
    throw new Error('expected InstallFailure, but the uninstall resolved')
  }

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'autopacx-appfolder-uninstall-'))
    appData = join(tmp, 'appdata')
    await mkdir(appData)
    recorded = []
    service = new InstallerService({
      appSupportDirectory: async () => appData,
      helperInstalled: async () => true
    })
    service.privilegedProcessRunner = async (executable, args) => {
      recorded.push([executable, ...args])
      return { exitCode: 0, stdout: '', stderr: '' }
    }
  })

  afterEach(async () => {
    try {
      await chmodRecursive(tmp, 0o755)
      await rm(tmp, { recursive: true, force: true })
    } catch {
      // Best effort cleanup.
    }
  })

  it('removes the folder, desktop entry and primary symlink recorded by the install', async () => {
    // Shaped exactly as AppService persists an appFolder install: the /opt
    // folder root in targetPath, the launcher under it, the linked binaries.
    await service.uninstallPackage(
      appFolderApp({ targetPath: '/opt/my-app', launchCommand: '/opt/my-app/bin/my-app' })
    )

    expect(recorded).toEqual([
      [
        'pkexec',
        HELPER,
        'appfolder-remove',
        '/opt/my-app',
        '/usr/share/applications/my-app.desktop',
        '/usr/bin/my-app'
      ]
    ])
  }, 20_000)

  it('removes a legacy nested install through the unchanged appfolder-remove argv', async () => {
    await service.uninstallPackage(
      appFolderApp({
        targetPath: '/opt/my-app',
        launchCommand: '/opt/my-app/opt/my-app/usr/bin/my-app',
        linkPaths: ['/usr/bin/my-app']
      })
    )

    expect(recorded).toEqual([
      [
        'pkexec',
        HELPER,
        'appfolder-remove',
        '/opt/my-app',
        '/usr/share/applications/my-app.desktop',
        '/usr/bin/my-app'
      ]
    ])
  }, 20_000)

  it('derives the folder from targetPath and tolerates already-missing files', async () => {
    await expect(
      service.uninstallPackage(appFolderApp({ targetPath: '/opt/my-app' }))
    ).resolves.toBeUndefined()

    expect(recorded.at(-1)?.slice(2)).toEqual([
      'appfolder-remove',
      '/opt/my-app',
      '/usr/share/applications/my-app.desktop',
      '/usr/bin/my-app'
    ])
  }, 20_000)

  it('passes every persisted link path verbatim, so extra multi-binary links are removed', async () => {
    // A 3-binary install created three links: the primary folder link plus one
    // per extra binary. Only the primary is derivable from the record, so the
    // full list is what was persisted at install time (r1-critical fix).
    await service.uninstallPackage(
      appFolderApp({
        targetPath: '/opt/multi',
        launchCommand: '/opt/multi/bin/a',
        linkPaths: ['/usr/bin/multi', '/usr/bin/b', '/usr/bin/c']
      })
    )

    expect(recorded.at(-1)?.slice(2)).toEqual([
      'appfolder-remove',
      '/opt/multi',
      '/usr/share/applications/multi.desktop',
      '/usr/bin/multi',
      '/usr/bin/b',
      '/usr/bin/c'
    ])
  }, 20_000)

  it('refuses a manifest-less appFolder record with no stored path and makes no privileged call', async () => {
    const failure = await refusalOf(service.uninstallPackage(appFolderApp({})))

    expect(failure.code).toBe('MANIFEST_MISSING')
    expect(failure.message).toContain('manual')
    expect(recorded).toEqual([])
  })

  it('never derives the folder from the launch command when targetPath is unset', async () => {
    // T10: the record's targetPath is the ONLY source. A row persisted before
    // targetPath was stored must fail loudly rather than silently remove a
    // folder guessed from the launch command.
    await expect(
      service.uninstallPackage(appFolderApp({ launchCommand: '/opt/my-app/bin/my-app' }))
    ).rejects.toThrow('Cannot uninstall this app: no installed path is stored for this app.')

    expect(recorded).toEqual([])
  })

  it('refuses a targetPath that is not an /opt anchor and makes no privileged call', async () => {
    const failure = await refusalOf(
      service.uninstallPackage(appFolderApp({ targetPath: '/usr/local/bin/tool' }))
    )

    expect(failure.code).toBe('MANIFEST_MISSING')
    expect(failure.message).toContain('manifest is missing')
    expect(recorded).toEqual([])
  })

  it('removes a root-placed app with kind-prefixed argv from its manifest, created dirs and desktop entry', async () => {
    await service.uninstallPackage(
      appFolderApp({
        targetPath: '/opt/my-app',
        launchCommand: '/usr/bin/my-app',
        selectedBinaries: ['usr/bin/my-app'],
        installedManifest: [
          { path: '/usr/bin/my-app', kind: 'file' },
          { path: '/usr/lib/my-app/lib.so', kind: 'file' },
          { path: '/usr/bin/my-app-cli', kind: 'link', symlinkTarget: '/usr/bin/my-app' }
        ],
        createdDirs: [
          '/usr/lib/my-app',
          '/usr/share/my-app/icons/deep',
          '/usr/share/my-app/icons'
        ]
      })
    )

    expect(recorded).toEqual([
      [
        'pkexec',
        HELPER,
        'appfolder-root-remove',
        'file:/usr/bin/my-app',
        'file:/usr/lib/my-app/lib.so',
        'file:/usr/share/applications/my-app.desktop',
        'link:/usr/bin/my-app-cli',
        'dir:/usr/share/my-app/icons/deep',
        'dir:/usr/share/my-app/icons',
        'dir:/usr/lib/my-app'
      ]
    ])
    expect(recorded.some((call) => call.includes('appfolder-remove'))).toBe(false)
  }, 20_000)

  it('refuses a root-placed record with an empty manifest, naming manual cleanup paths and making no privileged call', async () => {
    const failure = await refusalOf(
      service.uninstallPackage(
        appFolderApp({
          targetPath: '/opt/my-app',
          launchCommand: '/usr/bin/my-app --flag',
          selectedBinaries: ['usr/bin/my-app', 'usr/lib/my-app/helper'],
          installedManifest: []
        })
      )
    )

    expect(failure.code).toBe('MANIFEST_MISSING')
    expect(failure.message).toContain('/usr/bin/my-app')
    expect(failure.message).toContain('/usr/lib/my-app/helper')
    expect(recorded).toEqual([])
  })

  it('refuses a manifest with a dropped corrupt entry instead of removing the valid subset', async () => {
    const hydrated = TrackedApp.fromMap({
      repo_owner: 'owner',
      repo_name: 'my-app',
      display_name: 'My App',
      install_type: 'appFolder',
      launch_command: '/usr/bin/my-app',
      target_path: '/opt/my-app',
      created_at: '2024-01-01T00:00:00.000Z',
      selected_binaries: ['usr/bin/my-app'],
      installed_manifest: [
        { path: '/usr/bin/my-app', kind: 'file' },
        { path: 'relative/corrupt', kind: 'file' }
      ]
    })

    expect(hydrated.manifestIncomplete).toBe(true)
    expect(hydrated.installedManifest).toEqual([{ path: '/usr/bin/my-app', kind: 'file' }])
    expect(TrackedApp.fromMap(hydrated.toMap()).manifestIncomplete).toBe(true)

    const failure = await refusalOf(service.uninstallPackage(hydrated))

    expect(failure.code).toBe('MANIFEST_MISSING')
    expect(failure.message).toContain('incomplete')
    expect(recorded).toEqual([])
  })

  it('branches on the manifest truth table, including null launchCommand and incomplete flags', async () => {
    const rows: readonly {
      label: string
      launchCommand: string | null
      targetPath: string | null
      manifest: InstalledManifestEntry[]
      manifestIncomplete?: boolean
      expected: 'root-remove' | 'refuse' | 'legacy-remove'
    }[] = [
      {
        label: 'null launch with non-/opt anchor refuses',
        launchCommand: null,
        targetPath: '/srv/my-app',
        manifest: [],
        expected: 'refuse'
      },
      {
        label: 'null launch with /opt anchor is legacy-shaped',
        launchCommand: null,
        targetPath: '/opt/my-app',
        manifest: [],
        expected: 'legacy-remove'
      },
      {
        label: 'empty complete manifest with root launch refuses',
        launchCommand: '/usr/bin/my-app',
        targetPath: '/opt/my-app',
        manifest: [],
        expected: 'refuse'
      },
      {
        label: 'manifestIncomplete alone with a valid manifest refuses',
        launchCommand: '/usr/bin/my-app',
        targetPath: '/opt/my-app',
        manifest: [{ path: '/usr/bin/my-app', kind: 'file' }],
        manifestIncomplete: true,
        expected: 'refuse'
      },
      {
        label: 'manifestIncomplete with an empty manifest refuses',
        launchCommand: '/usr/bin/my-app',
        targetPath: '/opt/my-app',
        manifest: [],
        manifestIncomplete: true,
        expected: 'refuse'
      },
      {
        label: 'non-empty complete manifest removes through the root verb',
        launchCommand: '/usr/bin/my-app',
        targetPath: '/opt/my-app',
        manifest: [{ path: '/usr/bin/my-app', kind: 'file' }],
        expected: 'root-remove'
      }
    ]

    for (const row of rows) {
      recorded.length = 0
      const app = appFolderApp({
        launchCommand: row.launchCommand,
        targetPath: row.targetPath,
        installedManifest: row.manifest,
        manifestIncomplete: row.manifestIncomplete
      })
      if (row.expected === 'refuse') {
        const failure = await refusalOf(service.uninstallPackage(app))
        expect(failure.code, row.label).toBe('MANIFEST_MISSING')
        expect(recorded, row.label).toEqual([])
      } else {
        await service.uninstallPackage(app)
        const verb = recorded[0]?.[2]
        if (row.expected === 'root-remove') {
          expect(verb, row.label).toBe('appfolder-root-remove')
        } else {
          expect(verb, row.label).toBe('appfolder-remove')
        }
      }
    }
  }, 20_000)
})

describe('InstallerService.installPackage binary', () => {
  const service = new InstallerService()
  let tmp: string

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'autopacx-inst-test-'))
  })

  afterEach(async () => {
    try {
      await chmodRecursive(tmp, 0o755)
      await rm(tmp, { recursive: true, force: true })
    } catch {
      // Best effort cleanup.
    }
  })

  async function systemTempEntries(): Promise<string[]> {
    return (await readdir(tmpdir())).map((entry) => basename(entry))
  }

  it('installs an executable from a .tar.gz and preserves the old target as .bak', async () => {
    const build = join(tmp, 'build')
    const binDir = join(build, 'bin')
    await mkdir(binDir, { recursive: true })
    const tool = await makeElf(join(binDir, 'mytool'))

    const archive = makeArchive(tmp, 'mytool.tar.gz', [
      { path: 'bin/mytool', content: await readFile(tool), mode: 0o755 }
    ])

    const outDir = join(tmp, 'out')
    await mkdir(outDir)
    const target = join(outDir, 'mytool')
    await writeFile(target, 'OLD-BYTES')
    await chmod(target, 0o755)

    const before = await systemTempEntries()

    const result = await service.installPackage(archive, InstallType.binary, {
      targetPath: target,
      binaryName: 'mytool'
    })

    expect(await exists(target)).toBe(true)
    expect((await readFile(target)).equals(await readFile(tool))).toBe(true)

    const backup = join(`${target}.bak`)
    expect(await exists(backup)).toBe(true)
    expect(await readFile(backup, 'utf8')).toBe('OLD-BYTES')

    expect(result.launchCommand).toBe(target)
    expect(result.packageName).toBe('mytool')

    // No staging file left behind on the success path.
    expect(await exists(`${target}.tmp`)).toBe(false)

    const leftovers = (await systemTempEntries()).filter(
      (entry) => entry.startsWith('autopacx_binary_') && !before.includes(entry)
    )
    expect(leftovers).toEqual([])
  }, 20_000)

  it('installs an executable from a .zip', async () => {
    const build = join(tmp, 'zbuild')
    await mkdir(build)
    const tool = await makeElf(join(build, 'mytool'))

    const archive = makeArchive(
      tmp,
      'mytool.zip',
      [{ path: 'mytool', content: await readFile(tool), mode: 0o755 }],
      'zip'
    )

    const outDir = join(tmp, 'zout')
    await mkdir(outDir)
    const target = join(outDir, 'mytool')

    const result = await service.installPackage(archive, InstallType.binary, {
      targetPath: target,
      binaryName: 'mytool'
    })

    expect(await exists(target)).toBe(true)
    expect((await readFile(target)).equals(await readFile(tool))).toBe(true)
    expect(result.packageName).toBe('mytool')
  }, 20_000)

  it('installs a raw ELF binary that has no archive suffix', async () => {
    const raw = await makeElf(join(tmp, 'rawtool'))
    const outDir = join(tmp, 'rout')
    await mkdir(outDir)
    const target = join(outDir, 'rawtool')

    const result = await service.installPackage(raw, InstallType.binary, { targetPath: target })

    expect(await exists(target)).toBe(true)
    expect(result.packageName).toBe('rawtool')
  }, 20_000)

  it('refuses a non-ELF file and names it in the error', async () => {
    const text = join(tmp, 'notabinary')
    await writeFile(text, 'hello world')
    const outDir = join(tmp, 'tout')
    await mkdir(outDir)
    const target = join(outDir, 'notabinary')

    await expect(
      service.installPackage(text, InstallType.binary, { targetPath: target })
    ).rejects.toThrow('notabinary')
  })

  it('rejects an archive payload that is not ELF, so a README-like script is never installed', async () => {
    const build = join(tmp, 'sbuild')
    await mkdir(build)
    const script = join(build, 'mytool')
    await writeFile(script, '#!/bin/sh\necho not-a-binary\n')
    await chmod(script, 0o755)

    const archive = makeArchive(tmp, 'script.tar.gz', [
      { path: 'mytool', content: '#!/bin/sh\necho not-a-binary\n', mode: 0o755 }
    ])

    const outDir = join(tmp, 'sout')
    await mkdir(outDir)
    const target = join(outDir, 'mytool')

    await expect(
      service.installPackage(archive, InstallType.binary, {
        targetPath: target,
        binaryName: 'mytool'
      })
    ).rejects.toThrow(noBinaryWarning)
    expect(await exists(target)).toBe(false)
  }, 20_000)

  it('refuses a source-only archive with the plain warning the user asked for', async () => {
    const build = join(tmp, 'pbuild')
    const pkgDir = join(build, 'src', 'mcp_server_analyzer')
    await mkdir(pkgDir, { recursive: true })
    await writeFile(join(build, 'pyproject.toml'), '[project]\nname = "mcp-server-analyzer"\n')
    await writeFile(join(pkgDir, '__main__.py'), 'print("hi")\n')

    const archive = makeArchive(tmp, 'sdist.tar.gz', [
      { path: 'pyproject.toml', content: '[project]\nname = "mcp-server-analyzer"\n' },
      { path: 'src/mcp_server_analyzer/__main__.py', content: 'print("hi")\n' }
    ])

    const outDir = join(tmp, 'pout')
    await mkdir(outDir)
    const target = join(outDir, '__main__.py')

    await expect(
      service.installPackage(archive, InstallType.binary, {
        targetPath: target,
        binaryName: '__main__.py'
      })
    ).rejects.toThrow(noBinaryWarning)
    expect(await exists(target)).toBe(false)
  }, 20_000)

  it('picks the executable-bit file from an archive, not the larger README', async () => {
    const build = join(tmp, 'abuild')
    await mkdir(build)
    await writeFile(join(build, 'README'), 'R'.repeat(5000))
    const tool = await makeElf(join(build, 'mytool'))

    const archive = makeArchive(tmp, 'app.tar.gz', [
      { path: 'README', content: 'R'.repeat(5000) },
      { path: 'mytool', content: await readFile(tool), mode: 0o755 }
    ])

    const outDir = join(tmp, 'aout')
    await mkdir(outDir)
    const target = join(outDir, 'installed')

    await service.installPackage(archive, InstallType.binary, { targetPath: target })

    expect(await exists(target)).toBe(true)
    expect((await readFile(target)).length).toBe((await readFile(tool)).length)
    expect((await readFile(target)).length).not.toBe(5000)
  }, 20_000)

  it('selects the same executable from an archive on every run so the pick is deterministic', async () => {
    const build = join(tmp, 'dbuild')
    await mkdir(build)
    await writeFile(join(build, 'README'), 'R'.repeat(5000))
    await writeFile(join(build, 'libfoo.so'), 'L'.repeat(2000))
    const tool = await makeElf(join(build, 'mytool'))

    const archive = makeArchive(tmp, 'app.tar.gz', [
      { path: 'README', content: 'R'.repeat(5000) },
      { path: 'libfoo.so', content: 'L'.repeat(2000) },
      { path: 'mytool', content: await readFile(tool), mode: 0o755 }
    ])
    const archive2 = join(tmp, 'app2.tar.gz')
    await copyFile(archive, archive2)

    const out1 = join(tmp, 'out1', 'mytool')
    const out2 = join(tmp, 'out2', 'mytool')

    await service.installPackage(archive, InstallType.binary, { targetPath: out1 })
    await service.installPackage(archive2, InstallType.binary, { targetPath: out2 })

    const elfBytes = await readFile(tool)
    expect((await readFile(out1)).equals(elfBytes)).toBe(true)
    expect((await readFile(out2)).equals(elfBytes)).toBe(true)
  }, 20_000)

  it('rejects a target whose basename starts with "-" so install cannot treat it as an option', async () => {
    const raw = await makeElf(join(tmp, 'rawtool2'))
    const target = join(tmp, '-t')

    await expect(
      service.installPackage(raw, InstallType.binary, { targetPath: target })
    ).rejects.toThrow('must not start with "-"')
  }, 20_000)

  it('rejects a directory target, a symlink target, a /dev target and a relative target', async () => {
    const raw = await makeElf(join(tmp, 'rawtool3'))
    const outDir = join(tmp, 'vout')
    await mkdir(outDir)

    const directoryTarget = join(outDir, 'isdir')
    await mkdir(directoryTarget)
    await expect(
      service.installPackage(raw, InstallType.binary, { targetPath: directoryTarget })
    ).rejects.toThrow('is a directory')

    const realFile = join(outDir, 'real')
    await writeFile(realFile, 'x')
    const linkPath = join(outDir, 'alink')
    await symlink(realFile, linkPath)
    await expect(
      service.installPackage(raw, InstallType.binary, { targetPath: linkPath })
    ).rejects.toThrow('symbolic link')

    await expect(
      service.installPackage(raw, InstallType.binary, {
        targetPath: '/dev/autopacx-not-a-device'
      })
    ).rejects.toThrow('Refusing to install into /dev')

    await expect(
      service.installPackage(raw, InstallType.binary, { targetPath: 'relative/tool' })
    ).rejects.toThrow('must be absolute')
  }, 20_000)

  it('keys the app-data backup by full path so same-named targets do not collide', () => {
    const first = InstallerService.appDataBackupName('/opt/a/tool')
    const second = InstallerService.appDataBackupName('/opt/b/tool')

    expect(first).not.toBe(second)
    expect(first.endsWith('.bak')).toBe(true)
    expect(second.endsWith('.bak')).toBe(true)
    expect(first.startsWith('tool.')).toBe(true)
    expect(second.startsWith('tool.')).toBe(true)
  })

  it('removes the staged .tmp and leaves the old target intact when backup fails', async () => {
    const raw = await makeElf(join(tmp, 'rawtool4'))
    const outDir = join(tmp, 'hout')
    await mkdir(outDir)
    const target = join(outDir, 'tool')
    await writeFile(target, 'OLD')
    // A directory at <target>.bak makes the backup copy fail after staging.
    await mkdir(`${target}.bak`)

    await expect(
      service.installPackage(raw, InstallType.binary, { targetPath: target })
    ).rejects.toThrow()

    expect(await readFile(target, 'utf8')).toBe('OLD')
    expect(await exists(`${target}.tmp`)).toBe(false)
  }, 20_000)
})

describe('InstallerService.downloadFile transport limits', () => {
  let service: InstallerService
  let tmp: string

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'autopacx-dl-test-'))
    service = new InstallerService({ appSupportDirectory: async () => tmp, maxDownloadBytes: 1024 })
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  function downloaded(name: string): string {
    return join(tmp, 'downloads', name)
  }

  function clientReturning(
    handler: (url: string) => Promise<DownloadStreamedResponse>
  ): DownloadHttpClient {
    return { send: (url) => handler(url) }
  }

  function bodyResponse(
    body: Uint8Array,
    options: { statusCode?: number; contentLength?: number | null; chunkSize?: number } = {}
  ): DownloadStreamedResponse {
    const { statusCode = 200, chunkSize = 16 } = options
    const contentLength = options.contentLength === undefined ? body.length : options.contentLength
    async function* generate(): AsyncGenerator<Uint8Array> {
      for (let index = 0; index < body.length; index += chunkSize) {
        yield body.subarray(index, Math.min(index + chunkSize, body.length))
      }
    }
    return { statusCode, headers: {}, contentLength, isRedirect: false, stream: generate() }
  }

  it('refuses a plaintext url so the installed bytes cannot be chosen in transit', async () => {
    await expect(
      service.downloadFile('http://example.test/tool.tar.gz', 'tool.tar.gz')
    ).rejects.toThrow('Refusing to download over http')
    expect(await exists(downloaded('tool.tar.gz'))).toBe(false)
  })

  it('refuses a redirect that downgrades to plaintext so an on-path attacker cannot supply the binary', async () => {
    service.httpClientFactory = () =>
      clientReturning(async () => ({
        statusCode: 302,
        headers: { location: 'http://evil.test/tool.tar.gz' },
        contentLength: null,
        isRedirect: true,
        stream: emptyStream()
      }))

    await expect(
      service.downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')
    ).rejects.toThrow('downgraded to http://evil.test')
  })

  it('refuses an oversized Content-Length before the disk is touched', async () => {
    service.httpClientFactory = () =>
      clientReturning(async () => bodyResponse(new Uint8Array(64).fill(7), { contentLength: 4096 }))

    await expect(
      service.downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')
    ).rejects.toThrow('exceeds the 1024 byte limit')
    expect(await exists(downloaded('tool.tar.gz'))).toBe(false)
  })

  it('aborts a body that grows past the cap and deletes the partial file', async () => {
    service.httpClientFactory = () =>
      clientReturning(async () =>
        bodyResponse(new Uint8Array(4096).fill(7), { contentLength: null })
      )

    await expect(
      service.downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')
    ).rejects.toThrow('exceeded the 1024 byte limit')
    // A truncated file must not survive to be installed.
    expect(await exists(downloaded('tool.tar.gz'))).toBe(false)
  })

  it('still writes a normal https body under the cap', async () => {
    service.httpClientFactory = () =>
      clientReturning(async () => bodyResponse(new Uint8Array(512).fill(7)))

    const file = await service.downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')

    expect(await exists(file)).toBe(true)
    expect((await readFile(file)).length).toBe(512)
  })

  it('surfaces the real network cause instead of a bare "fetch failed"', async () => {
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND host'), { code: 'ENOTFOUND' })
    service.httpClientFactory = () =>
      clientReturning(async () => {
        throw new TypeError('fetch failed', { cause })
      })

    const failure = await service
      .downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')
      .then(() => null)
      .catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(DownloadError)
    const downloadError = failure as DownloadError
    expect(downloadError.message).toMatch(/^Download failed: .+ \(.+\)$/)
    expect(downloadError.message).toContain('ENOTFOUND')
    expect(downloadError.cause).toBeDefined()
    expect(downloadError.retryable).toBe(true)
  })

  it('keeps HTTP status failures as a plain Error, not a DownloadError', async () => {
    service.httpClientFactory = () =>
      clientReturning(async () => bodyResponse(new Uint8Array(0), { statusCode: 404 }))

    const failure = await service
      .downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')
      .then(() => null)
      .catch((error: unknown) => error)

    expect(failure).not.toBeInstanceOf(DownloadError)
    expect((failure as Error).message).toBe('Failed to download file: 404')
  })
})

describe('InstallerService.downloadFile retry and backoff', () => {
  let service: InstallerService
  let tmp: string

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'autopacx-dl-retry-test-'))
    service = new InstallerService({
      appSupportDirectory: async () => tmp,
      maxDownloadBytes: 1024,
      // Tiny per-attempt timeout: the three-attempt timeout ladder then runs in
      // real time instead of under fake timers, which stall libuv file I/O.
      downloadTimeoutMs: 40
    })
  })

  afterEach(async () => {
    vi.useRealTimers()
    await rm(tmp, { recursive: true, force: true })
  })

  function downloaded(name: string): string {
    return join(tmp, 'downloads', name)
  }

  function bodyResponse(body: Uint8Array, statusCode = 200): DownloadStreamedResponse {
    async function* generate(): AsyncGenerator<Uint8Array> {
      yield body
    }
    return {
      statusCode,
      headers: {},
      contentLength: body.length,
      isRedirect: false,
      stream: generate()
    }
  }

  function retryableError(): Error {
    return Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })
  }

  /** A client whose n-th send is decided by `outcomes`; records every call. */
  function scriptedClient(outcomes: Array<Error | DownloadStreamedResponse>): {
    client: DownloadHttpClient
    send: Mock
  } {
    let index = 0
    const send = vi.fn(async () => {
      const outcome = outcomes[Math.min(index, outcomes.length - 1)]
      index += 1
      if (outcome instanceof Error) throw outcome
      return outcome
    })
    return { client: { send }, send }
  }

  /**
   * Waits (in real time) until `send` has been called `count` times, yielding so
   * the download reaches its backoff sleep.
   */
  async function waitForCalls(send: Mock, count: number): Promise<void> {
    for (let turn = 0; turn < 1000; turn++) {
      if (send.mock.calls.length >= count) return
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    throw new Error(`send was not called ${count} times`)
  }

  it('reuses one download client across every attempt', async () => {
    const { client } = scriptedClient([
      retryableError(),
      retryableError(),
      bodyResponse(new Uint8Array(8).fill(3))
    ])
    let built = 0
    service.httpClientFactory = () => {
      built += 1
      return client
    }

    await service.downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')

    expect(built).toBe(1)
  })

  it('writes the file when the client fails twice then succeeds', async () => {
    const { client, send } = scriptedClient([
      retryableError(),
      retryableError(),
      bodyResponse(new Uint8Array(8).fill(3))
    ])
    service.httpClientFactory = () => client

    const file = await service.downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')

    expect(send).toHaveBeenCalledTimes(3)
    expect((await readFile(file)).equals(Buffer.alloc(8, 3))).toBe(true)
  }, 20_000)

  it('calls send exactly three times and rejects with a DownloadError when every attempt is retryable', async () => {
    const { client, send } = scriptedClient([retryableError()])
    service.httpClientFactory = () => client

    const failure = await service
      .downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')
      .then(() => null)
      .catch((error: unknown) => error)

    expect(send).toHaveBeenCalledTimes(3)
    expect(failure).toBeInstanceOf(DownloadError)
  }, 20_000)

  it('fails after a single call on a non-retryable error', async () => {
    const { client, send } = scriptedClient([
      Object.assign(new Error('altname'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
    ])
    service.httpClientFactory = () => client

    const failure = await service
      .downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')
      .then(() => null)
      .catch((error: unknown) => error)

    expect(send).toHaveBeenCalledTimes(1)
    // A non-retryable transport failure is surfaced as a plain Error, not a
    // DownloadError wrapper (no retry happened, nothing transient to label).
    expect((failure as Error).message).toBe('altname')
  })

  it('retries a 503 response and honours its Retry-After', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        statusCode: 503,
        headers: { 'retry-after': '3' },
        contentLength: null,
        isRedirect: false,
        stream: emptyStream()
      })
      .mockResolvedValueOnce(bodyResponse(new Uint8Array(4).fill(9)))
    service.httpClientFactory = () => ({ send })

    const pending = service.downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')
    // Real time until the first attempt lands, then the 3s wait is in flight.
    await waitForCalls(send, 1)
    await new Promise((resolve) => setTimeout(resolve, 20))

    // Retry-After 3s is honoured: ~2.6s elapsed is too early, the rest is not.
    await new Promise((resolve) => setTimeout(resolve, 2_600))
    expect(send).toHaveBeenCalledTimes(1)

    const file = await pending
    expect(send).toHaveBeenCalledTimes(2)
    expect((await readFile(file)).equals(Buffer.alloc(4, 9))).toBe(true)
  }, 20_000)

  it('leaves no partial file behind when every attempt fails', async () => {
    // First attempt writes part of a body then drops; the rest fail to connect.
    let calls = 0
    service.httpClientFactory = () => ({
      async send() {
        calls += 1
        if (calls === 1) {
          async function* generate(): AsyncGenerator<Uint8Array> {
            yield new Uint8Array(4).fill(1)
            throw retryableError()
          }
          return {
            statusCode: 200,
            headers: {},
            contentLength: null,
            isRedirect: false,
            stream: generate()
          }
        }
        throw retryableError()
      }
    })

    await service
      .downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')
      .then(() => null)
      .catch((error: unknown) => error)

    expect(await exists(downloaded('tool.tar.gz'))).toBe(false)
  }, 20_000)

  it('honours Retry-After on a 429 instead of the exponential delay', async () => {
    const send = vi.fn()
    send.mockImplementationOnce(async () => ({
      statusCode: 429,
      headers: { 'retry-after': '5' },
      contentLength: null,
      isRedirect: false,
      stream: emptyStream()
    }))
    send.mockImplementationOnce(async () => bodyResponse(new Uint8Array(4).fill(2)))
    service.httpClientFactory = () => ({ send })

    const pending = service.downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')
    await waitForCalls(send, 1)
    await new Promise((resolve) => setTimeout(resolve, 20))

    // Retry-After 5s is honoured: the ~1s exponential delay is over, 5s is not.
    await new Promise((resolve) => setTimeout(resolve, 4_400))
    expect(send).toHaveBeenCalledTimes(1)

    const file = await pending
    expect(send).toHaveBeenCalledTimes(2)
    expect(await exists(file)).toBe(true)
  }, 20_000)

  it('slow body completes without abort even when downloadTimeoutMs is tiny', async () => {
    // A download must finish on its own schedule: no wall-clock timer may abort
    // it. The body takes ~8x the configured downloadTimeoutMs (40ms), so a
    // surviving per-attempt timer would abort it and this test would fail.
    const chunks = 8
    const usedSignals: AbortSignal[] = []
    const send = vi.fn(async (_url: string, signal: AbortSignal) => {
      // Captured before the body starts so the assertion reads the signal the
      // download actually used (an aborted read would already have thrown below).
      usedSignals.push(signal)
      async function* generate(): AsyncGenerator<Uint8Array> {
        for (let index = 0; index < chunks; index++) {
          await new Promise((resolve) => setTimeout(resolve, 40))
          yield new Uint8Array(8).fill(index + 1)
        }
      }
      return {
        statusCode: 200,
        headers: {},
        contentLength: chunks * 8,
        isRedirect: false,
        stream: generate()
      }
    })
    service.httpClientFactory = () => ({ send })

    const file = await service.downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')

    expect(send).toHaveBeenCalledTimes(1)
    expect(usedSignals).toHaveLength(1)
    expect(usedSignals[0].aborted).toBe(false)
    const expected = Buffer.concat(
      Array.from({ length: chunks }, (_, index) => Buffer.alloc(8, index + 1))
    )
    expect((await readFile(file)).equals(expected)).toBe(true)
  }, 20_000)

  it('does not emit uncaughtException when an abort listener throws', async () => {
    // The crash under test: a throwing abort listener is re-dispatched by Node
    // as a process-level uncaughtException (verified on Node 24: abort()
    // returns normally, the listener's throw surfaces via process.nextTick).
    // With a per-attempt timer the listener would fire and crash the process,
    // so a zero count here proves no wall-clock abort tick is installed.
    const uncaught: unknown[] = []
    const countUncaught = (error: unknown): void => {
      uncaught.push(error)
    }
    process.on('uncaughtException', countUncaught)
    try {
      const send = vi.fn(async (_url: string, signal: AbortSignal) => {
        signal.addEventListener('abort', () => {
          throw new Error('abort listener boom')
        })
        async function* generate(): AsyncGenerator<Uint8Array> {
          for (let index = 0; index < 4; index++) {
            await new Promise((resolve) => setTimeout(resolve, 20))
            yield new Uint8Array(8).fill(1)
          }
        }
        return {
          statusCode: 200,
          headers: {},
          contentLength: 32,
          isRedirect: false,
          stream: generate()
        }
      })
      service.httpClientFactory = () => ({ send })

      const file = await service.downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')
      // Let any deferred (nextTick) listener throw reach the process handler.
      await new Promise((resolve) => setTimeout(resolve, 20))

      expect(uncaught).toHaveLength(0)
      expect((await readFile(file)).length).toBe(32)
    } finally {
      process.off('uncaughtException', countUncaught)
    }
  }, 20_000)

  it('retries a transient status, then gives up with a plain status Error', async () => {
    const { client, send } = scriptedClient([
      bodyResponse(new Uint8Array(0), 500),
      bodyResponse(new Uint8Array(0), 502),
      bodyResponse(new Uint8Array(0), 504)
    ])
    service.httpClientFactory = () => client

    // The status ladder is the exponential one (1s + jitter, then 2s + jitter).
    const failure = await service
      .downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')
      .then(() => null)
      .catch((error: unknown) => error)

    expect(send).toHaveBeenCalledTimes(3)
    expect(failure).not.toBeInstanceOf(DownloadError)
    expect((failure as Error).message).toBe('Failed to download file: 504')
  }, 20_000)
})

describe('InstallerService.downloadFile client release', () => {
  // The client is built once per download and released in a finally, so a
  // pooled/proxied transport is closed on every exit path — success, a retry
  // give-up, a fatal status, or a timeout. Each test records close() and
  // asserts exactly one call, which turns red if the finally is removed.
  let service: InstallerService
  let tmp: string
  let close: Mock<() => void>

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'autopacx-dl-close-test-'))
    service = new InstallerService({
      appSupportDirectory: async () => tmp,
      maxDownloadBytes: 1024,
      // Tiny per-attempt timeout so the timeout give-up runs in real time.
      downloadTimeoutMs: 40
    })
    close = vi.fn()
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  function bodyResponse(body: Uint8Array, statusCode = 200): DownloadStreamedResponse {
    async function* generate(): AsyncGenerator<Uint8Array> {
      yield body
    }
    return {
      statusCode,
      headers: {},
      contentLength: body.length,
      isRedirect: false,
      stream: generate()
    }
  }

  function retryableError(): Error {
    return Object.assign(new Error('connection reset'), { code: 'ECONNRESET' })
  }

  /** A close-recording client whose send is decided by `outcomes`. */
  function closingClient(send: Mock): { client: DownloadHttpClient; send: Mock } {
    return { client: { send, close }, send }
  }

  it('releases the client exactly once when the download succeeds', async () => {
    const send = vi.fn(async () => bodyResponse(new Uint8Array(8).fill(3)))
    service.httpClientFactory = () => closingClient(send).client

    await service.downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')

    expect(close).toHaveBeenCalledTimes(1)
  }, 20_000)

  it('releases the client exactly once when a retryable network failure gives up', async () => {
    const send = vi.fn(async () => {
      throw retryableError()
    })
    service.httpClientFactory = () => closingClient(send).client

    await service
      .downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')
      .then(() => null)
      .catch((error: unknown) => error)

    expect(send).toHaveBeenCalledTimes(3)
    expect(close).toHaveBeenCalledTimes(1)
  }, 20_000)

  it('releases the client exactly once when a non-retryable status fails the download', async () => {
    const send = vi.fn(async () => bodyResponse(new Uint8Array(0), 404))
    service.httpClientFactory = () => closingClient(send).client

    await service
      .downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')
      .then(() => null)
      .catch((error: unknown) => error)

    expect(send).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('releases the client exactly once when a non-retryable TLS failure gives up', async () => {
    const send = vi.fn(async () => {
      throw Object.assign(new Error('altname'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
    })
    service.httpClientFactory = () => closingClient(send).client

    const failure = await service
      .downloadFile('https://good.test/tool.tar.gz', 'tool.tar.gz')
      .then(() => null)
      .catch((error: unknown) => error)

    // A scheduled timeout is an abort, and an abort is retried; the give-up
    // paths that skip the retry ladder are the fatal ones like a TLS mismatch.
    expect(send).toHaveBeenCalledTimes(1)
    expect((failure as Error).message).toBe('altname')
    expect(close).toHaveBeenCalledTimes(1)
  }, 20_000)
})

describe('createNodeDownloadClient proxy dispatcher', () => {
  const PROXY_VARS = [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'http_proxy',
    'https_proxy',
    'NO_PROXY',
    'no_proxy'
  ] as const

  // The dispatcher's own close() is the observable that proves the agent exists
  // and gets released; spying lets us keep the real fetch init shape untouched.
  let closeSpy: Mock<() => Promise<void>>

  beforeEach(() => {
    closeSpy = vi.fn(async () => undefined)
    vi.spyOn(EnvHttpProxyAgent.prototype, 'close').mockImplementation(closeSpy)
    for (const name of PROXY_VARS) delete process.env[name]
  })

  afterEach(() => {
    for (const name of PROXY_VARS) delete process.env[name]
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function stubFetch(): Mock<typeof fetch> {
    const response = new Response(null, { status: 200 })
    const fake = vi.fn(async () => response) as unknown as Mock<typeof fetch>
    vi.stubGlobal('fetch', fake)
    return fake
  }

  function dispatcherOf(fake: Mock<typeof fetch>): unknown {
    const init = fake.mock.calls[0]?.[1] as RequestInit & { dispatcher?: unknown }
    return init.dispatcher
  }

  it('passes an EnvHttpProxyAgent dispatcher when HTTPS_PROXY is set', async () => {
    process.env.HTTPS_PROXY = 'http://proxy.test:3128'
    const fake = stubFetch()
    const client = createNodeDownloadClient()

    await client.send('https://example.test/tool.tar.gz', new AbortController().signal)

    expect(dispatcherOf(fake)).toBeInstanceOf(EnvHttpProxyAgent)
  })

  it('passes a dispatcher for the lowercase http_proxy variant too', async () => {
    process.env.http_proxy = 'http://proxy.test:3128'
    const fake = stubFetch()
    const client = createNodeDownloadClient()

    await client.send('https://example.test/tool.tar.gz', new AbortController().signal)

    expect(dispatcherOf(fake)).toBeInstanceOf(EnvHttpProxyAgent)
  })

  it('omits the dispatcher when no proxy env var is set', async () => {
    const fake = stubFetch()
    const client = createNodeDownloadClient()

    await client.send('https://example.test/tool.tar.gz', new AbortController().signal)

    expect(dispatcherOf(fake)).toBeUndefined()
  })

  it('reuses a single agent across calls within one client instance', async () => {
    process.env.HTTPS_PROXY = 'http://proxy.test:3128'
    const fake = stubFetch()
    const client = createNodeDownloadClient()
    const signal = new AbortController().signal

    await client.send('https://example.test/a', signal)
    await client.send('https://example.test/b', signal)

    expect(fake).toHaveBeenCalledTimes(2)
    expect(dispatcherOf(fake)).toBeInstanceOf(EnvHttpProxyAgent)
    const secondInit = fake.mock.calls[1]?.[1] as RequestInit & { dispatcher?: unknown }
    expect(secondInit.dispatcher).toBe(dispatcherOf(fake))
    expect(EnvHttpProxyAgent.prototype.close).not.toHaveBeenCalled()
  })

  it('close() closes the agent when one was created', async () => {
    process.env.HTTPS_PROXY = 'http://proxy.test:3128'
    stubFetch()
    const client = createNodeDownloadClient()
    await client.send('https://example.test/tool.tar.gz', new AbortController().signal)

    client.close?.()

    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it('close() is a no-op when no agent was created', () => {
    stubFetch()
    const client = createNodeDownloadClient()

    expect(() => client.close?.()).not.toThrow()
    expect(closeSpy).not.toHaveBeenCalled()
  })
})

describe('isRetryableFetchError', () => {
  function errorWithCode(code: string): Error {
    return Object.assign(new Error(code), { code })
  }

  it('treats transient network failures as retryable', () => {
    for (const code of [
      'ENOTFOUND',
      'ECONNRESET',
      'ECONNREFUSED',
      'ETIMEDOUT',
      'UND_ERR_CONNECT_TIMEOUT'
    ]) {
      expect(isRetryableFetchError(errorWithCode(code))).toBe(true)
    }
  })

  it('treats timeout/abort errors as retryable via their name', () => {
    expect(isRetryableFetchError(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe(
      true
    )
    expect(
      isRetryableFetchError(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))
    ).toBe(true)
  })

  it('treats certificate/TLS failures as non-retryable', () => {
    for (const code of [
      'ERR_TLS_CERT_ALTNAME_INVALID',
      'CERT_HAS_EXPIRED',
      'DEPTH_ZERO_SELF_SIGNED_CERT'
    ]) {
      expect(isRetryableFetchError(errorWithCode(code))).toBe(false)
    }
  })
})

describe('InstallerService privileged install path', () => {
  let service: InstallerService
  let tmp: string
  let appData: string
  let recorded: string[][]

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'autopacx-priv-test-'))
    appData = join(tmp, 'appdata')
    await mkdir(appData)
    recorded = []
    service = new InstallerService({
      appSupportDirectory: async () => appData,
      helperInstalled: async () => true
    })
    // pkexec must never run in a test; record the argv instead.
    service.privilegedProcessRunner = async (executable, args) => {
      recorded.push([executable, ...args])
      return { exitCode: 0, stdout: '', stderr: '' }
    }
  })

  afterEach(async () => {
    try {
      await chmodRecursive(tmp, 0o755)
      await rm(tmp, { recursive: true, force: true })
    } catch {
      // Best effort cleanup.
    }
  })

  async function readOnlyTargetWith(name: string, content: string): Promise<string> {
    const dir = join(tmp, 'ro')
    await mkdir(dir, { recursive: true })
    const target = join(dir, name)
    await writeFile(target, content)
    await chmod(dir, 0o555)
    return target
  }

  it('backs up beside the target through the helper backup verb when the directory is not writable', async () => {
    const target = await readOnlyTargetWith('tool', 'OLD-BINARY')
    const payload = await makeElf(join(tmp, 'payload'))

    await service.installPackage(payload, InstallType.binary, {
      targetPath: target,
      binaryName: 'tool'
    })

    // The backup must land where the user can find it, not in app data.
    expect(recorded).toContainEqual(['pkexec', HELPER, 'backup', target])
  }, 20_000)

  it('stages into the private staging dir then installs in ONE helper call with positional paths', async () => {
    const target = await readOnlyTargetWith('tool', 'OLD-BINARY')
    const payload = await makeElf(join(tmp, 'payload'))

    await service.installPackage(payload, InstallType.binary, {
      targetPath: target,
      binaryName: 'tool'
    })

    // The only privileged call is `pkexec <helper> atomic-install <staged> <target>`:
    // no shell, no interpolated paths, and the source is the app's staging dir.
    const argv = recorded.at(-1)
    expect(argv?.[0]).toBe('pkexec')
    expect(argv?.[1]).toBe(HELPER)
    expect(argv?.[2]).toBe('atomic-install')
    expect(argv?.[4]).toBe(target)
    const staged = argv?.[3] ?? ''
    expect(staged.startsWith(join(appData, 'staging') + '/')).toBe(true)
    // The staged payload was cleaned up (staging dir is user-owned).
    expect(await exists(staged)).toBe(false)
  }, 20_000)

  it('falls back to an app-data backup keyed by full path when the privileged backup fails', async () => {
    const target = await readOnlyTargetWith('tool', 'OLD-BINARY')
    const payload = await makeElf(join(tmp, 'payload'))
    service.privilegedProcessRunner = async (executable, args) => {
      recorded.push([executable, ...args])
      if (args.length > 0 && args[1] === 'backup') {
        return { exitCode: 1, stdout: '', stderr: 'cp failed' }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    await service.installPackage(payload, InstallType.binary, {
      targetPath: target,
      binaryName: 'tool'
    })

    const expected = join(appData, 'binary_backups', InstallerService.appDataBackupName(target))
    expect(await exists(expected)).toBe(true)
    expect(await readFile(expected, 'utf8')).toBe('OLD-BINARY')
    expect(basename(expected)).toMatch(/^tool\.[0-9a-f]{8}\.bak$/)
  }, 20_000)

  it('keys app-data backups by full path so same-named targets do not clobber each other', () => {
    const a = InstallerService.appDataBackupName('/opt/one/tool')
    const b = InstallerService.appDataBackupName('/opt/two/tool')

    expect(a).not.toBe(b)
    expect(basename(a).startsWith('tool.')).toBe(true)
  })

  it('computes the FNV-1a backup hash identically to an independent BigInt reference', () => {
    for (const target of ['/opt/a/tool', '/home/user/.local/bin/mytool', '/usr/bin/with space']) {
      const actual = InstallerService.appDataBackupName(target)
      expect(actual).toBe(`${basename(target)}.${referenceFnv1a(target)}.bak`)
    }
  })

  it('leaves the target untouched and throws when the privileged install fails', async () => {
    const target = await readOnlyTargetWith('tool', 'OLD-BINARY')
    const payload = await makeElf(join(tmp, 'payload'))
    service.privilegedProcessRunner = async (executable, args) => {
      recorded.push([executable, ...args])
      if (args.length > 0 && args[1] === 'atomic-install') {
        return { exitCode: 1, stdout: '', stderr: 'install failed' }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    await expect(
      service.installPackage(payload, InstallType.binary, {
        targetPath: target,
        binaryName: 'tool'
      })
    ).rejects.toThrow()

    expect(await readFile(target, 'utf8')).toBe('OLD-BINARY')
  }, 20_000)

  it('removes the staged payload from the private staging dir after a failed install', async () => {
    const dir = join(tmp, 'ro2')
    await mkdir(dir, { recursive: true })
    const target = join(dir, 'tool')
    await writeFile(target, 'OLD-BINARY')
    await chmod(dir, 0o555)

    const payload = await makeElf(join(tmp, 'payload'))
    service.privilegedProcessRunner = async (executable, args) => {
      recorded.push([executable, ...args])
      if (args.length > 0 && args[1] === 'atomic-install') {
        return { exitCode: 1, stdout: '', stderr: 'install failed' }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    }

    await expect(
      service.installPackage(payload, InstallType.binary, {
        targetPath: target,
        binaryName: 'tool'
      })
    ).rejects.toThrow()

    // The failed atomic-install must not leave the staged payload behind.
    const staging = join(appData, 'staging')
    expect(await readdir(staging)).toEqual([])
    expect(await readFile(target, 'utf8')).toBe('OLD-BINARY')
  }, 20_000)

  it('installs a .deb through an ABSOLUTE path, because pkexec resets cwd', async () => {
    const downloads = join(tmp, 'downloads')
    await mkdir(downloads, { recursive: true })
    const deb = join(downloads, 'cliptoo_2.17.1-1_amd64.deb')
    await writeFile(deb, 'not-really-a-deb')

    await service.installPackage(deb, InstallType.deb)

    const argv = recorded[0]
    expect(argv.slice(0, 3)).toEqual(['pkexec', HELPER, 'apt-install'])
    const pathArg = argv[3]
    expect(pathArg).toBe(deb)
    expect(isAbsolute(pathArg)).toBe(true)
    expect(pathArg.startsWith('./')).toBe(false)
  }, 20_000)

  it('reports stdout before stderr so apt output reads in command order', async () => {
    const downloads = join(tmp, 'downloads')
    await mkdir(downloads, { recursive: true })
    const deb = join(downloads, 'cliptoo_2.17.1-1_amd64.deb')
    await writeFile(deb, 'not-really-a-deb')

    service.privilegedProcessRunner = async (executable, args) => {
      recorded.push([executable, ...args])
      return {
        exitCode: 100,
        stdout:
          'Reading package lists...\n' +
          'The following packages have unmet dependencies:\n' +
          ' cliptoo : Depends: libqt6gui6t64 (>= 6.1.2) but it is not installable',
        stderr: 'E: Unable to correct problems, you have held broken packages.'
      }
    }

    let thrown: unknown
    try {
      await service.installPackage(deb, InstallType.deb)
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeDefined()
    const message = String(thrown)
    expect(message).toContain('exit code 100')
    expect(message).toContain('Reading package lists')
    expect(message).toContain('E: Unable to correct problems')
    expect(message.indexOf('Reading package lists')).toBeLessThan(
      message.indexOf('E: Unable to correct problems')
    )
  }, 20_000)

  it('installs an rpm through the exact privileged helper argv', async () => {
    const downloads = join(tmp, 'downloads')
    await mkdir(downloads, { recursive: true })
    const rpmPath = join(downloads, 'cliptoo.rpm')
    await writeFile(rpmPath, 'not-really-an-rpm')

    await service.installPackage(rpmPath, InstallType.rpm)

    expect(recorded[0]).toEqual(['pkexec', HELPER, 'rpm-install', rpmPath])
  }, 20_000)

  it('uninstalls a deb through the exact privileged helper argv', async () => {
    const app = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'Repo',
      installType: InstallType.deb,
      packageName: 'cliptoo',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    await service.uninstallPackage(app)

    expect(recorded).toEqual([['pkexec', HELPER, 'dpkg-remove', 'cliptoo']])
  })

  it('uninstalls an rpm through the exact privileged helper argv', async () => {
    const app = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'Repo',
      installType: InstallType.rpm,
      packageName: 'cliptoo',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    await service.uninstallPackage(app)

    expect(recorded).toEqual([['pkexec', HELPER, 'rpm-remove', 'cliptoo']])
  })

  it('uninstalls a tracked deb package through the exact privileged helper argv', async () => {
    const pkg = new TrackedDebPackage({
      name: 'cliptoo',
      packageUrl: 'https://example.test/cliptoo.deb',
      packageName: 'cliptoo',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    await service.uninstallDebPackage(pkg)

    expect(recorded).toEqual([['pkexec', HELPER, 'dpkg-remove', 'cliptoo']])
  })

  it('refuses a flatpak uninstall with no stored application id, without running any process', async () => {
    const app = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'Repo',
      installType: InstallType.flatpak,
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    await expect(service.uninstallPackage(app)).rejects.toThrow('no application ID is stored')
    expect(recorded).toEqual([])
  })

  it('uninstalls a binary by removing its stored launch command (writable target)', async () => {
    const dir = join(tmp, 'bin')
    await mkdir(dir, { recursive: true })
    const target = join(dir, 'tool')
    await writeFile(target, 'INSTALLED')
    const app = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'Repo',
      installType: InstallType.binary,
      launchCommand: target,
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    await service.uninstallPackage(app)

    expect(await exists(target)).toBe(false)
    // A writable target needs no privileged helper call at all.
    expect(recorded).toEqual([])
  })

  it('restores the replaced binary from the <target>.bak sibling instead of deleting it', async () => {
    const dir = join(tmp, 'bin')
    await mkdir(dir, { recursive: true })
    const target = join(dir, 'tool')
    await writeFile(target, 'NEW-BINARY')
    await writeFile(`${target}.bak`, 'OLD-BINARY')
    const app = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'Repo',
      installType: InstallType.binary,
      launchCommand: target,
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    await service.uninstallPackage(app)

    expect(await readFile(target, 'utf8')).toBe('OLD-BINARY')
    expect(await exists(`${target}.bak`)).toBe(false)
    expect(recorded).toEqual([])
  })

  it('restores the replaced binary from the app-data backup when no sibling exists', async () => {
    const dir = join(tmp, 'bin')
    await mkdir(dir, { recursive: true })
    const target = join(dir, 'tool')
    await writeFile(target, 'NEW-BINARY')
    const backupDir = join(appData, 'binary_backups')
    await mkdir(backupDir, { recursive: true })
    const backup = join(backupDir, InstallerService.appDataBackupName(target))
    await writeFile(backup, 'OLD-BINARY')
    const app = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'Repo',
      installType: InstallType.binary,
      launchCommand: target,
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    await service.uninstallPackage(app)

    expect(await readFile(target, 'utf8')).toBe('OLD-BINARY')
    expect(await exists(backup)).toBe(false)
    expect(recorded).toEqual([])
  })

  it('removes an unwritable binary through the helper binary-remove verb', async () => {
    const target = await readOnlyTargetWith('tool', 'INSTALLED')
    const app = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'Repo',
      installType: InstallType.binary,
      launchCommand: target,
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    await service.uninstallPackage(app)

    expect(recorded).toEqual([['pkexec', HELPER, 'binary-remove', target]])
  }, 20_000)

  it('refuses a binary uninstall with no stored installed path', async () => {
    const app = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'Repo',
      installType: InstallType.binary,
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    await expect(service.uninstallPackage(app)).rejects.toThrow('no installed path is stored')
    expect(recorded).toEqual([])
  })

  it('treats a missing binary as an already-completed uninstall', async () => {
    const target = join(tmp, 'bin', 'gone')
    const app = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'Repo',
      installType: InstallType.binary,
      launchCommand: target,
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    await expect(service.uninstallPackage(app)).resolves.toBeUndefined()
    expect(recorded).toEqual([])
  })

  it('fails with a clear error and runs nothing when the privileged helper is absent', async () => {
    const bare = new InstallerService({
      appSupportDirectory: async () => appData,
      helperInstalled: async () => false
    })
    const calls: string[][] = []
    bare.privilegedProcessRunner = async (executable, args) => {
      calls.push([executable, ...args])
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    const app = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: 'Repo',
      installType: InstallType.deb,
      packageName: 'cliptoo',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    // No silent fallback to a generic root command; the error names the helper.
    await expect(bare.uninstallPackage(app)).rejects.toThrow('Privileged helper not found')
    expect(calls).toEqual([])
  })

  it('creates the downloads directory with mode 0700 so other users cannot tamper with it', async () => {
    service.httpClientFactory = () => ({
      send: async () => ({
        statusCode: 200,
        headers: {},
        contentLength: 5,
        isRedirect: false,
        stream: Readable.from([Buffer.from('hello')]) as AsyncIterable<Uint8Array>
      })
    })

    const file = await service.downloadFile('https://example.test/app.deb', 'app.deb')

    const dirStat = await stat(dirname(file))
    expect(dirStat.mode & 0o777).toBe(0o700)
  })

  it('refuses to install a downloaded deb that changed on disk after download (TOCTOU)', async () => {
    service.httpClientFactory = () => ({
      send: async () => ({
        statusCode: 200,
        headers: {},
        contentLength: 5,
        isRedirect: false,
        stream: Readable.from([Buffer.from('hello')]) as AsyncIterable<Uint8Array>
      })
    })
    const file = await service.downloadFile('https://example.test/app.deb', 'app_1.0.0_amd64.deb')

    // Same length, different bytes: only the recorded SHA-256 can catch this.
    await writeFile(file, 'evil!')

    await expect(service.installPackage(file, InstallType.deb)).rejects.toThrow('checksum re-check')
    // The tampered file must never reach a privileged command.
    expect(recorded).toEqual([])
  })

  it('refuses to install a downloaded deb whose size changed after download (TOCTOU)', async () => {
    service.httpClientFactory = () => ({
      send: async () => ({
        statusCode: 200,
        headers: {},
        contentLength: 5,
        isRedirect: false,
        stream: Readable.from([Buffer.from('hello')]) as AsyncIterable<Uint8Array>
      })
    })
    const file = await service.downloadFile('https://example.test/app.deb', 'app_1.0.0_amd64.deb')

    await writeFile(file, 'a much longer tampered payload')

    await expect(service.installPackage(file, InstallType.deb)).rejects.toThrow(
      'changed size after download'
    )
    expect(recorded).toEqual([])
  })
})

describe('InstallerService payload resolution (unified ladder)', () => {
  /**
   * An app whose owning package is `pkg` and which stores no launch command, so
   * `resolveLaunchCommand` exercises the package-payload ladder (the SAME
   * X_OK-verified primitive the install gate uses).
   */
  function pkgApp(
    overrides: {
      readonly repoName?: string
      readonly displayName?: string
      readonly packageName?: string | null
      readonly launchCommand?: string | null
    } = {}
  ): TrackedApp {
    return new TrackedApp({
      repoOwner: 'owner',
      repoName: overrides.repoName ?? 'pkg',
      displayName: overrides.displayName ?? 'Pkg',
      packageName: overrides.packageName ?? 'pkg',
      launchCommand: overrides.launchCommand ?? null,
      createdAt: new Date('2026-01-01T00:00:00Z')
    })
  }

  /**
   * A service whose package payload, execute bit and PATH are all injected, so
   * the ladder is driven from captured data with no filesystem or PATH
   * dependency (and no guarded temp-dir cleanup).
   */
  function payloadService(options: {
    readonly files: readonly string[]
    readonly desktopExec?: ReadonlyMap<string, string>
    readonly executables?: readonly string[]
    readonly onPath?: Readonly<Record<string, string>>
    readonly packageName?: string
  }): InstallerService {
    const executables = new Set(options.executables ?? [])
    const desktopExec = options.desktopExec ?? new Map<string, string>()
    const packageName = options.packageName ?? 'pkg'
    return new InstallerService({
      launchEnvironment: {
        packageFileList: async (name) => (name === packageName ? [...options.files] : []),
        desktopExec: async (file) => desktopExec.get(file) ?? null,
        isExecutable: async (candidate) => executables.has(candidate),
        which: async (name) => options.onPath?.[name] ?? null
      }
    })
  }

  it('prefers the desktop entry when a package ships several binaries', async () => {
    const files = [
      '/usr/bin/fluxdown-agent',
      '/usr/bin/fluxdown-desktop',
      '/usr/share/applications/com.fluxdown.app.desktop'
    ]
    const service = payloadService({
      files,
      desktopExec: new Map([
        ['/usr/share/applications/com.fluxdown.app.desktop', 'fluxdown-desktop %U']
      ]),
      executables: ['/usr/bin/fluxdown-agent', '/usr/bin/fluxdown-desktop']
    })
    await expect(service.resolveLaunchCommand(pkgApp())).resolves.toBe('/usr/bin/fluxdown-desktop')
  })

  it('uses the only binary when the package name is not the executable', async () => {
    const service = payloadService({
      files: ['/usr/bin/mq', '/usr/share/doc/mq-run/README.md'],
      executables: ['/usr/bin/mq']
    })
    await expect(service.resolveLaunchCommand(pkgApp())).resolves.toBe('/usr/bin/mq')
  })

  it('refuses to guess between several binaries', async () => {
    const service = payloadService({
      files: ['/usr/bin/agent', '/usr/bin/desktop'],
      executables: ['/usr/bin/agent', '/usr/bin/desktop']
    })
    await expect(service.resolveLaunchCommand(pkgApp())).resolves.toBeNull()
  })

  it('ignores a desktop entry that names no shipped binary', async () => {
    const service = payloadService({
      files: ['/usr/bin/agent', '/usr/bin/desktop', '/usr/share/applications/x.desktop'],
      desktopExec: new Map([['/usr/share/applications/x.desktop', 'not-shipped %U']]),
      executables: ['/usr/bin/agent', '/usr/bin/desktop']
    })
    await expect(service.resolveLaunchCommand(pkgApp())).resolves.toBeNull()
  })

  it('does not treat a bare bin directory as a binary', async () => {
    const service = payloadService({ files: ['/usr/bin/', '/usr/share/doc/x/README'] })
    await expect(service.resolveLaunchCommand(pkgApp())).resolves.toBeNull()
  })

  it('returns the absolute Exec path when it is quoted with a space and the package ships it', async () => {
    const files = [
      '/opt/Cherry Studio',
      '/opt/Cherry Studio/CherryStudio',
      '/opt/Cherry Studio/resources',
      '/usr/share/applications/cherrystudio.desktop'
    ]
    const service = payloadService({
      files,
      desktopExec: new Map([
        ['/usr/share/applications/cherrystudio.desktop', '"/opt/Cherry Studio/CherryStudio" %U']
      ]),
      executables: ['/opt/Cherry Studio/CherryStudio']
    })
    await expect(service.resolveLaunchCommand(pkgApp())).resolves.toBe(
      '/opt/Cherry Studio/CherryStudio'
    )
  })

  it('returns the single executable shipped under /opt when the package has no desktop entry', async () => {
    const binary = '/opt/Android Messages/AndroidMessages'
    const service = payloadService({ files: [binary], executables: [binary] })
    await expect(service.resolveLaunchCommand(pkgApp())).resolves.toBe(binary)
  })

  it('refuses to guess between several /opt executables that match no package name', async () => {
    const service = payloadService({
      files: ['/opt/App/alpha', '/opt/App/beta'],
      executables: ['/opt/App/alpha', '/opt/App/beta']
    })
    await expect(service.resolveLaunchCommand(pkgApp())).resolves.toBeNull()
  })

  it('chooses the /opt executable whose name matches the package name', async () => {
    const alpha = '/opt/App/alpha'
    const mytool = '/opt/App/mytool'
    const service = payloadService({
      files: [alpha, mytool],
      executables: [alpha, mytool],
      packageName: 'mytool'
    })
    await expect(service.resolveLaunchCommand(pkgApp({ packageName: 'mytool' }))).resolves.toBe(
      mytool
    )

    // The match ignores case and separators: `my-tool` still finds `MyTool`.
    const myTool = '/opt/App/MyTool'
    const separated = payloadService({
      files: [alpha, myTool],
      executables: [alpha, myTool],
      packageName: 'my-tool'
    })
    await expect(separated.resolveLaunchCommand(pkgApp({ packageName: 'my-tool' }))).resolves.toBe(
      myTool
    )
  })

  it('ignores shared libraries, chrome-sandbox and bundle helpers under /opt', async () => {
    const files = [
      '/opt/App/libffmpeg.so',
      '/opt/App/chrome-sandbox',
      '/opt/App/chrome_crashpad_handler',
      '/opt/App/resources/app.asar',
      '/opt/App/MyApp'
    ]
    const service = payloadService({
      files,
      executables: files
    })
    await expect(service.resolveLaunchCommand(pkgApp())).resolves.toBe('/opt/App/MyApp')
  })

  it('does not treat a bare /opt directory as a binary', async () => {
    const service = payloadService({ files: ['/opt/App/', '/usr/share/doc/x/README'] })
    await expect(service.resolveLaunchCommand(pkgApp())).resolves.toBeNull()
  })

  it('does not let a directory entry named like the app collide with the real file', async () => {
    // `dpkg -L` lists a directory WITHOUT a trailing slash, so `/opt/App` looks
    // like a candidate too. The real execute-bit check rejects a directory, so
    // only the real file is chosen.
    const service = payloadService({
      files: ['/opt/App', '/opt/App/App'],
      executables: ['/opt/App/App'],
      packageName: 'app'
    })
    await expect(service.resolveLaunchCommand(pkgApp({ packageName: 'app' }))).resolves.toBe(
      '/opt/App/App'
    )
  })

  it('never returns a launcher wrapper named by a bare .desktop Exec', async () => {
    // `Exec=env FOO=bar realapp %U` parses to the bare token `env`; the ladder
    // must not resolve that wrapper from PATH — it resolves the real payload.
    const service = payloadService({
      files: ['/usr/bin/realapp', '/usr/share/applications/realapp.desktop'],
      desktopExec: new Map([['/usr/share/applications/realapp.desktop', 'env FOO=bar realapp %U']]),
      executables: ['/usr/bin/realapp'],
      onPath: { env: '/usr/bin/env' }
    })
    await expect(service.resolveLaunchCommand(pkgApp())).resolves.toBe('/usr/bin/realapp')
  })

  it('preserves a literal %% in a .desktop Exec instead of dropping it', async () => {
    // `my%%app` is the escape for the literal token `my%app`; the payload's
    // `my%app` must win over the shorter `my` that a dropped `%%` would match.
    const service = payloadService({
      files: ['/usr/bin/my', '/usr/bin/my%app', '/usr/share/applications/d.desktop'],
      desktopExec: new Map([['/usr/share/applications/d.desktop', 'my%%app %U']]),
      executables: ['/usr/bin/my', '/usr/bin/my%app']
    })
    await expect(service.resolveLaunchCommand(pkgApp())).resolves.toBe('/usr/bin/my%app')
  })

  it('skips a shipped-but-not-executable payload entry (the waveterm class)', async () => {
    // The package ships `/opt/Wave/waveterm`, but it carries no execute bit, so
    // no rung may return it — not even the install gate.
    const service = payloadService({
      files: ['/opt/Wave/waveterm'],
      executables: []
    })
    await expect(
      service.resolveLaunchCommand(pkgApp({ repoName: 'waveterm', packageName: 'waveterm' }))
    ).resolves.toBeNull()
  })
})

describe('InstallerService deb launch command', () => {
  let service: InstallerService
  let tmp: string
  let appData: string

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'autopacx-launch-test-'))
    appData = join(tmp, 'appdata')
    await mkdir(appData)
    service = new InstallerService({
      appSupportDirectory: async () => appData,
      helperInstalled: async () => true
    })
    service.privilegedProcessRunner = async () => ({ exitCode: 0, stdout: '', stderr: '' })
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  async function makeDeb(): Promise<string> {
    const downloads = join(tmp, 'downloads')
    await mkdir(downloads, { recursive: true })
    const deb = join(downloads, 'mq-x86_64-unknown-linux-gnu.deb')
    await writeFile(deb, 'not-really-a-deb')
    return deb
  }

  it('stores the launch command the installed package provides', async () => {
    service.packageLaunchCommandResolver = async () => '/usr/bin/mq'

    const result = await service.installPackage(await makeDeb(), InstallType.deb)

    expect(result.launchCommand).toBe('/usr/bin/mq')
  }, 20_000)

  it('leaves the launch command unset when the package name is unreadable', async () => {
    const result = await service.installPackage(await makeDeb(), InstallType.deb)

    expect(result.launchCommand).toBeNull()
  }, 20_000)
})

/** The captured real system facts for a package, plus a simulated FS and PATH. */
const FIXTURE_DIR = new URL('./__fixtures__/', import.meta.url)

async function readFixture(name: string): Promise<string> {
  return readFile(new URL(name, FIXTURE_DIR), 'utf8')
}

/**
 * A {@link LaunchEnvironment} backed by the captured REAL `dpkg -L` listing and
 * `.desktop` file for one package, with a simulated filesystem so the execute
 * bit and PATH are deterministic on any machine.
 */
function fixtureEnvironment(options: {
  readonly packageName: string
  readonly desktopFile: string
  readonly executables: readonly string[]
  readonly onPath?: Readonly<Record<string, string>>
}): LaunchEnvironment {
  const executables = new Set(options.executables)
  return {
    async packageFileList(packageName) {
      if (packageName !== options.packageName) return []
      const text = await readFixture(`${packageName}.dpkg-L.txt`)
      return text
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    },
    async desktopExec(desktopFile) {
      if (basename(desktopFile) !== options.desktopFile) return null
      const text = await readFixture(options.desktopFile)
      for (const line of text.split('\n')) {
        if (line.startsWith('Exec=')) return line.slice('Exec='.length)
      }
      return null
    },
    async isExecutable(candidate) {
      return executables.has(candidate)
    },
    async which(name) {
      return options.onPath?.[name] ?? null
    }
  }
}

/** A {@link LaunchEnvironment} with nothing installed except the `onPath` names. */
function pathEnvironment(onPath: Readonly<Record<string, string>>): LaunchEnvironment {
  return {
    packageFileList: async () => [],
    desktopExec: async () => null,
    isExecutable: async () => false,
    which: async (name) => onPath[name] ?? null
  }
}

describe('InstallerService.resolveLaunchCommand ladder (captured real data)', () => {
  function ladderApp(overrides: {
    repoName: string
    displayName: string
    packageName?: string | null
    launchCommand?: string | null
  }): TrackedApp {
    return new TrackedApp({
      repoOwner: 'owner',
      repoName: overrides.repoName,
      displayName: overrides.displayName,
      packageName: overrides.packageName ?? null,
      launchCommand: overrides.launchCommand ?? null,
      createdAt: new Date('2026-01-01T00:00:00Z')
    })
  }

  it('resolves cherrystudio from the real payload + the quoted, spaced .desktop Exec', async () => {
    const service = new InstallerService({
      launchEnvironment: fixtureEnvironment({
        packageName: 'cherrystudio',
        desktopFile: 'CherryStudio.desktop',
        executables: ['/opt/Cherry Studio/CherryStudio']
      })
    })
    const app = ladderApp({
      repoName: 'cherry-studio',
      displayName: 'Cherry Studio',
      packageName: 'cherrystudio'
    })

    await expect(service.resolveLaunchCommand(app)).resolves.toBe('/opt/Cherry Studio/CherryStudio')
  })

  it('resolves hermes-desktop with a NULL launchCommand from the real payload + Exec', async () => {
    const service = new InstallerService({
      launchEnvironment: fixtureEnvironment({
        packageName: 'hermes-desktop',
        desktopFile: 'hermes-desktop.desktop',
        executables: ['/opt/Hermes One/hermes-desktop']
      })
    })
    const app = ladderApp({
      repoName: 'hermes-desktop',
      displayName: 'Hermes One',
      packageName: 'hermes-desktop',
      launchCommand: null
    })

    await expect(service.resolveLaunchCommand(app)).resolves.toBe('/opt/Hermes One/hermes-desktop')
  })

  it('resolves tolaria (bare .desktop Exec) to the executable the payload ships', async () => {
    const service = new InstallerService({
      launchEnvironment: fixtureEnvironment({
        packageName: 'tolaria',
        desktopFile: 'Tolaria.desktop',
        executables: ['/usr/bin/tolaria']
      })
    })
    const app = ladderApp({
      repoName: 'tolaria',
      displayName: 'Tolaria',
      packageName: 'tolaria',
      launchCommand: null
    })

    await expect(service.resolveLaunchCommand(app)).resolves.toBe('/usr/bin/tolaria')
  })

  it('rejects a non-executable absolute candidate and falls through (the waveterm case)', async () => {
    const service = new InstallerService({
      launchEnvironment: fixtureEnvironment({
        packageName: 'hermes-desktop',
        desktopFile: 'hermes-desktop.desktop',
        // The Exec path is shipped but carries no execute bit.
        executables: []
      })
    })
    const app = ladderApp({
      repoName: 'hermes-desktop',
      displayName: 'Hermes One',
      packageName: 'hermes-desktop'
    })

    await expect(service.resolveLaunchCommand(app)).resolves.toBeNull()
  })

  it('rejects a stale absolute launchCommand that no longer exists', async () => {
    const service = new InstallerService({
      launchEnvironment: fixtureEnvironment({
        packageName: 'hermes-desktop',
        desktopFile: 'hermes-desktop.desktop',
        executables: ['/opt/Hermes One/hermes-desktop']
      })
    })
    const app = ladderApp({
      repoName: 'hermes-desktop',
      displayName: 'Hermes One',
      packageName: 'hermes-desktop',
      launchCommand: '/usr/local/bin/opencode'
    })

    await expect(service.resolveLaunchCommand(app)).resolves.toBe('/opt/Hermes One/hermes-desktop')
  })

  it('resolves a bare name through the which step', async () => {
    const service = new InstallerService({
      launchEnvironment: pathEnvironment({ tolaria: '/usr/bin/tolaria' })
    })
    const app = ladderApp({ repoName: 'tolaria', displayName: 'Tolaria' })

    await expect(service.resolveLaunchCommand(app)).resolves.toBe('tolaria')
  })

  it('rejects a real file without the execute bit via access(X_OK)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'autopacx-xok-'))
    try {
      const noexec = join(dir, 'noexec')
      await writeFile(noexec, '#!/bin/sh\n')
      await chmod(noexec, 0o644)
      const executable = join(dir, 'exec')
      await writeFile(executable, '#!/bin/sh\n')
      await chmod(executable, 0o755)

      const service = new InstallerService()
      const blocked = ladderApp({
        repoName: 'mytool',
        displayName: 'My Tool',
        launchCommand: noexec
      })
      const allowed = ladderApp({
        repoName: 'mytool',
        displayName: 'My Tool',
        launchCommand: executable
      })

      await expect(service.resolveLaunchCommand(blocked)).resolves.toBeNull()
      await expect(service.resolveLaunchCommand(allowed)).resolves.toBe(executable)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

/** A fake detached child plus the hooks a test uses to drive its lifecycle. */
interface FakeChild {
  readonly child: DetachedProcess
  /** Feeds a stderr chunk to the listener `startDetached` registered. */
  pushStderr(chunk: string): void
  /** Emits the child's `exit` event with `code`. */
  emitExit(code: number | null): void
}

describe('InstallerService detached launch', () => {
  let tmp: string
  let appData: string
  let calls: Array<{ executable: string; args: string[]; options: { detached: boolean } }>
  let unref: () => void
  let stdoutOn: Mock<(event: string, listener: (chunk: Buffer | string) => void) => void>
  let stderrOn: Mock<(event: string, listener: (chunk: Buffer | string) => void) => void>
  let lastChild: FakeChild | null

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'autopacx-detach-test-'))
    appData = join(tmp, 'appdata')
    await mkdir(appData)
    calls = []
    unref = vi.fn<() => void>()
    stdoutOn = vi.fn<(event: string, listener: (chunk: Buffer | string) => void) => void>()
    stderrOn = vi.fn<(event: string, listener: (chunk: Buffer | string) => void) => void>()
    lastChild = null
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  /**
   * Builds a fake detached child that emits `spawn` or `error` asynchronously,
   * captures the `data` listener registered on its stderr (so a test can feed
   * output) and lets a test fire the `exit` event.
   */
  function makeChild(emit: 'spawn' | 'error'): FakeChild {
    const stderrListeners: Array<(chunk: Buffer | string) => void> = []
    const stream = { on: stdoutOn } as unknown as NodeJS.ReadableStream
    const errStream = {
      on: (event: string, listener: (chunk: Buffer | string) => void) => {
        stderrOn(event, listener)
        stderrListeners.push(listener)
        return errStream
      }
    } as unknown as NodeJS.ReadableStream
    const listeners = new Map<string, (arg?: unknown) => void>()
    const child = {
      stdout: stream,
      stderr: errStream,
      unref,
      once(event: string, listener: (arg?: unknown) => void) {
        listeners.set(event, listener)
        return child
      }
    } as unknown as DetachedProcess
    // Real spawn emits 'spawn' on success or 'error' (e.g. ENOENT) asynchronously.
    setImmediate(() => {
      if (emit === 'error') {
        listeners.get('error')?.(new Error('spawn cherry-studio ENOENT'))
      } else {
        listeners.get('spawn')?.()
      }
    })
    return {
      child,
      pushStderr: (chunk) => {
        for (const listener of stderrListeners) listener(Buffer.from(chunk))
      },
      emitExit: (code) => {
        listeners.get('exit')?.(code)
      }
    }
  }

  /** Lets the async `spawn` event fire before the test drives the child. */
  function nextTick(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve))
  }

  /** Waits until `spawnDetached` has been called and its child is observable. */
  async function waitForChild(): Promise<FakeChild> {
    for (let i = 0; i < 100 && lastChild == null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
    if (lastChild == null) throw new Error('child was never spawned')
    await nextTick()
    return lastChild
  }

  function buildService(
    emit: 'spawn' | 'error' = 'spawn',
    launchEnvironment?: LaunchEnvironment
  ): InstallerService {
    const spawnDetached: DetachedSpawner = (executable, args, options) => {
      calls.push({ executable, args: [...args], options })
      lastChild = makeChild(emit)
      return lastChild.child
    }
    return new InstallerService({
      appSupportDirectory: async () => appData,
      spawnDetached,
      launchEnvironment,
      launchExitGraceMs: 25
    })
  }

  function appWith(launchCommand: string, packageName: string | null = null): TrackedApp {
    return new TrackedApp({
      repoOwner: 'owner',
      repoName: 'mytool',
      displayName: 'My Tool',
      launchCommand,
      packageName,
      createdAt: new Date('2026-01-01T00:00:00Z')
    })
  }

  it('launches an existing path with spaces verbatim, detached, and drains both streams', async () => {
    const service = buildService()
    const spaced = join(tmp, 'My Tool')
    await writeFile(spaced, '#!/bin/sh\n')
    await chmod(spaced, 0o755)

    await service.launchApp(appWith(spaced))

    expect(calls).toHaveLength(1)
    expect(calls[0].executable).toBe(spaced)
    expect(calls[0].args).toEqual([])
    expect(calls[0].options.detached).toBe(true)
    // Both streams are drained and the child is detached from the parent.
    expect(stdoutOn).toHaveBeenCalled()
    expect(stderrOn).toHaveBeenCalled()
    expect(unref).toHaveBeenCalled()
  })

  it('splits a command with arguments when it is not a path to an existing file', async () => {
    const service = buildService('spawn', pathEnvironment({ code: '/usr/bin/code' }))

    await service.launchApp(appWith('code --no-sandbox'))

    expect(calls[0].executable).toBe('code')
    expect(calls[0].args).toEqual(['--no-sandbox'])
  })

  it('refuses to launch an empty command', async () => {
    const service = buildService()

    await expect(service.launchApp(appWith('   '))).rejects.toThrow(
      'Could not launch mytool: no executable could be resolved'
    )
    expect(calls).toEqual([])
  })

  it('rejects with a clear message when the executable cannot be spawned', async () => {
    const service = buildService(
      'error',
      pathEnvironment({ 'cherry-studio': '/usr/bin/cherry-studio' })
    )

    await expect(service.launchApp(appWith('cherry-studio'))).rejects.toThrow(
      'Could not launch cherry-studio: spawn cherry-studio ENOENT'
    )
    // A failed launch must never be reported as a detached success.
    expect(unref).not.toHaveBeenCalled()
  })

  it('returns the stored command and never re-derives when it launches successfully', async () => {
    const packageFileList = vi.fn(async () => [])
    const env: LaunchEnvironment = {
      ...pathEnvironment({ code: '/usr/bin/code' }),
      packageFileList
    }
    const service = buildService('spawn', env)

    await expect(service.launchApp(appWith('code --no-sandbox', 'pkg'))).resolves.toBe(
      'code --no-sandbox'
    )
    // A stored command that resolves wins; the package payload is never read.
    expect(packageFileList).not.toHaveBeenCalled()
  })

  it('re-derives the launch command from the package .desktop Exec and launches it when the stored command fails', async () => {
    const service = buildService(
      'spawn',
      fixtureEnvironment({
        packageName: 'cherrystudio',
        desktopFile: 'CherryStudio.desktop',
        executables: ['/opt/Cherry Studio/CherryStudio']
      })
    )

    const effective = await service.launchApp(appWith('cherry-studio', 'cherrystudio'))

    expect(effective).toBe('/opt/Cherry Studio/CherryStudio')
    // The unusable stored command is rejected by the ladder, never spawned.
    expect(calls.map((call) => call.executable)).toEqual(['/opt/Cherry Studio/CherryStudio'])
  })

  it('launches a NULL launchCommand app from the package payload (the hermes-desktop case)', async () => {
    const service = buildService(
      'spawn',
      fixtureEnvironment({
        packageName: 'hermes-desktop',
        desktopFile: 'hermes-desktop.desktop',
        executables: ['/opt/Hermes One/hermes-desktop']
      })
    )
    const app = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'hermes-desktop',
      displayName: 'Hermes One',
      launchCommand: null,
      packageName: 'hermes-desktop',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    const effective = await service.launchApp(app)

    expect(effective).toBe('/opt/Hermes One/hermes-desktop')
    expect(calls[0].executable).toBe('/opt/Hermes One/hermes-desktop')
    expect(calls[0].args).toEqual([])
  })

  it('fails without spawning anything when nothing in the ladder resolves', async () => {
    const service = buildService('error', pathEnvironment({}))

    await expect(service.launchApp(appWith('cherry-studio', 'cherrystudio'))).rejects.toThrow(
      'Could not launch mytool: no executable could be resolved'
    )
    // The ladder rejects every candidate before spawning, so nothing runs.
    expect(calls).toHaveLength(0)
    expect(unref).not.toHaveBeenCalled()
  })

  it('resolves only once the child emits spawn, and unrefs the child', async () => {
    const service = buildService('spawn', pathEnvironment({ code: '/usr/bin/code' }))

    await expect(service.launchApp(appWith('code --no-sandbox'))).resolves.toBe('code --no-sandbox')
    expect(unref).toHaveBeenCalledTimes(1)
  })

  it('rejects with the exit code and captured stderr when the child dies immediately', async () => {
    const service = buildService('spawn', pathEnvironment({ taskwire: '/usr/bin/taskwire' }))
    const launch = service.launchApp(appWith('taskwire'))
    const child = await waitForChild()

    // The loader aborts after spawn: a missing shared library and a non-zero exit.
    child.pushStderr("/usr/bin/taskwire: libQt6Core.so.6: version 'Qt_6.10' not found\n")
    child.emitExit(1)

    await expect(launch).rejects.toThrow(
      'Could not launch taskwire: exited with code 1: ' +
        "/usr/bin/taskwire: libQt6Core.so.6: version 'Qt_6.10' not found"
    )
    // A failed launch must never be reported as a detached success.
    expect(unref).not.toHaveBeenCalled()
  })

  it('resolves when the child exits 0 inside the grace window', async () => {
    const service = buildService('spawn')
    const launch = service.launchApp(appWith('true'))
    const child = await waitForChild()

    child.emitExit(0)

    await expect(launch).resolves.toBe('true')
  })

  it('resolves and unrefs a child still running when the grace window closes', async () => {
    const service = buildService('spawn', pathEnvironment({ code: '/usr/bin/code' }))

    // No exit event: the child outlives the grace window and is detached.
    await expect(service.launchApp(appWith('code --no-sandbox'))).resolves.toBe('code --no-sandbox')
    expect(unref).toHaveBeenCalledTimes(1)
  })

  it('does not double-wrap the launch error when the ladder resolves a bare name', async () => {
    const service = buildService('error', pathEnvironment({ MyTool: '/usr/bin/MyTool' }))
    const app = new TrackedApp({
      repoOwner: 'owner',
      repoName: 'MyTool',
      displayName: 'My Tool',
      createdAt: new Date('2026-01-01T00:00:00Z')
    })

    const failure = await service.launchApp(app).then(
      () => null,
      (error: Error) => error
    )

    // The inner error already reads "Could not launch <exe>: ..."; it must not
    // be wrapped a second time into "Could not launch MyTool: Could not launch ...".
    expect(failure?.message).toBe('Could not launch MyTool: spawn cherry-studio ENOENT')
    expect(failure?.message.match(/Could not launch/g)).toHaveLength(1)
  })
})

describe('InstallerService apt queue', () => {
  let tmp: string
  let service: InstallerService
  let queue: FifoAptQueue

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'autopacx-apt-queue-'))
    queue = new FifoAptQueue()
    service = new InstallerService({
      aptQueue: queue,
      appSupportDirectory: async () => join(tmp, 'appdata'),
      helperInstalled: async () => true
    })
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  function ok(): { exitCode: number; stdout: string; stderr: string } {
    return { exitCode: 0, stdout: '', stderr: '' }
  }

  function debApp(name: string): TrackedApp {
    return new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: name,
      installType: InstallType.deb,
      packageName: name,
      createdAt: new Date('2026-01-01T00:00:00Z')
    })
  }

  function debPackage(name: string): TrackedDebPackage {
    return new TrackedDebPackage({
      name,
      packageUrl: `https://example.test/${name}.deb`,
      packageName: name,
      createdAt: new Date('2026-01-01T00:00:00Z')
    })
  }

  function tick(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve))
  }

  it('acquires the shared queue for deb install, deb uninstall, and uninstallDebPackage', async () => {
    const runSpy = vi.spyOn(queue, 'run')
    service.privilegedProcessRunner = async () => ok()

    // Deb install: the dpkg-deb metadata probe fails harmlessly on a fake file,
    // then the apt-install call is the serialised critical section.
    const downloads = join(tmp, 'downloads')
    await mkdir(downloads, { recursive: true })
    const deb = join(downloads, 'cliptoo_1.0_amd64.deb')
    await writeFile(deb, 'not-really-a-deb')
    await service.installPackage(deb, InstallType.deb)

    await service.uninstallPackage(debApp('cliptoo'))
    await service.uninstallDebPackage(debPackage('cliptoo-extra'))

    // One acquisition per operation: the slot is taken per item, never held
    // across a batch.
    expect(runSpy).toHaveBeenCalledTimes(3)
  }, 20_000)

  it('serialises two deb uninstalls so the second does not start before the first finishes', async () => {
    const recorded: string[][] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstCall = true
    service.privilegedProcessRunner = async (executable, args) => {
      recorded.push([executable, ...args])
      if (firstCall) {
        firstCall = false
        await firstGate
      }
      return ok()
    }

    const first = service.uninstallPackage(debApp('one'))
    const second = service.uninstallPackage(debApp('two'))

    await tick()
    // The second uninstall has not reached pkexec while the first holds the slot.
    expect(recorded).toHaveLength(1)
    expect(recorded[0]?.[3]).toBe('one')

    releaseFirst()
    await Promise.all([first, second])
    expect(recorded.map((call) => call[3])).toEqual(['one', 'two'])
  })

  it('fails a waiter behind a long install with a retryable "queued behind long install" error', async () => {
    const timedQueue = new FifoAptQueue({ waitCapMs: 100 })
    service = new InstallerService({
      aptQueue: timedQueue,
      appSupportDirectory: async () => join(tmp, 'appdata'),
      helperInstalled: async () => true
    })

    let releaseFirst!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    service.privilegedProcessRunner = async () => {
      await gate
      return ok()
    }

    const first = service.uninstallPackage(debApp('one'))
    await tick()

    const caught = await service.uninstallPackage(debApp('two')).then(
      () => null,
      (error: unknown) => error
    )

    expect(caught).toBeInstanceOf(AptQueueTimeoutError)
    const timeout = caught as AptQueueTimeoutError
    // Retryable, not a permanent failure.
    expect(timeout.retryable).toBe(true)
    expect(timeout.message).toContain('queued behind long install')

    releaseFirst()
    await first
  }, 20_000)

  it('releases the queue when a privileged call is killed, so the next uninstall proceeds', async () => {
    let calls = 0
    service.privilegedProcessRunner = async () => {
      calls += 1
      // A killed helper closes with no code; the runner surfaces exit code -1.
      if (calls === 1) return { exitCode: -1, stdout: '', stderr: 'killed' }
      return ok()
    }

    await expect(service.uninstallPackage(debApp('one'))).rejects.toThrow('exit code -1')
    // The lease was released in `finally`; the queue is not wedged.
    await expect(service.uninstallPackage(debApp('two'))).resolves.toBeUndefined()
    expect(calls).toBe(2)
  })
})

describe('InstallerService concurrent install serialisation', () => {
  let tmp: string

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'autopacx-concurrent-install-'))
  })

  afterEach(async () => {
    vi.useRealTimers()
    await rm(tmp, { recursive: true, force: true })
  })

  /** A promise plus the externally controlled resolution of that promise. */
  function deferred<T = void>(): {
    readonly promise: Promise<T>
    readonly resolve: (value: T) => void
  } {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((res) => {
      resolve = res
    })
    return { promise, resolve }
  }

  function ok(): { exitCode: number; stdout: string; stderr: string } {
    return { exitCode: 0, stdout: '', stderr: '' }
  }

  /**
   * Builds the real installer over `queue`. The apt-lock retry delay is a
   * no-op so a broken serialisation surfaces its lock failure immediately
   * instead of waiting out the production [2,4,8,8]s backoff.
   */
  function makeService(queue: FifoAptQueue): InstallerService {
    return new InstallerService({
      aptQueue: queue,
      aptLockRetryDelay: async () => {},
      appSupportDirectory: async () => join(tmp, 'appdata'),
      helperInstalled: async () => true
    })
  }

  /** Stages a fake deb under the downloads dir so a deb install can run. */
  async function stageDeb(name: string): Promise<string> {
    const downloads = join(tmp, 'downloads')
    await mkdir(downloads, { recursive: true })
    const file = join(downloads, name)
    await writeFile(file, 'not-really-a-deb')
    return file
  }

  it('starts the second install only after the first resolves, so no dpkg lock error surfaces', async () => {
    // The second install can only be known to be waiting because the queue's
    // `onWait` observer fires synchronously when it is enqueued — no timers.
    const secondQueued = deferred<void>()
    const queue = new FifoAptQueue({ onWait: () => secondQueued.resolve() })
    const service = makeService(queue)

    const firstStarted = deferred<void>()
    const releaseFirst = deferred<void>()
    const recorded: string[] = []
    const lockErrors: string[] = []
    let inFlight = 0
    let maxInFlight = 0
    let firstRunner = true

    service.privilegedProcessRunner = async (_executable, args) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      const file = String(args[args.length - 1])
      recorded.push(file)
      try {
        if (firstRunner) {
          firstRunner = false
          firstStarted.resolve()
          await releaseFirst.promise
        }
        // A real overlap is exactly what produces the dpkg lock error; model it
        // so a queue that let the second run early fails this test.
        if (inFlight > 1) {
          lockErrors.push(file)
          return {
            exitCode: 100,
            stdout: 'E: Could not get lock /var/lib/dpkg/lock-frontend',
            stderr: ''
          }
        }
        return ok()
      } finally {
        inFlight -= 1
      }
    }

    const firstDeb = await stageDeb('first_1.0_amd64.deb')
    const secondDeb = await stageDeb('second_1.0_amd64.deb')

    let firstSettled = false
    const firstInstall = service.installPackage(firstDeb, InstallType.deb).finally(() => {
      firstSettled = true
    })
    await firstStarted.promise

    const secondInstall = service.installPackage(secondDeb, InstallType.deb)
    // The barrier: the second install has reached `acquire` and is queued.
    await secondQueued.promise

    // Criterion 2: the first is still running, so the second's privileged
    // command must not have been invoked yet.
    expect(firstSettled).toBe(false)
    expect(recorded).toEqual([firstDeb])

    releaseFirst.resolve()
    await expect(firstInstall).resolves.toBeDefined()
    await expect(secondInstall).resolves.toBeDefined()

    // Criterion 1: strictly first-then-second, never overlapping.
    expect(recorded).toEqual([firstDeb, secondDeb])
    expect(maxInFlight).toBe(1)
    // Criterion 3: the queue absorbed both, so no lock failure was ever produced.
    expect(lockErrors).toEqual([])
  }, 20_000)

  it('advances to the next waiter when the first waiter times out, so the queue is not wedged', async () => {
    vi.useFakeTimers()
    const queue = new FifoAptQueue({ waitCapMs: 200 })
    const service = makeService(queue)

    const releaseHolder = deferred<void>()
    const ran: string[] = []
    let calls = 0
    service.privilegedProcessRunner = async (_executable, args) => {
      calls += 1
      ran.push(String(args[args.length - 1]))
      if (calls === 1) await releaseHolder.promise
      return ok()
    }

    function debApp(name: string): TrackedApp {
      return new TrackedApp({
        repoOwner: 'owner',
        repoName: 'repo',
        displayName: name,
        installType: InstallType.deb,
        packageName: name,
        createdAt: new Date('2026-01-01T00:00:00Z')
      })
    }

    const holder = service.uninstallPackage(debApp('holder'))
    // Drain microtasks so the holder is inside its privileged call, holding the slot.
    await vi.advanceTimersByTimeAsync(0)
    expect(ran).toEqual(['holder'])

    // The first waiter queues at t=0 with a 200 ms cap.
    const firstWaiter = service
      .uninstallPackage(debApp('waiter-one'))
      .then(() => null, (error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)

    // The second waiter arrives at t=100 ms, so its own deadline is t=300 ms.
    await vi.advanceTimersByTimeAsync(100)
    let secondWaiterRan = false
    const secondWaiter = service.uninstallPackage(debApp('waiter-two')).then(() => {
      secondWaiterRan = true
    })
    await vi.advanceTimersByTimeAsync(0)

    // t=200 ms: only the first waiter's cap elapses.
    await vi.advanceTimersByTimeAsync(100)
    expect(await firstWaiter).toBeInstanceOf(AptQueueTimeoutError)
    expect(secondWaiterRan).toBe(false)
    expect(ran).toEqual(['holder'])

    // Releasing the holder must skip the expired waiter and grant the second.
    releaseHolder.resolve()
    await holder
    await secondWaiter
    expect(secondWaiterRan).toBe(true)
    expect(ran).toEqual(['holder', 'waiter-two'])
  }, 20_000)
})

describe('InstallerService apt lock retry', () => {
  let tmp: string
  let queue: FifoAptQueue

  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'autopacx-apt-lock-retry-'))
    queue = new FifoAptQueue()
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  function ok(): { exitCode: number; stdout: string; stderr: string } {
    return { exitCode: 0, stdout: '', stderr: '' }
  }

  function debApp(name: string): TrackedApp {
    return new TrackedApp({
      repoOwner: 'owner',
      repoName: 'repo',
      displayName: name,
      installType: InstallType.deb,
      packageName: name,
      createdAt: new Date('2026-01-01T00:00:00Z')
    })
  }

  /**
   * A service whose retry delay only records the requested wait, so the whole
   * [2,4,8,8]s schedule runs instantly and is observable in the test.
   */
  function makeService(waits: number[]): InstallerService {
    return new InstallerService({
      aptQueue: queue,
      aptLockRetryDelay: async (ms) => {
        waits.push(ms)
      },
      appSupportDirectory: async () => join(tmp, 'appdata'),
      helperInstalled: async () => true
    })
  }

  it('retries a dpkg lock failure with waits [2,4,8,8]s and succeeds on the fifth attempt', async () => {
    const waits: number[] = []
    const service = makeService(waits)
    let calls = 0
    service.privilegedProcessRunner = async () => {
      calls += 1
      if (calls < 5) {
        return {
          exitCode: 100,
          stdout:
            'E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 4242 (apt-get)',
          stderr: 'E: Unable to acquire the dpkg frontend lock'
        }
      }
      return ok()
    }

    await expect(service.uninstallPackage(debApp('one'))).resolves.toBeUndefined()

    // Five attempts total: the first try plus one per injected wait.
    expect(calls).toBe(5)
    // The fixed schedule is handed to the injected delay, so the test runs instantly.
    expect(waits).toEqual([2_000, 4_000, 8_000, 8_000])
  })

  it('gives up after four retries within the 30 s budget when the lock never frees', async () => {
    const waits: number[] = []
    const service = makeService(waits)
    let calls = 0
    service.privilegedProcessRunner = async () => {
      calls += 1
      return {
        exitCode: 100,
        stdout: '',
        stderr: 'E: Could not get lock /var/lib/dpkg/lock-frontend'
      }
    }

    await expect(service.uninstallPackage(debApp('one'))).rejects.toThrow(/exit code 100/)

    expect(calls).toBe(5)
    expect(waits).toEqual([2_000, 4_000, 8_000, 8_000])
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(30_000)
  })

  it('does not retry a non-lock failure, even on the exit code apt uses for lock errors', async () => {
    const waits: number[] = []
    const service = makeService(waits)
    let calls = 0
    service.privilegedProcessRunner = async () => {
      calls += 1
      return { exitCode: 100, stdout: '', stderr: 'E: Unable to locate package nope' }
    }

    await expect(service.uninstallPackage(debApp('one'))).rejects.toThrow(
      /Unable to locate package nope/
    )
    expect(calls).toBe(1)
    expect(waits).toEqual([])
  })

  it('retries inside the held queue slot, acquiring it exactly once', async () => {
    const waits: number[] = []
    const service = makeService(waits)
    const runSpy = vi.spyOn(queue, 'run')
    let calls = 0
    service.privilegedProcessRunner = async () => {
      calls += 1
      if (calls === 1) {
        return {
          exitCode: 100,
          stdout: '',
          stderr: 'E: Could not get lock /var/lib/dpkg/lock-frontend'
        }
      }
      return ok()
    }

    await service.uninstallPackage(debApp('one'))

    expect(calls).toBe(2)
    // ONE slot covers the retry: the lock is re-attempted while the queue is
    // still held, so no other package operation can slip in between attempts.
    expect(runSpy).toHaveBeenCalledTimes(1)
  })
})

describe('InstallResult manifest fields', () => {
  interface InstallerFake {
    installPackage(filePath: string, type: InstallType): Promise<InstallResult>
    lastResult(): InstallResult | null
  }

  /**
   * Self-contained installer fake: stores the InstallResult the install hands
   * back and returns it verbatim, standing in for a caller that keeps the
   * result. No AppService or store is involved.
   */
  function makeInstallerFake(result: InstallResult): InstallerFake {
    let stored: InstallResult | null = null
    return {
      async installPackage() {
        stored = result
        return result
      },
      lastResult: () => stored
    }
  }

  it('round-trips installedManifest and createdDirs through an installer fake', async () => {
    const hash = 'a'.repeat(64)
    const manifest: InstalledManifestEntry[] = [
      { path: '/usr/bin/my-app', kind: 'file', role: 'binary', sha256: hash },
      { path: '/usr/share/my-app', kind: 'dir', role: 'created-dir' },
      { path: '/usr/share/applications/my-app.desktop', kind: 'file', role: 'desktop' },
      { path: '/usr/bin/my-app-link', kind: 'link', symlinkTarget: '/usr/bin/my-app' }
    ]
    const createdDirs = ['/usr/share/my-app', '/usr/share/applications']
    const result: InstallResult = {
      launchCommand: '/opt/my-app/usr/bin/my-app',
      packageName: null,
      installedManifest: manifest,
      createdDirs
    }

    const fake = makeInstallerFake(result)
    const returned = await fake.installPackage('/tmp/my-app.tar.gz', InstallType.appFolder)

    expect(returned.installedManifest).toEqual(manifest)
    expect(returned.createdDirs).toEqual(createdDirs)

    const stored = fake.lastResult()
    expect(stored?.installedManifest).toEqual(manifest)
    expect(stored?.createdDirs).toEqual(createdDirs)
    // The entry shape survives the round-trip with every optional field intact.
    expect(stored?.installedManifest).toEqual([
      { path: '/usr/bin/my-app', kind: 'file', role: 'binary', sha256: hash },
      { path: '/usr/share/my-app', kind: 'dir', role: 'created-dir' },
      { path: '/usr/share/applications/my-app.desktop', kind: 'file', role: 'desktop' },
      { path: '/usr/bin/my-app-link', kind: 'link', symlinkTarget: '/usr/bin/my-app' }
    ])
  })

  it('leaves legacy results without the manifest fields valid for existing callers', async () => {
    const legacy: InstallResult = {
      launchCommand: '/opt/my-app/bin/my-app',
      packageName: null,
      selectedBinaries: ['bin/my-app'],
      linkPaths: ['/usr/bin/my-app']
    }

    const fake = makeInstallerFake(legacy)
    const returned = await fake.installPackage('/tmp/legacy.tar.gz', InstallType.appFolder)

    expect(returned).toEqual(legacy)
    expect(returned.installedManifest).toBeUndefined()
    expect(returned.createdDirs).toBeUndefined()
  })
})
