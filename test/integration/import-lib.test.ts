import { join } from 'path'

import { createClient } from 'contentful-management'

import runContentfulImport from '../../dist/index.mjs'

const managementToken = process.env.MANAGEMENT_TOKEN as string
const orgId = process.env.ORG_ID as string
const simpleSampleSpaceFile = join(__dirname, 'exports/simple/sample-space.json')
const customEditorInterfaceFile = join(__dirname, 'exports/with-custom-editor-interface/custom-editor-interface.json')
const withAssetsSpaceFile = join(__dirname, 'exports/with-assets/space-with-downloaded-assets.json')
const assetsDirectory = join(__dirname, 'exports/with-assets')

const client = createClient({ accessToken: managementToken })

let space

type Error = {
    errors: {
        error: string | {
            message: string
        }
    }[]
}

jest.setTimeout(1.5 * 60 * 1000) // 1.5min timeout

beforeEach(async () => {
  space = await client.space.create({ organizationId: orgId }, { name: 'IMPORT [AUTO] TOOL TMP' })
})

afterEach(async () => {
  if (space) {
    await client.space.delete({ spaceId: space.sys.id })
  }
})

test('It should import a space properly when used as a lib', async () => {
  console.log(`Created temporary space ${space.sys.id} to test importing as lib`)

  const wrappedFunc = async () => {
    await runContentfulImport({
      spaceId: space.sys.id,
      managementToken,
      contentFile: simpleSampleSpaceFile,
      useVerboseRenderer: true
    })
  }

  let err: Error = { errors: [] }
  await wrappedFunc()
    .catch(e => {
      err = e
    })

  const failedPublishErrors = err.errors.filter((error) => {
    if (!Object.prototype.hasOwnProperty.call(error, 'error')) {
      return false
    }

    if (typeof error.error === 'string' && error.error.indexOf('Could not publish the following entities') !== -1) {
      return false
    }

    if (typeof error.error === 'object' && error.error.message && error.error.message === 'Asset is taking longer then expected to process') {
      return false
    }

    return true
  })
  expect(failedPublishErrors).toHaveLength(0)

  // Webhooks have no createWithId endpoint on the plain client, so createInDestination()
  // works around it by calling client.webhook.update() against an id that doesn't exist yet.
  // Assert against the real CMA API that this actually behaves like a create.
  const webhooks = await client.webhook.getMany({ spaceId: space.sys.id })
  expect(webhooks.items).toHaveLength(1)
  expect(webhooks.items[0]).toMatchObject({
    name: 'Import test webhook',
    url: 'https://example.com/webhook',
    topics: ['Entry.publish'],
    sys: expect.objectContaining({ id: 'importTestWebhook' })
  })

  await client.space.delete({ spaceId: space.sys.id })
  // Ensures that there is no deletion attempt in the afterEach function if the
  // deletion had been successful
  space = undefined
})

test('It should import a space with assets properly when used as a lib', async () => {
  console.log(`Created temporary space ${space.sys.id} to test importing as lib`)

  const wrappedFunc = async () => {
    await runContentfulImport({
      spaceId: space.sys.id,
      managementToken,
      contentFile: withAssetsSpaceFile,
      uploadAssets: true,
      assetsDirectory,
      useVerboseRenderer: true
    })
  }

  let err: Error = { errors: [] }
  await wrappedFunc()
    .catch(e => {
      err = e
    })

  // only fail on relevant errors
  const failedPublishErrors = err.errors.filter((error) => {
    if (!Object.prototype.hasOwnProperty.call(error, 'error')) {
      return false
    }

    if (typeof error.error === 'string' && error.error.indexOf('Could not publish the following entities') !== -1) {
      return false
    }

    if (typeof error.error === 'object' && error.error.message && error.error.message === 'Asset is taking longer then expected to process') {
      return false
    }

    return true
  })
  expect(failedPublishErrors).toHaveLength(0)
  await client.space.delete({ spaceId: space.sys.id })
  // Ensures that there is no deletion attempt in the afterEach function if the
  // deletion had been successful
  space = undefined
})

test('It should import a space with custom editor interfaces properly when used as a lib', async () => {
  console.log(`Created temporary space ${space.sys.id} to test importing as lib`)

  const wrappedFunc = async () => {
    await runContentfulImport({
      spaceId: space.sys.id,
      managementToken,
      contentFile: customEditorInterfaceFile,
      useVerboseRenderer: true
    })
  }

  await wrappedFunc()

  const editorInterfaces = await client.editorInterface.getMany({
    spaceId: space.sys.id,
    environmentId: 'master'
  })

  expect(editorInterfaces.items).toHaveLength(1)
  expect(editorInterfaces.items[0].sidebar).toHaveLength(1)
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore
  expect(editorInterfaces.items[0].sidebar[0]).toEqual({
    settings: {},
    widgetId: 'custom-app-sidebar-widget-id',
    widgetNamespace: 'app'
  })

  await client.space.delete({ spaceId: space.sys.id })
  // Ensures that there is no deletion attempt in the afterEach function if the
  // deletion had been successful
  space = undefined
})
