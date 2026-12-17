import { logEmitter } from 'contentful-batch-libs'
import type { DataAssemblyProps } from 'contentful-management'

import { sortOrReport } from './sort-or-report'
import topologicalSort from './topological-sort'

export default async function runDataAssemblyActionsInDependencyOrder<T> (
  assemblies: DataAssemblyProps[],
  action: (assembly: DataAssemblyProps) => Promise<T>,
  order: 'dependencies-first' | 'dependents-first' = 'dependencies-first'
): Promise<T[]> {
  const nodes = assemblies.map((assembly, index) => ({ assembly, key: String(index), prerequisites: new Set<string>() }))
  const byId = new Map(nodes.map((node) => [node.assembly?.sys?.id, node]))
  for (const node of nodes) {
    for (const resolver of Object.values(node.assembly?.resolvers ?? {})) {
      if (resolver?.source !== 'Contentful:DataAssembly') continue
      const urn = resolver.dataAssembly?.sys?.urn
      const id = typeof urn === 'string' ? urn.match(/\/dataAssemblies\/([^/]+)$/)?.[1] : undefined
      if (!id || id === node.assembly.sys?.id) continue
      const dependency = byId.get(id)
      if (!dependency) continue
      if (order === 'dependents-first') {
        dependency.prerequisites.add(node.key)
      } else {
        node.prerequisites.add(dependency.key)
      }
    }
  }

  const { sorted, cyclic } = sortOrReport(() => topologicalSort(nodes, (node) => node.key, (node) => node.prerequisites))
  if (cyclic.length) {
    const ids = cyclic.map(({ assembly }) => assembly.sys.id)
    logEmitter.emit('warning', `Data Assembly references form or depend on a cycle: ${ids.join(', ')}. Attempting these assemblies last.`)
  }

  const results = new Map<string, Promise<T>>()
  for (const { assembly, key, prerequisites } of sorted) {
    results.set(key, Promise.all([...prerequisites].map((key) => results.get(key))).then(() => action(assembly)))
  }

  await Promise.all(results.values())
  for (const { assembly, key } of cyclic) {
    results.set(key, Promise.resolve(await action(assembly)))
  }

  return Promise.all(nodes.map(({ key }) => results.get(key)!))
}
