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

afterEach(() => {
  mockEmit.mockClear()
})

function entry (id: string, version = 1) {
  return {
    sys: { type: 'Entry', id, version, contentType: { sys: { type: 'Link', linkType: 'ContentType', id: 'post' } } },
    fields: { title: { 'en-US': `Title ${id}` } }
  }
}

describe('bulkCreateEntries', () => {
  test('uploads a file and submits a create job for a single chunk', async () => {
    const client = makeClient()
    client.upload.create.mockResolvedValue({ sys: { type: 'Upload', id: 'upload-1' } })
    client.raw.post.mockResolvedValue({ sys: { id: 'op-1', status: 'created' } })
    client.raw.get.mockResolvedValue({ sys: { id: 'op-1', status: 'completed' } })

    const entries = [entry('1'), entry('2')]
    const { succeeded, failed } = await bulkCreateEntries(entries, client, spaceId, environmentId)

    expect(succeeded).toEqual(entries)
    expect(failed).toHaveLength(0)
    expect(client.upload.create).toHaveBeenCalledTimes(1)
    expect(client.raw.post).toHaveBeenCalledWith(
      `/spaces/${spaceId}/environments/${environmentId}/bulk_operations/entries/create`,
      { upload: { sys: { type: 'Link', linkType: 'Upload', id: 'upload-1' } } }
    )
  })

  test('runs chunks sequentially, one job in flight at a time', async () => {
    const client = makeClient()
    const postOrder: string[] = []
    client.upload.create.mockResolvedValue({ sys: { type: 'Upload', id: 'upload-1' } })
    client.raw.post.mockImplementation(async () => {
      postOrder.push('post')
      return { sys: { id: `op-${postOrder.length}`, status: 'created' } }
    })
    client.raw.get.mockResolvedValue({ sys: { id: 'op-1', status: 'completed' } })

    const entries = Array.from({ length: BULK_ENTRY_OPERATION_CHUNK_SIZE + 1 }, (_, i) => entry(`${i}`))
    const { succeeded, failed } = await bulkCreateEntries(entries, client, spaceId, environmentId)

    expect(succeeded).toHaveLength(entries.length)
    expect(failed).toHaveLength(0)
    expect(client.raw.post).toHaveBeenCalledTimes(2)
  })

  test('falls back a chunk whose job fails', async () => {
    const client = makeClient()
    client.upload.create.mockResolvedValue({ sys: { type: 'Upload', id: 'upload-1' } })
    client.raw.post.mockResolvedValue({ sys: { id: 'op-1', status: 'created' } })
    client.raw.get.mockResolvedValue({ sys: { id: 'op-1', status: 'failed' }, error: { message: 'nope' } })

    const entries = [entry('1')]
    const { succeeded, failed } = await bulkCreateEntries(entries, client, spaceId, environmentId)

    expect(succeeded).toHaveLength(0)
    expect(failed).toEqual(entries)
    expect(mockEmit.mock.calls.some((args) => args[0] === 'warning')).toBe(true)
  })

  test('falls back a chunk whose submission errors', async () => {
    const client = makeClient()
    client.upload.create.mockRejectedValue(new Error('503 Service Unavailable'))

    const entries = [entry('1')]
    const { succeeded, failed } = await bulkCreateEntries(entries, client, spaceId, environmentId)

    expect(succeeded).toHaveLength(0)
    expect(failed).toEqual(entries)
  })
})

describe('bulkUpdateEntries', () => {
  test('submits an update job carrying the given versions', async () => {
    const client = makeClient()
    client.upload.create.mockResolvedValue({ sys: { type: 'Upload', id: 'upload-1' } })
    client.raw.post.mockResolvedValue({ sys: { id: 'op-1', status: 'created' } })
    client.raw.get.mockResolvedValue({ sys: { id: 'op-1', status: 'completed' } })

    const entries = [entry('1', 6)]
    const { succeeded, failed } = await bulkUpdateEntries(entries, client, spaceId, environmentId)

    expect(succeeded).toEqual(entries)
    expect(failed).toHaveLength(0)
    expect(client.raw.post).toHaveBeenCalledWith(
      `/spaces/${spaceId}/environments/${environmentId}/bulk_operations/entries/update`,
      { upload: { sys: { type: 'Link', linkType: 'Upload', id: 'upload-1' } } }
    )

    const [[, uploadArgs]] = client.upload.create.mock.calls
    const uploadedFile = JSON.parse(uploadArgs.file.toString())
    expect(uploadedFile[0].sys.version).toBe(6)
  })

  test('falls back a chunk whose job fails', async () => {
    const client = makeClient()
    client.upload.create.mockResolvedValue({ sys: { type: 'Upload', id: 'upload-1' } })
    client.raw.post.mockResolvedValue({ sys: { id: 'op-1', status: 'created' } })
    client.raw.get.mockResolvedValue({ sys: { id: 'op-1', status: 'failed' }, error: { message: 'nope' } })

    const entries = [entry('1', 6)]
    const { succeeded, failed } = await bulkUpdateEntries(entries, client, spaceId, environmentId)

    expect(succeeded).toHaveLength(0)
    expect(failed).toEqual(entries)
  })
})
