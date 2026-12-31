import PQueueImport from 'p-queue'

// p-queue's CJS build sets `exports.default = PQueue` without also setting
// `module.exports = PQueue`. Node's native ESM interop for CJS packages makes
// the *whole* CJS exports object the default import binding rather than
// unwrapping `.default` the way bundler-style esModuleInterop does, so
// `PQueueImport` here is `{ default: PQueue }`, not `PQueue` itself, once this
// package builds to real ESM output. Unwrap defensively so it works whether
// the runtime interop unwraps it for us or not.
const PQueue = (PQueueImport as unknown as { default?: typeof PQueueImport }).default ?? PQueueImport

export default PQueue
