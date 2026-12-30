import PQueue from 'p-queue'
import {
  bulkCreateEntries,
  bulkUpdateEntries,
  BULK_ENTRY_OPERATION_CHUNK_SIZE
} from '../../../../lib/tasks/push-to-space/bulk-entry-operations'
import { logEmitter } from 'contentful-batch-libs'
import { makePlainClientMock as makeClient } from '../../helpers/plain-client-mock'

jest.mock('contentful-batch-libs', () => ({
  ...jest.requireActual('contentful-batch-libs'),
  logEmitter: {
    emit: jest.fn()
  }
}))

const mockEmit = jest.mocked(logEmitter.emit)

const spaceId = 'test-space'
const environmentId = 'master'

let requestQueue: PQueue

beforeEach(() => {
  requestQueue = new PQueue({ interval: 1000, intervalCap: 1000 })
})

afterEach(() => {
  mockEmit.mockClear()
})

function entry (id: string, version = 1) {
  return {
    sys: { type: 'Entry', id, version, contentType: { sys: { type: 'Link', linkType: 'ContentType', id: 'post' } } },
    fields: { title: { 'en-US': `Title ${id}` } }
  }
}

function succeededItem (id: string) {
  return { status: 'succeeded', entity: { sys: { type: 'Entry', id } } }
}

function failedItem () {
  // Per the documented example, a failed item carries only an error *type* code
  // (not the entry's own id) - there is no field here to identify which entry failed.
  return { status: 'failed', error: { sys: { type: 'Error', id: 'InvalidEntry' }, message: 'Validation error' } }
}

function completedResponse (items: any[]) {
  return { sys: { id: 'op-1', status: 'completed' }, result: { items } }
}

describe('bulkCreateEntries', () => {
  test('uploads a file and submits a create job for a single chunk', async () => {
    const client = makeClient()
    client.upload.create.mockResolvedValue({ sys: { type: 'Upload', id: 'upload-1' } })
    client.raw.post.mockResolvedValue({ sys: { id: 'op-1', status: 'created' } })
    client.raw.get.mockResolvedValue(completedResponse([succeededItem('1'), succeededItem('2')]))

    const entries = [entry('1'), entry('2')]
    const { succeeded, failed } = await bulkCreateEntries(entries, client, spaceId, environmentId, requestQueue)

    expect(succeeded).toEqual(entries)
    expect(failed).toHaveLength(0)
    expect(client.upload.create).toHaveBeenCalledTimes(1)
    expect(client.raw.post).toHaveBeenCalledWith(
      `/spaces/${spaceId}/environments/${environmentId}/bulk_operations/entries/create`,
      { upload: { sys: { type: 'Upload', id: 'upload-1' } } }
    )
  })

  // AIS-1462 follow-up: the upload, submit, and poll calls weren't going through the
  // app's shared, rate-limited requestQueue at all, so bulk entry create/update
  // traffic silently ignored --rate-limit.
  test('paces the upload, submit, and poll calls through the shared requestQueue', async () => {
    const client = makeClient()
    client.upload.create.mockResolvedValue({ sys: { type: 'Upload', id: 'upload-1' } })
    client.raw.post.mockResolvedValue({ sys: { id: 'op-1', status: 'created' } })
    client.raw.get.mockResolvedValue(completedResponse([succeededItem('1')]))

    const addSpy = jest.spyOn(requestQueue, 'add')

    await bulkCreateEntries([entry('1')], client, spaceId, environmentId, requestQueue)

    // One call for the upload, one for the submit, one for the single poll.
    expect(addSpy).toHaveBeenCalledTimes(3)
  })

  test('runs chunks sequentially, one job in flight at a time', async () => {
    const client = makeClient()
    const postOrder: string[] = []
    client.upload.create.mockResolvedValue({ sys: { type: 'Upload', id: 'upload-1' } })
    client.raw.post.mockImplementation(async () => {
      postOrder.push('post')
      return { sys: { id: `op-${postOrder.length}`, status: 'created' } }
    })
    client.raw.get.mockImplementation(async () => {
      const chunkSize = postOrder.length === 1 ? BULK_ENTRY_OPERATION_CHUNK_SIZE : 1
      const idOffset = postOrder.length === 1 ? 0 : BULK_ENTRY_OPERATION_CHUNK_SIZE
      return completedResponse(Array.from({ length: chunkSize }, (_, i) => succeededItem(`${idOffset + i}`)))
    })

    const entries = Array.from({ length: BULK_ENTRY_OPERATION_CHUNK_SIZE + 1 }, (_, i) => entry(`${i}`))
    const { succeeded, failed } = await bulkCreateEntries(entries, client, spaceId, environmentId, requestQueue)

    expect(succeeded).toHaveLength(entries.length)
    expect(failed).toHaveLength(0)
    expect(client.raw.post).toHaveBeenCalledTimes(2)
  })

  test('splits a chunk by per-item result, only falling back the entries that actually failed', async () => {
    const client = makeClient()
    client.upload.create.mockResolvedValue({ sys: { type: 'Upload', id: 'upload-1' } })
    client.raw.post.mockResolvedValue({ sys: { id: 'op-1', status: 'created' } })
    // The job as a whole is "completed" even though entry 2 failed - that's the
    // documented behavior ("completed... even if some individual entries failed").
    client.raw.get.mockResolvedValue(completedResponse([succeededItem('1'), failedItem(), succeededItem('3')]))

    const entries = [entry('1'), entry('2'), entry('3')]
    const { succeeded, failed } = await bulkCreateEntries(entries, client, spaceId, environmentId, requestQueue)

    expect(succeeded).toEqual([entries[0], entries[2]])
    expect(failed).toEqual([entries[1]])
    expect(mockEmit.mock.calls.some((args) => args[0] === 'warning' && String(args[1]).includes('1/3'))).toBe(true)
  })

  test('falls back only the entries missing from result.items, without relying on response order or length', async () => {
    const client = makeClient()
    client.upload.create.mockResolvedValue({ sys: { type: 'Upload', id: 'upload-1' } })
    client.raw.post.mockResolvedValue({ sys: { id: 'op-1', status: 'created' } })
    // Fewer items than submitted, and in a different order than submission - matching
    // is by sys.id, not by position or array length, so this should still correctly
    // identify entry '1' as succeeded and entry '2' as needing fallback.
    client.raw.get.mockResolvedValue(completedResponse([succeededItem('1')]))

    const entries = [entry('1'), entry('2')]
    const { succeeded, failed } = await bulkCreateEntries(entries, client, spaceId, environmentId, requestQueue)

    expect(succeeded).toEqual([entries[0]])
    expect(failed).toEqual([entries[1]])
  })

  test('falls back a chunk whose job fails with no per-item results at all', async () => {
    const client = makeClient()
    client.upload.create.mockResolvedValue({ sys: { type: 'Upload', id: 'upload-1' } })
    client.raw.post.mockResolvedValue({ sys: { id: 'op-1', status: 'created' } })
    client.raw.get.mockResolvedValue({ sys: { id: 'op-1', status: 'failed' }, error: { message: 'nope' } })

    const entries = [entry('1')]
    const { succeeded, failed } = await bulkCreateEntries(entries, client, spaceId, environmentId, requestQueue)

    expect(succeeded).toHaveLength(0)
    expect(failed).toEqual(entries)
    expect(mockEmit.mock.calls.some((args) => args[0] === 'warning')).toBe(true)
  })

  test('matches succeeded items by sys.id, not by array position - correct even if result.items comes back in a different order than submitted', async () => {
    const client = makeClient()
    client.upload.create.mockResolvedValue({ sys: { type: 'Upload', id: 'upload-1' } })
    client.raw.post.mockResolvedValue({ sys: { id: 'op-1', status: 'created' } })
    // Submitted order is 1, 2, 3 - result.items comes back as 3, failed, 1 (reversed and
    // with the failure moved up front). Pure position-based matching would misattribute
    // every entry; id-based matching gets all three right regardless.
    client.raw.get.mockResolvedValue(completedResponse([succeededItem('3'), failedItem(), succeededItem('1')]))

    const entries = [entry('1'), entry('2'), entry('3')]
    const { succeeded, failed } = await bulkCreateEntries(entries, client, spaceId, environmentId, requestQueue)

    expect(succeeded).toEqual([entries[0], entries[2]])
    expect(failed).toEqual([entries[1]])
  })

  test('falls back a chunk whose submission errors', async () => {
    const client = makeClient()
    client.upload.create.mockRejectedValue(new Error('503 Service Unavailable'))

    const entries = [entry('1')]
    const { succeeded, failed } = await bulkCreateEntries(entries, client, spaceId, environmentId, requestQueue)

    expect(succeeded).toHaveLength(0)
    expect(failed).toEqual(entries)
  })
})

describe('bulkUpdateEntries', () => {
  test('submits an update job carrying the given versions', async () => {
    const client = makeClient()
    client.upload.create.mockResolvedValue({ sys: { type: 'Upload', id: 'upload-1' } })
    client.raw.post.mockResolvedValue({ sys: { id: 'op-1', status: 'created' } })
    client.raw.get.mockResolvedValue(completedResponse([succeededItem('1')]))

    const entries = [entry('1', 6)]
    const { succeeded, failed } = await bulkUpdateEntries(entries, client, spaceId, environmentId, requestQueue)

    expect(succeeded).toEqual(entries)
    expect(failed).toHaveLength(0)
    expect(client.raw.post).toHaveBeenCalledWith(
      `/spaces/${spaceId}/environments/${environmentId}/bulk_operations/entries/update`,
      { upload: { sys: { type: 'Upload', id: 'upload-1' } } }
    )

    const [[, uploadArgs]] = client.upload.create.mock.calls
    const uploadedFile = JSON.parse(uploadArgs.file.toString())
    expect(uploadedFile[0].sys.version).toBe(6)
  })

  test('falls back only the entry whose item result failed, e.g. a version mismatch', async () => {
    const client = makeClient()
    client.upload.create.mockResolvedValue({ sys: { type: 'Upload', id: 'upload-1' } })
    client.raw.post.mockResolvedValue({ sys: { id: 'op-1', status: 'created' } })
    client.raw.get.mockResolvedValue(completedResponse([succeededItem('1'), failedItem()]))

    const entries = [entry('1', 6), entry('2', 6)]
    const { succeeded, failed } = await bulkUpdateEntries(entries, client, spaceId, environmentId, requestQueue)

    expect(succeeded).toEqual([entries[0]])
    expect(failed).toEqual([entries[1]])
  })

  test('falls back a chunk whose job fails with no per-item results at all', async () => {
    const client = makeClient()
    client.upload.create.mockResolvedValue({ sys: { type: 'Upload', id: 'upload-1' } })
    client.raw.post.mockResolvedValue({ sys: { id: 'op-1', status: 'created' } })
    client.raw.get.mockResolvedValue({ sys: { id: 'op-1', status: 'failed' }, error: { message: 'nope' } })

    const entries = [entry('1', 6)]
    const { succeeded, failed } = await bulkUpdateEntries(entries, client, spaceId, environmentId, requestQueue)

    expect(succeeded).toHaveLength(0)
    expect(failed).toEqual(entries)
  })
})
