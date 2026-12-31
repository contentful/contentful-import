import { execFileSync } from 'child_process'

// tsdown inlines package.json, so rebuild after @semantic-release/npm writes the release version.
// Keep this plugin after @semantic-release/npm.

export default {
  prepare: (_, { cwd, env }) => {
    execFileSync('npm', ['run', 'build'], {
      cwd,
      env,
      stdio: 'inherit'
    })
  }
}
