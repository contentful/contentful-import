import { find, assign, get, omitBy, omit } from 'lodash-es'

import { getEntityName, logEmitter } from 'contentful-batch-libs'
import { ContentfulEntityError } from '../../utils/errors'
import { TransformedSourceData, TransformedSourceDataUnion } from '../../types'
import type PQueue from 'p-queue'
import { AssetProps, ContentTypeProps, EntryProps, LocaleProps, PlainClientAPI, WebhookProps } from 'contentful-management'
import { bulkCreateEntries, bulkUpdateEntries } from './bulk-entry-operations'

type CreateEntitiesParams = {
  context: PushToSpaceContext,
  entities: TransformedSourceDataUnion,
  destinationEntitiesById: Map<string, any>,
  skipUpdates?: boolean,
  requestQueue: PQueue
}

// A just-published content type can lag behind the entry-creation path it
// gates, so a brand-new entry can get rejected as referencing a content type
// that "could not be found or was not activated" even though the publish
// response already came back successfully - the content type's own record
// is active, but whatever separate path validates entries against it hasn't
// caught up yet. Polling the content type itself confirms our own publish
// landed, which is a real (if partial) check before committing to the much
// more expensive entry-creation retries in createEntry below.
const CONTENT_TYPE_POLL_ATTEMPTS = 10
const CONTENT_TYPE_POLL_INTERVAL_MS = 500

export async function waitForContentTypesActive (client: PlainClientAPI, spaceId: string, environmentId: string, contentTypes: ContentTypeProps[]): Promise<void> {
  await Promise.all(contentTypes.map(async (contentType) => {
    const contentTypeId = contentType.sys.id
    for (let attempt = 1; attempt <= CONTENT_TYPE_POLL_ATTEMPTS; attempt++) {
      try {
        const fetched = await client.contentType.get({ spaceId, environmentId, contentTypeId })
        if (fetched.sys.publishedVersion) {
          return
        }
      } catch {
        // Treat a failed poll like a not-yet-active content type and keep retrying.
      }
      await new Promise((resolve) => setTimeout(resolve, CONTENT_TYPE_POLL_INTERVAL_MS))
    }
  }))
}

export type PushToSpaceContext = {
  type: string,
  client: PlainClientAPI,
  spaceId: string,
  environmentId: string,
  skipContentModel?: boolean,
}

/**
 * Creates a list of entities
 * Applies to all entities except Entries, as the CMA API for those is slightly different
 * See handleCreationErrors for details on what errors reject the promise or not.
 */
export function createEntities({ context, entities, destinationEntitiesById, skipUpdates, requestQueue }: CreateEntitiesParams) {
  return createEntitiesWithConcurrency({ context, entities, destinationEntitiesById, skipUpdates, requestQueue })
}

// TODO
// Locales need to be created in series
type CreateLocalesParams = {
  context: PushToSpaceContext,
  entities: TransformedSourceData['locales'],
  destinationEntitiesById: Map<string, any>,
  requestQueue: PQueue
}

export function createLocales({ context, entities, destinationEntitiesById, requestQueue }: CreateLocalesParams) {
  return createEntitiesInSequence({ context, entities, destinationEntitiesById, requestQueue })
}

async function createEntitiesWithConcurrency({ context, entities, destinationEntitiesById, skipUpdates, requestQueue }) {
  const pendingCreatedEntities = entities.map((entity) => {
    const destinationEntity = getDestinationEntityForSourceEntity(destinationEntitiesById, entity.transformed)
    const updateOperation = skipUpdates ? 'skip' : 'update'
    const operation = destinationEntity ? updateOperation : 'create'

    if (destinationEntity && skipUpdates) {
      creationSuccessNotifier(operation, entity.transformed)
      return
    }

    return requestQueue.add(async () => {
      try {
        const createdEntity = await (destinationEntity
          ? updateDestinationWithSourceData(context, destinationEntity, entity.transformed)
          : createInDestination(context, entity.transformed))

        creationSuccessNotifier(operation, createdEntity)

        return createdEntity
      } catch (err) {
        return handleCreationErrors(entity, err)
      }
    })
  })

  const createdEntities = await Promise.all(pendingCreatedEntities)

  // Filter null values in case of errors
  return createdEntities.filter((entity) => entity)
}

async function createEntitiesInSequence({ context, entities, destinationEntitiesById, requestQueue }: CreateLocalesParams) {
  const createdEntities: any[] = []

  for (const entity of entities) {
    const destinationEntity = getDestinationEntityForSourceEntity(destinationEntitiesById, entity.transformed)
    const operation = destinationEntity ? 'update' : 'create'

    try {
      // Even though we run things in sequence here,
      // we still want to go through the normal rate limiting queue
      const createdEntity = await requestQueue.add(async () => {
        const createdOrUpdatedEntity = await (destinationEntity
          ? updateDestinationWithSourceData(context, destinationEntity, entity.transformed)
          : createInDestination(context, entity.transformed))
        return createdOrUpdatedEntity
      })

      creationSuccessNotifier(operation, createdEntity)

      createdEntities.push(createdEntity)
    } catch (err) {
      const maybeSubstituteEntity = handleCreationErrors(entity, err)
      if (maybeSubstituteEntity) {
        createdEntities.push(maybeSubstituteEntity)
      }
    }
  }

  return createdEntities
}

/**
 * Creates a list of entries via the Bulk Entry Content Operations API, falling back
 * to the existing per-entity `createEntry` for anything bulk couldn't handle - entries
 * skipped outright (`skipUpdates`), and any chunk bulk itself rejected.
 */
export async function createEntries({ context, entities, destinationEntitiesById, skipUpdates, requestQueue }) {
  const { client, spaceId, environmentId } = context

  const toCreate: any[] = []
  const toUpdate: any[] = []
  const createdEntries: any[] = []
  const entryByTransformedId = new Map<string, any>()

  for (const entry of entities) {
    const destinationEntry = getDestinationEntityForSourceEntity(destinationEntitiesById, entry.transformed)

    if (destinationEntry && skipUpdates) {
      creationSuccessNotifier('skip', entry.transformed)
      createdEntries.push(entry.transformed)
      continue
    }

    entryByTransformedId.set(entry.transformed.sys.id, entry)

    if (destinationEntry) {
      toUpdate.push(assign({}, entry.transformed, { sys: assign({}, entry.transformed.sys, { version: destinationEntry.sys.version }) }))
    } else {
      toCreate.push(entry.transformed)
    }
  }

  if (toCreate.length > 0) {
    const { succeeded, failed } = await bulkCreateEntries(toCreate, client, spaceId, environmentId)

    for (const entry of succeeded) {
      // The Bulk Entry Content Operations API doesn't return the created entity, only
      // success/failure per item - a newly created entry is always version 1.
      const created = assign({}, entry, { sys: assign({}, entry.sys, { version: 1 }) })
      creationSuccessNotifier('create', created)
      createdEntries.push(created)
    }

    await createFallbackEntries(failed, entryByTransformedId, context, destinationEntitiesById, skipUpdates, requestQueue, createdEntries)
  }

  if (toUpdate.length > 0) {
    const { succeeded, failed } = await bulkUpdateEntries(toUpdate, client, spaceId, environmentId)

    for (const entry of succeeded) {
      // Same limitation as create: assume the version the update was sent at, +1.
      const updated = assign({}, entry, { sys: assign({}, entry.sys, { version: entry.sys.version + 1 }) })
      creationSuccessNotifier('update', updated)
      createdEntries.push(updated)
    }

    await createFallbackEntries(failed, entryByTransformedId, context, destinationEntitiesById, skipUpdates, requestQueue, createdEntries)
  }

  return createdEntries.filter((entry) => entry)
}

async function createFallbackEntries(failedTransformedEntries: any[], entryByTransformedId: Map<string, any>, context: PushToSpaceContext, destinationEntitiesById: Map<string, any>, skipUpdates: boolean | undefined, requestQueue: PQueue, createdEntries: any[]) {
  await Promise.all(failedTransformedEntries.map(async (transformedEntry) => {
    const entry = entryByTransformedId.get(transformedEntry.sys.id)
    const createdEntry = await createEntry({ entry, context, destinationEntitiesById, skipUpdates, requestQueue })
    if (createdEntry) {
      createdEntries.push(createdEntry)
    }
  }))
}

// A just-published content type can lag behind the entry-creation path it
// gates, so a brand-new entry occasionally gets rejected as referencing a
// content type that "could not be found or was not activated" even though
// the publish already succeeded. Retrying rides out that window. A flat 3
// attempts/1s apart (~2s worst case) wasn't enough margin on a brand-new
// space (observed failing in CI); exponential backoff gives ~15s of margin
// worst case while still succeeding on the first attempt in the common case.
const CONTENT_TYPE_ACTIVATION_RETRY_ATTEMPTS = 5
const CONTENT_TYPE_ACTIVATION_RETRY_BASE_DELAY_MS = 1000

function isContentTypeActivationRaceError (err: any): boolean {
  return typeof err?.message === 'string' && err.message.includes('could not be found or was not activated')
}

async function withContentTypeActivationRetry<T> (fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= CONTENT_TYPE_ACTIVATION_RETRY_ATTEMPTS; attempt++) {
    try {
      return await fn()
    } catch (err) {
      if (attempt === CONTENT_TYPE_ACTIVATION_RETRY_ATTEMPTS || !isContentTypeActivationRaceError(err)) {
        throw err
      }
      const delay = CONTENT_TYPE_ACTIVATION_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1)
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
  /* istanbul ignore next -- unreachable: loop always returns or throws */
  throw new Error('unreachable')
}

async function createEntry({ entry, context, destinationEntitiesById, skipUpdates, requestQueue }) {
  const contentTypeId = entry.original.sys.contentType.sys.id
  const destinationEntry = getDestinationEntityForSourceEntity(
    destinationEntitiesById, entry.transformed)
  const updateOperation = skipUpdates ? 'skip' : 'update'
  const operation = destinationEntry ? updateOperation : 'create'
  if (destinationEntry && skipUpdates) {
    creationSuccessNotifier(operation, entry.transformed)
    return entry.transformed
  }
  try {
    const createdOrUpdatedEntry = await requestQueue.add(() => {
      return destinationEntry
        ? updateDestinationWithSourceData(context, destinationEntry, entry.transformed)
        : withContentTypeActivationRetry(() => createEntryInDestination(context, contentTypeId, entry.transformed))
    })

    creationSuccessNotifier(operation, createdOrUpdatedEntry)

    return createdOrUpdatedEntry
  } catch (err: any) {
    /* If a field doesn't exist, it means it has been removed from the content types
     * In that case, the field is removed from the entry, and creation is attempted again.
    */
    if (err instanceof Error) {
      if (context.skipContentModel && err.name === 'UnknownField') {
        const errors = get(JSON.parse(err.message), 'details.errors')
        entry.transformed.fields = cleanupUnknownFields(entry.transformed.fields, errors)
        return createEntry({ entry, context, destinationEntitiesById, skipUpdates, requestQueue })
      }
    }
    if (err instanceof ContentfulEntityError) {
      err.entity = entry
    }
    logEmitter.emit('error', err)

    // No need to pass this entry down to publishing if it wasn't created
    return null
  }
}

function updateDestinationWithSourceData(context: PushToSpaceContext, destinationEntity, sourceEntity) {
  const { client, spaceId, environmentId, type } = context
  const plainData = getPlainData(sourceEntity)
  const updated = assign({}, plainData, { sys: destinationEntity.sys })

  if (type === 'Entry') {
    return client.entry.update(
      { spaceId, environmentId, entryId: destinationEntity.sys.id },
      updated as EntryProps
    )
  }
  if (type === 'ContentType') {
    return client.contentType.update(
      { spaceId, environmentId, contentTypeId: destinationEntity.sys.id },
      updated as ContentTypeProps
    )
  }
  if (type === 'Asset') {
    return client.asset.update(
      { spaceId, environmentId, assetId: destinationEntity.sys.id },
      updated as AssetProps
    )
  }
  if (type === 'Locale') {
    return client.locale.update(
      { spaceId, environmentId, localeId: destinationEntity.sys.id },
      updated as LocaleProps
    )
  }
  if (type === 'Webhook') {
    return client.webhook.update(
      { spaceId, webhookDefinitionId: destinationEntity.sys.id },
      updated as WebhookProps
    )
  }
  throw new Error(`updateDestinationWithSourceData: unsupported type "${type}"`)
}

function createInDestination(context: PushToSpaceContext, sourceEntity) {
  const { type, client, spaceId, environmentId } = context
  if (type === 'Tag') {
    return createTagInDestination(context, sourceEntity)
  }

  const id = get(sourceEntity, 'sys.id')
  const plainData = getPlainData(sourceEntity)

  if (type === 'ContentType') {
    return id
      ? client.contentType.createWithId({ spaceId, environmentId, contentTypeId: id }, plainData as ContentTypeProps)
      : client.contentType.create({ spaceId, environmentId }, plainData as ContentTypeProps)
  }
  if (type === 'Asset') {
    return id
      ? client.asset.createWithId({ spaceId, environmentId, assetId: id }, plainData as AssetProps)
      : client.asset.create({ spaceId, environmentId }, plainData as AssetProps)
  }
  if (type === 'Locale') {
    return client.locale.create({ spaceId, environmentId }, plainData as LocaleProps)
  }
  if (type === 'Webhook') {
    return id
      ? client.webhook.update({ spaceId, webhookDefinitionId: id }, { ...plainData, sys: { id } } as WebhookProps)
      : client.webhook.create({ spaceId }, plainData as WebhookProps)
  }
  throw new Error(`createInDestination: unsupported type "${type}"`)
}

function createEntryInDestination(context: PushToSpaceContext, contentTypeId: string, sourceEntity) {
  const { client, spaceId, environmentId } = context
  const id = sourceEntity.sys.id
  const plainData = getPlainData(sourceEntity)
  return id
    ? client.entry.createWithId({ spaceId, environmentId, contentTypeId, entryId: id }, plainData as EntryProps)
    : client.entry.create({ spaceId, environmentId, contentTypeId }, plainData as EntryProps)
}

function createTagInDestination(context: PushToSpaceContext, sourceEntity) {
  const { client, spaceId, environmentId } = context
  const id = sourceEntity.sys.id
  const visibility = sourceEntity.sys.visibility || 'private'
  const name = sourceEntity.name
  return client.tag.createWithId(
    { spaceId, environmentId, tagId: id },
    { name, sys: { visibility } }
  )
}

/**
 * Handles entity creation errors.
 * VersionMismatch errors are logged as warnings with guidance, since the entity
 * already exists at a different version — the update is skipped but import continues.
 * Other errors are logged as errors and the entity is excluded from further steps.
 */
function handleCreationErrors(entity, err) {
  // Handle the case where a locale already exists and skip it
  if (get(err, 'error.sys.id') === 'ValidationFailed') {
    const errors = get(err, 'error.details.errors')
    if (errors && errors.length > 0 && errors[0].name === 'taken') {
      return entity
    }
  }

  if (get(err, 'error.sys.id') === 'VersionMismatch') {
    logEmitter.emit('warning', `Version mismatch for entity ${getEntityName(entity.original)}: the destination has a newer version. This entity was skipped.`)
    return null
  }

  err.entity = entity.original
  logEmitter.emit('error', err)

  // No need to pass this entity down to publishing if it wasn't created
  return null
}

function cleanupUnknownFields(fields, errors) {
  return omitBy(fields, (field, fieldId) => {
    return find(errors, (error) => {
      const [, errorFieldId] = error.path
      return error.name === 'unknown' && errorFieldId === fieldId
    })
  })
}

function getDestinationEntityForSourceEntity(destinationEntitiesById, sourceEntity) {
  return destinationEntitiesById.get(get(sourceEntity, 'sys.id')) || null
}

function creationSuccessNotifier(method, createdEntity) {
  logEmitter.emit('info', `${method.toUpperCase()} ${createdEntity.sys.type} ${getEntityName(createdEntity)}`)
  return createdEntity
}

function getPlainData(entity) {
  return omit(entity, 'sys')
}
