import PQueue from 'p-queue'
import {
  chunk,
  waitForBulkAction,
  runBulkActionPublish,
  runBulkActionPublishV2,
  runBulkActionUnpublish,
  BULK_ACTION_BATCH_SIZE
} from '../../../../lib/tasks/push-to-space/bulk-action-publishing'
import { logEmitter } from 'contentful-batch-libs'
import { makePlainClientMock as makeClient } from '../../helpers/plain-client-mock'
import { isLocaleScopingUnavailable } from '../../../../lib/utils/locale-publishing'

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

describe('chunk', () => {
  test('splits into batches of the given size', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]])
  })

  test('returns a single batch when below the size', () => {
    expect(chunk([1, 2], 5)).toEqual([[1, 2]])
  })

  test('returns an empty array for empty input', () => {
    expect(chunk([], 5)).toEqual([])
  })
})

describe('waitForBulkAction', () => {
  test('polls until the action succeeds', async () => {
    const client = makeClient()
    client.bulkAction.get
      .mockResolvedValueOnce({ sys: { id: 'action-1', status: 'inProgress' } })
      .mockResolvedValueOnce({ sys: { id: 'action-1', status: 'inProgress' } })
      .mockResolvedValueOnce({ sys: { id: 'action-1', status: 'succeeded' } })

    const result = await waitForBulkAction(client, spaceId, environmentId, 'action-1', requestQueue, 0, 10)

    expect(result.sys.status).toBe('succeeded')
    expect(client.bulkAction.get).toHaveBeenCalledTimes(3)
  })

  test('stops polling once the action fails', async () => {
    const client = makeClient()
    client.bulkAction.get.mockResolvedValueOnce({ sys: { id: 'action-1', status: 'failed' }, error: { message: 'nope' } })

    const result = await waitForBulkAction(client, spaceId, environmentId, 'action-1', requestQueue, 0, 10)

    expect(result.sys.status).toBe('failed')
    expect(client.bulkAction.get).toHaveBeenCalledTimes(1)
  })

  test('throws when the action never settles within the attempt budget', async () => {
    const client = makeClient()
    client.bulkAction.get.mockResolvedValue({ sys: { id: 'action-1', status: 'inProgress' } })

    await expect(waitForBulkAction(client, spaceId, environmentId, 'action-1', requestQueue, 0, 3))
      .rejects.toThrow(/polling timed out/)
    expect(client.bulkAction.get).toHaveBeenCalledTimes(3)
  })
})

function entity (type: string, id: string, version = 1) {
  return { sys: { type, id, version } }
}

describe('runBulkActionPublish', () => {
  test('publishes a single batch of entries', async () => {
    const client = makeClient()
    client.bulkAction.publish.mockResolvedValue({ sys: { id: 'action-1', status: 'created' } })
    client.bulkAction.get.mockResolvedValue({ sys: { id: 'action-1', status: 'succeeded' } })

    const entities = [entity('Entry', '1'), entity('Entry', '2')]
    const { published, needsFallback } = await runBulkActionPublish(entities, client, spaceId, environmentId, requestQueue)

    expect(published).toEqual(entities)
    expect(needsFallback).toHaveLength(0)
    expect(client.bulkAction.publish).toHaveBeenCalledTimes(1)
    const [, payload] = client.bulkAction.publish.mock.calls[0]
    expect(payload.entities.items).toEqual([
      { sys: { type: 'Link', linkType: 'Entry', id: '1', version: 1 } },
      { sys: { type: 'Link', linkType: 'Entry', id: '2', version: 1 } }
    ])
  })

  // AIS-1462 follow-up: neither the submit nor the poll call was going through the
  // app's shared, rate-limited requestQueue at all, so bulk publish traffic silently
  // ignored --rate-limit (a different shape of bug than AIS-1345/#1728, which was a
  // poll loop holding a queue slot hostage while waiting - this queue was never
  // touched in the first place).
  test('paces the submit and poll calls through the shared requestQueue', async () => {
    const client = makeClient()
    client.bulkAction.publish.mockResolvedValue({ sys: { id: 'action-1', status: 'created' } })
    client.bulkAction.get.mockResolvedValue({ sys: { id: 'action-1', status: 'succeeded' } })

    const addSpy = jest.spyOn(requestQueue, 'add')

    await runBulkActionPublish([entity('Entry', '1')], client, spaceId, environmentId, requestQueue)

    // One call for the submit, one for the single poll.
    expect(addSpy).toHaveBeenCalledTimes(2)
  })

  test('splits entities larger than the batch size into multiple batches', async () => {
    const client = makeClient()
    client.bulkAction.publish.mockResolvedValue({ sys: { id: 'action-1', status: 'created' } })
    client.bulkAction.get.mockResolvedValue({ sys: { id: 'action-1', status: 'succeeded' } })

    const entities = Array.from({ length: BULK_ACTION_BATCH_SIZE + 1 }, (_, i) => entity('Asset', `${i}`))
    const { published, needsFallback } = await runBulkActionPublish(entities, client, spaceId, environmentId, requestQueue)

    expect(published).toHaveLength(entities.length)
    expect(needsFallback).toHaveLength(0)
    expect(client.bulkAction.publish).toHaveBeenCalledTimes(2)
  })

  test('falls back a batch whose Bulk Action fails', async () => {
    const client = makeClient()
    client.bulkAction.publish.mockResolvedValue({ sys: { id: 'action-1', status: 'created' } })
    client.bulkAction.get.mockResolvedValue({ sys: { id: 'action-1', status: 'failed' }, error: { message: 'nope' } })

    const entities = [entity('Entry', '1')]
    const { published, needsFallback } = await runBulkActionPublish(entities, client, spaceId, environmentId, requestQueue)

    expect(published).toHaveLength(0)
    expect(needsFallback).toEqual(entities)
    expect(mockEmit.mock.calls.some((args) => args[0] === 'warning')).toBe(true)
  })

  test('never submits more than 5 batches concurrently - Contentful allows at most 5 active Bulk Actions per space', async () => {
    const client = makeClient()
    let inFlight = 0
    let peakInFlight = 0

    client.bulkAction.publish.mockImplementation(async () => {
      inFlight++
      peakInFlight = Math.max(peakInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 10))
      inFlight--
      return { sys: { id: 'action-1', status: 'created' } }
    })
    client.bulkAction.get.mockResolvedValue({ sys: { id: 'action-1', status: 'succeeded' } })

    const entities = Array.from({ length: BULK_ACTION_BATCH_SIZE * 8 }, (_, i) => entity('Entry', `${i}`))
    await runBulkActionPublish(entities, client, spaceId, environmentId, requestQueue)

    expect(client.bulkAction.publish).toHaveBeenCalledTimes(8)
    expect(peakInFlight).toBeLessThanOrEqual(5)
  })

  test('falls back a batch whose submission rejects', async () => {
    const client = makeClient()
    client.bulkAction.publish.mockRejectedValue(new Error('503 Service Unavailable'))

    const entities = [entity('Entry', '1')]
    const { published, needsFallback } = await runBulkActionPublish(entities, client, spaceId, environmentId, requestQueue)

    expect(published).toHaveLength(0)
    expect(needsFallback).toEqual(entities)
  })

  test('falls back only the entity named in error.details.errors, e.g. an unresolved link', async () => {
    const client = makeClient()
    client.bulkAction.publish.mockResolvedValue({ sys: { id: 'action-1', status: 'created' } })
    client.bulkAction.get.mockResolvedValue({
      sys: { id: 'action-1', status: 'failed' },
      error: {
        sys: { type: 'Error', id: 'BulkActionFailed' },
        details: {
          errors: [
            { entity: { sys: { id: '2' } }, error: { sys: { id: 'UnresolvedLinks' } } }
          ]
        }
      }
    })

    const entities = [entity('Entry', '1'), entity('Entry', '2')]
    const { published, needsFallback } = await runBulkActionPublish(entities, client, spaceId, environmentId, requestQueue)

    expect(published).toEqual([entity('Entry', '1')])
    expect(needsFallback).toEqual([entity('Entry', '2')])
    expect(mockEmit.mock.calls.some((args) => args[0] === 'warning')).toBe(true)
  })

  test('falls back the whole batch when the failure has no per-entity detail', async () => {
    const client = makeClient()
    client.bulkAction.publish.mockResolvedValue({ sys: { id: 'action-1', status: 'created' } })
    client.bulkAction.get.mockResolvedValue({
      sys: { id: 'action-1', status: 'failed' },
      error: { sys: { type: 'Error', id: 'BulkActionFailed' } }
    })

    const entities = [entity('Entry', '1'), entity('Entry', '2')]
    const { published, needsFallback } = await runBulkActionPublish(entities, client, spaceId, environmentId, requestQueue)

    expect(published).toHaveLength(0)
    expect(needsFallback).toEqual(entities)
  })
})

describe('runBulkActionPublishV2', () => {
  test('publishes a batch scoped to the given locales', async () => {
    const client = makeClient()
    client.bulkAction.publishV2.mockResolvedValue({ sys: { id: 'action-1', status: 'created' } })
    client.bulkAction.getV2.mockResolvedValue({ sys: { id: 'action-1', status: 'succeeded' } })

    const entities = [entity('Entry', '1')]
    const localesByEntityId = new Map([['1', ['en-US']]])
    const { published, needsFallback } = await runBulkActionPublishV2(entities, localesByEntityId, client, spaceId, environmentId, requestQueue)

    expect(published).toEqual(entities)
    expect(needsFallback).toHaveLength(0)
    const [, payload] = client.bulkAction.publishV2.mock.calls[0]
    expect(payload.entities[0].add.fields['*']).toEqual(['en-US'])
    // A V2 action can only be polled via getV2 - polling it with the v1 get (as this
    // once did) gets a 422 "Use new API to retrieve BulkAction.v2." from the real API.
    expect(client.bulkAction.getV2).toHaveBeenCalledWith(expect.objectContaining({ bulkActionId: 'action-1' }))
    expect(client.bulkAction.get).not.toHaveBeenCalled()
  })

  test('marks locale scoping unavailable and falls back when the destination rejects it', async () => {
    const client = makeClient()
    const rejection: any = new Error('Forbidden')
    rejection.status = 403
    client.bulkAction.publishV2.mockRejectedValue(rejection)

    const entities = [entity('Entry', '1'), entity('Entry', '2')]
    const localesByEntityId = new Map([['1', ['en-US']], ['2', ['en-US']]])
    const { published, needsFallback } = await runBulkActionPublishV2(entities, localesByEntityId, client, spaceId, environmentId, requestQueue)

    expect(published).toHaveLength(0)
    expect(needsFallback).toEqual(entities)
    expect(isLocaleScopingUnavailable(client)).toBe(true)
  })

  test('skips straight to fallback once locale scoping is already marked unavailable', async () => {
    const client = makeClient()
    const rejection: any = new Error('Forbidden')
    rejection.status = 403
    client.bulkAction.publishV2.mockRejectedValue(rejection)

    const localesByEntityId = new Map([['1', ['en-US']], ['2', ['en-US']]])

    // First call latches the client.
    await runBulkActionPublishV2([entity('Entry', '1')], localesByEntityId, client, spaceId, environmentId, requestQueue)
    client.bulkAction.publishV2.mockClear()

    const { published, needsFallback } = await runBulkActionPublishV2([entity('Entry', '2')], localesByEntityId, client, spaceId, environmentId, requestQueue)

    expect(published).toHaveLength(0)
    expect(needsFallback).toEqual([entity('Entry', '2')])
    expect(client.bulkAction.publishV2).not.toHaveBeenCalled()
  })

  test('falls back without latching on a non-entitlement failure', async () => {
    const client = makeClient()
    client.bulkAction.publishV2.mockRejectedValue(new Error('500 Internal Server Error'))

    const entities = [entity('Entry', '1')]
    const localesByEntityId = new Map([['1', ['en-US']]])
    const { published, needsFallback } = await runBulkActionPublishV2(entities, localesByEntityId, client, spaceId, environmentId, requestQueue)

    expect(published).toHaveLength(0)
    expect(needsFallback).toEqual(entities)
    expect(isLocaleScopingUnavailable(client)).toBe(false)
  })
})

describe('runBulkActionUnpublish', () => {
  test('unpublishes a batch of entries and assets', async () => {
    const client = makeClient()
    client.bulkAction.unpublish.mockResolvedValue({ sys: { id: 'action-1', status: 'created' } })
    client.bulkAction.get.mockResolvedValue({ sys: { id: 'action-1', status: 'succeeded' } })

    const entities = [entity('Entry', '1'), entity('Asset', '2')]
    const { published, needsFallback } = await runBulkActionUnpublish(entities, client, spaceId, environmentId, requestQueue)

    expect(published).toEqual(entities)
    expect(needsFallback).toHaveLength(0)
  })

  test('falls back a batch whose Bulk Action fails', async () => {
    const client = makeClient()
    client.bulkAction.unpublish.mockResolvedValue({ sys: { id: 'action-1', status: 'created' } })
    client.bulkAction.get.mockResolvedValue({ sys: { id: 'action-1', status: 'failed' }, error: { message: 'nope' } })

    const entities = [entity('Entry', '1')]
    const { published, needsFallback } = await runBulkActionUnpublish(entities, client, spaceId, environmentId, requestQueue)

    expect(published).toHaveLength(0)
    expect(needsFallback).toEqual(entities)
  })
})
