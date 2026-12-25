import { createClient } from 'contentful-management'

import runContentfulImport from '../../dist/index'
import { buildExoContent, EXO_FIXTURE_IDS } from './utils/exo.utils'

// --------------------------------------------------------------------------
// AIS-1469: fast, PR-gated scenario coverage for the bulk operations work
// (epic AIS-1462). Mirrors the shape of import-exo.test.ts - minimal content
// built in code per scenario, one throwaway space per describe block, no
// large static fixture file.
//
// `useBulkOperations` below is a PLACEHOLDER, not a real public option. It
// does not exist on `RunContentfulImportParams`, so every test in this file
// currently fails ts-jest's type check (TS2353, "does not exist in type...")
// before any test can even run - that is expected and deliberate: these
// tests are written against the target behavior from
// AIS-1463/AIS-1464/AIS-1466, not against what main does today.
//
// Per the ADR (docs/ADRs/2026-12-24-bulk-operations-for-import.md), bulk
// operations are meant to be the DEFAULT behavior, not something a caller
// opts into - entitlement gaps and batch failures fall back automatically.
// So this placeholder should not be renamed to a real option once that
// lands; it should be DELETED, and every call site below should become a
// plain `runContentfulImport({...})` like the rest of this repo's
// integration tests, with bulk behavior happening implicitly underneath.
// --------------------------------------------------------------------------

const managementToken = process.env.MANAGEMENT_TOKEN as string
const orgId = process.env.ORG_ID as string
const environmentId = 'master'

const CONTENT_TYPE_ID = 'bulkOpsTestItem'

const client = createClient({ accessToken: managementToken })

jest.setTimeout(2 * 60 * 1000) // 2min timeout, same order of magnitude as the ExO suite

function buildContentType () {
  return {
    sys: { id: CONTENT_TYPE_ID, type: 'ContentType', version: 1 },
    name: 'Bulk Ops Test Item',
    fields: [
      { id: 'title', name: 'Title', type: 'Symbol', localized: false, required: true, validations: [], disabled: false, omitted: false }
    ]
  }
}

function buildEntry (id: string, title: string, published = true) {
  return {
    sys: {
      id,
      type: 'Entry',
      version: 1,
      ...(published ? { publishedVersion: 1 } : {}),
      contentType: { sys: { type: 'Link', linkType: 'ContentType', id: CONTENT_TYPE_ID } }
    },
    fields: { title: { 'en-US': title } }
  }
}

describe('Bulk entry create', () => {
  let spaceId: string

  beforeAll(async () => {
    const space = await client.space.create({ organizationId: orgId }, { name: 'IMPORT [AUTO] TOOL BULK CREATE TMP' })
    spaceId = space.sys.id

    await runContentfulImport({
      spaceId,
      environmentId,
      managementToken,
      content: {
        contentTypes: [buildContentType()],
        entries: [
          buildEntry('bulk-create-entry-1', 'Bulk create 1'),
          buildEntry('bulk-create-entry-2', 'Bulk create 2'),
          buildEntry('bulk-create-entry-3', 'Bulk create 3')
        ],
        locales: []
      },
      useVerboseRenderer: true,
      // Provisional - see file header. Not a real option yet.
      useBulkOperations: true
    })
  })

  afterAll(async () => {
    await client.space.delete({ spaceId })
  })

  test('creates and publishes entries via the bulk entry create path', async () => {
    const entry = await client.entry.get({ spaceId, environmentId, entryId: 'bulk-create-entry-1' })
    expect(entry.fields.title['en-US']).toBe('Bulk create 1')
    expect(entry.sys.publishedVersion).toBeDefined()
  })
})

describe('Bulk entry update', () => {
  let spaceId: string

  beforeAll(async () => {
    const space = await client.space.create({ organizationId: orgId }, { name: 'IMPORT [AUTO] TOOL BULK UPDATE TMP' })
    spaceId = space.sys.id

    // Seed the destination with an existing entry first (plain path), then
    // re-import with changed field data so the second run exercises bulk
    // UPDATE, not create. The AIS-1460 benchmark only ever exercised create
    // into an empty space, so this path is a real, currently-unvalidated gap
    // (see AIS-1465) - not something that can be inferred from that benchmark.
    await runContentfulImport({
      spaceId,
      environmentId,
      managementToken,
      content: {
        contentTypes: [buildContentType()],
        entries: [buildEntry('bulk-update-entry-1', 'Original title')],
        locales: []
      },
      useVerboseRenderer: true
    })

    await runContentfulImport({
      spaceId,
      environmentId,
      managementToken,
      content: {
        contentTypes: [buildContentType()],
        entries: [buildEntry('bulk-update-entry-1', 'Updated title')],
        locales: []
      },
      useVerboseRenderer: true,
      // Provisional - see file header. Not a real option yet.
      useBulkOperations: true
    })
  })

  afterAll(async () => {
    await client.space.delete({ spaceId })
  })

  test('updates and republishes an existing entry via the bulk entry update path', async () => {
    const entry = await client.entry.get({ spaceId, environmentId, entryId: 'bulk-update-entry-1' })
    expect(entry.fields.title['en-US']).toBe('Updated title')
    expect(entry.sys.publishedVersion).toBeDefined()
  })
})

describe('Bulk whole-entity publish (entries + assets)', () => {
  let spaceId: string

  beforeAll(async () => {
    const space = await client.space.create({ organizationId: orgId }, { name: 'IMPORT [AUTO] TOOL BULK PUBLISH TMP' })
    spaceId = space.sys.id

    await runContentfulImport({
      spaceId,
      environmentId,
      managementToken,
      content: {
        contentTypes: [buildContentType()],
        entries: [
          buildEntry('bulk-publish-entry-1', 'Bulk publish 1'),
          buildEntry('bulk-publish-entry-2', 'Bulk publish 2')
        ],
        assets: [
          {
            sys: { id: 'bulk-publish-asset-1', type: 'Asset', version: 1, publishedVersion: 1 },
            fields: {
              title: { 'en-US': 'Bulk publish asset' },
              file: {
                'en-US': {
                  url: '//images.ctfassets.net/placeholder/placeholder.jpg',
                  fileName: 'placeholder.jpg',
                  contentType: 'image/jpeg'
                }
              }
            }
          }
        ],
        locales: []
      },
      useVerboseRenderer: true,
      // Provisional - see file header. Not a real option yet.
      useBulkOperations: true
    })
  })

  afterAll(async () => {
    await client.space.delete({ spaceId })
  })

  test('publishes entries via a Bulk Action batch', async () => {
    const entry = await client.entry.get({ spaceId, environmentId, entryId: 'bulk-publish-entry-1' })
    expect(entry.sys.publishedVersion).toBeDefined()
  })

  test('publishes assets via a Bulk Action batch', async () => {
    const asset = await client.asset.get({ spaceId, environmentId, assetId: 'bulk-publish-asset-1' })
    expect(asset.sys.publishedVersion).toBeDefined()
  })
})

describe('Bulk locale-scoped publish', () => {
  let spaceId: string

  beforeAll(async () => {
    const space = await client.space.create({ organizationId: orgId }, { name: 'IMPORT [AUTO] TOOL BULK LOCALE PUBLISH TMP' })
    spaceId = space.sys.id

    await runContentfulImport({
      spaceId,
      environmentId,
      managementToken,
      content: {
        contentTypes: [buildContentType()],
        locales: [
          { name: 'U.S. English', code: 'en-US', fallbackCode: null, default: true, sys: { type: 'Locale', id: 'en-US-locale', version: 1 } },
          { name: 'Spanish', code: 'es', fallbackCode: 'en-US', default: false, sys: { type: 'Locale', id: 'es-locale', version: 1 } }
        ],
        entries: [
          {
            sys: {
              id: 'bulk-locale-entry-1',
              type: 'Entry',
              version: 1,
              publishedVersion: 1,
              contentType: { sys: { type: 'Link', linkType: 'ContentType', id: CONTENT_TYPE_ID } },
              // Only en-US is live in the source - es is a draft edit that should NOT be
              // published to the destination. This is exactly the shape
              // resolve-publish-locales.ts reads to decide a publish is locale-scoped
              // rather than whole-entity.
              fieldStatus: { '*': { 'en-US': 'published', es: 'draft' } }
            },
            fields: { title: { 'en-US': 'Published in English', es: 'Borrador en espanol' } }
          }
        ]
      },
      useVerboseRenderer: true,
      // Provisional - see file header. Not a real option yet.
      useBulkOperations: true
    })
  })

  afterAll(async () => {
    await client.space.delete({ spaceId })
  })

  test('publishes only the live locale via a locale-scoped Bulk Action (V2)', async () => {
    const entry = await client.entry.get({ spaceId, environmentId, entryId: 'bulk-locale-entry-1' })
    expect(entry.sys.publishedVersion).toBeDefined()
    // TODO(AIS-1466): assert the es field is present in the draft but not in the
    // published snapshot once the real locale-scoped bulk path exists - needs a CDA
    // read (published-only view) alongside the CMA read above to tell the two apart.
  })

  // Requires a test account WITHOUT Premium/Enterprise locale-scoping entitlement to
  // exercise for real. Left as a reminder rather than a fabricated assertion - see
  // AIS-1469's note that this needs "a test account with the right entitlement
  // available" (or, for this specific case, one deliberately without it).
  test.todo('falls back to whole-entity publish when locale-scoped Bulk Action V2 is not entitled (403)')
})

describe('ExO entities alongside bulk operations (regression)', () => {
  let spaceId: string

  beforeAll(async () => {
    const space = await client.space.create({ organizationId: orgId }, { name: 'IMPORT [AUTO] TOOL BULK EXO TMP' })
    spaceId = space.sys.id

    // ExO entity types (DesignToken, Component, DataAssembly, ExperienceTemplate,
    // ExperienceFragment, Experience) are their own CMA resource types, not Entries or
    // Assets - neither bulk API covers them (confirmed in AIS-1460). This describe block
    // is therefore a regression check, not a new-capability test: importing plain
    // entries/assets through the bulk path alongside ExO entities in the same run should
    // not disturb the existing ExO import/publish behavior.
    await runContentfulImport({
      spaceId,
      environmentId,
      managementToken,
      content: {
        contentTypes: [buildContentType()],
        entries: [buildEntry('bulk-exo-entry-1', 'Plain entry alongside ExO')],
        locales: [],
        ...buildExoContent(EXO_FIXTURE_IDS)
      },
      includeExperienceOrchestration: true,
      useVerboseRenderer: true,
      // Provisional - see file header. Not a real option yet.
      useBulkOperations: true
    })
  })

  afterAll(async () => {
    await client.space.delete({ spaceId })
  })

  test('still creates and publishes the plain entry via the bulk path', async () => {
    const entry = await client.entry.get({ spaceId, environmentId, entryId: 'bulk-exo-entry-1' })
    expect(entry.sys.publishedVersion).toBeDefined()
  })

  test('still creates and publishes ExO entities unaffected by the bulk entry/asset path', async () => {
    const component = await client.component.get({ spaceId, environmentId, componentId: EXO_FIXTURE_IDS.componentId })
    expect(component.sys.type).toBe('Component')
    expect(component.sys.publishedVersion).toBeDefined()
  })
})
