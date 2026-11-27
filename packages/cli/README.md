# repohive

The RepoHIVE command line interface. Publishes unscoped as `repohive`, depending on
`@repohive/shared`, `@repohive/parser`, `@repohive/core`, `@repohive/engine` and `@repohive/views`
rather than bundling them.

```
npm i -g repohive      # then: repohive index .
npx repohive index .   # no install
```

Node 24 or later is required.

`npm repohive index` is **not** a valid invocation. npm's subcommands are its own and cannot be
extended. The long form of the second line above is `npm exec repohive index .`, which `npx`
abbreviates.

Nothing here is published yet. The package is `private: true` at `0.0.0` to match its siblings;
publishing is a separate, owner-driven change, with its checklist in `PUBLISHING.md` in the source tree.

## Commands

```
repohive index <dir> [--out <dir>] [--json] [<grouping flags>]
    parse, then group, then write the viewer page.
    -> <out>/graph.json + <out>/index/ + <out>/view/index.html

repohive parse <dir> [--out <dir>] [--include-generated] [--exclude a,b] [--json]
    stage 1 alone. -> <out>/graph.json

repohive group <graph.json | dir> [outDir | --out <dir>] [--json] [<grouping flags>]
    stage 2 alone. -> the five-file index/

repohive view [dir] [--out <dir>] [--no-open] [--json]
    (re)write the viewer page from an existing index and open it

repohive --version | --help
repohive <command> --help
```

Grouping flags, accepted by `index` and `group` alike: `--boundary` `--seed` `--max-group-size`
`--min-partition-threshold` `--weight-cohesion` `--weight-coupling` `--weight-modularity`
`--squash-k` `--degenerate-score` `--compute-modularity` `--preserve <regionId>`
`--reconstruct <regionId>`. Every value passes through the core's `validateConfig`, so the CLI is
not a second injection route for values that gate rejects.

Relative paths resolve against the working directory of the process.

The stages stay separately invokable because algorithm spec Req 4.4 requires boundary sweeps
without code changes, and because running `parse` alone is the natural move when a graph looks
wrong. `index` is the product interface; `parse` and `group` are the research and debugging one.

### `index` always parses

There is no skip-when-current in v1. Deciding "current" correctly is the snapshot-id seam, the cheap
substitute is an mtime comparison, and a wrong skip silently serves a stale index, which is far
worse than a redundant parse. The result reports `parseSkipped: false` so the field is already the
right shape for when skipping does land.

### `view`

`view` rewrites the page from an index already on disk, then opens it. It parses and groups nothing.

- `[dir]` defaults to `.`. The index is the first of `<dir>/.repohive/index`, `<dir>/index` and `<dir>` itself that
  holds `hierarchy.json`. A directory with none exits `1` and says to run `repohive index <dir>` first.
- The page goes to `view/index.html` beside the index directory, or, with `--out <dir>`, to `<dir>/index.html`.
- It is opened with `xdg-open`, `open` on macOS, or `cmd /c start` on Windows, unless `--no-open` is given. A browser
  that cannot be opened is not a failure: the exit code is `0`, prose prints one line to stderr, and the JSON result
  has `opened: false` and an `openError`. An opener still running after two seconds is taken to have opened the page.
- The repository is named after the directory that holds `.repohive/`. Without a `.repohive`, as in the output of
  `index --out <dir>`, it is named after the directory holding `index/`, so that page's name can differ from the one
  `index` wrote, which used the project directory's.

There is no server and no `--port`: the page is a file.

## Output layout

```
.repohive/
  graph.json    # stage-1 output
  index/        # the five-file contract: repository, nodes, edges, hierarchy, metadata
  view/
    index.html  # the viewer page, one self-contained file
```

`--out <dir>` always names **the directory this command writes into**. For `index` that is the
output root, which gains `graph.json` and the `index/` and `view/` subdirectories. For `parse` it is where
`graph.json` lands. For `group` it is the directory that receives the five index files, so a sweep
can put each run somewhere of its own. For `view` it is the directory that receives `index.html`.

Defaults: `index` and `parse` write to `<dir>/.repohive`. `group` writes to a sibling `index/` of
the graph file it read, so grouping `.repohive/graph.json` writes `.repohive/index/` without being
told to. A directory argument to `group` resolves to `<dir>/.repohive/graph.json` when that exists
and `<dir>/graph.json` otherwise, so `repohive parse X && repohive group X` composes. `group` also
takes the output directory as a second argument; giving both that and `--out` is a usage error.

`index` and `parse` always write `graph.json`.

`index/` is the published contract that MCP, the hosted service and third-party tooling read. It
stays separate and untouched.

## The viewer page

The package build turns `viewer/` into one file, `dist/viewer/template.html`: the Map of one repository, with a header
naming it and a light or dark switch that follows the system until used. An installed CLI carries that file and needs
no React, Vite or design package at run time.

`index` fills that file with the Map of what it has just grouped and writes it as `view/index.html`, from the grouping
result in memory. `group` writes no page. The header names the repository by the base name of the project directory.
The page holds no absolute path, no timestamp and no random id, so the same index and name give the same bytes. If the
page cannot be written, `index` fails with stage `view`: `graph.json` and `index/` are written and stay, and a page
left by an earlier run is not removed.

- It is self-contained: it opens from disk and makes no network request.
- No fonts are bundled or fetched, so text uses the system's fallback faces.
- The data goes into its single `<script id="repohive-data" type="application/json">` element, with `<`, `>`, `&`,
  U+2028 and U+2029 written as JSON escapes, so no repository string can close the element.
- The tests hold it to 700 KB, no Three.js and no remote load, and check that it keeps the MIT notice of the React
  code bundled into it.

## Exit codes

| Code | Meaning |
|------|---------|
| `0` | success |
| `1` | the request ran and failed: a stage reported a structured error |
| `2` | usage error: the command line could not be turned into a request |

`2` covers an unknown command, an unknown option, a missing or empty option value, an extra
positional, and a path argument that does not exist. The test is whether anything was attempted. A path that exists but cannot be parsed is `1`, carrying the parser's own error; a
path that does not exist at all is `2`, in every command, and nothing is written or created.

## Streams

- **stdout** carries the result: human prose, or exactly one JSON document under `--json`.
- **stderr** carries diagnostics and human error prose, never any part of the result.

Without `--json`, and only when stderr is a terminal, `index` and `parse` keep one progress line on stderr while they
run, such as `index: parsing 120/480 files` or `index: grouping`, and erase it before reporting. It is not part of the
contract: do not parse it.

Under `--json` a command writes its document to stdout and nothing to stderr, on success and on
failure alike: the failure document is the result. So `repohive index . --json | jq .ok` is always
well formed.

`--version` and `--help` are the one exception. They print prose to stdout even under `--json`,
because they answer a question about the tool rather than producing a result.

## `--json`

Machine-readable output is the primary output. The prose above is a rendering of exactly these
fields, never the other way round.

Every document carries `schemaVersion`, the `command`, and an `ok` discriminant. `schemaVersion` is
bumped only when a field is renamed, removed, or changes meaning; adding a field is not a bump, so
consumers must ignore fields they do not know.

**Not byte-reproducible.** Result documents carry measured durations, so two runs over identical
input differ. The artifacts under `.repohive/` are the deterministic outputs; this document
describes a run. `durationMs.total` is always present and always at least the sum of the stages
named beside it. For `index` it also includes writing the viewer page.

Fields marked optional are **omitted** when the underlying stage omits them, rather than defaulted
to zero.

### `index` success

```json
{
  "schemaVersion": 1,
  "command": "index",
  "ok": true,
  "result": {
    "outputDirectory": "/abs/project/.repohive",
    "graphPath": "/abs/project/.repohive/graph.json",
    "indexDirectory": "/abs/project/.repohive/index",
    "indexFormatVersion": 1,
    "viewPath": "/abs/project/.repohive/view/index.html",
    "parseSkipped": false,
    "nodeCount": 29,
    "edgeCount": 6,
    "regionCount": 4,
    "preserveCount": 0,
    "reconstructCount": 4,
    "hierarchyDepth": 4,
    "durationMs": { "parse": 23.05, "group": 5.31, "total": 28.63 }
  }
}
```

`nodeCount` and `edgeCount` are the parse-stage counts, the contents of `graph.json`.
`preserveCount` and `reconstructCount` are raw decision counts and include degenerate regions;
per-region detail is in `index/metadata.json`. `indexFormatVersion` is the version written into the
index files, and `viewPath` is the viewer page. Three optional fields appear only when there is
something to report: `crossScopeAmbiguities`, `excludedDirectoryCount` and `skippedFiles` (a list of
the parser's `{ reason, message, path? }`). This CLI does not ask the engine to tolerate file errors,
so a file that cannot be parsed fails the run and `skippedFiles` is not expected to appear.

### `parse` success

```json
{
  "schemaVersion": 1,
  "command": "parse",
  "ok": true,
  "result": {
    "outputDirectory": "/abs/project/.repohive",
    "graphPath": "/abs/project/.repohive/graph.json",
    "nodeCount": 29,
    "edgeCount": 6,
    "durationMs": { "parse": 23.05, "total": 23.05 }
  }
}
```

### `group` success

```json
{
  "schemaVersion": 1,
  "command": "group",
  "ok": true,
  "result": {
    "graphPath": "/abs/project/.repohive/graph.json",
    "indexDirectory": "/abs/project/.repohive/index",
    "regionCount": 4,
    "preserveCount": 0,
    "reconstructCount": 4,
    "structuralQualityBoundary": 0.5,
    "hierarchyNodeCount": 38,
    "hierarchyDepth": 4,
    "leafEdgeCount": 6,
    "crossGroupEdgeCount": 8,
    "durationMs": { "group": 4.53, "total": 4.69 }
  }
}
```

`hierarchyNodeCount` counts nodes in the built hierarchy, not nodes in the input graph. It is
deliberately not called `nodeCount`, which means the graph count everywhere else.

### `view` success

```json
{
  "schemaVersion": 1,
  "command": "view",
  "ok": true,
  "result": {
    "viewPath": "/abs/project/.repohive/view/index.html",
    "indexDirectory": "/abs/project/.repohive/index",
    "opened": true
  }
}
```

`opened` is `false` under `--no-open`, and also when opening failed, in which case `openError` says why.

### Failure

```json
{
  "schemaVersion": 1,
  "command": "index",
  "ok": false,
  "stage": "parse",
  "message": "one line, the same wording the prose uses",
  "errors": [{ "reason": "no-java-files", "message": "...", "path": "/abs/project" }]
}
```

`stage` says where it failed and selects the rest of the document:

| `stage` | Exit | Extra fields |
|---------|------|--------------|
| `usage` | `2` | none. `command` is `null` when no command was recognized |
| `engine` | `1` | `error`: `{ code: "INVALID_OPTIONS" \| "OUTPUT_DIRECTORY_UNWRITABLE" \| "INTERNAL_ERROR", ... }` |
| `parse` | `1` | `errors`: the parser's `ParseError[]`, each `{ reason, message, path? }` |
| `group` | `1` | `error`: the core's `GroupingError` (`{ code, ... }`), and `graphPath` when there is one |
| `view` | `1` | `error`: `{ code, ... }`. No viewer page was written |

From `index`, a `view` failure means the index itself is complete. Its codes:

| `error.code` | Extra | Meaning |
|--------------|-------|---------|
| `NO_INDEX` | `path` | `view` found no index in the directory |
| the core's `GroupingError` codes | theirs | `view` could not read the index, for example `MISSING_FILES` or `UNSUPPORTED_FORMAT_VERSION` |
| `VIEWER_TEMPLATE_UNUSABLE` | `detail` | the installed package lacks its viewer template |
| `VIEW_UNWRITABLE` | `path`, `detail` | the page could not be written |
| `INTERNAL_ERROR` | `detail` | an unexpected failure while making the page |

Stage errors are passed through from the engine, the parser and the core unmodified rather than
reshaped, so a consumer can switch on the same codes the libraries define. `message` is the
engine's own one-line rendering, so prose and JSON never disagree.

On a `group`-stage failure `graphPath` names the graph the stage started from, so after `index` a
`group`-only re-run can start from it. A failure this CLI has no arm for is reported as stage
`engine` with `error.code` `INTERNAL_ERROR`.

## What is expensive to change later

The on-disk layout of `.repohive/`, the command and flag names, the `--json` shape, and the exit
codes. Once CI is written against them, changing any is a major version and a broken build for
whoever wrote it. Internal seams are retrofittable behind defaults; these are not.

## Development

```
npm run build --workspace repohive
npm test --workspace repohive
npx tsc --noEmit -p packages/cli/viewer   # from the repository root, after a build
```

The test script builds first, then runs every `dist/*.test.js` through
`scripts/run-node-tests.mjs`, which fails when it finds no test file.
