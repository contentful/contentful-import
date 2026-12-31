import Listr from 'listr'
import verboseRenderer from 'listr-verbose-renderer'

import { logEmitter, wrapTask } from 'contentful-batch-libs'
import {
  ComponentProps,
  DataAssemblyProps,
  ExperienceProps,
  ExperienceFragmentProps,
  ExperienceTemplateProps,
  UpsertComponentProps,
  UpsertExperienceTemplateProps,
  UpsertExperienceFragmentProps,
  UpsertExperienceProps,
  UpdateDataAssemblyProps,
  UpsertDesignTokenProps,
  PlainClientAPI
} from 'contentful-management'
import PQueue from 'p-queue'

import * as assets from './assets'
import * as creation from './creation'
import * as publishing from './publishing'
import * as releases from './releases'
import type { DestinationData, TransformedSourceData, Resources, TransformedAsset } from '../../types'
import { GRAPHQL_SCHEMA_STALE_DELAYS_MS, isGraphQLSchemaStaleError } from '../../utils/graphql-schema-backoff'
import runDataAssemblyActionsInDependencyOrder from '../../utils/run-data-assembly-actions-in-dependency-order'
import sortComponentsAndFragments, { nodeKey } from '../../utils/sort-components-and-fragments'
import { filterExoEntitiesToPublish, filterExoEntitiesToUnpublish, publishExoEntity, unpublishExoEntity, filterVariantsToPublish, filterVariantsToArchive, publishVariant, archiveVariant } from '../../utils/publish-exo-entities'
import { sortOrReport } from '../../utils/sort-or-report'
import {
  importExoFolders,
  MissingExoFolderGroupSchemesError,
  SourceExoFolderConceptReadError,
  SourceOrganizationResolutionError,
} from '../../utils/import-exo-folders'
import { buildLocalePublishPlan } from '../../utils/resolve-publish-locales'
import { getDestinationLocaleCodes } from '../../utils/destination-locales'
import { ensureLocalePublishingEntitlement, isLocaleScopingUnavailable } from '../../utils/locale-publishing'

async function withGraphQLSchemaBackoff<T>(fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown
  for (let attempt = 0; attempt <= GRAPHQL_SCHEMA_STALE_DELAYS_MS.length; attempt++) {
    try {
      return await fn()
    } catch (err) {
      if (!isGraphQLSchemaStaleError(err) || attempt === GRAPHQL_SCHEMA_STALE_DELAYS_MS.length) {
        throw err
      }
      const delay = GRAPHQL_SCHEMA_STALE_DELAYS_MS[attempt]
      logEmitter.emit('warning', `DataAssembly GraphQL schema not yet current, retrying in ${delay}ms (attempt ${attempt + 1}/${GRAPHQL_SCHEMA_STALE_DELAYS_MS.length})`)
      await new Promise((resolve) => setTimeout(resolve, delay))
      lastErr = err
    }
  }
  throw lastErr
}

const DEFAULT_CONTENT_STRUCTURE = {
  entries: [],
  assets: [],
  contentTypes: [],
  tags: [],
  locales: [],
  webhooks: [],
  editorInterfaces: []
}

type DestinationDataById = {
  [K in keyof Resources]: Map<string, any>
}

type PushToSpaceParams = {
  destinationData: DestinationData,
  sourceData: TransformedSourceData,
  client?: any,
  spaceId: string,
  environmentId: string,
  includeExperienceOrchestration?: boolean,
  skipExoVariants?: boolean,
  contentModelOnly?: boolean,
  skipContentModel?: boolean,
  skipContentUpdates?: boolean,
  skipLocales?: boolean,
  skipContentPublishing?: boolean,
  unpublishDraftLocales?: boolean,
  timeout?: number,
  retryLimit?: number,
  listrOptions?: any,
  uploadAssets?: boolean,
  skipAssetUpdates?: boolean,
  assetsDirectory?: string,
  requestQueue?: any
}

/**
 * Pushes all changes to a given space. Handles (un)publishing
 * as well as delays after creation and before publishing.
 *
 * Creates everything in the right order so that a content type for a given entry
 * is there when entry creation for that content type is attempted.
 *
 * Allows only content model or only content pushing.
 *
 * Options:
 * - sourceData: see DEFAULT_CONTENT_STRUCTURE
 * - destinationData: see DEFAULT_CONTENT_STRUCTURE
 * - client: preconfigured management API client
 * - spaceId: ID of space content is being copied to
 * - contentModelOnly: synchronizes only content types and locales
 * - skipLocales: skips locales when synchronizing the content model
 * - skipContentModel: synchronizes only entries and assets
 * - skipContentPublishing: create content but don't publish it
 * - skipExoVariants: skips importing Optimization Variants
 * - unpublishDraftLocales: unpublish locales the content file marks as draft but that are still published in the destination
 * - uploadAssets: upload exported files instead of pointing to an existing URL
 * - assetsDirectory: path to exported asset files to be uploaded instead of pointing to an existing URL
 */

export type PushToSpaceContext = {
  type: string,
  target: any,
}

export default function pushToSpace({
  sourceData,
  destinationData = {},
  client,
  spaceId,
  environmentId,
  includeExperienceOrchestration,
  skipExoVariants,
  contentModelOnly,
  skipContentModel,
  skipContentUpdates,
  skipLocales,
  skipContentPublishing,
  unpublishDraftLocales,
  timeout,
  retryLimit,
  listrOptions,
  uploadAssets,
  skipAssetUpdates,
  assetsDirectory,
  requestQueue
}: PushToSpaceParams) {
  sourceData = {
    ...DEFAULT_CONTENT_STRUCTURE,
    ...sourceData
  }
  destinationData = {
    ...DEFAULT_CONTENT_STRUCTURE,
    ...destinationData
  }

  const hasOptimizationVariants = [
    ...(sourceData.experiences || []),
    ...(sourceData.experienceFragments || [])
  ].some((parent: any) => (parent.optimizationVariants || []).some(isRealOptimizationVariant))

  if (includeExperienceOrchestration && !skipExoVariants && hasOptimizationVariants) {
    logEmitter.emit('warning', 'Optimization Variants are imported with new destination IDs and can be duplicated by re-imports. Set skipExoVariants to true to skip them.')
  }

  listrOptions = listrOptions || {
    renderer: verboseRenderer
  }

  const destinationDataById: DestinationDataById = {}

  for (const [entityType, entities] of Object.entries(destinationData)) {
    const entitiesById = new Map()

    for (const entity of entities) {
      entitiesById.set(entity.sys.id, entity)
    }

    destinationDataById[entityType] = entitiesById
  }

  const importComponent = async (entity: any): Promise<ComponentProps> => {
    const existing = destinationDataById.components?.get(entity.sys.id)
    if (existing) {
      const payload: UpsertComponentProps = { ...entity, sys: { id: entity.sys.id, type: 'Component', version: existing.sys.version } }
      const result = await client.component.upsert({ spaceId, environmentId, componentId: entity.sys.id }, payload)
      logEmitter.emit('info', `UPDATE Component ${entity.sys.id}`)
      return result
    }
    const payload: UpsertComponentProps = { ...omitSys(entity), sys: { id: entity.sys.id, type: 'Component' } }
    const result = await client.component.upsert({ spaceId, environmentId, componentId: entity.sys.id }, payload)
    logEmitter.emit('info', `CREATE Component ${entity.sys.id}`)
    return result
  }

  const importExperienceFragment = async (entity: any): Promise<ExperienceFragmentProps> => {
    const existing = destinationDataById.experienceFragments?.get(entity.sys.id)
    if (existing) {
      // once an ExperienceFragment is created, its component cannot be changed to a different component -
      // the API rejects `component` on UPDATE even when the value is unchanged, so omit it entirely
      const payload: UpsertExperienceFragmentProps = { ...omitSysAndOptimizationVariants(entity), sys: { id: entity.sys.id, type: 'ExperienceFragment', version: existing.sys.version } }
      const result = await client.experienceFragment.upsert({ spaceId, environmentId, experienceFragmentId: entity.sys.id }, payload)
      logEmitter.emit('info', `UPDATE ExperienceFragment ${entity.sys.id}`)
      return result
    }
    const payload: UpsertExperienceFragmentProps = { ...omitSysAndOptimizationVariants(entity), component: entity.sys.component, sys: { id: entity.sys.id, type: 'ExperienceFragment' } }
    const result = await client.experienceFragment.upsert({ spaceId, environmentId, experienceFragmentId: entity.sys.id }, payload)
    logEmitter.emit('info', `CREATE ExperienceFragment ${entity.sys.id}`)
    return result
  }

  const publishComponent = (entity: ComponentProps) => publishExoEntity<ComponentProps>('Component', entity, () => client.component.publish(
    { spaceId, environmentId, componentId: entity.sys.id, version: entity.sys.version }
  ))

  const publishExperienceFragment = (entity: ExperienceFragmentProps) => publishExoEntity<ExperienceFragmentProps>('ExperienceFragment', entity, () => client.experienceFragment.publish(
    { spaceId, environmentId, experienceFragmentId: entity.sys.id, version: entity.sys.version }
  ))

  const unpublishComponent = (entity: ComponentProps) => unpublishExoEntity<ComponentProps>('Component', entity, () => client.component.unpublish(
    { spaceId, environmentId, componentId: entity.sys.id, version: entity.sys.version }
  ))

  const unpublishExperienceFragment = (entity: ExperienceFragmentProps) => unpublishExoEntity<ExperienceFragmentProps>('ExperienceFragment', entity, () => client.experienceFragment.unpublish(
    { spaceId, environmentId, experienceFragmentId: entity.sys.id, version: entity.sys.version }
  ))

  const hasComponentsOrFragments = () =>
    !!((sourceData.components || []).length || (sourceData.experienceFragments || []).length)

  return new Listr([
    {
      title: 'Importing Locales',
      task: wrapTask(async (ctx) => {
        if (!destinationDataById.locales) {
          return
        }

        const locales = await creation.createLocales({
          context: { client, spaceId, environmentId, type: 'Locale' },
          entities: sourceData.locales,
          destinationEntitiesById: destinationDataById.locales,
          requestQueue
        })

        ctx.data.locales = locales
      }),
      skip: () => skipContentModel || skipLocales
    },
    {
      title: 'Importing Content Types',
      task: wrapTask(async (ctx) => {
        if (!destinationDataById.contentTypes) {
          return
        }
        const contentTypes = await creation.createEntities({
          context: { client, spaceId, environmentId, type: 'ContentType' },
          entities: sourceData.contentTypes,
          destinationEntitiesById: destinationDataById.contentTypes,
          skipUpdates: false,
          requestQueue
        })

        ctx.data.contentTypes = contentTypes
      }),
      skip: () => skipContentModel
    },
    {
      title: 'Publishing Content Types',
      task: wrapTask(async (ctx) => {
        const publishedContentTypes = await publishEntities({
          entities: ctx.data.contentTypes,
          sourceEntities: sourceData.contentTypes,
          client,
          spaceId,
          environmentId,
          requestQueue
        })
        ctx.data.contentTypes = publishedContentTypes

        // A just-published content type can lag behind the path that validates
        // entries against it, via a projection with no client-observable
        // readiness signal to poll. See AIS-1476 / creation.ts for why this is
        // an unconditional wait rather than a poll.
        if (publishedContentTypes.length > 0) {
          await creation.waitForContentTypeActivationPropagation()
        }
      }),
      skip: () => skipContentModel
    },
    {
      title: 'Importing Tags',
      task: wrapTask(async (ctx) => {
        if (sourceData.tags && destinationDataById.tags) {
          const tags = await creation.createEntities({
            context: { client, spaceId, environmentId, type: 'Tag' },
            entities: sourceData.tags,
            destinationEntitiesById: destinationDataById.tags,
            skipUpdates: false,
            requestQueue
          })
          ctx.data.tags = tags
        }
      }),
      // we remove `tags` from destination data if an error was thrown trying to access them
      // this means the user doesn't have access to this feature, skip importing tags
      skip: () => !destinationDataById.tags
    },
    {
      title: 'Importing Editor Interfaces',
      task: wrapTask(async (ctx) => {
        const allEditorInterfacesBeingFetched = ctx.data.contentTypes.map(async (contentType) => {
          if (!sourceData.editorInterfaces) {
            return
          }

          const editorInterface = sourceData.editorInterfaces.find((editorInterface) => {
            return editorInterface.sys.contentType.sys.id === contentType.sys.id
          })

          if (!editorInterface) {
            return
          }

          try {
            const ctEditorInterface = await requestQueue.add(() =>
              client.editorInterface.get({ spaceId, environmentId, contentTypeId: contentType.sys.id })
            )
            logEmitter.emit('info', `Fetched editor interface for ${contentType.name}`)

            const updatedData = {
              ...ctEditorInterface,
              controls: editorInterface.controls,
              groupControls: editorInterface.groupControls,
              editorLayout: editorInterface.editorLayout,
              sidebar: editorInterface.sidebar,
              editors: editorInterface.editors,
            }

            const updatedEditorInterface = await requestQueue.add(() =>
              client.editorInterface.update(
                { spaceId, environmentId, contentTypeId: contentType.sys.id },
                updatedData
              )
            )
            return updatedEditorInterface
          } catch (err: any) {
            err.entity = editorInterface
            logEmitter.emit('error', err)
            return null
          }
        })

        const allEditorInterfaces = await Promise.all(allEditorInterfacesBeingFetched)
        const editorInterfaces = allEditorInterfaces.filter((editorInterface) => editorInterface)

        ctx.data.editorInterfaces = editorInterfaces
      }),
      skip: (ctx) => skipContentModel || ctx.data.contentTypes.length === 0
    },
    {
      title: 'Uploading Assets',
      task: wrapTask(async (ctx) => {
        const allPendingUploads: TransformedAsset[] = []

        for (const asset of sourceData.assets) {
          for (const file of Object.values(asset.transformed.fields.file)) {
            allPendingUploads.push(requestQueue.add(async () => {
              try {
                logEmitter.emit('info', `Uploading Asset file ${file.upload}`)
                const assetStream = await assets.getAssetStreamForURL(file.upload, assetsDirectory)
                const upload = await client.upload.create(
                  { spaceId, environmentId },
                  { file: assetStream }
                )

                delete file.upload

                file.uploadFrom = {
                  sys: {
                    type: 'Link',
                    linkType: 'Upload',
                    id: upload.sys.id
                  }
                }

                return upload
              } catch (err) {
                logEmitter.emit('error', err)
              }
            }))
          }
        }

        // We call the pending uploads for the side effects
        // so we can just await all pending ones that are queued
        const uploads = await Promise.all(allPendingUploads)

        ctx.data.uploadedAssetFiles = uploads
      }),
      skip: () => !uploadAssets || !sourceData.assets.length
    },
    {
      title: 'Importing Assets',
      task: wrapTask(async (ctx) => {
        if (!destinationDataById.assets) {
          return
        }
        const assetsToProcess = await creation.createEntities({
          context: { client, spaceId, environmentId, type: 'Asset' },
          entities: sourceData.assets,
          destinationEntitiesById: destinationDataById.assets,
          skipUpdates: skipAssetUpdates,
          requestQueue
        })

        const processedAssets = await assets.processAssets({
          assets: assetsToProcess,
          client,
          spaceId,
          environmentId,
          timeout,
          retryLimit,
          requestQueue
        })
        ctx.data.assets = processedAssets
      }),
      skip: () => contentModelOnly
    },
    {
      title: 'Publishing Assets',
      task: wrapTask(async (ctx) => {
        const publishedAssets = await publishEntities({
          entities: ctx.data.assets,
          sourceEntities: sourceData.assets,
          client,
          spaceId,
          environmentId,
          requestQueue,
          destinationEntitiesById: unpublishDraftLocales ? destinationDataById.assets : undefined
        })
        ctx.data.publishedAssets = publishedAssets
      }),
      skip: () => contentModelOnly || skipContentPublishing
    },
    {
      title: 'Archiving Assets',
      task: wrapTask(async (ctx) => {
        const archivedAssets = await archiveEntities({
          entities: ctx.data.assets,
          sourceEntities: sourceData.assets,
          client,
          spaceId,
          environmentId,
          requestQueue
        })
        ctx.data.archivedAssets = archivedAssets
      }),
      skip: () => contentModelOnly || skipContentPublishing
    },
    {
      title: 'Importing Content Entries',
      task: wrapTask(async (ctx) => {
        const entries = await creation.createEntries({
          context: { client, spaceId, environmentId, skipContentModel, type: 'Entry' },
          entities: sourceData.entries,
          destinationEntitiesById: destinationDataById.entries,
          skipUpdates: skipContentUpdates,
          requestQueue
        })
        ctx.data.entries = entries
      }),
      skip: () => contentModelOnly
    },
    {
      title: 'Publishing Content Entries',
      task: wrapTask(async (ctx) => {
        const publishedEntries = await publishEntities({
          entities: ctx.data.entries,
          sourceEntities: sourceData.entries,
          client,
          spaceId,
          environmentId,
          requestQueue,
          destinationEntitiesById: unpublishDraftLocales ? destinationDataById.entries : undefined
        })
        ctx.data.publishedEntries = publishedEntries
      }),
      skip: () => contentModelOnly || skipContentPublishing
    },
    {
      title: 'Archiving Entries',
      task: wrapTask(async (ctx) => {
        const archivedEntries = await archiveEntities({
          entities: ctx.data.entries,
          sourceEntities: sourceData.entries,
          client,
          spaceId,
          environmentId,
          requestQueue
        })
        ctx.data.archivedEntries = archivedEntries
      }),
      skip: () => contentModelOnly || skipContentPublishing
    },
    {
      title: 'Creating Web Hooks',
      task: wrapTask(async (ctx) => {
        if (!sourceData.webhooks || !destinationDataById.webhooks) {
          return
        }
        const webhooks = await creation.createEntities({
          context: { client, spaceId, environmentId, type: 'Webhook' },
          entities: sourceData.webhooks,
          destinationEntitiesById: destinationDataById.webhooks,
          requestQueue
        })
        ctx.data.webhooks = webhooks
      }),
      skip: () =>
        contentModelOnly || (environmentId !== 'master' && 'Webhooks can only be imported in master environment')
    },
    {
      title: 'Create ExO Folders',
      task: wrapTask(async () => {
        try {
          const space = await client.space.get({ spaceId })
          await importExoFolders({
            client,
            destinationOrganizationId: space.sys.organization.sys.id,
            destinationSpaceId: spaceId,
            sourceEntities: {
              designTokens: sourceData.designTokens,
              components: sourceData.components,
              experienceTemplates: sourceData.experienceTemplates,
              experienceFragments: sourceData.experienceFragments,
              experiences: sourceData.experiences,
            },
          })
        } catch (error) {
          if (
            error instanceof MissingExoFolderGroupSchemesError ||
            error instanceof SourceOrganizationResolutionError ||
            error instanceof SourceExoFolderConceptReadError
          ) {
            throw error
          }
          logEmitter.emit('warning', `Unable to create Experience Orchestration (ExO) folders, error: ${error}`)
        }
      }),
      skip: () => !includeExperienceOrchestration
    },
    {
      title: 'Importing Data Assemblies',
      task: wrapTask(async (ctx) => {
        const results = await runDataAssemblyActionsInDependencyOrder(sourceData.dataAssemblies || [], async (entity) => {
          try {
            const existing = destinationDataById.dataAssemblies?.get(entity.sys.id)
            const payload: UpdateDataAssemblyProps = omitSys(entity)
            const result = await withGraphQLSchemaBackoff(() => requestQueue.add(() =>
              client.dataAssembly.update(
                { spaceId, environmentId, dataAssemblyId: entity.sys.id, ...(existing && { version: existing.sys.version }) },
                payload
              )
            ))
            logEmitter.emit('info', `${existing ? 'UPDATE' : 'CREATE'} DataAssembly ${entity.sys.id}`)
            return result
          } catch (err: any) {
            err.entity = entity
            logEmitter.emit('error', err)
            return null
          }
        })
        ctx.data.dataAssemblies = results.filter(Boolean)
      }),
      skip: () => !includeExperienceOrchestration || !(sourceData.dataAssemblies || []).length
    },
    {
      title: 'Publishing Data Assemblies',
      task: wrapTask(async (ctx: { data: { dataAssemblies: DataAssemblyProps[], publishedDataAssemblies: DataAssemblyProps[] } }) => {
        const entitiesToPublish = filterExoEntitiesToPublish(ctx.data.dataAssemblies, sourceData.dataAssemblies || [])
        const results = await runDataAssemblyActionsInDependencyOrder(entitiesToPublish, (entity) =>
          publishExoEntity<DataAssemblyProps>('DataAssembly', entity, () => requestQueue.add(() =>
            client.dataAssembly.publish({ spaceId, environmentId, dataAssemblyId: entity.sys.id, version: entity.sys.version })
          ))
        )
        ctx.data.publishedDataAssemblies = results.filter((entity): entity is DataAssemblyProps => entity !== null)
      }),
      skip: () => !includeExperienceOrchestration || skipContentPublishing || !(sourceData.dataAssemblies || []).length
    },
    {
      title: 'Importing Design Tokens',
      task: wrapTask(async (ctx) => {
        const results = await Promise.all((sourceData.designTokens || []).map(async (entity) => {
          try {
            const existing = destinationDataById.designTokens?.get(entity.sys.id)
            if (existing) {
              const payload: UpsertDesignTokenProps = { ...entity, sys: { id: entity.sys.id, type: 'DesignToken', version: existing.sys.version } }
              const result = await client.designToken.upsert({ spaceId, environmentId, designTokenId: entity.sys.id }, payload)
              logEmitter.emit('info', `UPDATE DesignToken ${entity.sys.id}`)
              return result
            } else {
              const payload: UpsertDesignTokenProps = { ...omitSys(entity), sys: { id: entity.sys.id, type: 'DesignToken' } }
              const result = await client.designToken.upsert({ spaceId, environmentId, designTokenId: entity.sys.id }, payload)
              logEmitter.emit('info', `CREATE DesignToken ${entity.sys.id}`)
              return result
            }
          } catch (err: any) {
            err.entity = entity
            logEmitter.emit('error', err)
            return null
          }
        }))
        ctx.data.designTokens = results.filter(Boolean)
      }),
      skip: () => !includeExperienceOrchestration || !(sourceData.designTokens || []).length
    },
    {
      title: 'Importing Components and Experience Fragments',
      task: wrapTask(async (ctx) => {
        // Sequential and dependency-ordered: a Component can embed Fragments and a Fragment is
        // based on a Component, so neither type can be imported wholesale before the other.
        const { sorted, cyclic } = sortOrReport(() => sortComponentsAndFragments(
          sourceData.components || [],
          sourceData.experienceFragments || []
        ))
        const order = [...sorted, ...cyclic]
        if (cyclic.length) {
          const keys = cyclic.map((node) => nodeKey(node.type, node.entity.sys.id))
          logEmitter.emit('warning', `Circular references between Components and Experience Fragments: ${keys.join(', ')}. Importing them last; publishing may fail.`)
        }
        const components: any[] = []
        const experienceFragments: any[] = []
        for (const node of order) {
          try {
            if (node.type === 'Component') {
              components.push(await importComponent(node.entity))
            } else {
              experienceFragments.push(await importExperienceFragment(node.entity))
            }
          } catch (err: any) {
            err.entity = node.entity
            logEmitter.emit('error', err)
          }
        }
        ctx.data.components = components
        ctx.data.experienceFragments = experienceFragments
        ctx.data.componentAndFragmentOrder = order.map((node) => nodeKey(node.type, node.entity.sys.id))
      }),
      skip: () => !includeExperienceOrchestration || !hasComponentsOrFragments()
    },
    {
      title: 'Publishing Components and Experience Fragments',
      task: wrapTask(async (ctx) => {
        // Sequential in import order: publish validation resolves nested references against
        // *published* state, so an entity can't publish before the entities it depends on.
        const components = new Map<string, ComponentProps>(
          filterExoEntitiesToPublish((ctx.data.components || []) as ComponentProps[], sourceData.components || []).map((e: ComponentProps) => [nodeKey('Component', e.sys.id), e])
        )
        const fragments = new Map<string, ExperienceFragmentProps>(
          filterExoEntitiesToPublish((ctx.data.experienceFragments || []) as ExperienceFragmentProps[], sourceData.experienceFragments || []).map((e: ExperienceFragmentProps) => [nodeKey('ExperienceFragment', e.sys.id), e])
        )
        const publishedComponents: ComponentProps[] = []
        const publishedFragments: ExperienceFragmentProps[] = []
        for (const key of ctx.data.componentAndFragmentOrder || []) {
          const component = components.get(key)
          if (component) {
            const published = await publishComponent(component)
            if (published) publishedComponents.push(published)
            continue
          }
          const fragment = fragments.get(key)
          if (fragment) {
            const published = await publishExperienceFragment(fragment)
            if (published) publishedFragments.push(published)
          }
        }
        ctx.data.publishedComponents = publishedComponents
        ctx.data.publishedExperienceFragments = publishedFragments
      }),
      skip: () => !includeExperienceOrchestration || skipContentPublishing || !hasComponentsOrFragments()
    },
    {
      title: 'Importing Experience Templates',
      task: wrapTask(async (ctx) => {
        const results = await Promise.all((sourceData.experienceTemplates || []).map(async (entity) => {
          try {
            const existing = destinationDataById.experienceTemplates?.get(entity.sys.id)
            if (existing) {
              const payload: UpsertExperienceTemplateProps = { ...entity, sys: { id: entity.sys.id, type: 'ExperienceTemplate', version: existing.sys.version } }
              const result = await client.experienceTemplate.upsert({ spaceId, environmentId, experienceTemplateId: entity.sys.id }, payload)
              logEmitter.emit('info', `UPDATE ExperienceTemplate ${entity.sys.id}`)
              return result
            } else {
              const payload: UpsertExperienceTemplateProps = { ...omitSys(entity), sys: { id: entity.sys.id, type: 'ExperienceTemplate' } }
              const result = await client.experienceTemplate.upsert({ spaceId, environmentId, experienceTemplateId: entity.sys.id }, payload)
              logEmitter.emit('info', `CREATE ExperienceTemplate ${entity.sys.id}`)
              return result
            }
          } catch (err: any) {
            err.entity = entity
            logEmitter.emit('error', err)
            return null
          }
        }))
        ctx.data.experienceTemplates = results.filter(Boolean)
      }),
      skip: () => !includeExperienceOrchestration || !(sourceData.experienceTemplates || []).length
    },
    {
      title: 'Publishing Experience Templates',
      task: wrapTask(async (ctx: { data: { experienceTemplates: ExperienceTemplateProps[], publishedExperienceTemplates: ExperienceTemplateProps[] } }) => {
        const entitiesToPublish = filterExoEntitiesToPublish(ctx.data.experienceTemplates, sourceData.experienceTemplates || [])
        const results = await Promise.all(entitiesToPublish.map((entity) =>
          publishExoEntity<ExperienceTemplateProps>('ExperienceTemplate', entity, () => client.experienceTemplate.publish(
            { spaceId, environmentId, experienceTemplateId: entity.sys.id, version: entity.sys.version }
          ))
        ))
        ctx.data.publishedExperienceTemplates = results.filter((entity): entity is ExperienceTemplateProps => entity !== null)
      }),
      skip: () => !includeExperienceOrchestration || skipContentPublishing || !(sourceData.experienceTemplates || []).length
    },
    {
      title: 'Importing Experiences',
      task: wrapTask(async (ctx) => {
        const results = await Promise.all((sourceData.experiences || []).map(async (entity) => {
          try {
            const existing = destinationDataById.experiences?.get(entity.sys.id)
            if (existing) {
              // once an Experience is created, its experienceTemplate cannot be changed to a different experienceTemplate -
              // the API rejects `experienceTemplate` on UPDATE even when the value is unchanged, so omit it entirely
              const payload: UpsertExperienceProps = { ...omitSysAndOptimizationVariants(entity), sys: { id: entity.sys.id, type: 'Experience', version: existing.sys.version } }
              const result = await client.experience.upsert({ spaceId, environmentId, experienceId: entity.sys.id }, payload)
              logEmitter.emit('info', `UPDATE Experience ${entity.sys.id}`)
              return result
            } else {
              const payload: UpsertExperienceProps = { ...omitSysAndOptimizationVariants(entity), experienceTemplate: entity.sys.experienceTemplate, sys: { id: entity.sys.id, type: 'Experience' } }
              const result = await client.experience.upsert({ spaceId, environmentId, experienceId: entity.sys.id }, payload)
              logEmitter.emit('info', `CREATE Experience ${entity.sys.id}`)
              return result
            }
          } catch (err: any) {
            err.entity = entity
            logEmitter.emit('error', err)
            return null
          }
        }))
        ctx.data.experiences = results.filter(Boolean)
      }),
      skip: () => !includeExperienceOrchestration || !(sourceData.experiences || []).length
    },
    {
      title: 'Publishing Experiences',
      task: wrapTask(async (ctx: { data: { experiences: ExperienceProps[], publishedExperiences: ExperienceProps[] } }) => {
        const entitiesToPublish = filterExoEntitiesToPublish(ctx.data.experiences, sourceData.experiences || [])
        const results = await Promise.all(entitiesToPublish.map((entity) =>
          publishExoEntity<ExperienceProps>('Experience', entity, () => client.experience.publish(
            { spaceId, environmentId, experienceId: entity.sys.id, version: entity.sys.version }
          ))
        ))
        ctx.data.publishedExperiences = results.filter((entity): entity is ExperienceProps => entity !== null)
      }),
      skip: () => !includeExperienceOrchestration || skipContentPublishing || !(sourceData.experiences || []).length
    },
    // Optimization Variants are sub-resources nested on their parent Experience/ExperienceFragment
    // (sourceData.experiences[].optimizationVariants), not a flat top-level array. A variant's
    // sys.id is borrowed from its parent, not unique, so variant creation/publish/archive is
    // handled by new, self-contained functions (importVariantsForParents, filterVariantsToPublish,
    // filterVariantsToArchive, publishVariant, archiveVariant) rather than by generalizing
    // destinationDataById / filterExoEntitiesToPublish / filterExoEntitiesToUnpublish, which all
    // assume sys.id uniqueness.
    //
    // Unlike the base Experience/Fragment create/update, there is no upsert-by-known-ID for
    // variants: the upstream API's create endpoint always server-generates a fresh variantId
    // (crypto.randomUUID()) and its update endpoint 404s on an unknown variantId rather than
    // creating one. So every import run creates fresh destination variants via POST rather than
    // matching against any existing destination variant.
    {
      title: 'Importing Experience Optimization Variants',
      task: wrapTask(async (ctx) => {
        const results = await importVariantsForParents({
          parents: ctx.data.experiences || [],
          sourceParents: sourceData.experiences || [],
          client,
          spaceId,
          environmentId,
          kind: 'experience'
        })
        ctx.data.experienceVariants = results.flatMap((r) => r.created)
      }),
      skip: () => !includeExperienceOrchestration || skipExoVariants || !(sourceData.experiences || []).some((e: any) => (e.optimizationVariants || []).some(isRealOptimizationVariant))
    },
    {
      title: 'Publishing Experience Optimization Variants',
      task: wrapTask(async (ctx: { data: { experienceVariants: any[] } }) => {
        const toPublish = filterVariantsToPublish(ctx.data.experienceVariants || [])
        await Promise.all(toPublish.map((v) =>
          publishVariant('ExperienceVariant', v, () => client.experienceVariant.publish(
            { spaceId, environmentId, experienceId: v.sys.id, variantId: v.sys.variant, version: v.sys.version }
          ))
        ))
        // filterVariantsToArchive excludes anything filterVariantsToPublish already matched
        // above (mutually exclusive by construction), so no overlap check is needed here.
        const toArchive = filterVariantsToArchive(ctx.data.experienceVariants || [])
        await Promise.all(toArchive.map((v) =>
          archiveVariant('ExperienceVariant', v, () => client.experienceVariant.archive(
            { spaceId, environmentId, experienceId: v.sys.id, variantId: v.sys.variant, version: v.sys.version }
          ))
        ))
      }),
      skip: () => !includeExperienceOrchestration || skipExoVariants || skipContentPublishing || !(sourceData.experiences || []).some((e: any) => (e.optimizationVariants || []).some(isRealOptimizationVariant))
    },
    {
      title: 'Importing Experience Fragment Optimization Variants',
      task: wrapTask(async (ctx) => {
        const results = await importVariantsForParents({
          parents: ctx.data.experienceFragments || [],
          sourceParents: sourceData.experienceFragments || [],
          client,
          spaceId,
          environmentId,
          kind: 'experienceFragment'
        })
        ctx.data.experienceFragmentVariants = results.flatMap((r) => r.created)
      }),
      skip: () => !includeExperienceOrchestration || skipExoVariants || !(sourceData.experienceFragments || []).some((f: any) => (f.optimizationVariants || []).some(isRealOptimizationVariant))
    },
    {
      title: 'Publishing Experience Fragment Optimization Variants',
      task: wrapTask(async (ctx: { data: { experienceFragmentVariants: any[] } }) => {
        const toPublish = filterVariantsToPublish(ctx.data.experienceFragmentVariants || [])
        await Promise.all(toPublish.map((v) =>
          publishVariant('ExperienceFragmentVariant', v, () => client.experienceFragmentVariant.publish(
            { spaceId, environmentId, experienceFragmentId: v.sys.id, variantId: v.sys.variant, version: v.sys.version }
          ))
        ))
        const toArchive = filterVariantsToArchive(ctx.data.experienceFragmentVariants || [])
        await Promise.all(toArchive.map((v) =>
          archiveVariant('ExperienceFragmentVariant', v, () => client.experienceFragmentVariant.archive(
            { spaceId, environmentId, experienceFragmentId: v.sys.id, variantId: v.sys.variant, version: v.sys.version }
          ))
        ))
      }),
      skip: () => !includeExperienceOrchestration || skipExoVariants || skipContentPublishing || !(sourceData.experienceFragments || []).some((f: any) => (f.optimizationVariants || []).some(isRealOptimizationVariant))
    },
    // Unpublishing runs after all Importing/Publishing tasks, in reverse dependency order
    // (Experience first, DataAssembly last) - the API rejects unpublishing an entity that a
    // still-published parent references, so parents must unpublish before the children they embed.
    {
      title: 'Unpublishing Experiences',
      task: wrapTask(async (ctx: { data: { experiences: ExperienceProps[] } }) => {
        const entitiesToUnpublish = filterExoEntitiesToUnpublish(ctx.data.experiences, sourceData.experiences || [])
        await Promise.all(entitiesToUnpublish.map((entity) =>
          unpublishExoEntity<ExperienceProps>('Experience', entity, () => client.experience.unpublish(
            { spaceId, environmentId, experienceId: entity.sys.id, version: entity.sys.version }
          ))
        ))
      }),
      skip: () => !includeExperienceOrchestration || skipContentPublishing || !(sourceData.experiences || []).length
    },
    {
      title: 'Unpublishing Experience Templates',
      task: wrapTask(async (ctx: { data: { experienceTemplates: ExperienceTemplateProps[] } }) => {
        const entitiesToUnpublish = filterExoEntitiesToUnpublish(ctx.data.experienceTemplates, sourceData.experienceTemplates || [])
        await Promise.all(entitiesToUnpublish.map((entity) =>
          unpublishExoEntity<ExperienceTemplateProps>('ExperienceTemplate', entity, () => client.experienceTemplate.unpublish(
            { spaceId, environmentId, experienceTemplateId: entity.sys.id, version: entity.sys.version }
          ))
        ))
      }),
      skip: () => !includeExperienceOrchestration || skipContentPublishing || !(sourceData.experienceTemplates || []).length
    },
    {
      title: 'Unpublishing Components and Experience Fragments',
      task: wrapTask(async (ctx) => {
        // Sequential in reverse import order: the API rejects unpublishing an entity that a
        // still-published parent references, so dependents must unpublish before their dependencies.
        const components = new Map<string, ComponentProps>(
          filterExoEntitiesToUnpublish((ctx.data.components || []) as ComponentProps[], sourceData.components || []).map((e: ComponentProps) => [nodeKey('Component', e.sys.id), e])
        )
        const fragments = new Map<string, ExperienceFragmentProps>(
          filterExoEntitiesToUnpublish((ctx.data.experienceFragments || []) as ExperienceFragmentProps[], sourceData.experienceFragments || []).map((e: ExperienceFragmentProps) => [nodeKey('ExperienceFragment', e.sys.id), e])
        )
        for (const key of [...(ctx.data.componentAndFragmentOrder || [])].reverse()) {
          const component = components.get(key)
          if (component) {
            await unpublishComponent(component)
            continue
          }
          const fragment = fragments.get(key)
          if (fragment) await unpublishExperienceFragment(fragment)
        }
      }),
      skip: () => !includeExperienceOrchestration || skipContentPublishing || !hasComponentsOrFragments()
    },
    {
      title: 'Unpublishing Data Assemblies',
      task: wrapTask(async (ctx: { data: { dataAssemblies: DataAssemblyProps[] } }) => {
        let entitiesToUnpublish = filterExoEntitiesToUnpublish(ctx.data.dataAssemblies, sourceData.dataAssemblies || [])
        if (entitiesToUnpublish.length > 1) {
          entitiesToUnpublish = await Promise.all(entitiesToUnpublish.map(async (entity) => {
            try {
              const snapshot: DataAssemblyProps = await requestQueue.add(() =>
                client.dataAssembly.getPublished({ spaceId, environmentId, dataAssemblyId: entity.sys.id })
              )
              // Saving a draft can remove a link that still exists in the published version.
              return { ...entity, resolvers: snapshot.resolvers }
            } catch (err) {
              const error = err instanceof Error ? err : new Error(String(err))
              logEmitter.emit('error', Object.assign(error, { entity }))
              const previous: DataAssemblyProps | undefined = destinationDataById.dataAssemblies?.get(entity.sys.id)
              const publishedVersion = entity.sys.publishedVersion
              // Immediately after publishing, the draft is one version ahead and has the same links.
              if (previous && publishedVersion !== undefined &&
                previous.sys.publishedVersion === publishedVersion && previous.sys.version === publishedVersion + 1) {
                return { ...entity, resolvers: previous.resolvers }
              }
              return entity
            }
          }))
        }
        await runDataAssemblyActionsInDependencyOrder(
          entitiesToUnpublish,
          (entity) => unpublishExoEntity<DataAssemblyProps>('DataAssembly', entity, () => requestQueue.add(() =>
            client.dataAssembly.unpublish({ spaceId, environmentId, dataAssemblyId: entity.sys.id, version: entity.sys.version })
          )),
          'dependents-first'
        )
      }),
      skip: () => !includeExperienceOrchestration || skipContentPublishing || !(sourceData.dataAssemblies || []).length
    },
    {
      title: 'Importing Releases',
      task: wrapTask(async (ctx) => {
        const { supported: v2Releases, unsupported: v1Releases } = releases.partitionReleasesBySchemaVersion(sourceData.releases || [])
        v1Releases.forEach(releases.logUnsupportedRelease)

        const results = await Promise.all(v2Releases.map((release) =>
          releases.importRelease(release, destinationDataById.releases?.get(release.transformed.sys.id), { client, spaceId, environmentId })
        ))
        ctx.data.releases = results.filter(Boolean)
      }),
      skip: () => !(sourceData.releases || []).length
    }
  ], listrOptions)
}

function omitSys(entity) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { sys: _sys, ...rest } = entity
  return rest
}

// Experience/ExperienceFragment source objects carry a nested `optimizationVariants` array
// (contentful-export's storage shape) that isn't a field the CMA upsert endpoint accepts -
// sending it triggers a 422 (unrecognized_keys / invalid_union) on every create/update.
function omitSysAndOptimizationVariants(entity) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { sys: _sys, optimizationVariants: _variants, ...rest } = entity
  return rest
}

function omitVariantSys(variant: any) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { sys: _sys, ...rest } = variant
  return rest
}

function isRealOptimizationVariant(variant: any): boolean {
  return Boolean(variant?.sys) && variant.sys.variantType !== 'default'
}

/**
 * Creates each parent's source-listed Optimization Variants against the destination via
 * POST (there is no upsert-by-known-ID for variants - see the "Importing Experience
 * Optimization Variants" task comment above), then carries the source's publish/archive
 * intent onto the freshly-created object so the following Publishing task can act on it -
 * a fresh POST response is always a draft and never has publishedVersion/archivedVersion set.
 */
async function importVariantsForParents({
  parents, sourceParents, client, spaceId, environmentId, kind
}: {
  parents: { sys: { id: string } }[]
  sourceParents: any[]
  client: any
  spaceId: string
  environmentId: string
  kind: 'experience' | 'experienceFragment'
}): Promise<Array<{ parentId: string; created: any[] }>> {
  const ns = kind === 'experience' ? client.experienceVariant : client.experienceFragmentVariant
  const idParam = kind === 'experience' ? 'experienceId' : 'experienceFragmentId'
  const label = kind === 'experience' ? 'ExperienceVariant' : 'ExperienceFragmentVariant'
  // Create requires the parent-reference field back (mirrors why the parent's own create call
  // re-adds `entity.sys.experienceTemplate`/`entity.sys.component` after omitSys elsewhere in this file).
  const parentRefField = kind === 'experience' ? 'experienceTemplate' : 'component'
  const sourceParentsById = new Map(sourceParents.map((sourceParent) => [sourceParent.sys.id, sourceParent]))

  return Promise.all(parents.map(async (parent) => {
    const sourceParent = sourceParentsById.get(parent.sys.id)
    // The optimization_variants list endpoint always includes the parent's own base view as an
    // item with sys.variantType 'default' (borrowing the parent's sys.id) - that's not a real
    // sub-resource to create, it's the parent itself surfaced through the same list. Creating it
    // would POST a spurious extra variant onto every parent, including ones with zero real variants.
    const sourceVariants = (sourceParent?.optimizationVariants ?? []).filter(isRealOptimizationVariant)
    const created: any[] = []
    for (const variant of sourceVariants) {
      try {
        const payload = { ...omitVariantSys(variant), [parentRefField]: variant.sys[parentRefField] }
        const result = await ns.create({ spaceId, environmentId, [idParam]: parent.sys.id }, payload)
        logEmitter.emit('info', `CREATE ${label} ${result.sys.variant} (parent ${parent.sys.id})`)
        created.push({ ...result, sys: { ...result.sys, publishedVersion: variant.sys.publishedVersion, archivedVersion: variant.sys.archivedVersion } })
      } catch (err: any) {
        err.entity = variant
        logEmitter.emit('error', err)
      }
    }
    return { parentId: parent.sys.id, created }
  }))
}

// function archiveEntities({ entities, sourceEntities, requestQueue }) {
function archiveEntities({ entities, sourceEntities, client, spaceId, environmentId, requestQueue }) {
  const entityIdsToArchive = sourceEntities
    .filter(({ original }) => original.sys.archivedVersion)
    .map(({ original }) => original.sys.id)

  const entitiesToArchive = entities
    .filter((entity) => entityIdsToArchive.indexOf(entity.sys.id) !== -1)

  return publishing.archiveEntities({ entities: entitiesToArchive, client, spaceId, environmentId, requestQueue })
}

type PublishEntitiesParams = {
  // Plain CMA entity props, not SDK-wrapped instances. Content types come through
  // here too, not only entries and assets.
  entities: any[]
  sourceEntities: { original: any }[]
  client: PlainClientAPI
  spaceId: string
  environmentId: string
  requestQueue: PQueue
  /** Destination entities, passed only when `unpublishDraftLocales` is enabled. */
  destinationEntitiesById?: Map<string, any>
}

async function publishEntities({ entities, sourceEntities, client, spaceId, environmentId, requestQueue, destinationEntitiesById }: PublishEntitiesParams) {
  // Find all entities in source content which are published
  const entityIdsToPublish = sourceEntities
    .filter(({ original }) => original.sys.publishedVersion)
    .map(({ original }) => original.sys.id)

  // Filter imported entities and publish only these who got published in the source
  let entitiesToPublish = entities
    .filter((entity) => entityIdsToPublish.indexOf(entity.sys.id) !== -1)

  const publishAllLocales = () => publishing.publishEntities({ entities: entitiesToPublish, client, spaceId, environmentId, requestQueue })

  // Only pay for the entitlement and locale lookups when the content file actually
  // carries per-locale state. Content types never do.
  const hasFieldStatus = sourceEntities.some(({ original }) => original.sys.fieldStatus)

  if (!hasFieldStatus) {
    return publishAllLocales()
  }

  await ensureLocalePublishingEntitlement(client, spaceId)

  if (isLocaleScopingUnavailable(client)) {
    return publishAllLocales()
  }

  const destinationLocaleCodes = await getDestinationLocaleCodes({ client, spaceId, environmentId, requestQueue })

  const localePublishing = buildLocalePublishPlan(
    sourceEntities,
    destinationLocaleCodes,
    { destinationEntitiesById }
  )

  if (localePublishing.skippedEntityIds.size) {
    entitiesToPublish = entitiesToPublish.filter((entity) => {
      if (!localePublishing.skippedEntityIds.has(entity.sys.id)) {
        return true
      }
      logEmitter.emit('warning', `Not publishing ${entity.sys.type} ${entity.sys.id} because none of the locales it was published for exist in the destination environment`)
      return false
    })
  }

  return publishing.publishEntities({
    entities: entitiesToPublish,
    client,
    spaceId,
    environmentId,
    requestQueue,
    localePublishing
  })
}
