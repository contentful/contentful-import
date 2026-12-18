const { execFileSync } = require('child_process')

// tsup inlines package.json, so rebuild after @semantic-release/npm writes the release version.
// Keep this plugin after @semantic-release/npm.

module.exports = {
  prepare: (_, { cwd, env }) => {
    execFileSync('npm', ['run', 'build'], {
      cwd,
      env,
      stdio: 'inherit'
    })
  }
}
