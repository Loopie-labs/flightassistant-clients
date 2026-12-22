# Releasing

Pushing a tag runs the tests, publishes to npm and creates a GitHub Release. Merging alone does not.

| Package | Version in | Tag |
|---|---|---|
| `@flightassistant/client` | `packages/client/package.json` | `client-v<version>` |
| `@flightassistant/cli` | `cli/package.json` | `cli-v<version>` |
| `@flightassistant/mcp` | `mcp-server/package.json` | `mcp-v<version>` |

1. Change the version, then run `npm install` to update `package-lock.json`. For the CLI, add a `cli/CHANGELOG.md` entry.
2. Merge to `main`.
3. Tag that commit and push the tag:
   ```bash
   git tag cli-v1.5.0
   git push origin cli-v1.5.0
   ```

Release the client first when it changed. The other two depend on it, and their release stops if the version they need is not on npm yet.

To try a release without publishing, run its workflow from the Actions tab with `dry_run` on.

A CLI release also writes `Formula/fa.rb` in [homebrew-tap](https://github.com/Loopie-labs/homebrew-tap), from `cli/packaging/homebrew/fa.rb.template`. So the workflow needs to push to that repo's `main`.

## Secrets

- `NPM_TOKEN`: npm token that can publish to the `@flightassistant` scope.
- `HOMEBREW_TAP_TOKEN`: GitHub token with write access to the contents of `homebrew-tap`.
