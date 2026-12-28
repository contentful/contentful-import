import PQueue from 'p-queue'
import { createEntities, createLocales, createEntries, waitForContentTypesActive } from '../../../../lib/tasks/push-to-space/creation'

import { logEmitter } from 'contentful-batch-libs'
import { ContentfulValidationError } from '../../../../lib/utils/errors'
import { EntityTransformed } from '../../../../lib/types'
import { LocaleProps, TagProps } from 'contentful-management'
import { makePlainClientMock as makeClient } from '../../helpers/plain-client-mock'

jest.mock('contentful-batch-libs', () => ({
  ...jest.requireActual('contentful-batch-libs'),
  logEmitter: {
    emit: jest.fn()
  }
}))

const mockEmit = jest.mocked(logEmitter.emit)

let requestQueue

const spaceId = 'test-space'
const environmentId = 'master'

beforeEach(() => {
  // We set a high interval cap here because with the amount of data to fetch
  // We will otherwise run into timeouts of the tests due to being rate limited
  requestQueue = new PQueue({
    interval: 1000,
    intervalCap: 1000
  })
})

afterEach(() => {
  mockEmit.mockClear()
})

test('Create entities', () => {
  const client = makeClient()
  return createEntities({
    context: { client, spaceId, environmentId, type: 'Asset' },
    entities: [
      { original: { sys: {} }, transformed: { sys: { id: '123' } } as any },
      { original: { sys: {} }, transformed: { sys: { id: '456' } } as any }
    ],
    destinationEntitiesById: new Map([
      ['123', { sys: { id: '123', version: 6 } }]
    ]),
    requestQueue
  })
    .then(() => {
      expect(client.asset.createWithId.mock.calls).toHaveLength(1)
      expect(client.asset.update.mock.calls).toHaveLength(1)
      expect(mockEmit.mock.calls).toHaveLength(2)
      const logLevels = mockEmit.mock.calls.map((args) => args[0])
      expect(logLevels.indexOf('error') !== -1).toBeFalsy()
    })
})

test('Create entities and skip updates', () => {
  const client = makeClient()
  return createEntities({
    context: { client, spaceId, environmentId, type: 'Asset' },
    entities: [
      { original: { sys: {} }, transformed: { sys: { id: '123' } } as any },
      { original: { sys: {} }, transformed: { sys: { id: '456' } } as any }
    ],
    destinationEntitiesById: new Map([
      ['123', { sys: { id: '123', version: 6 } }]
    ]),
    skipUpdates: true,
    requestQueue
  })
    .then(() => {
      expect(client.asset.createWithId.mock.calls).toHaveLength(1)
      expect(client.asset.update.mock.calls).toHaveLength(0)
      expect(mockEmit.mock.calls).toHaveLength(2)
      const logLevels = mockEmit.mock.calls.map((args) => args[0])
      expect(logLevels.indexOf('error') !== -1).toBeFalsy()
    })
})

test('Create entities handle regular errors', () => {
  const creationError = new Error('could not create entity')
  const client = makeClient({
    asset: {
      update: jest.fn().mockRejectedValueOnce(creationError),
    },
  })

  const entries = [{
    original: { sys: { contentType: { sys: { id: 'ctid' } } } },
    transformed: { sys: { id: '123' }, fields: { gonefield: '', existingfield: '' } }
  }] as any[]

  const destinationEntries = new Map([
    ['123', { sys: { id: '123', version: 6 } }]
  ])

  return createEntities({
    context: { client, spaceId, environmentId, type: 'Asset' },
    entities: entries,
    destinationEntitiesById: destinationEntries,
    requestQueue
  })
    .then((result) => {
      expect(client.asset.update.mock.calls).toHaveLength(1)
      expect(mockEmit.mock.calls).toHaveLength(1)
      const warningCount = mockEmit.mock.calls.filter((args) => args[0] === 'warning').length
      const errorCount = mockEmit.mock.calls.filter((args) => args[0] === 'error').length
      expect(warningCount).toBe(0)
      expect(errorCount).toBe(1)
      expect(mockEmit.mock.calls[0][0]).toBe('error')
      expect(mockEmit.mock.calls[0][1]).toBe(creationError)
      expect(result).toHaveLength(0)
    })
})

test('Create entries', () => {
  const client = makeClient()
  const entries = [
    { original: { sys: { contentType: { sys: { id: 'ctid' } } } }, transformed: { sys: { id: '123' } } },
    { original: { sys: { contentType: { sys: { id: 'ctid' } } } }, transformed: { sys: { id: '456' } } },
    { original: { sys: { contentType: { sys: { id: 'ctid' } } } }, transformed: { sys: {} } }
  ]
  const destinationEntries = new Map([
    ['123', { sys: { id: '123', version: 6 } }]
  ])
  return createEntries({
    context: { client, spaceId, environmentId, type: 'Entry', skipContentModel: false },
    entities: entries,
    destinationEntitiesById: destinationEntries,
    skipUpdates: false,
    requestQueue
  })
    .then(() => {
      expect(client.entry.createWithId.mock.calls).toHaveLength(1)
      expect(client.entry.create.mock.calls).toHaveLength(1)
      expect(client.entry.update.mock.calls).toHaveLength(1)
      // Bulk create/update is attempted first; the mock client has no bulk entry
      // operations endpoint, so each attempt logs a warning before falling back to
      // the per-entity path exercised below.
      const logLevels = mockEmit.mock.calls.map((args) => args[0])
      expect(logLevels.filter((level) => level === 'warning')).toHaveLength(2)
      expect(logLevels.indexOf('error') !== -1).toBeFalsy()
    })
})

test('Create entries and skip updates', () => {
  const client = makeClient()
  const entries = [
    { original: { sys: { contentType: { sys: { id: 'ctid' } } } }, transformed: { sys: { id: '123' } } },
    { original: { sys: { contentType: { sys: { id: 'ctid' } } } }, transformed: { sys: { id: '456' } } },
    { original: { sys: { contentType: { sys: { id: 'ctid' } } } }, transformed: { sys: {} } }
  ]
  const destinationEntries = new Map([
    ['123', { sys: { id: '123', version: 6 } }]
  ])
  return createEntries({
    context: { client, spaceId, environmentId, type: 'Entry', skipContentModel: false },
    entities: entries,
    destinationEntitiesById: destinationEntries,
    skipUpdates: true,
    requestQueue
  })
    .then(() => {
      expect(client.entry.createWithId.mock.calls).toHaveLength(1)
      expect(client.entry.create.mock.calls).toHaveLength(1)
      expect(client.entry.update.mock.calls).toHaveLength(0)
      // Bulk create is attempted first; the mock client has no bulk entry operations
      // endpoint, so the attempt logs a warning before falling back to the per-entity
      // path exercised below. The skipped entry never reaches the bulk/fallback split.
      const logLevels = mockEmit.mock.calls.map((args) => args[0])
      expect(logLevels.filter((level) => level === 'warning')).toHaveLength(1)
      expect(logLevels.indexOf('error') !== -1).toBeFalsy()
    })
})

test('Create entries and remove unknown fields', () => {
  const errorUnkownField = new Error()
  errorUnkownField.name = 'UnknownField'
  errorUnkownField.message = JSON.stringify({
    details: {
      errors: [{
        name: 'unknown',
        path: ['fields', 'gonefield']
      }]
    }
  })

  const client = makeClient({
    entry: {
      update: jest.fn()
        .mockRejectedValueOnce(errorUnkownField)
        .mockResolvedValueOnce({ sys: { type: 'Entry', id: '123' }, fields: {} }),
    },
  })

  const entries = [{
    original: { sys: { contentType: { sys: { id: 'ctid' } } } },
    transformed: { sys: { id: '123' }, fields: { gonefield: '', existingfield: '' } }
  }]
  const destinationEntries = new Map([
    ['123', { sys: { id: '123', version: 6 } }]
  ])

  return createEntries({
    context: { client, spaceId, environmentId, type: 'Entry', skipContentModel: true },
    entities: entries,
    destinationEntitiesById: destinationEntries,
    skipUpdates: false,
    requestQueue
  })
    .then(() => {
      expect(client.entry.update.mock.calls).toHaveLength(2)
      expect('existingfield' in entries[0].transformed.fields).toBeTruthy()
      expect('gonefield' in entries[0].transformed.fields).toBeFalsy()
      // Bulk update is attempted first and logs a warning before falling back to the
      // per-entity path, which is what exercises the UnknownField retry below.
      expect(mockEmit.mock.calls).toHaveLength(2)
      const logLevels = mockEmit.mock.calls.map((args) => args[0])
      expect(logLevels.indexOf('error') !== -1).toBeFalsy()
    })
})

test('Create entries retries once on a content-type-activation race, then succeeds', () => {
  const activationRaceError = new Error('BadRequest: Status: 400 - Message: The content type you sent could not be found or was not activated.')

  const client = makeClient({
    entry: {
      create: jest.fn()
        .mockRejectedValueOnce(activationRaceError)
        .mockResolvedValueOnce({ sys: { type: 'Entry', id: '789' }, fields: {} }),
    },
  })

  const entries = [{
    original: { sys: { contentType: { sys: { id: 'ctid' } } } },
    transformed: { sys: {}, fields: {} }
  }]

  return createEntries({
    context: { client, spaceId, environmentId, type: 'Entry' },
    entities: entries,
    destinationEntitiesById: new Map(),
    skipUpdates: false,
    requestQueue
  })
    .then((result) => {
      expect(client.entry.create.mock.calls).toHaveLength(2)
      expect(result).toHaveLength(1)
      const logLevels = mockEmit.mock.calls.map((args) => args[0])
      expect(logLevels.indexOf('error') !== -1).toBeFalsy()
    })
}, 10000)

test('Create entries gives up after exhausting content-type-activation retries, with exponential backoff', async () => {
  jest.useFakeTimers({ advanceTimers: true })

  const activationRaceError = new Error('BadRequest: Status: 400 - Message: The content type you sent could not be found or was not activated.')

  const client = makeClient({
    entry: {
      create: jest.fn().mockRejectedValue(activationRaceError)
    }
  })

  const entries = [{
    original: { sys: { contentType: { sys: { id: 'ctid' } } } },
    transformed: { sys: {}, fields: {} }
  }]

  const resultPromise = createEntries({
    context: { client, spaceId, environmentId, type: 'Entry' },
    entities: entries,
    destinationEntitiesById: new Map(),
    skipUpdates: false,
    requestQueue
  })

  await jest.advanceTimersByTimeAsync(1000 + 2000 + 4000 + 8000)
  const result = await resultPromise

  jest.useRealTimers()

  expect(client.entry.create.mock.calls).toHaveLength(5)
  expect(result).toHaveLength(0)
  const logLevels = mockEmit.mock.calls.map((args) => args[0])
  expect(logLevels).toContain('error')
}, 10000)

test('waitForContentTypesActive resolves immediately once the content type reports a published version', async () => {
  const client = makeClient({
    contentType: {
      get: jest.fn().mockResolvedValue({ sys: { type: 'ContentType', publishedVersion: 1 } })
    }
  })

  await waitForContentTypesActive(client, spaceId, environmentId, [{ sys: { id: 'ctid' } }] as any)

  expect(client.contentType.get.mock.calls).toHaveLength(1)
})

test('waitForContentTypesActive polls until the content type reports a published version', async () => {
  jest.useFakeTimers({ advanceTimers: true })

  const client = makeClient({
    contentType: {
      get: jest.fn()
        .mockResolvedValueOnce({ sys: { type: 'ContentType' } })
        .mockResolvedValueOnce({ sys: { type: 'ContentType' } })
        .mockResolvedValueOnce({ sys: { type: 'ContentType', publishedVersion: 1 } })
    }
  })

  await waitForContentTypesActive(client, spaceId, environmentId, [{ sys: { id: 'ctid' } }] as any)

  jest.useRealTimers()

  expect(client.contentType.get.mock.calls).toHaveLength(3)
})

test('waitForContentTypesActive gives up after exhausting its poll attempts without throwing', async () => {
  jest.useFakeTimers({ advanceTimers: true })

  const client = makeClient({
    contentType: {
      get: jest.fn().mockResolvedValue({ sys: { type: 'ContentType' } })
    }
  })

  await waitForContentTypesActive(client, spaceId, environmentId, [{ sys: { id: 'ctid' } }] as any)

  jest.useRealTimers()

  expect(client.contentType.get.mock.calls).toHaveLength(10)
}, 10000)

test('Create entries and handle regular errors', () => {
  const creationError = new Error('Some creation error')
  const client = makeClient({
    entry: {
      update: jest.fn().mockRejectedValueOnce(creationError),
    },
  })

  const entries = [{
    original: { sys: { contentType: { sys: { id: 'ctid' } } } },
    transformed: { sys: { id: '123' }, fields: { gonefield: '', existingfield: '' } }
  }]
  const destinationEntries = new Map([
    ['123', { sys: { id: '123', version: 6 } }]
  ])

  return createEntries({
    context: { client, spaceId, environmentId, type: 'Entry' },
    entities: entries,
    destinationEntitiesById: destinationEntries,
    skipUpdates: false,
    requestQueue
  })
    .then((result) => {
      expect(client.entry.update.mock.calls).toHaveLength(1)
      // Bulk update is attempted first and logs a warning before falling back to the
      // per-entity path, which is what surfaces `creationError` below.
      expect(mockEmit.mock.calls).toHaveLength(2)
      const warningCount = mockEmit.mock.calls.filter((args) => args[0] === 'warning').length
      const errorCount = mockEmit.mock.calls.filter((args) => args[0] === 'error').length
      expect(warningCount).toBe(1)
      expect(errorCount).toBe(1)
      const errorCall = mockEmit.mock.calls.find((args) => args[0] === 'error')
      expect(errorCall![1]).toBe(creationError)
      expect(result).toHaveLength(0)
    })
})

test('Create private tags', () => {
  const client = makeClient()
  const tags = [
    {
      original: {
        name: 'Test Tag',
        sys: {
          id: 'testTag',
          visibility: 'private',
          type: 'Tag'
        }
      },
      transformed: {
        name: 'Test Tag',
        sys: {
          id: 'testTag',
          visibility: 'private',
          type: 'Tag'
        }
      }
    }
  ] as EntityTransformed<TagProps, any>[]

  return createEntities({
    context: { client, spaceId, environmentId, type: 'Tag' },
    entities: tags,
    destinationEntitiesById: new Map(),
    requestQueue
  })
    .then(() => {
      expect(client.tag.createWithId.mock.calls).toHaveLength(1)
      expect(client.tag.createWithId).toHaveBeenCalledWith(
        { spaceId, environmentId, tagId: 'testTag' },
        { name: 'Test Tag', sys: { visibility: 'private' } }
      )
    })
})

test('Create default private tags', () => {
  const client = makeClient()
  const tags = [
    {
      original: {
        name: 'Test Tag',
        sys: {
          id: 'testTag',
          type: 'Tag'
        }
      },
      transformed: {
        name: 'Test Tag',
        sys: {
          id: 'testTag',
          type: 'Tag'
        }
      }
    }
  ] as EntityTransformed<TagProps, any>[]

  return createEntities({
    context: { client, spaceId, environmentId, type: 'Tag' },
    entities: tags,
    destinationEntitiesById: new Map(),
    requestQueue
  })
    .then(() => {
      expect(client.tag.createWithId.mock.calls).toHaveLength(1)
      expect(client.tag.createWithId).toHaveBeenCalledWith(
        { spaceId, environmentId, tagId: 'testTag' },
        { name: 'Test Tag', sys: { visibility: 'private' } }
      )
    })
})

test('Create public tags', () => {
  const client = makeClient()
  const tags = [
    {
      original: {
        name: 'Test Tag',
        sys: {
          id: 'testTag',
          type: 'Tag',
          visibility: 'public'
        }
      },
      transformed: {
        name: 'Test Tag',
        sys: {
          id: 'testTag',
          type: 'Tag',
          visibility: 'public'
        }
      }
    }
  ] as EntityTransformed<TagProps, any>[]

  return createEntities({
    context: { client, spaceId, environmentId, type: 'Tag' },
    entities: tags,
    destinationEntitiesById: new Map(),
    requestQueue
  })
    .then(() => {
      expect(client.tag.createWithId.mock.calls).toHaveLength(1)
      expect(client.tag.createWithId).toHaveBeenCalledWith(
        { spaceId, environmentId, tagId: 'testTag' },
        { name: 'Test Tag', sys: { visibility: 'public' } }
      )
    })
})

test('Create entities handles VersionMismatch as a warning', () => {
  const versionMismatchError = new Error('Version mismatch')
    ; (versionMismatchError as any).error = { sys: { id: 'VersionMismatch' } }

  const client = makeClient({
    entry: {
      update: jest.fn().mockRejectedValueOnce(versionMismatchError),
    },
  })

  const entities = [{
    original: { sys: { id: '123', type: 'Entry' } },
    transformed: { sys: { id: '123' } }
  }] as any[]

  const destinationEntities = new Map([
    ['123', { sys: { id: '123', version: 6 } }]
  ])

  return createEntities({
    context: { client, spaceId, environmentId, type: 'Entry' },
    entities,
    destinationEntitiesById: destinationEntities,
    requestQueue
  })
    .then((result) => {
      expect(client.entry.update.mock.calls).toHaveLength(1)
      expect(result).toHaveLength(0)
      const warningCount = mockEmit.mock.calls.filter((args) => args[0] === 'warning').length
      const errorCount = mockEmit.mock.calls.filter((args) => args[0] === 'error').length
      expect(warningCount).toBe(1)
      expect(errorCount).toBe(0)
      const warningCall = mockEmit.mock.calls.find((args) => args[0] === 'warning')
      expect(warningCall).toBeDefined()
      expect(warningCall![1]).toContain('skipped')
    })
})

test('Strips server-managed fields like internal_code when updating a locale', () => {
  const client = makeClient({
    locale: {
      create: jest.fn(),
      update: jest.fn().mockResolvedValue({ sys: { type: 'Locale' } }),
    },
  })

  const entity = {
    original: { sys: { id: 'de-DE' } },
    transformed: { sys: { id: 'de-DE' }, name: 'German (Germany)', code: 'de-DE' }
  } as EntityTransformed<LocaleProps, any>

  // Mirrors what the plain client's getMany actually returns for a locale
  const destinationEntity = {
    sys: { id: 'de-DE', type: 'Locale', version: 3 },
    name: 'German (Germany)',
    code: 'de-DE',
    internal_code: 'de-DE',
    contentDeliveryApi: true,
    contentManagementApi: true,
    default: false,
    optional: false,
    fallbackCode: null
  }

  return createLocales({
    context: { client, spaceId, environmentId, type: 'Locale' },
    entities: [entity],
    destinationEntitiesById: new Map([['de-DE', destinationEntity]]),
    requestQueue
  })
    .then(() => {
      expect(client.locale.update).toHaveBeenCalledTimes(1)
      const [, payload] = client.locale.update.mock.calls[0]
      expect(payload).not.toHaveProperty('internal_code')
    })
})

test('Fails to create locale if it already exists', () => {
  const errorValidationFailed = new ContentfulValidationError()
  errorValidationFailed.error = {
    sys: { id: 'ValidationFailed' },
    details: {
      errors: [{ name: 'taken' }]
    }
  }

  const client = makeClient({
    locale: {
      create: jest.fn().mockRejectedValue(errorValidationFailed),
      update: jest.fn().mockResolvedValue({ sys: { type: 'Locale' } }),
    },
  })

  const entity = { original: { sys: {} }, transformed: { sys: {} } } as EntityTransformed<LocaleProps, any>

  return createLocales({
    context: { client, spaceId, environmentId, type: 'Locale' },
    entities: [entity],
    destinationEntitiesById: new Map(),
    requestQueue
  })
    .then((entities) => {
      expect(entities[0]).toBe(entity)
      const logLevels = mockEmit.mock.calls.map((args) => args[0])
      expect(logLevels.indexOf('error') !== -1).toBeFalsy()
    })
})
