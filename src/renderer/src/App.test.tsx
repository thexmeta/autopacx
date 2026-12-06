// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { App } from './App'
import { installMockApi } from './test-utils'

afterEach(cleanup)

describe('App', () => {
  it('shows the runtime version from getVersion(), not the static bridge field', async () => {
    installMockApi({
      version: '0.2.0',
      getVersion: vi.fn().mockResolvedValue('0.2.2-beta')
    })

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>
    )

    expect(await screen.findByText('v0.2.2-beta')).toBeInTheDocument()
    expect(screen.queryByText('v0.2.0')).not.toBeInTheDocument()
  })
})
