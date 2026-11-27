# Publishing `repohive` for the first time

Nothing is published yet. This is the owner's checklist for the first release; publishing is never automatic.

## What gets published

Six packages. Publish them in this order, so that each one's dependencies are already on the registry:

| Order | Package | Depends on |
|------:|---------|------------|
| 1 | `@repohive/shared` | none of ours |
| 2 | `@repohive/parser` | `shared` |
| 3 | `@repohive/core` | `shared` |
| 4 | `@repohive/engine` | `shared`, `parser`, `core` |
| 5 | `@repohive/views` | `core` |
| 6 | `repohive` (this package) | all five |

`design`, `indexer`, `server` and `web` stay private. `design` is a development dependency of `repohive`: its name
appears in the published manifest, but installing `repohive` does not fetch it.

## Settle these first

- [ ] **Lockstep versioning.** The steps below give all six packages one version number. That has not been confirmed as
      the policy. Confirm it, or change the steps.
- [ ] **Names.** You own the `@repohive` scope on npm, and `repohive` is still free.
- [ ] **Licence file.** None of the six package directories has a `LICENSE`, so no tarball carries the AGPL text. Copy
      the root `LICENSE` into each of the six. npm includes it whatever `files` says.
- [ ] **Viewer notice.** The `view/index.html` that `repohive` writes contains compiled `@repohive/design` code. Its
      header comment names the licence, but no copyright holder and no source link. Decide whether it needs them.
- [ ] **`repository` field.** No manifest has one, so the registry pages will not link to the source.

## Release

Run these from the repository root, on Node 24.

1. [ ] Set the same `version` in the six `package.json` files.
2. [ ] Update every exact pin on those packages to that version. The pins are in the six manifests and in
       `packages/indexer/package.json`. This lists them:

       grep -nE '"@repohive/(shared|parser|core|engine|views)": "[0-9]' packages/*/package.json

3. [ ] Remove `"private": true` from the six, and from no others.
4. [ ] In `packages/cli/README.md`, which ships, remove the paragraph saying nothing is published yet.
5. [ ] Run `npm install --package-lock-only`, then commit the manifests, the lockfile and the licence copies.
6. [ ] Build from clean. `npm publish` builds nothing, and `tsc` leaves behind the output of a source file that has
       been removed, which would then ship. Delete `dist/` and `tsconfig.tsbuildinfo` together: with only `dist/`
       gone, `tsc -b` succeeds and writes nothing.

       rm -rf packages/{shared,parser,core,engine,views,cli}/dist
       rm -f packages/{shared,parser,core,engine,views,cli}/tsconfig.tsbuildinfo
       npm ci
       npm run build
       npm run build:cli

7. [ ] Run the gates in `docs/engineering/verification.md`, and `npm test --workspace repohive`.
8. [ ] Install from tarballs into an empty directory outside the repository. `<tarballs>` and `<empty>` are two new
       directories, and `<project>` is a copy of `fixtures/sample-java-project` without its ignored files.

       npm pack --pack-destination <tarballs> --workspace @repohive/shared --workspace @repohive/parser \
         --workspace @repohive/core --workspace @repohive/engine --workspace @repohive/views --workspace repohive
       cd <empty>
       npm init -y
       npm install <tarballs>/*.tgz
       npx repohive --version
       npx repohive index <project> --json
       npx repohive view <project> --no-open --json

   All three commands must exit `0`, `--version` must print the new version, and `<project>/.repohive/` must hold
   `graph.json`, the five files in `index/` and `view/index.html`. Compare `graph.json` and `index/` byte for byte with
   what the repository build writes for the same sources.

9. [ ] Publish, in the order of the table, stopping at the first failure. A version number cannot be used twice.

       npm publish --access public --workspace @repohive/shared
       npm publish --access public --workspace @repohive/parser
       npm publish --access public --workspace @repohive/core
       npm publish --access public --workspace @repohive/engine
       npm publish --access public --workspace @repohive/views
       npm publish --access public --workspace repohive

   npm rewrites `bin` from `./dist/cli.js` to `dist/cli.js` and may warn that it corrected the manifest. The entry
   must still be there.

10. [ ] Verify from an empty directory outside the repository, where the workspace copy cannot answer:

        npx repohive@<version> --version

    Then index a Java project with `npx repohive@<version> index <dir>` and open the page it writes.

## What the tarballs carry today

`repohive` ships its compiled modules, `dist/viewer/template.html`, `README.md` and `package.json`. A test holds that
list.

The five libraries ship all of `dist/`. None of this stops an install, but each is worth a look before it is public:

- `parser`, `core` and `engine` include their compiled tests.
- `parser` and `core` include their demo scripts.
- `core` includes `dist/test-support/`, which imports `fast-check`, a development dependency. Only tests import it.
- `parser` declares `graphology` and does not import it.
- `shared`, `parser` and `views` have no `README.md`.

Leaving compiled tests out is safe. Leaving out any other compiled `.js` of `shared`, `parser`, `core` or `engine`
changes `engineVersion`, which hashes those files, so the installed packages would no longer report the same engine as
a build from the repository.

`tree-sitter-java` has an install script, which npm 11 reports as not covered by `allowScripts`. `repohive` reads only
the package's `.wasm` grammar.
