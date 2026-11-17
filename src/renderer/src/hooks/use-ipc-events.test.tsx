// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { IpcEvent } from '@core/index'
import { IpcEventsProvider, useActiveOperation } from './use-ipc-events'
import { installMockApi } from '../test-utils'

/**
 * Renders the provider with a live listener list, so a test can push an
 * {@link IpcEvent} through it exactly as the preload bridge would.
 */
function setup(): {
  emit: (event: IpcEvent) => void
  invalidate: ReturnType<typeof vi.spyOn>
  result: { current: ReturnType<typeof useActiveOperation> }
} {
  const listeners: Array<(event: IpcEvent) => void> = []
  installMockApi({
    onEvent: vi.fn((listener: (event: IpcEvent) => void) => {
      listeners.push(listener)
      return () => {}
    })
  })

  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const invalidate = vi.spyOn(client, 'invalidateQueries')

  const { result } = renderHook(() => useActiveOperation(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <IpcEventsProvider>{children}</IpcEventsProvider>
      </QueryClientProvider>
    )
  })

  return {
    emit: (event) => {
      act(() => {
        for (const listener of listeners) listener(event)
      })
    },
    invalidate,
    result
  }
}

describe('IpcEventsProvider', () => {
  it('shows a single-operation event as the active banner and clears it when terminal', () => {
    const { emit, result } = setup()

    emit({
      kind: 'operation',
      method: 'installApp',
      phase: 'installing',
      name: 'demo',
      completed: 0,
      total: 1
    })
    expect(result.current?.kind).toBe('operation')

    emit({
      kind: 'operation',
      method: 'installApp',
      phase: 'done',
      name: 'demo',
      completed: 1,
      total: 1
    })
    expect(result.current).toBeNull()
  })

  it('shows a batch progress event until every item is accounted for', () => {
    const { emit, result } = setup()

    emit({
      method: 'batchInstall',
      total: 2,
      completed: 1,
      successful: 1,
      failed: 0,
      currentOperation: 'demo'
    })
    expect(result.current?.kind).toBe('batch')

    emit({
      method: 'batchInstall',
      total: 2,
      completed: 2,
      successful: 2,
      failed: 0,
      currentOperation: 'demo'
    })
    expect(result.current).toBeNull()
  })

  it('never renders a progress banner for a data-changed event', () => {
    const { emit, result } = setup()

    emit({ kind: 'data-changed', keys: ['apps', 'debPackages', 'pacstallPackages'] })

    expect(result.current).toBeNull()
  })

  it('invalidates only the queries named by a data-changed event', () => {
    const { emit, invalidate } = setup()

    emit({ kind: 'data-changed', keys: ['apps'] })

    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['apps'] })
  })

  it('invalidates deb and pacstall queries when a data-changed event lists them', () => {
    const { emit, invalidate } = setup()

    emit({ kind: 'data-changed', keys: ['debPackages', 'pacstallPackages'] })

    expect(invalidate).toHaveBeenCalledTimes(2)
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['debPackages'] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['pacstallPackages'] })
    expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ['apps'] })
  })

  it('keeps the active banner when a data-changed event arrives mid-operation', () => {
    const { emit, result } = setup()

    emit({
      kind: 'operation',
      method: 'installDeb',
      phase: 'installing',
      name: 'demo',
      completed: 0,
      total: 1
    })
    emit({ kind: 'data-changed', keys: ['debPackages'] })

    expect(result.current?.kind).toBe('operation')
  })
})
