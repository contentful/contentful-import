import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['lib/index.ts', 'lib/usageParams.ts'],
  format: ['esm'],
  clean: true,
  dts: true,
  platform: 'node',
  deps: {
    alwaysBundle: ['contentful-batch-libs', 'lodash-es', 'p-queue']
  }
})
