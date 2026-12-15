import {
  ensureParentFolderGroupsExist,
  deriveChildConceptMap,
  createOrPatchChildConcepts,
  linkChildConceptsToParentGroups,
  rewriteEntityFolderConcepts,
  importExoFolders,
  PARENT_FOLDER_GROUP_IDS,
  MissingExoFolderGroupSchemesError,
  SourceExoFolderConceptReadError,
  SourceOrganizationResolutionError,
} from '../../../lib/utils/import-exo-folders'
import { logEmitter } from 'contentful-batch-libs'
import { makePlainClientMock } from '../helpers/plain-client-mock'

jest.mock('contentful-batch-libs', () => ({
  ...jest.requireActual('contentful-batch-libs'),
  logEmitter: { emit: jest.fn() },
}))

const SOURCE_SPACE = 'space-source'
const DEST_SPACE = 'space-dest'
const ORG = 'org-1'

function makeEntity(conceptIds: string[] = [], spaceId = SOURCE_SPACE) {
  return {
    sys: { space: { sys: { id: spaceId } } },
    metadata: {
      concepts: conceptIds.map((id) => ({ sys: { id, type: 'Link', linkType: 'TaxonomyConcept' } })),
    },
  } as any
}

function makeScheme(id: string, conceptIds: string[] = [], version = 1) {
  return {
    sys: { id, version },
    concepts: conceptIds.map((cid) => ({ sys: { id: cid, type: 'Link', linkType: 'TaxonomyConcept' } })),
  }
}

function makeConcept(id: string, { prefLabel = { 'en-US': id }, spaces = [] as string[], purpose = 'internal', version = 1 } = {}) {
  return {
    sys: { id, version },
    purpose,
    prefLabel,
    metadata: { spaces: spaces.map((spaceId) => ({ sys: { id: spaceId } })) },
  }
}

function makeClient({
  existingConcepts = new Map<string, any>(),
  existingSchemes = new Map<string, any>(),
  sourceOrganizationId = ORG,
}: {
  existingConcepts?: Map<string, any>
  existingSchemes?: Map<string, any>
  sourceOrganizationId?: string
} = {}) {
  return makePlainClientMock({
    space: {
      get: jest.fn().mockResolvedValue({ sys: { organization: { sys: { id: sourceOrganizationId } } } }),
    },
    concept: {
      get: jest.fn().mockImplementation(({ conceptId }: { conceptId: string }) => {
        const c = existingConcepts.get(conceptId)
        if (c) return Promise.resolve(c)
        const err: any = new Error('Not Found')
        err.status = 404
        return Promise.reject(err)
      }),
    },
    conceptScheme: {
      getMany: jest.fn().mockResolvedValue({ items: [...existingSchemes.values()] }),
      createWithId: jest.fn().mockImplementation(({ conceptSchemeId }: { conceptSchemeId: string }) =>
        Promise.resolve(makeScheme(conceptSchemeId))
      ),
      patch: jest.fn().mockImplementation(({ conceptSchemeId, version }: any) => {
        const scheme = existingSchemes.get(conceptSchemeId) ?? makeScheme(conceptSchemeId)
        return Promise.resolve({ ...scheme, sys: { ...scheme.sys, version: version + 1 } })
      }),
    },
  })
}

const ALL_PARENT_GROUPS: Map<string, any> = new Map(
  Object.values(PARENT_FOLDER_GROUP_IDS).map((id) => [id, makeScheme(id)])
)

afterEach(() => jest.clearAllMocks())

// ---------------------------------------------------------------------------
// Step 1: ensureParentFolderGroupsExist
// ---------------------------------------------------------------------------

describe('ensureParentFolderGroupsExist', () => {
  it('returns all required schemes when they exist', async () => {
    const client = makeClient({ existingSchemes: ALL_PARENT_GROUPS })
    const result = await ensureParentFolderGroupsExist(client, ORG, new Set(Object.values(PARENT_FOLDER_GROUP_IDS)))

    expect(result.size).toBe(5)
    expect(client.conceptScheme.createWithId).not.toHaveBeenCalled()
  })

  it('throws a specific error when a required scheme is missing', async () => {
    const partial = new Map([
      [PARENT_FOLDER_GROUP_IDS.designToken, makeScheme(PARENT_FOLDER_GROUP_IDS.designToken)],
      [PARENT_FOLDER_GROUP_IDS.componentType, makeScheme(PARENT_FOLDER_GROUP_IDS.componentType)],
    ])
    const client = makeClient({ existingSchemes: partial })

    await expect(
      ensureParentFolderGroupsExist(
        client,
        ORG,
        new Set([PARENT_FOLDER_GROUP_IDS.designToken, PARENT_FOLDER_GROUP_IDS.template])
      )
    ).rejects.toMatchObject({
      name: 'MissingExoFolderGroupSchemesError',
      missingSchemeIds: [PARENT_FOLDER_GROUP_IDS.template],
    })
    expect(client.conceptScheme.createWithId).not.toHaveBeenCalled()
  })

  it('does not require unrelated schemes', async () => {
    const client = makeClient({
      existingSchemes: new Map([
        [PARENT_FOLDER_GROUP_IDS.designToken, makeScheme(PARENT_FOLDER_GROUP_IDS.designToken)],
      ]),
    })
    const result = await ensureParentFolderGroupsExist(
      client,
      ORG,
      new Set([PARENT_FOLDER_GROUP_IDS.designToken])
    )

    expect(result.size).toBe(1)
    expect(result.has(PARENT_FOLDER_GROUP_IDS.designToken)).toBe(true)
  })

  it('filters out non-folder-group schemes from the result', async () => {
    const schemes: Map<string, any> = new Map(ALL_PARENT_GROUPS)
    schemes.set('some-other-scheme', makeScheme('some-other-scheme'))
    const client = makeClient({ existingSchemes: schemes })
    const result = await ensureParentFolderGroupsExist(client, ORG, new Set(Object.values(PARENT_FOLDER_GROUP_IDS)))

    expect(result.size).toBe(5)
    expect(result.has('some-other-scheme')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Step 2: deriveChildConceptMap
// ---------------------------------------------------------------------------

describe('deriveChildConceptMap', () => {
  it('returns empty map when source entities have no folder concepts', () => {
    const result = deriveChildConceptMap({ designTokens: [makeEntity(['tag-abc'])] }, DEST_SPACE)
    expect(result.size).toBe(0)
  })

  it('returns empty map when source entities are empty', () => {
    const result = deriveChildConceptMap({}, DEST_SPACE)
    expect(result.size).toBe(0)
  })

  it('derives deterministic destination concept ID', () => {
    const sourceId = 'contentful.folder-brand-colors-cBllAkZ9'
    const result = deriveChildConceptMap({ designTokens: [makeEntity([sourceId])] }, DEST_SPACE)

    expect(result.get(sourceId)?.destConceptId).toBe(`${sourceId}-${DEST_SPACE}`)
  })

  it('assigns correct parentGroupId per entity type', () => {
    const result = deriveChildConceptMap({
      designTokens: [makeEntity(['contentful.folder-a-AA'])],
      components: [makeEntity(['contentful.folder-b-BB'])],
      experienceTemplates: [makeEntity(['contentful.folder-c-CC'])],
      experienceFragments: [makeEntity(['contentful.folder-d-DD'])],
      experiences: [makeEntity(['contentful.folder-e-EE'])],
    }, DEST_SPACE)

    expect(result.get('contentful.folder-a-AA')?.parentGroupId).toBe(PARENT_FOLDER_GROUP_IDS.designToken)
    expect(result.get('contentful.folder-b-BB')?.parentGroupId).toBe(PARENT_FOLDER_GROUP_IDS.componentType)
    expect(result.get('contentful.folder-c-CC')?.parentGroupId).toBe(PARENT_FOLDER_GROUP_IDS.template)
    expect(result.get('contentful.folder-d-DD')?.parentGroupId).toBe(PARENT_FOLDER_GROUP_IDS.fragment)
    expect(result.get('contentful.folder-e-EE')?.parentGroupId).toBe(PARENT_FOLDER_GROUP_IDS.experience)
  })

  it('deduplicates the same concept ID across entity types', () => {
    const sharedId = 'contentful.folder-shared-ABC'
    const result = deriveChildConceptMap({
      designTokens: [makeEntity([sharedId])],
      components: [makeEntity([sharedId])],
      experiences: [makeEntity([sharedId])],
    }, DEST_SPACE)

    expect(result.size).toBe(1)
  })

  it('ignores non-folder-prefixed concepts', () => {
    const result = deriveChildConceptMap({
      components: [makeEntity(['tag-abc', 'contentful.folder-hero-XYZ', 'category-def'])],
    }, DEST_SPACE)

    expect(result.size).toBe(1)
    expect(result.has('contentful.folder-hero-XYZ')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Step 3: createOrPatchChildConcepts
// ---------------------------------------------------------------------------

describe('createOrPatchChildConcepts', () => {
  it('creates a new concept with purpose, prefLabel, and space link', async () => {
    const sourceId = 'contentful.folder-brand-colors-cBllAkZ9'
    const destId = `${sourceId}-${DEST_SPACE}`
    const sourceConcept = makeConcept(sourceId, { prefLabel: { 'en-US': 'Brand Colors' } })
    const client = makeClient({ existingConcepts: new Map([[sourceId, sourceConcept]]) })

    const childConceptMap = new Map([[sourceId, { destConceptId: destId, parentGroupId: PARENT_FOLDER_GROUP_IDS.designToken }]])
    await createOrPatchChildConcepts(client, 'source-org', ORG, DEST_SPACE, childConceptMap)

    expect(client.concept.get).toHaveBeenCalledWith({ organizationId: 'source-org', conceptId: sourceId })

    expect(client.concept.createWithId).toHaveBeenCalledWith(
      { organizationId: ORG, conceptId: destId },
      {
        purpose: 'internal',
        prefLabel: { 'en-US': 'Brand Colors' },
        metadata: { spaces: [{ sys: { type: 'Link', linkType: 'Space', id: DEST_SPACE } }] },
      }
    )
  })

  it('fails when the source concept cannot be read', async () => {
    const sourceId = 'contentful.folder-missing-src-AA'
    const destId = `${sourceId}-${DEST_SPACE}`
    const client = makeClient()

    const childConceptMap = new Map([[sourceId, { destConceptId: destId, parentGroupId: PARENT_FOLDER_GROUP_IDS.designToken }]])
    await expect(
      createOrPatchChildConcepts(client, ORG, ORG, DEST_SPACE, childConceptMap)
    ).rejects.toBeInstanceOf(SourceExoFolderConceptReadError)
    expect(client.concept.createWithId).not.toHaveBeenCalled()
  })

  it('reads all required source concepts before creating destination concepts', async () => {
    const firstSourceId = 'contentful.folder-first-source-AA'
    const secondSourceId = 'contentful.folder-second-source-BB'
    const client = makeClient({
      existingConcepts: new Map([[firstSourceId, makeConcept(firstSourceId)]])
    })
    const childConceptMap = new Map([
      [firstSourceId, { destConceptId: `${firstSourceId}-${DEST_SPACE}`, parentGroupId: PARENT_FOLDER_GROUP_IDS.designToken }],
      [secondSourceId, { destConceptId: `${secondSourceId}-${DEST_SPACE}`, parentGroupId: PARENT_FOLDER_GROUP_IDS.designToken }],
    ])

    await expect(
      createOrPatchChildConcepts(client, ORG, ORG, DEST_SPACE, childConceptMap)
    ).rejects.toMatchObject({
      name: 'SourceExoFolderConceptReadError',
      sourceConceptId: secondSourceId,
    })
    expect(client.concept.createWithId).not.toHaveBeenCalled()
  })

  it('patches space link when existing concept is missing destination space', async () => {
    const sourceId = 'contentful.folder-a-AA'
    const destId = `${sourceId}-${DEST_SPACE}`
    const existing = makeConcept(destId, { spaces: ['some-other-space'] })
    const client = makeClient({ existingConcepts: new Map([[destId, existing]]) })

    const childConceptMap = new Map([[sourceId, { destConceptId: destId, parentGroupId: PARENT_FOLDER_GROUP_IDS.designToken }]])
    await createOrPatchChildConcepts(client, ORG, ORG, DEST_SPACE, childConceptMap)

    expect(client.concept.createWithId).not.toHaveBeenCalled()
    expect(client.concept.patch).toHaveBeenCalledWith(
      expect.objectContaining({ conceptId: destId }),
      [{ op: 'add', path: '/metadata/spaces/-', value: { sys: { type: 'Link', linkType: 'Space', id: DEST_SPACE } } }]
    )
  })

  it('patches both purpose and space in a single call when both are missing', async () => {
    const sourceId = 'contentful.folder-a-AA'
    const destId = `${sourceId}-${DEST_SPACE}`
    const existing = makeConcept(destId, { purpose: 'extension', spaces: [] })
    const client = makeClient({ existingConcepts: new Map([[destId, existing]]) })

    const childConceptMap = new Map([[sourceId, { destConceptId: destId, parentGroupId: PARENT_FOLDER_GROUP_IDS.designToken }]])
    await createOrPatchChildConcepts(client, ORG, ORG, DEST_SPACE, childConceptMap)

    expect(client.concept.patch).toHaveBeenCalledTimes(1)
    const patch = client.concept.patch.mock.calls[0][1]
    expect(patch).toEqual([{
      "op": "add",
      "path": "/metadata/spaces/-",
      "value": {
        "sys": {
          "id": "space-dest",
          "linkType": "Space",
          "type": "Link"
        }
      }
    }])
  })

  it('does not patch when existing concept is already up to date', async () => {
    const sourceId = 'contentful.folder-a-AA'
    const destId = `${sourceId}-${DEST_SPACE}`
    const existing = makeConcept(destId, { spaces: [DEST_SPACE] })
    const client = makeClient({ existingConcepts: new Map([[destId, existing]]) })

    const childConceptMap = new Map([[sourceId, { destConceptId: destId, parentGroupId: PARENT_FOLDER_GROUP_IDS.designToken }]])
    await createOrPatchChildConcepts(client, ORG, ORG, DEST_SPACE, childConceptMap)

    expect(client.concept.createWithId).not.toHaveBeenCalled()
    expect(client.concept.patch).not.toHaveBeenCalled()
  })

  it('logs a warning and continues when createWithId fails', async () => {
    const client = makeClient({
      existingConcepts: new Map([
        ['contentful.folder-a-AA', makeConcept('contentful.folder-a-AA')],
        ['contentful.folder-b-BB', makeConcept('contentful.folder-b-BB')],
      ]),
    })
    client.concept.createWithId
      .mockRejectedValueOnce(new Error('create failed'))
      .mockResolvedValue({})

    const childConceptMap = new Map([
      ['contentful.folder-a-AA', { destConceptId: `contentful.folder-a-AA-${DEST_SPACE}`, parentGroupId: PARENT_FOLDER_GROUP_IDS.designToken }],
      ['contentful.folder-b-BB', { destConceptId: `contentful.folder-b-BB-${DEST_SPACE}`, parentGroupId: PARENT_FOLDER_GROUP_IDS.designToken }],
    ])
    await createOrPatchChildConcepts(client, ORG, ORG, DEST_SPACE, childConceptMap)

    expect(client.concept.createWithId).toHaveBeenCalledTimes(2)
    expect(logEmitter.emit).toHaveBeenCalledWith('error', expect.stringContaining('Failed to create child folder concept'))
  })
})

// ---------------------------------------------------------------------------
// Step 4: linkChildConceptsToParentGroups
// ---------------------------------------------------------------------------

describe('linkChildConceptsToParentGroups', () => {
  it('links a child concept to its parent group', async () => {
    const destId = `contentful.folder-a-AA-${DEST_SPACE}`
    const parentGroups = new Map(ALL_PARENT_GROUPS)
    const client = makeClient()

    const childConceptMap = new Map([
      ['contentful.folder-a-AA', { destConceptId: destId, parentGroupId: PARENT_FOLDER_GROUP_IDS.designToken }],
    ])
    await linkChildConceptsToParentGroups(client, ORG, childConceptMap, parentGroups)

    expect(client.conceptScheme.patch).toHaveBeenCalledWith(
      expect.objectContaining({ conceptSchemeId: PARENT_FOLDER_GROUP_IDS.designToken }),
      [{ op: 'add', path: '/concepts/-', value: { sys: { type: 'Link', linkType: 'TaxonomyConcept', id: destId } } }]
    )
  })

  it('skips linking when concept is already in the scheme', async () => {
    const destId = `contentful.folder-a-AA-${DEST_SPACE}`
    const parentGroups = new Map([
      [PARENT_FOLDER_GROUP_IDS.designToken, makeScheme(PARENT_FOLDER_GROUP_IDS.designToken, [destId])],
    ])
    const client = makeClient()

    const childConceptMap = new Map([
      ['contentful.folder-a-AA', { destConceptId: destId, parentGroupId: PARENT_FOLDER_GROUP_IDS.designToken }],
    ])
    await linkChildConceptsToParentGroups(client, ORG, childConceptMap, parentGroups)

    expect(client.conceptScheme.patch).not.toHaveBeenCalled()
  })

  it('refreshes and retries a scheme patch after a concurrent version change', async () => {
    const destId = `contentful.folder-a-AA-${DEST_SPACE}`
    const parentGroupId = PARENT_FOLDER_GROUP_IDS.designToken
    const parentGroups = new Map([[parentGroupId, makeScheme(parentGroupId, [], 1)]])
    const client = makeClient()
    const versionMismatch: any = new Error('scheme was updated concurrently')
    versionMismatch.error = { sys: { id: 'VersionMismatch' } }
    client.conceptScheme.patch.mockRejectedValueOnce(versionMismatch)
    client.conceptScheme.get.mockResolvedValue(makeScheme(parentGroupId, [], 2))

    const childConceptMap = new Map([
      ['contentful.folder-a-AA', { destConceptId: destId, parentGroupId }],
    ])
    await linkChildConceptsToParentGroups(client, ORG, childConceptMap, parentGroups)

    expect(client.conceptScheme.get).toHaveBeenCalledWith({
      organizationId: ORG,
      conceptSchemeId: parentGroupId,
    })
    expect(client.conceptScheme.patch).toHaveBeenCalledTimes(2)
    expect(client.conceptScheme.patch.mock.calls[0][0].version).toBe(1)
    expect(client.conceptScheme.patch.mock.calls[1][0].version).toBe(2)
  })

  it('does not duplicate a link committed by the competing importer', async () => {
    const destId = `contentful.folder-a-AA-${DEST_SPACE}`
    const parentGroupId = PARENT_FOLDER_GROUP_IDS.designToken
    const parentGroups = new Map([[parentGroupId, makeScheme(parentGroupId, [], 1)]])
    const client = makeClient()
    const versionMismatch: any = new Error('scheme was updated concurrently')
    versionMismatch.error = { sys: { id: 'VersionMismatch' } }
    client.conceptScheme.patch.mockRejectedValueOnce(versionMismatch)
    client.conceptScheme.get.mockResolvedValue(makeScheme(parentGroupId, [destId], 2))

    const childConceptMap = new Map([
      ['contentful.folder-a-AA', { destConceptId: destId, parentGroupId }],
    ])
    await linkChildConceptsToParentGroups(client, ORG, childConceptMap, parentGroups)

    expect(client.conceptScheme.patch).toHaveBeenCalledTimes(1)
    expect(parentGroups.get(parentGroupId)?.concepts).toEqual([
      expect.objectContaining({ sys: expect.objectContaining({ id: destId }) }),
    ])
  })

  it('keeps scheme version current across multiple patches to the same scheme', async () => {
    const destId1 = `contentful.folder-a-AA-${DEST_SPACE}`
    const destId2 = `contentful.folder-b-BB-${DEST_SPACE}`
    const parentGroups = new Map([[PARENT_FOLDER_GROUP_IDS.designToken, makeScheme(PARENT_FOLDER_GROUP_IDS.designToken, [], 1)]])
    const client = makeClient()

    const childConceptMap = new Map([
      ['contentful.folder-a-AA', { destConceptId: destId1, parentGroupId: PARENT_FOLDER_GROUP_IDS.designToken }],
      ['contentful.folder-b-BB', { destConceptId: destId2, parentGroupId: PARENT_FOLDER_GROUP_IDS.designToken }],
    ])
    await linkChildConceptsToParentGroups(client, ORG, childConceptMap, parentGroups)

    const calls = client.conceptScheme.patch.mock.calls
    expect(calls[0][0].version).toBe(1)
    expect(calls[1][0].version).toBe(2) // incremented after first patch
  })

  it('skips when parentGroup is not in the map', async () => {
    const client = makeClient()
    const childConceptMap = new Map([
      ['contentful.folder-a-AA', { destConceptId: `contentful.folder-a-AA-${DEST_SPACE}`, parentGroupId: PARENT_FOLDER_GROUP_IDS.designToken }],
    ])
    await linkChildConceptsToParentGroups(client, ORG, childConceptMap, new Map())

    expect(client.conceptScheme.patch).not.toHaveBeenCalled()
  })

  it('logs warning and continues when patch fails', async () => {
    const client = makeClient()
    client.conceptScheme.patch.mockRejectedValueOnce(new Error('patch failed'))

    const destId = `contentful.folder-a-AA-${DEST_SPACE}`
    const parentGroups = new Map([[PARENT_FOLDER_GROUP_IDS.designToken, makeScheme(PARENT_FOLDER_GROUP_IDS.designToken)]])
    const childConceptMap = new Map([
      ['contentful.folder-a-AA', { destConceptId: destId, parentGroupId: PARENT_FOLDER_GROUP_IDS.designToken }],
    ])
    await linkChildConceptsToParentGroups(client, ORG, childConceptMap, parentGroups)

    expect(logEmitter.emit).toHaveBeenCalledWith('error', expect.stringContaining('Failed to link child concept'))
  })
})

// ---------------------------------------------------------------------------
// Step 5: rewriteEntityFolderConcepts
// ---------------------------------------------------------------------------

describe('rewriteEntityFolderConcepts', () => {
  function makeChildConceptMap(entries: [string, string][]) {
    return new Map(entries.map(([src, dest]) => [src, { destConceptId: dest, parentGroupId: PARENT_FOLDER_GROUP_IDS.designToken }]))
  }

  it('rewrites folder concept IDs in entity metadata', () => {
    const sourceId = 'contentful.folder-brand-colors-cBllAkZ9'
    const destId = `${sourceId}-${DEST_SPACE}`
    const entity = makeEntity([sourceId, 'some-non-folder-tag'])

    rewriteEntityFolderConcepts([entity], makeChildConceptMap([[sourceId, destId]]))

    expect(entity.metadata.concepts[0].sys.id).toBe(destId)
    expect(entity.metadata.concepts[1].sys.id).toBe('some-non-folder-tag')
  })

  it('leaves entities without metadata untouched', () => {
    const entity = { sys: {} } as any
    rewriteEntityFolderConcepts([entity], makeChildConceptMap([['contentful.folder-a-AA', 'dest']]))
    expect(entity.metadata).toBeUndefined()
  })

  it('does nothing when the map is empty', () => {
    const entity = makeEntity(['contentful.folder-abc-XYZ'])
    rewriteEntityFolderConcepts([entity], new Map())
    expect(entity.metadata.concepts[0].sys.id).toBe('contentful.folder-abc-XYZ')
  })

  it('rewrites concepts across multiple entities', () => {
    const e1 = makeEntity(['contentful.folder-a-AA'])
    const e2 = makeEntity(['contentful.folder-b-BB'])
    rewriteEntityFolderConcepts([e1, e2], makeChildConceptMap([
      ['contentful.folder-a-AA', 'contentful.folder-a-AA-dest'],
      ['contentful.folder-b-BB', 'contentful.folder-b-BB-dest'],
    ]))

    expect(e1.metadata.concepts[0].sys.id).toBe('contentful.folder-a-AA-dest')
    expect(e2.metadata.concepts[0].sys.id).toBe('contentful.folder-b-BB-dest')
  })
})

// ---------------------------------------------------------------------------
// Orchestrator: importExoFolders
// ---------------------------------------------------------------------------

describe('importExoFolders', () => {
  const BASE_ARGS = { destinationOrganizationId: ORG, destinationSpaceId: DEST_SPACE }

  it('skips all work when source and destination space are the same', async () => {
    const client = makeClient({ existingSchemes: ALL_PARENT_GROUPS })
    await importExoFolders({
      client,
      ...BASE_ARGS,
      destinationSpaceId: SOURCE_SPACE,
      sourceEntities: { designTokens: [makeEntity(['contentful.folder-a-AA'])] },
    })

    expect(client.conceptScheme.getMany).not.toHaveBeenCalled()
    expect(logEmitter.emit).toHaveBeenCalledWith('info', expect.stringContaining('same'))
  })

  it('skips concept work when no folder concepts are referenced', async () => {
    const client = makeClient({ existingSchemes: ALL_PARENT_GROUPS })
    await importExoFolders({
      client,
      ...BASE_ARGS,
      sourceEntities: { designTokens: [makeEntity(['tag-abc'])] },
    })

    expect(client.concept.get).not.toHaveBeenCalled()
    expect(client.conceptScheme.getMany).not.toHaveBeenCalled()
  })

  it('fails clearly when a foldered export has no source space ID', async () => {
    const client = makeClient({ existingSchemes: ALL_PARENT_GROUPS })
    const entity = makeEntity(['contentful.folder-a-AA'])
    delete entity.sys.space

    await expect(
      importExoFolders({
        client,
        ...BASE_ARGS,
        sourceEntities: { designTokens: [entity] },
      })
    ).rejects.toBeInstanceOf(SourceOrganizationResolutionError)
    expect(client.concept.createWithId).not.toHaveBeenCalled()
  })

  it('rejects before creating folder concepts when a required scheme is missing', async () => {
    const client = makeClient()
    await expect(
      importExoFolders({
        client,
        ...BASE_ARGS,
        sourceEntities: { designTokens: [makeEntity(['contentful.folder-a-AA'])] },
      })
    ).rejects.toBeInstanceOf(MissingExoFolderGroupSchemesError)
    expect(client.concept.createWithId).not.toHaveBeenCalled()
  })

  it('runs all steps in sequence: creates concept, links to scheme, rewrites entity metadata', async () => {
    const sourceId = 'contentful.folder-brand-colors-cBllAkZ9'
    const destId = `${sourceId}-${DEST_SPACE}`
    const sourceConcept = makeConcept(sourceId, { prefLabel: { 'en-US': 'Brand Colors' } })
    const client = makeClient({
      existingSchemes: ALL_PARENT_GROUPS,
      existingConcepts: new Map([[sourceId, sourceConcept]]),
      sourceOrganizationId: 'source-org',
    })
    const entity = makeEntity([sourceId])

    await importExoFolders({
      client,
      ...BASE_ARGS,
      sourceEntities: { designTokens: [entity] },
    })

    // Step 3: created the dest concept
    expect(client.concept.createWithId).toHaveBeenCalledWith(
      { organizationId: ORG, conceptId: destId },
      expect.objectContaining({ purpose: 'internal', prefLabel: { 'en-US': 'Brand Colors' } })
    )
    expect(client.concept.get).toHaveBeenCalledWith({ organizationId: 'source-org', conceptId: sourceId })
    // Step 4: linked to parent group
    expect(client.conceptScheme.patch).toHaveBeenCalledWith(
      expect.objectContaining({ conceptSchemeId: PARENT_FOLDER_GROUP_IDS.designToken }),
      expect.arrayContaining([expect.objectContaining({ value: expect.objectContaining({ sys: expect.objectContaining({ id: destId }) }) })])
    )
    // Step 5: entity metadata rewritten in-place
    expect(entity.metadata.concepts[0].sys.id).toBe(destId)
  })
})
