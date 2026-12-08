import { payloadSchema, webhookSchema } from '../../../lib/utils/schema'
import Joi from 'joi'

describe('webhooks schema', () => {
  test('with valid url', () => {
    expect(Joi.assert('https://www.contentful.com', webhookSchema.url)).toBeUndefined()
  })
  test('with invalid url', async () => {
    const wrappedFunc = async () => {
      Joi.assert('ttps://www.contentful.com', webhookSchema.url)
    }

    let err
    await wrappedFunc()
      .catch(e => { err = e })

    expect(err.name).toBe('ValidationError')
  })
  test('with valid url containing custom payload definition', () => {
    expect(Joi.assert('https://www.contentful.com/webhooks/{ /payload/sys/id }', webhookSchema.url)).toBeUndefined()
  })
  test('with invalid url containing custom payload definition', async () => {
    const wrappedFunc = async () => {
      Joi.assert('https://www.contentful.com/webhooks/{ /payload/sys/id ', webhookSchema.url)
    }

    let err
    await wrappedFunc()
      .catch(e => { err = e })

    expect(err.name).toBe('ValidationError')
  })
  test('with valid url containing more than one custom payload definition', () => {
    expect(
      Joi.assert('https://www.contentful.com/webhooks/{ /payload/sys/id }/{ /payload/sys/id }', webhookSchema.url)
    ).toBeUndefined()
  })
  test('with invalid url containing more than one custom payload definition', async () => {
    const wrappedFunc = async () => {
      Joi.assert('https://www.contentful.com/webhooks/{ /payload/sys/id }/{ /payload/sys/id ', webhookSchema.url)
    }

    let err
    await wrappedFunc()
      .catch(e => { err = e })

    expect(err.name).toBe('ValidationError')
  })
})

describe('asset file schema', () => {
  const validate = (file) => payloadSchema.validate(
    { assets: [{ sys: { id: 'a' }, fields: { file: { 'en-US': { fileName: 'f.jpg', contentType: 'image/jpeg', ...file } } } }] },
    { allowUnknown: true, abortEarly: false }
  ).error

  test('accepts url only', () => {
    expect(validate({ url: '//images.ctfassets.net/f.jpg' })).toBeUndefined()
  })
  test('accepts upload without url', () => {
    expect(validate({ upload: 'https://example.com/f.jpg' })).toBeUndefined()
  })
  test('accepts empty url with upload', () => {
    expect(validate({ url: '', upload: 'https://example.com/f.jpg' })).toBeUndefined()
  })
  test('accepts uploadFrom without url', () => {
    expect(validate({ uploadFrom: { sys: { type: 'Link', linkType: 'Upload', id: 'u' } } })).toBeUndefined()
  })
  test('rejects a file with no url, upload or uploadFrom', () => {
    expect(validate({})?.details[0].message).toMatch(/url" is required/)
  })
  test('rejects an empty url with no upload or uploadFrom', () => {
    expect(validate({ url: '' })).toBeDefined()
  })
  test.each([
    [{ url: '//a', upload: '' }],
    [{ url: '//a', upload: null }],
    [{ url: '//a', upload: 5 }],
    [{ url: '//a', uploadFrom: null }]
  ])('accepts a valid url regardless of other upload keys: %j', (file) => {
    expect(validate(file)).toBeUndefined()
  })
  test.each([
    [{ upload: '' }],
    [{ upload: null }],
    [{ uploadFrom: null }]
  ])('rejects an unusable upload without url: %j', (file) => {
    expect(validate(file)).toBeDefined()
  })
  test('still requires fileName and contentType', () => {
    const error = payloadSchema.validate(
      { assets: [{ sys: { id: 'a' }, fields: { file: { 'en-US': { upload: 'https://example.com/f.jpg' } } } }] },
      { allowUnknown: true, abortEarly: false }
    ).error
    expect(error?.details.map(d => d.context?.key).sort()).toEqual(['contentType', 'fileName'])
  })
})
