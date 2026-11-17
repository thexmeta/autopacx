// SPDX-License-Identifier: MIT
// Copyright (c) 2024 PlebOne

import { lazy, Suspense, useMemo, useState, type JSX } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { AddAppInput, GitHubRepoSummaryWire, InstallOptions } from '@core/index'
import { installTypeFromString } from '@core/index'
import { TrackedApp } from '@core/models/tracked-app'
import { useActions } from '@renderer/src/hooks/use-actions'
import { useApps } from '@renderer/src/hooks/use-apps'
import {
  GITHUB_SEARCH_MIN_QUERY_LENGTH,
  githubSearchQueryKey,
  parseGithubRateLimit,
  useGithubSearch,
  type GithubSearchPage
} from '@renderer/src/hooks/use-github-search'
import { useGithubSearchDefaults } from '@renderer/src/hooks/use-settings'
import { cn } from '@renderer/src/lib/cn'
import { errorMessage } from '@renderer/src/lib/errors'
import { GithubAssetDialog } from './github-asset-dialog'
import { DialogFallback } from './lazy-dialog'
import { SearchField } from './search-field'
import { Badge, Button, EmptyState, Spinner } from './ui'

// Split into their own chunks and fetched the first time a dialog is opened, so
// the shared add-app and install-options surfaces stay out of the main bundle.
const AddAppDialog = lazy(() =>
  import('./add-app-dialog').then((module) => ({ default: module.AddAppDialog }))
)
const InstallOptionsDialog = lazy(() =>
  import('./install-options-dialog').then((module) => ({ default: module.InstallOptionsDialog }))
)

/** GitHub's search API never returns more than 1000 results for a query. */
const GITHUB_SEARCH_RESULT_CAP = 1000

/** Splits `owner/name`, tolerating a malformed value. */
function splitFullName(fullName: string): { owner: string; name: string } {
  const slash = fullName.indexOf('/')
  if (slash <= 0) return { owner: '', name: fullName }
  return { owner: fullName.slice(0, slash), name: fullName.slice(slash + 1) }
}

/**
 * The app the install steps below act on: every metadata field the add-app
 * dialog collected, so the installer's auto-pick filters on the configured
 * pattern instead of an empty one.
 */
function trackedAppFrom(
  repo: GitHubRepoSummaryWire,
  input: AddAppInput,
  id: number | null,
  targetPath: string | null
): TrackedApp {
  const { owner, name } = splitFullName(repo.full_name)
  return new TrackedApp({
    id,
    provider: input.provider ?? 'github',
    repoOwner: input.repoOwner.length > 0 ? input.repoOwner : owner,
    repoName: input.repoName.length > 0 ? input.repoName : name,
    displayName: input.displayName,
    assetFilterPattern: input.assetFilterPattern ?? null,
    tagPrefix: input.tagPrefix ?? null,
    architectures: input.architectures ?? [],
    includePrerelease: input.includePrerelease ?? false,
    installType: installTypeFromString(input.installType),
    launchCommand: input.launchCommand ?? null,
    packageName: input.packageName ?? null,
    targetPath,
    createdAt: new Date()
  })
}

/**
 * The destination the tracked app is recorded with: the confirmed one wins,
 * then an already-stored path, then none (the installer's own default).
 */
function resolveTargetPath(options: InstallOptions, stored: string | null): string | null {
  const confirmed = options.targetPath?.trim() ?? ''
  if (confirmed.length > 0) return confirmed
  return stored != null && stored.trim().length > 0 ? stored : null
}

/** Whether an add-app rejection means the row is already tracked. */
function isAlreadyExistsError(error: unknown): boolean {
  return /already exists/i.test(errorMessage(error))
}

/** Formats an ISO instant as a local date, falling back to the raw value. */
function formatDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString()
}

type GithubRepoRowProps = {
  repo: GitHubRepoSummaryWire
  /** True while this row's add-only request is in flight. */
  adding: boolean
  onInstall: () => void
  onAddToList: () => void
}

function GithubRepoRow({ repo, adding, onInstall, onAddToList }: GithubRepoRowProps): JSX.Element {
  return (
    <li className="bg-surface px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="truncate text-sm font-semibold text-text-strong">{repo.full_name}</span>
        {repo.license?.spdx_id ? <Badge tone="neutral">{repo.license.spdx_id}</Badge> : null}
      </div>
      {repo.description ? <p className="mt-0.5 text-xs text-muted">{repo.description}</p> : null}
      <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted">
        <span>★ {repo.stargazers_count.toLocaleString()}</span>
        {repo.language ? <span>{repo.language}</span> : null}
        <span>Updated {formatDate(repo.updated_at)}</span>
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        <Button
          variant="primary"
          size="small"
          aria-label={`Add and install ${repo.full_name}`}
          onClick={onInstall}
        >
          Add &amp; install
        </Button>
        <Button
          variant="ghost"
          size="small"
          aria-label={`Add ${repo.full_name} to list`}
          disabled={adding}
          onClick={onAddToList}
        >
          {adding ? 'Adding…' : 'Add to list'}
        </Button>
      </div>
    </li>
  )
}

export type GithubRepoResultsProps = {
  /** Opens the settings sheet so the user can add a GitHub token. */
  onOpenSettings?: () => void
}

/**
 * GitHub repository search results with debounced querying and "load more"
 * pagination up to GitHub's 1000-result cap.
 *
 * "Add & install" runs the add-app dialog first, seeded with the repository, so
 * the filters and install metadata are collected before the row is tracked; the
 * shared install-options dialog then supplies the destination, which is stored
 * on the new row. Only then is the release asset picked and the install run.
 */
export function GithubRepoResults({ onOpenSettings }: GithubRepoResultsProps): JSX.Element {
  const { sort, perPage } = useGithubSearchDefaults()
  const { addApp, installApp } = useActions()
  const { data: trackedApps } = useApps()
  const queryClient = useQueryClient()

  const [query, setQuery] = useState('')
  const [page, setPage] = useState(1)
  /** The repo whose Add & install flow is collecting metadata. */
  const [pendingRepo, setPendingRepo] = useState<GitHubRepoSummaryWire | null>(null)
  /** Metadata collected for `pendingRepo`, awaiting the destination. */
  const [metadata, setMetadata] = useState<{
    repo: GitHubRepoSummaryWire
    input: AddAppInput
  } | null>(null)
  /** The tracked app awaiting an asset choice, plus the confirmed destination. */
  const [installContext, setInstallContext] = useState<{
    repo: GitHubRepoSummaryWire
    app: TrackedApp
    options: InstallOptions
  } | null>(null)

  const search = useGithubSearch({ query, sort, perPage, page })
  const { data, debouncedQuery } = search
  const active = debouncedQuery.length >= GITHUB_SEARCH_MIN_QUERY_LENGTH

  // Derive the accumulated pages from the query cache rather than copying them
  // into component state: each "load more" adds a page query, and `data` (the
  // newest resolved page) drives recomputation.
  const view = useMemo(() => {
    // Read the accumulated pages straight from the cache so a page that is
    // still loading (or has failed) does not discard the pages already shown.
    if (!active) return { items: [], total: 0, incomplete: false }
    const keyFor = (target: number): readonly unknown[] =>
      githubSearchQueryKey({ query: debouncedQuery, sort, perPage, page: target })
    const first = queryClient.getQueryData<GithubSearchPage>(keyFor(1))
    const collected: GitHubRepoSummaryWire[] = []
    // `data` is the newest resolved page; reading it here both guards a stale
    // page number and makes this memo recompute when a page resolves, since the
    // direct `getQueryData` reads below are not reactive.
    const lastPage = Math.max(page, data?.page ?? 1)
    for (let current = 1; current <= lastPage; current++) {
      const cached = queryClient.getQueryData<GithubSearchPage>(keyFor(current))
      if (cached == null) break
      collected.push(...cached.result.items)
    }
    return {
      items: collected,
      total: first?.result.total_count ?? 0,
      incomplete: first?.result.incomplete_results === true
    }
  }, [active, queryClient, debouncedQuery, sort, perPage, page, data])

  const { items, total, incomplete } = view
  const canLoadMore =
    active && items.length > 0 && items.length < Math.min(total, GITHUB_SEARCH_RESULT_CAP)

  const rateLimit = useMemo(
    () => (search.isError ? parseGithubRateLimit(search.error) : null),
    [search.isError, search.error]
  )

  function handleQueryChange(value: string): void {
    setQuery(value)
    setPage(1)
  }

  /** Step 1 of Add & install: metadata collected, ask for the destination next. */
  function handleMetadataSubmit(input: AddAppInput): void {
    const repo = pendingRepo
    if (repo == null) return
    setPendingRepo(null)
    setMetadata({ repo, input })
  }

  /** Step 2: track the row with the confirmed destination, then pick an asset. */
  async function handleConfirmInstall(options: InstallOptions): Promise<void> {
    const context = metadata
    if (context == null) return
    const { repo, input } = context
    const targetPath = resolveTargetPath(options, input.targetPath ?? null)
    try {
      const id = await addApp.mutateAsync({ ...input, targetPath })
      setMetadata(null)
      setInstallContext({ repo, app: trackedAppFrom(repo, input, id, targetPath), options })
    } catch (error) {
      setMetadata(null)
      // The mutation's onError already raised the backend message. "Already
      // exists" is not a dead end: the row is tracked, so carry on to the asset
      // picker with the stored app, whose id the backend needs.
      if (!isAlreadyExistsError(error)) return
      const existing = findTracked(repo)
      if (existing != null) setInstallContext({ repo, app: existing, options })
    }
  }

  /** The tracked row for `repo`, if it is already in the list. */
  function findTracked(repo: GitHubRepoSummaryWire): TrackedApp | null {
    const { owner, name } = splitFullName(repo.full_name)
    return (
      (trackedApps ?? []).find(
        (app) => app.provider === 'github' && app.repoOwner === owner && app.repoName === name
      ) ?? null
    )
  }

  async function handleAssetConfirm(assetName: string | null): Promise<void> {
    const context = installContext
    if (context == null) return
    const { app, options } = context
    try {
      await installApp.mutateAsync({
        app,
        options: { ...options, assetName }
      })
    } catch {
      // The mutation's onError already raised a persistent notification.
    } finally {
      setInstallContext(null)
    }
  }

  /** Tracks the repository without installing anything. */
  async function handleAddToList(repo: GitHubRepoSummaryWire): Promise<void> {
    const { owner, name } = splitFullName(repo.full_name)
    try {
      await addApp.mutateAsync({ repoOwner: owner, repoName: name, displayName: name })
    } catch {
      // The mutation's onError already raised a persistent notification.
    }
  }

  const busy = addApp.isPending || installApp.isPending
  const loadingFirstPage = active && search.isPending && items.length === 0

  // `keepPreviousData` keeps the last page visible while the next query loads;
  // without an indicator that reads as stale results, so surface one and dim
  // the rows that no longer match the pending query.
  const searching = active && (search.isDebouncing || search.isFetching)
  const showInlineSearching = searching && !loadingFirstPage
  const showLoadMoreError = active && search.isError && rateLimit == null && items.length > 0

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 pb-3">
        <SearchField
          value={query}
          onChange={handleQueryChange}
          placeholder="Search GitHub repositories…"
          label="Search GitHub repositories"
        />
        {showInlineSearching ? (
          <span
            role="status"
            aria-live="polite"
            className="flex items-center gap-1.5 text-xs text-muted"
          >
            <Spinner className="size-3" />
            <span>Searching…</span>
          </span>
        ) : null}
        {incomplete ? <Badge tone="warning">Partial results</Badge> : null}
      </div>

      {active && items.length > 0 ? (
        <p className="pb-2 text-2xs text-muted">
          Showing {items.length.toLocaleString()} of{' '}
          {Math.min(total, GITHUB_SEARCH_RESULT_CAP).toLocaleString()}
          {total > GITHUB_SEARCH_RESULT_CAP ? ' (GitHub caps search results at 1,000)' : ''}
        </p>
      ) : null}

      {rateLimit ? (
        <div
          role="alert"
          className="mb-3 rounded-field border border-star/40 bg-star/10 px-3 py-2 text-xs text-star"
        >
          <p>
            GitHub search rate limit reached.
            {rateLimit.resetAt != null ? (
              <>
                {' '}
                Resets at{' '}
                <time dateTime={rateLimit.resetAt.toISOString()}>
                  {rateLimit.resetAt.toLocaleTimeString()}
                </time>
                .
              </>
            ) : null}
          </p>
          <Button
            variant="default"
            size="small"
            className="mt-2"
            onClick={() => onOpenSettings?.()}
          >
            Add a GitHub token
          </Button>
        </div>
      ) : null}

      {!active ? (
        <EmptyState
          title="Search GitHub repositories"
          description={`Type at least ${GITHUB_SEARCH_MIN_QUERY_LENGTH} characters to search.`}
        />
      ) : loadingFirstPage ? (
        <div
          role="status"
          aria-live="polite"
          className="flex items-center justify-center gap-2 py-16 text-sm text-muted"
        >
          <Spinner />
          <span>Searching GitHub…</span>
        </div>
      ) : search.isError && rateLimit == null && items.length === 0 ? (
        <EmptyState
          title="Could not search GitHub"
          description={search.error?.message ?? 'An unexpected error occurred.'}
          action={
            <Button variant="default" size="small" onClick={() => void search.refetch()}>
              Retry
            </Button>
          }
        />
      ) : items.length === 0 ? (
        <EmptyState title={`No repositories found for “${debouncedQuery}”`} />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <ul
            aria-label="GitHub repository results"
            className={cn(
              'min-h-0 flex-1 divide-y divide-border overflow-y-auto transition-opacity',
              searching && 'opacity-60'
            )}
          >
            {items.map((repo) => {
              const { owner, name } = splitFullName(repo.full_name)
              const adding =
                addApp.isPending &&
                addApp.variables?.repoOwner === owner &&
                addApp.variables?.repoName === name
              return (
                <GithubRepoRow
                  key={repo.full_name}
                  repo={repo}
                  adding={adding}
                  onInstall={() => setPendingRepo(repo)}
                  onAddToList={() => void handleAddToList(repo)}
                />
              )
            })}
          </ul>
          {showLoadMoreError ? (
            <div
              role="alert"
              className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-field border border-red/40 bg-red/10 px-3 py-2 text-xs text-red"
            >
              <span>{search.error?.message ?? 'Could not load more results.'}</span>
              <Button variant="default" size="small" onClick={() => void search.refetch()}>
                Retry
              </Button>
            </div>
          ) : null}
          {canLoadMore ? (
            <div className="pt-3">
              <Button
                variant="default"
                size="small"
                disabled={search.isFetching}
                onClick={() => setPage((current) => current + 1)}
              >
                {search.isFetching ? 'Loading…' : 'Load more'}
              </Button>
            </div>
          ) : null}
        </div>
      )}

      {pendingRepo != null ? (
        <Suspense fallback={<DialogFallback />}>
          <AddAppDialog
            open
            seed={{ repository: pendingRepo.full_name }}
            showTargetPath={false}
            onClose={() => setPendingRepo(null)}
            onSubmit={(input) => handleMetadataSubmit(input)}
          />
        </Suspense>
      ) : null}

      {metadata != null ? (
        <Suspense fallback={<DialogFallback />}>
          <InstallOptionsDialog
            app={trackedAppFrom(metadata.repo, metadata.input, null, null)}
            busy={busy}
            onCancel={() => setMetadata(null)}
            onConfirm={(options) => void handleConfirmInstall(options)}
          />
        </Suspense>
      ) : null}

      {installContext != null ? (
        <GithubAssetDialog
          repoOwner={installContext.app.repoOwner}
          repoName={installContext.app.repoName}
          displayName={installContext.repo.full_name}
          includePrerelease={installContext.app.includePrerelease}
          busy={installApp.isPending}
          onCancel={() => setInstallContext(null)}
          onConfirm={(assetName) => void handleAssetConfirm(assetName)}
        />
      ) : null}
    </div>
  )
}
