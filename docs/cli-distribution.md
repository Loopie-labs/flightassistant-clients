# CLI Distribution Guide (`@flightassistant/cli`)

This document describes how `@flightassistant/cli` (`fa` / `flightassistant`) is packaged, released to npm, and distributed via GitHub Releases and Homebrew.

---

## Package Layout

- Location: [`cli/`](../cli/)
- Package name: `@flightassistant/cli`
- Binaries: `fa` and `flightassistant` (both pointing to `dist/cli.js`)
- Runtime dependencies: **none** (uses Node.js >= 20 built-ins only so `npm i -g` and `npx` are fast and minimal)
- Shared modules between `cli/` and `mcp-server/`:
  - `cli/src/credentials.ts` ↔ `mcp-server/src/credentials.ts`
  - `cli/src/ulog.ts` ↔ `mcp-server/src/ulog.ts`

---

## Release Channels

### 1. npm (Primary V1 Channel)

Automated by [`.github/workflows/release-cli.yml`](../.github/workflows/release-cli.yml).

**One-time setup:**
1. Create or ensure access to the `@flightassistant` npm scope.
2. Generate an automation/granular npm token with publish access to `@flightassistant/cli` and add it as repository secret `NPM_TOKEN` in GitHub Settings → Secrets and variables → Actions.

**Cutting a release:**
1. Bump `"version"` in `cli/package.json` (e.g. `1.1.0`), add a `cli/CHANGELOG.md` entry, run `npm --prefix cli install` if needed to update `cli/package-lock.json`, and commit to `main`.
2. Tag and push:
   ```bash
   git tag cli-v1.1.0
   git push origin cli-v1.1.0
   ```
3. The workflow will:
   - Verify `cli-v<version>` matches `cli/package.json`.
   - Run `npm --prefix cli ci`, `npm --prefix cli test`, and `npm --prefix cli run preview`.
   - Publish to npm (`npm publish --access public`). It adds `--provenance` only when this repository is public, because npm rejects provenance from private repositories.
   - Compute the published tarball SHA256 and render `fa.rb`.
   - Create a GitHub Release attaching `.tgz`, `SHA256SUMS.txt`, and `fa.rb`.

You can also test everything without publishing via **Actions → Release CLI → Run workflow (`dry_run: true`)**.

**Publishing by hand instead** (for example before `NPM_TOKEN` is set up), from a clean checkout of the tagged commit:
```bash
cd cli
npm ci && npm test
npm publish --access public   # asks for your npm one-time password if 2FA is on
```
Then push the `cli-v<version>` tag so the GitHub Release matches what is on npm.

---

### 2. Homebrew Tap (`brew install loopie-labs/tap/fa`)

The template lives at [`cli/packaging/homebrew/fa.rb.template`](../cli/packaging/homebrew/fa.rb.template) and is rendered by [`cli/scripts/render-homebrew-formula.mjs`](../cli/scripts/render-homebrew-formula.mjs).

**One-time setup:**
1. Create a public GitHub repository `Loopie-labs/homebrew-tap` (or set repository variable `HOMEBREW_TAP_REPO`).
2. Add a fine-grained GitHub PAT with `Contents: Read & Write` on the tap repo as secret `HOMEBREW_TAP_TOKEN`.
3. Once configured, every `cli-v*` tag automatically commits the updated `Formula/fa.rb` into the tap repo. (If `HOMEBREW_TAP_TOKEN` is not set, `fa.rb` is still attached to the GitHub Release for manual copy.)

---

### 3. Local Dry-Run & Verification

```bash
# Build, run all CLI tests, and preview packed tarball contents
npm --prefix cli test
npm --prefix cli run preview

# Render a sample Homebrew formula
node cli/scripts/render-homebrew-formula.mjs \
  --version 1.0.0 \
  --url https://registry.npmjs.org/@flightassistant/cli/-/cli-1.0.0.tgz \
  --sha256 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
```

---

## Roadmap: V1.1+ Standalone Binaries

If CI/Docker or PX4 companion environments without Node.js need a zero-runtime install (`curl -fsSL https://flightassistant.app/install.sh | sh`), `cli/` has zero native/npm runtime dependencies and can be compiled directly into single-file executables (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`) using `bun build --compile` or Node Single Executable Applications (SEA) in the same release workflow, with Apple notarization for macOS builds.
