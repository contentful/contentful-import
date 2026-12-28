import { resolve } from 'path'
import { pathToFileURL } from 'url'

// dist/index.mjs is real ESM; this package has no CJS build to require()
// instead. ts-jest transpiles a static `import` down to require(), and
// Jest's module loader can't parse an .mjs file's native `import`/`export`
// syntax through that path ("Cannot use import statement outside a
// module"). A literal `import()` would avoid that, but TypeScript
// downlevels `await import(...)` to `Promise.resolve().then(() =>
// require(...))` under "module": "commonjs", hitting the same problem.
// Wrapping the call in `new Function(...)` hides it from TypeScript's
// static analysis, so it's never downleveled and reaches a genuine
// runtime `import()` - which needs `--experimental-vm-modules` (set via
// NODE_OPTIONS on the test:integration script) for Jest's VM sandbox to
// allow at all.
const dynamicImport = new Function('specifier', 'return import(specifier)') as
  (specifier: string) => Promise<{ default: typeof import('../../../lib/index').default }>

const distIndexUrl = pathToFileURL(resolve(__dirname, '../../../dist/index.mjs')).href

let cached: ReturnType<typeof dynamicImport> | undefined

function loadRunContentfulImport () {
  cached ??= dynamicImport(distIndexUrl)
  return cached.then((mod) => mod.default)
}

// Drop-in replacement for `import runContentfulImport from '../../dist/index.mjs'`
// - same call signature, callers don't need to change.
const runContentfulImport: typeof import('../../../lib/index').default = async (...args) => {
  const fn = await loadRunContentfulImport()
  return fn(...args)
}

export default runContentfulImport
