# Publishing `@repohive/mcp`

The first publish has not happened. `@repohive/mcp` is `"private": true` at `0.0.0`, and so are the two
packages it needs at run time. Nothing in the repository publishes automatically; this is the owner's
checklist.

## Decide first

- [ ] **Versions.** Which version ships first, and whether `@repohive/shared`, `@repohive/core` and
      `@repohive/mcp` move in lockstep. This is open.
- [ ] **What `@repohive/core` ships.** Its `files` is `["dist"]`, so its tarball includes the compiled tests
      and test support (60 of 128 files when this was written).
- [ ] **Licence text.** None of the three tarballs contains a `LICENSE` file: npm packs one only from the
      package's own directory.
- [ ] **Source link.** None of the three manifests has a `repository` field, so the npm pages will not link
      to the source.
- [ ] **Dependency advisories.** On 2026-11-26 `npm audit` on a tarball install reported high-severity
      advisories against both exact pins: `@modelcontextprotocol/sdk` 1.30.0 and `zod` 3.25.76. They have
      not been assessed against this server. The two pins move together, so read
      [the MCP dependency notes](../../docs/engineering/stack.md#mcp-server-dependencies) before changing
      either.

## Prepare

- [ ] You are logged in to npm (`npm whoami`) as an account that may publish under the `@repohive` scope.
- [ ] Set the chosen `version` in the three manifests. Then update **every** workspace pin of
      `@repohive/shared` and `@repohive/core` to match, in all packages and not only these three (they are
      exact, `"0.0.0"` today), and run `npm install --package-lock-only`. A missed pin sends npm to the
      registry for a version the workspace no longer has.
- [ ] Remove `"private": true` from `packages/shared`, `packages/core` and `packages/mcp`. While it is set,
      `npm publish --workspace` skips the package with only a warning.
- [ ] In `README.md` beside this file, remove the "until then" and "before publishing" wording that no
      longer applies. The README on npm is the one in the published tarball.
- [ ] Commit.

## Check, from a clean clone

`@repohive/shared` and `@repohive/core` have no build step of their own at publish time, so build before
publishing anything.

```bash
npm ci
npm run build
npm run build --workspace @repohive/mcp
npm test --workspace @repohive/core
npm test --workspace @repohive/mcp
npm pack --dry-run --workspace @repohive/mcp
```

The last command must list `README.md`, `package.json` and the compiled runtime files under `dist/`,
including `dist/server.js`; no tests, no `make-fixture`, no sources, no `tsconfig`.

Then install the three tarballs outside the checkout and run the smoke script against an index:

```bash
repo=$PWD
scratch=$(mktemp -d)
npm pack --workspace @repohive/shared --workspace @repohive/core --workspace @repohive/mcp --pack-destination "$scratch"
(cd "$scratch" && npm init -y && npm install ./*.tgz)
node "$repo/packages/mcp/scripts/smoke.mjs" /absolute/path/to/index "$scratch/node_modules/.bin/repohive-mcp"
```

It must end with `smoke: ok`.

## Publish

`@repohive/shared` and `@repohive/core` go first, or together with `@repohive/mcp`: it cannot be installed
without them.

```bash
npm publish --access public --workspace @repohive/shared
npm publish --access public --workspace @repohive/core
npm publish --access public --workspace @repohive/mcp
```

## Verify

Run these **outside the checkout**. Inside it, `npx` resolves the name to the local workspace and tells you
nothing about the registry.

```bash
cd "$(mktemp -d)"
npx -y @repohive/mcp --version
node /absolute/path/to/repohive/packages/mcp/scripts/smoke.mjs /absolute/path/to/index npx -y @repohive/mcp
```

The first prints the version you published; the second ends with `smoke: ok`.
