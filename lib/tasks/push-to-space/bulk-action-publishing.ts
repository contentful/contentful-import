import PQueue from 'p-queue'
import { PlainClientAPI } from 'contentful-management'
import { logEmitter } from 'contentful-batch-libs'
import {
  isLocaleScopingUnavailable,
  isLocalePublishingRejectedError,
  markLocaleScopingUnavailable
} from '../../utils/locale-publishing'

// Entry/Asset publish via the Bulk Action API (AIS-1463, AIS-1466). Content types are not
// a supported Bulk Action entity type and stay on the per-entity path in publishing.ts.
export const BULK_ACTION_BATCH_SIZE = 200
const BULK_ACTION_CONCURRENCY = 5
const POLL_INTERVAL_MS = 1500
const POLL_MAX_ATTEMPTS = 120

export function chunk<T> (items: T[], size: number): T[][] {
  const batches: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    batches.push(items.slice(i, i + size))
  }
  return batches
}

/**
 * Runs one task per batch, capped at BULK_ACTION_CONCURRENCY concurrent submissions.
 * Contentful allows at most 5 active Bulk Actions per space at once - submitting every
 * batch via a bare `Promise.all` (no cap) blows past that and triggers a `429 "Too many
 * pending requests"` storm, which the SDK's own 429 retry can't recover from when 20+
 * requests are all retrying in lockstep for the same 5 slots. This fixes that by never
 * having more than BULK_ACTION_CONCURRENCY batches in flight.
 *
 * This is independent of, and doesn't replace, the shared `requestQueue` (--rate-limit,
 * default 7/s) that every request in the import goes through, including each batch's
 * own submit/poll calls (see `waitForBulkAction`). The two rarely collide in practice: a
 * batch holds its concurrency-5 slot for the whole poll loop, but only actually asks
 * requestQueue for a slot at the instant it submits or polls - the wait between polls
 * happens outside both queues - so the worst-case simultaneous request burst from this
 * is 5, under the default rate limit. A user-set --rate-limit below 5 is what makes
 * requestQueue the binding constraint instead.
 */
async function runBatchesWithConcurrency<T> (batches: T[][], task: (batch: T[]) => Promise<void>): Promise<void> {
  const queue = new PQueue({ concurrency: BULK_ACTION_CONCURRENCY })
  await Promise.all(batches.map((batch) => queue.add(() => task(batch))))
}

// A V2 action (submitted via client.bulkAction.publishV2, which POSTs to
// /bulk_actions) can only be polled back via client.bulkAction.getV2 (GET
// /bulk_actions/:id) - the v1 getter (GET /bulk_actions/actions/:id) that whole-entity
// publish/unpublish use rejects a V2 action id with a 422 "Use new API to retrieve
// BulkAction.v2." Polling a V2 action with the v1 getter looks exactly like the job
// erroring - every poll attempt throws - so every V2 batch always fell back to
// per-entity publish, which then hit VersionMismatch because the V2 publish had in
// fact already gone through server-side (confirmed against a live space: AIS-1462
// benchmark run against a live space, lost 250/250 locale-scoped entries this way).
//
// Only the poll's HTTP call goes through requestQueue, same as asset processing
// (AIS-1345/#1728) - the setTimeout wait happens outside it so a batch waiting on
// completion doesn't hold a rate-limit slot the whole time.
export async function waitForBulkAction (
  client: PlainClientAPI,
  spaceId: string,
  environmentId: string,
  bulkActionId: string,
  requestQueue: PQueue,
  pollIntervalMs = POLL_INTERVAL_MS,
  maxAttempts = POLL_MAX_ATTEMPTS,
  apiVersion: 'v1' | 'v2' = 'v1'
): Promise<any> {
  const getAction = apiVersion === 'v2' ? client.bulkAction.getV2 : client.bulkAction.get
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const action: any = await requestQueue.add(() => getAction({ spaceId, environmentId, bulkActionId } as any))
    if (action.sys.status === 'succeeded' || action.sys.status === 'failed') {
      return action
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs))
  }
  throw new Error(`BulkAction ${bulkActionId} polling timed out`)
}

type BulkPublishResult = { published: any[], needsFallback: any[] }

/**
 * A failed BulkAction's `error.details.errors[]` names the specific entity that failed
 * (`entity.sys.id`), confirmed against a real UnresolvedLinks failure (AIS-1460 follow-up
 * empirical test) - this is NOT purely batch-level despite the Bulk Action API reference
 * only documenting a single top-level `error` object. Entities not named in that array are
 * assumed to have succeeded. Returns null (caller falls back the whole batch) when the
 * error doesn't have this shape, since that's the only case we can't attribute to specific
 * entities.
 */
function splitBulkActionFailure (batch: any[], error: any): { succeeded: any[], failed: any[] } | null {
  const perEntityErrors = error?.details?.errors
  if (!Array.isArray(perEntityErrors) || perEntityErrors.length === 0) {
    return null
  }

  const failedIds = new Set(
    perEntityErrors
      .map((entityError: any) => entityError?.entity?.sys?.id)
      .filter((id: any) => typeof id === 'string')
  )
  if (failedIds.size === 0) {
    return null
  }

  const succeeded: any[] = []
  const failed: any[] = []
  for (const entity of batch) {
    (failedIds.has(entity.sys.id) ? failed : succeeded).push(entity)
  }
  return { succeeded, failed }
}

/**
 * Whole-entity publish for a batch of Entries/Assets via the Bulk Action API. A batch
 * whose failure names specific entities (see `splitBulkActionFailure`) only falls back
 * those entities; one that doesn't is returned wholesale in `needsFallback`.
 */
export async function runBulkActionPublish (
  entities: any[],
  client: PlainClientAPI,
  spaceId: string,
  environmentId: string,
  requestQueue: PQueue
): Promise<BulkPublishResult> {
  const published: any[] = []
  const needsFallback: any[] = []

  await runBatchesWithConcurrency(chunk(entities, BULK_ACTION_BATCH_SIZE), (batch) => runPublishBatch(batch, client, spaceId, environmentId, requestQueue, published, needsFallback))

  return { published, needsFallback }
}

async function runPublishBatch (batch: any[], client: PlainClientAPI, spaceId: string, environmentId: string, requestQueue: PQueue, published: any[], needsFallback: any[]) {
  const payload = {
    entities: {
      sys: { type: 'Array' as const },
      items: batch.map((entity) => ({
        sys: { type: 'Link' as const, linkType: entity.sys.type, id: entity.sys.id, version: entity.sys.version }
      }))
    }
  }

  try {
    const action = await requestQueue.add(() => client.bulkAction.publish({ spaceId, environmentId } as any, payload as any))
    const completed = await waitForBulkAction(client, spaceId, environmentId, action.sys.id, requestQueue)

    if (completed.sys.status === 'succeeded') {
      published.push(...batch)
    } else {
      const split = splitBulkActionFailure(batch, completed.error)
      if (split) {
        published.push(...split.succeeded)
        needsFallback.push(...split.failed)
        logEmitter.emit('warning', `Bulk publish batch: ${split.failed.length}/${batch.length} entities failed and will fall back to per-entity publish: ${JSON.stringify(completed.error)}`)
      } else {
        logEmitter.emit('warning', `Bulk publish batch of ${batch.length} failed, falling back to per-entity publish: ${JSON.stringify(completed.error)}`)
        needsFallback.push(...batch)
      }
    }
  } catch (err) {
    logEmitter.emit('warning', `Bulk publish batch of ${batch.length} errored, falling back to per-entity publish: ${err instanceof Error ? err.message : String(err)}`)
    needsFallback.push(...batch)
  }
}

/**
 * Locale-scoped publish via the Bulk Action V2 API (AIS-1466). Mirrors the fallback
 * already used for per-entity locale-scoped publish in `publishEntityLocales`
 * (lib/utils/locale-publishing.ts): a batch the destination rejects (403/400) marks
 * locale scoping unavailable for the rest of the run - which both halts this run's
 * remaining batches from attempting V2 and returns the rejected batch in
 * `needsFallback` so the caller republishes it whole-entity.
 *
 * Entitlement (Premium/Enterprise) is expected to have already been checked by the
 * caller (`ensureLocalePublishingEntitlement`) before this is reached, same as the
 * existing per-entity locale-scoped publish path.
 */
export async function runBulkActionPublishV2 (
  entities: any[],
  localesByEntityId: Map<string, string[]>,
  client: PlainClientAPI,
  spaceId: string,
  environmentId: string,
  requestQueue: PQueue
): Promise<BulkPublishResult> {
  const published: any[] = []
  const needsFallback: any[] = []

  await runBatchesWithConcurrency(chunk(entities, BULK_ACTION_BATCH_SIZE), (batch) => runPublishV2Batch(batch, localesByEntityId, client, spaceId, environmentId, requestQueue, published, needsFallback))

  return { published, needsFallback }
}

async function runPublishV2Batch (batch: any[], localesByEntityId: Map<string, string[]>, client: PlainClientAPI, spaceId: string, environmentId: string, requestQueue: PQueue, published: any[], needsFallback: any[]) {
  // Locale scoping may have been marked unavailable by a batch that finished sooner -
  // skip straight to fallback rather than make a call we already know will be rejected.
  if (isLocaleScopingUnavailable(client)) {
    needsFallback.push(...batch)
    return
  }

  const payload = {
    action: 'publish' as const,
    entities: batch.map((entity) => ({
      entity: { sys: { type: 'Link' as const, linkType: entity.sys.type, id: entity.sys.id, version: entity.sys.version } },
      add: { fields: { '*': localesByEntityId.get(entity.sys.id) || [] } }
    }))
  }

  try {
    const action = await requestQueue.add(() => client.bulkAction.publishV2({ spaceId, environmentId } as any, payload as any))
    const completed = await waitForBulkAction(client, spaceId, environmentId, action.sys.id, requestQueue, POLL_INTERVAL_MS, POLL_MAX_ATTEMPTS, 'v2')

    if (completed.sys.status === 'succeeded') {
      published.push(...batch)
    } else {
      const split = splitBulkActionFailure(batch, completed.error)
      if (split) {
        published.push(...split.succeeded)
        needsFallback.push(...split.failed)
        logEmitter.emit('warning', `Bulk locale-scoped publish batch: ${split.failed.length}/${batch.length} entities failed and will fall back to whole-entity publish: ${JSON.stringify(completed.error)}`)
      } else {
        logEmitter.emit('warning', `Bulk locale-scoped publish batch of ${batch.length} failed, falling back to whole-entity publish: ${JSON.stringify(completed.error)}`)
        needsFallback.push(...batch)
      }
    }
  } catch (err) {
    if (isLocalePublishingRejectedError(err)) {
      markLocaleScopingUnavailable(client, `The destination rejected a locale-scoped Bulk Action, starting with ${batch[0]?.sys?.type} ${batch[0]?.sys?.id}.`)
    } else {
      logEmitter.emit('warning', `Bulk locale-scoped publish batch of ${batch.length} errored, falling back to whole-entity publish: ${err instanceof Error ? err.message : String(err)}`)
    }
    needsFallback.push(...batch)
  }
}

/**
 * Whole-entity unpublish for a batch of Entries/Assets via the Bulk Action API
 * (AIS-1467). Not yet wired into the draft-locale demotion step
 * (`unpublishEntityLocales` in publishing.ts) - that step is per-locale, not
 * whole-entity, and would need the V2 unpublish payload shape; tracked as a
 * follow-up rather than silently dropped.
 */
export async function runBulkActionUnpublish (
  entities: any[],
  client: PlainClientAPI,
  spaceId: string,
  environmentId: string,
  requestQueue: PQueue
): Promise<BulkPublishResult> {
  const published: any[] = []
  const needsFallback: any[] = []

  await runBatchesWithConcurrency(chunk(entities, BULK_ACTION_BATCH_SIZE), async (batch) => {
    const payload = {
      entities: {
        sys: { type: 'Array' as const },
        items: batch.map((entity) => ({
          sys: { type: 'Link' as const, linkType: entity.sys.type, id: entity.sys.id }
        }))
      }
    }

    try {
      const action = await requestQueue.add(() => client.bulkAction.unpublish({ spaceId, environmentId } as any, payload as any))
      const completed = await waitForBulkAction(client, spaceId, environmentId, action.sys.id, requestQueue)

      if (completed.sys.status === 'succeeded') {
        published.push(...batch)
      } else {
        const split = splitBulkActionFailure(batch, completed.error)
        if (split) {
          published.push(...split.succeeded)
          needsFallback.push(...split.failed)
          logEmitter.emit('warning', `Bulk unpublish batch: ${split.failed.length}/${batch.length} entities failed and will fall back to per-entity unpublish: ${JSON.stringify(completed.error)}`)
        } else {
          logEmitter.emit('warning', `Bulk unpublish batch of ${batch.length} failed, falling back to per-entity unpublish: ${JSON.stringify(completed.error)}`)
          needsFallback.push(...batch)
        }
      }
    } catch (err) {
      logEmitter.emit('warning', `Bulk unpublish batch of ${batch.length} errored, falling back to per-entity unpublish: ${err instanceof Error ? err.message : String(err)}`)
      needsFallback.push(...batch)
    }
  })

  return { published, needsFallback }
}
