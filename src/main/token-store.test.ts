// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { JsonStore } from './store/json-store'
import {
  GITHUB_TOKEN_ENC_KEY,
  GITHUB_TOKEN_KEY,
  TokenStore,
  type SafeStorageLike
} from './token-store'

/**
 * A reversible fake keyring. `encryptString` produces `enc:<plaintext>` so a
 * test can prove the stored value is not the plaintext while `decryptString`
 * still round-trips it.
 */
function fakeSafeStorage(available = true): SafeStorageLike {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plainText: string) => Buffer.from(`enc:${plainText}`, 'utf8'),
    decryptString: (encrypted: Buffer) => encrypted.toString('utf8').replace(/^enc:/, '')
  }
}

/** A keyring that encrypts fine but cannot open anything (the keyring changed). */
function failingSafeStorage(): SafeStorageLike {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plainText: string) => Buffer.from(plainText, 'utf8'),
    decryptString: () => {
      throw new Error('wrong keyring')
    }
  }
}

async function readSettingsFile(directory: string): Promise<Record<string, unknown>> {
  const raw = await readFile(join(directory, 'settings.json'), 'utf8')
  return JSON.parse(raw) as Record<string, unknown>
}

describe('TokenStore', () => {
  let directory: string
  let store: JsonStore

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'autopacx-token-'))
    store = new JsonStore(directory)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(directory, { recursive: true, force: true })
  })

  it('encrypts the token on set and never writes plaintext', async () => {
    const tokenStore = new TokenStore(store, fakeSafeStorage())

    await tokenStore.setToken('ghp_secret')

    const settings = await readSettingsFile(directory)
    expect(settings[GITHUB_TOKEN_ENC_KEY]).toBe(Buffer.from('enc:ghp_secret').toString('base64'))
    expect(settings[GITHUB_TOKEN_KEY]).toBeUndefined()
    expect(JSON.stringify(settings)).not.toContain('ghp_secret')
  })

  it('decrypts the token on read and reports it as present', async () => {
    const tokenStore = new TokenStore(store, fakeSafeStorage())
    await tokenStore.setToken('ghp_secret')

    expect(await tokenStore.getToken()).toBe('ghp_secret')
    expect(await tokenStore.hasToken()).toBe(true)
  })

  it('clears both token keys when set with a blank value', async () => {
    const tokenStore = new TokenStore(store, fakeSafeStorage())
    await tokenStore.setToken('ghp_secret')

    await tokenStore.setToken('   ')

    const settings = await readSettingsFile(directory)
    expect(settings[GITHUB_TOKEN_ENC_KEY]).toBeUndefined()
    expect(settings[GITHUB_TOKEN_KEY]).toBeUndefined()
    expect(await tokenStore.hasToken()).toBe(false)
    expect(await tokenStore.getToken()).toBeNull()
  })

  it('migrates a legacy plaintext token to encrypted and deletes the plaintext key', async () => {
    await writeFile(
      join(directory, 'settings.json'),
      JSON.stringify({ theme: 'dark', [GITHUB_TOKEN_KEY]: 'ghp_legacy' }),
      'utf8'
    )
    const tokenStore = new TokenStore(store, fakeSafeStorage())

    expect(await tokenStore.migratePlaintext()).toBe(true)

    const settings = await readSettingsFile(directory)
    expect(settings[GITHUB_TOKEN_KEY]).toBeUndefined()
    expect(settings[GITHUB_TOKEN_ENC_KEY]).toBeDefined()
    expect(settings['theme']).toBe('dark')
    expect(await tokenStore.getToken()).toBe('ghp_legacy')
  })

  it('is a no-op when there is no plaintext token to migrate', async () => {
    const tokenStore = new TokenStore(store, fakeSafeStorage())
    expect(await tokenStore.migratePlaintext()).toBe(false)
  })

  it('refuses to store a token when the keyring is unavailable', async () => {
    const tokenStore = new TokenStore(store, fakeSafeStorage(false))

    await expect(tokenStore.setToken('ghp_secret')).rejects.toThrow(/keyring encryption/)

    // Nothing was written in plaintext.
    const settings: Record<string, unknown> = await readSettingsFile(directory).catch(
      () => ({}) as Record<string, unknown>
    )
    expect(settings[GITHUB_TOKEN_KEY]).toBeUndefined()
    expect(settings[GITHUB_TOKEN_ENC_KEY]).toBeUndefined()
  })

  it('leaves a legacy plaintext token in place when the keyring is unavailable', async () => {
    await writeFile(
      join(directory, 'settings.json'),
      JSON.stringify({ [GITHUB_TOKEN_KEY]: 'ghp_legacy' }),
      'utf8'
    )
    const tokenStore = new TokenStore(store, fakeSafeStorage(false))

    expect(await tokenStore.migratePlaintext()).toBe(false)
    // The app keeps working with the plaintext token until it can be encrypted.
    expect(await tokenStore.getToken()).toBe('ghp_legacy')
    expect(await tokenStore.hasToken()).toBe(true)
  })

  it('treats an undecryptable ciphertext as no token and logs without leaking it', async () => {
    const ciphertext = Buffer.from('ghp_undecryptable_material').toString('base64')
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const tokenStore = new TokenStore(store, {
      isEncryptionAvailable: () => true,
      encryptString: (plainText: string) => Buffer.from(plainText),
      decryptString: () => {
        throw new Error('wrong keyring')
      }
    })
    await writeFile(
      join(directory, 'settings.json'),
      JSON.stringify({ [GITHUB_TOKEN_ENC_KEY]: ciphertext }),
      'utf8'
    )

    expect(await tokenStore.getToken()).toBeNull()

    expect(errorSpy).toHaveBeenCalledTimes(1)
    const logged = errorSpy.mock.calls
      .flat()
      .map((part) => String(part))
      .join('\n')
    // Distinguishes "ciphertext present but undecryptable" from "no token stored".
    expect(logged).toMatch(/stored token/i)
    expect(logged).toMatch(/cannot be decrypted/i)
    expect(logged).toMatch(/keyring/)
    // No ciphertext or token material in the log line.
    expect(logged).not.toContain(ciphertext)
    expect(logged).not.toContain('ghp_')
  })

  it('reports an undecryptable ciphertext through the injected debug sink', async () => {
    const ciphertext = Buffer.from('ghp_undecryptable_material').toString('base64')
    const debugLog = vi.fn()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const tokenStore = new TokenStore(store, failingSafeStorage(), debugLog)
    await writeFile(
      join(directory, 'settings.json'),
      JSON.stringify({ [GITHUB_TOKEN_ENC_KEY]: ciphertext }),
      'utf8'
    )

    expect(await tokenStore.getToken()).toBeNull()

    // The debug sink reaches autopacx_debug.log, unlike console.error.
    expect(debugLog).toHaveBeenCalledTimes(1)
    const [category, message] = debugLog.mock.calls[0] as [string, string]
    expect(category).toBe('TokenStore')
    // Same three facts as the console line: token present, undecryptable, keyring.
    expect(message).toMatch(/stored token/i)
    expect(message).toMatch(/cannot be decrypted/i)
    expect(message).toMatch(/keyring/)
    // Neither the ciphertext nor token material may reach the log sink.
    const seen = JSON.stringify(debugLog.mock.calls)
    expect(seen).not.toContain(ciphertext)
    expect(seen).not.toContain('ghp_')
  })

  it('does not call the debug sink when no token is stored', async () => {
    const debugLog = vi.fn()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const tokenStore = new TokenStore(store, fakeSafeStorage(), debugLog)

    expect(await tokenStore.getToken()).toBeNull()

    expect(debugLog).not.toHaveBeenCalled()
  })

  it('defaults the debug sink to a no-op so two-argument callers keep working', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const tokenStore = new TokenStore(store, failingSafeStorage())
    await writeFile(
      join(directory, 'settings.json'),
      JSON.stringify({ [GITHUB_TOKEN_ENC_KEY]: Buffer.from('x').toString('base64') }),
      'utf8'
    )

    await expect(tokenStore.getToken()).resolves.toBeNull()
  })

  it('stays silent when no token is stored, so only undecryptable tokens are logged', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const tokenStore = new TokenStore(store, fakeSafeStorage())

    expect(await tokenStore.getToken()).toBeNull()

    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('reports hasToken() false when a stored ciphertext cannot be decrypted', async () => {
    const tokenStore = new TokenStore(store, {
      isEncryptionAvailable: () => true,
      encryptString: (plainText: string) => Buffer.from(plainText),
      decryptString: () => {
        throw new Error('wrong keyring')
      }
    })
    await writeFile(
      join(directory, 'settings.json'),
      JSON.stringify({ [GITHUB_TOKEN_ENC_KEY]: Buffer.from('x').toString('base64') }),
      'utf8'
    )
    vi.spyOn(console, 'error').mockImplementation(() => {})

    expect(await tokenStore.hasToken()).toBe(false)
  })
})
