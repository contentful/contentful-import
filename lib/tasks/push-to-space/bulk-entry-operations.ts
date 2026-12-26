import { PlainClientAPI } from 'contentful-management'
import { logEmitter } from 'contentful-batch-libs'
import { chunk } from './bulk-action-publishing'

// Entry create/update via the Bulk Entry Content Operations API (AIS-1464, AIS-1465).
// There is no SDK support for this API at all, so calls go through the plain client's
// `raw` escape hatch. Entries-only - content types and assets have no bulk create path
// and stay on the per-entity path in creation.ts.
export const BULK_ENTRY_OPERATION_CHUNK_SIZE = 10000
const POLL_INTERVAL_MS = 2000
const POLL_MAX_ATTEMPTS = 300

type BulkEntryOperationResult = { succeeded: any[], failed: any[] }

async function waitForBulkEntryOperation (
  client: PlainClientAPI,
  spaceId: string,
  environmentId: string,
  operationId: string
): Promise<any> {
  const url = `/spaces/${spaceId}/environments/${environmentId}/bulk_operations/${operationId}`

  for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
    const operation: any = await client.raw.get(url)
    if (operation.sys.status === 'completed' || operation.sys.status === 'failed') {
      return operation
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  throw new Error(`Bulk entry operation ${operationId} polling timed out`)
}

/**
 * Maps a completed job's `result.items` back onto the submitted batch by array index.
 *
 * The API's per-item result does not carry the entry's own `sys.id` on a failed item
 * (only `error.sys.id`, which is an error *type* code like "InvalidEntry", not an
 * entity identifier) - confirmed by reading the documented example response. Index
 * correlation (`result.items[i]` <-> submitted entry `[i]`) is the only way to map a
 * failure back to a specific entry, and it is NOT a guarantee the docs state anywhere -
 * it is an assumption about file-based bulk API conventions, unverified against a real
 * job. If the lengths don't match, something is badly wrong with that assumption, so
 * this bails out to the caller's whole-chunk fallback rather than guess.
 */
function splitByItemResult (batch: any[], items: any[] | undefined): BulkEntryOperationResult | null {
  if (!items || items.length !== batch.length) {
    return null
  }

  const succeeded: any[] = []
  const failed: any[] = []

  items.forEach((item, index) => {
    if (item.status === 'succeeded') {
      succeeded.push(batch[index])
    } else {
      failed.push(batch[index])
    }
  })

  return { succeeded, failed }
}

/**
 * Runs one bulk entries/{action} job per chunk, strictly sequentially - the Bulk Entry
 * Content Operations API only allows one job in flight per space at a time, so chunks
 * cannot be submitted concurrently the way Bulk Action batches are.
 *
 * Unlike the Bulk Action API (publish), this API reports a `status` of "succeeded" or
 * "failed" per item in `result.items`, even when the job as a whole is "completed" -
 * so a chunk is split by item result, not treated as all-or-nothing. A chunk whose job
 * fails outright, errors before/while polling, or whose `result.items` can't be
 * confidently mapped back onto the submitted batch (see `splitByItemResult`) falls back
 * to the per-entity create/update path wholesale, same as before.
 */
async function runBulkEntryOperation (
  action: 'create' | 'update',
  entries: any[],
  buildPayload: (entry: any) => any,
  client: PlainClientAPI,
  spaceId: string,
  environmentId: string
): Promise<BulkEntryOperationResult> {
  const succeeded: any[] = []
  const failed: any[] = []

  for (const batch of chunk(entries, BULK_ENTRY_OPERATION_CHUNK_SIZE)) {
    try {
      const file = JSON.stringify(batch.map(buildPayload))
      const upload = await client.upload.create({ spaceId, environmentId } as any, { file: Buffer.from(file) } as any)

      const operation: any = await client.raw.post(
        `/spaces/${spaceId}/environments/${environmentId}/bulk_operations/entries/${action}`,
        { upload: { sys: { type: 'Link', linkType: 'Upload', id: upload.sys.id } } }
      )

      const completed = await waitForBulkEntryOperation(client, spaceId, environmentId, operation.sys.id)

      const perItem = completed.sys.status === 'completed' || completed.sys.status === 'failed'
        ? splitByItemResult(batch, completed.result?.items)
        : null

      if (perItem) {
        succeeded.push(...perItem.succeeded)
        failed.push(...perItem.failed)
        if (perItem.failed.length > 0) {
          logEmitter.emit('warning', `Bulk entry ${action} job: ${perItem.failed.length}/${batch.length} entries failed and will fall back to per-entity ${action}`)
        }
      } else {
        logEmitter.emit('warning', `Bulk entry ${action} job for ${batch.length} entries could not be read per-item, falling back to per-entity ${action}: ${JSON.stringify(completed.error) ?? 'result.items missing or mismatched'}`)
        failed.push(...batch)
      }
    } catch (err) {
      logEmitter.emit('warning', `Bulk entry ${action} job for ${batch.length} entries errored, falling back to per-entity ${action}: ${err instanceof Error ? err.message : String(err)}`)
      failed.push(...batch)
    }
  }

  return { succeeded, failed }
}

export async function bulkCreateEntries (
  entries: any[],
  client: PlainClientAPI,
  spaceId: string,
  environmentId: string
): Promise<BulkEntryOperationResult> {
  return runBulkEntryOperation(
    'create',
    entries,
    (entry) => ({
      sys: { id: entry.sys.id, contentType: entry.sys.contentType },
      fields: entry.fields
    }),
    client,
    spaceId,
    environmentId
  )
}

/**
 * Bulk update is a full overwrite keyed on `sys.version`, same as the per-entity
 * `entry.update` it replaces. The caller is expected to have already reconciled
 * `entry.sys.version` against the destination's current version (same requirement the
 * existing per-entity update path has).
 */
export async function bulkUpdateEntries (
  entries: any[],
  client: PlainClientAPI,
  spaceId: string,
  environmentId: string
): Promise<BulkEntryOperationResult> {
  return runBulkEntryOperation(
    'update',
    entries,
    (entry) => ({
      sys: { id: entry.sys.id, version: entry.sys.version, contentType: entry.sys.contentType },
      fields: entry.fields
    }),
    client,
    spaceId,
    environmentId
  )
}
