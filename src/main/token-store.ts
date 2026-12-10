// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import type { DebugLogSink } from './services/debug-logger'
import type { JsonStore } from './store/json-store'

/**
 * The subset of Electron's `safeStorage` this module needs.
 *
 * Declared structurally so the store is testable without Electron: production
 * passes `safeStorage` itself, tests pass a fake keyring.
 */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

/** On-disk key holding the base64-encoded encrypted token. */
export const GITHUB_TOKEN_ENC_KEY = 'github_token_enc'

/** Legacy on-disk key holding the token in plaintext; removed on migration. */
export const GITHUB_TOKEN_KEY = 'github_token'

/**
 * Logged when a ciphertext is stored but cannot be decrypted. Fixed text with no
 * payload: it must never carry the ciphertext or the token.
 */
const DECRYPT_FAILED_LOG =
  'GitHub token: a stored token is present but cannot be decrypted — the OS keyring ' +
  'may have changed. GitHub requests will be unauthenticated until the token is re-saved ' +
  'in Settings.'

/** Default sink for callers that have no logger; the failure still goes to stderr. */
const NOOP_DEBUG_LOG: DebugLogSink = () => {}

/**
 * Stores the GitHub personal access token encrypted at rest.
 *
 * The token lives in `settings.json` under {@link GITHUB_TOKEN_ENC_KEY} as a
 * base64 string produced by Electron's `safeStorage.encryptString`, which is
 * backed by the OS keyring (libsecret / KWallet / Keychain / DPAPI). The
 * plaintext {@link GITHUB_TOKEN_KEY} key is removed on every write and by
 * {@link migratePlaintext} on startup.
 *
 * When the keyring is unavailable `setToken` refuses rather than silently
 * writing plaintext; `hasToken`/`getToken` still recognise a legacy plaintext
 * token so the app keeps working until the user re-saves it. Both are also
 * decrypt-aware: a ciphertext the current keyring cannot open is treated as no
 * token, and `getToken` reports that once per call — to stderr and to the
 * injected debug sink — so anonymous requests are explainable.
 */
export class TokenStore {
  private readonly store: JsonStore
  private readonly safeStorage: SafeStorageLike
  private readonly debugLog: DebugLogSink

  constructor(
    store: JsonStore,
    safeStorage: SafeStorageLike,
    debugLog: DebugLogSink = NOOP_DEBUG_LOG
  ) {
    this.store = store
    this.safeStorage = safeStorage
    this.debugLog = debugLog
  }

  /**
   * Whether a usable token is configured: either an encrypted token that actually
   * decrypts, or a not-yet-migrated plaintext one.
   *
   * A stored ciphertext that cannot be decrypted (e.g. the keyring changed) counts
   * as no token, matching what {@link getToken} can hand to callers. This probe
   * stays silent — {@link getToken} logs the decrypt failure.
   */
  async hasToken(): Promise<boolean> {
    const settings = await this.store.readSettings()
    const encrypted = settings[GITHUB_TOKEN_ENC_KEY]
    if (typeof encrypted === 'string' && encrypted.length > 0) {
      return this.decryptStored(encrypted) !== null
    }
    const plaintext = settings[GITHUB_TOKEN_KEY]
    return typeof plaintext === 'string' && plaintext.length > 0
  }

  /**
   * The decrypted token, or `null` when unset. A stored ciphertext that cannot
   * be decrypted (e.g. the keyring changed) is reported as unset rather than
   * crashing the caller, and logged so requests going out unauthenticated are
   * explainable.
   */
  async getToken(): Promise<string | null> {
    const settings = await this.store.readSettings()
    const encrypted = settings[GITHUB_TOKEN_ENC_KEY]
    if (typeof encrypted === 'string' && encrypted.length > 0) {
      const token = this.decryptStored(encrypted)
      if (token === null) {
        console.error(DECRYPT_FAILED_LOG)
        // Also reach autopacx_debug.log: stderr is invisible in a packaged app.
        void this.debugLog('TokenStore', DECRYPT_FAILED_LOG)
      }
      return token
    }
    const plaintext = settings[GITHUB_TOKEN_KEY]
    return typeof plaintext === 'string' && plaintext.length > 0 ? plaintext : null
  }

  /** Decrypts a stored base64 ciphertext, or `null` when the keyring rejects it. */
  private decryptStored(encrypted: string): string | null {
    try {
      return this.safeStorage.decryptString(Buffer.from(encrypted, 'base64'))
    } catch {
      return null
    }
  }

  /**
   * Encrypts and persists `token`, removing the plaintext key. A blank token
   * clears the stored token.
   *
   * @throws when the keyring is unavailable and a non-blank token was given —
   * plaintext is never written silently.
   */
  async setToken(token: string): Promise<void> {
    const settings: Record<string, unknown> = { ...(await this.store.readSettings()) }

    if (token.trim().length === 0) {
      delete settings[GITHUB_TOKEN_KEY]
      delete settings[GITHUB_TOKEN_ENC_KEY]
      await this.store.writeSettings(settings)
      return
    }

    if (!this.safeStorage.isEncryptionAvailable()) {
      throw new Error(
        'Cannot store the GitHub token: OS keyring encryption (safeStorage) is ' +
          'unavailable. Install a keyring (gnome-keyring / kwallet) and try again.'
      )
    }

    settings[GITHUB_TOKEN_ENC_KEY] = this.safeStorage.encryptString(token).toString('base64')
    delete settings[GITHUB_TOKEN_KEY]
    await this.store.writeSettings(settings)
  }

  /**
   * Encrypts a legacy plaintext token found in `settings.json` and removes the
   * plaintext key.
   *
   * Returns `true` when a token was migrated. When the keyring is unavailable
   * the plaintext key is left untouched (it cannot be encrypted) and `false` is
   * returned; {@link getToken} keeps reading it in the meantime.
   */
  async migratePlaintext(): Promise<boolean> {
    const settings: Record<string, unknown> = { ...(await this.store.readSettings()) }
    const plaintext = settings[GITHUB_TOKEN_KEY]
    if (typeof plaintext !== 'string' || plaintext.length === 0) return false
    if (!this.safeStorage.isEncryptionAvailable()) return false

    settings[GITHUB_TOKEN_ENC_KEY] = this.safeStorage.encryptString(plaintext).toString('base64')
    delete settings[GITHUB_TOKEN_KEY]
    await this.store.writeSettings(settings)
    return true
  }
}
