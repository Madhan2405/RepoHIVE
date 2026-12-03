# @repohive/mcp

Read-only [Model Context Protocol](https://modelcontextprotocol.io) server over a produced RepoHIVE
`index/` directory. It gives an AI agent structured access to what the engine recorded about a Java
repository: the multi-level hierarchy (repository → groups → files → classes/functions), the dependency
edges, which files depend on what, and the recorded per-region **preserve/reconstruct decisions** with their
structural-quality scores and confidence.

This is an ecosystem package: it imports `@repohive/core` (whose `parseIndex` is the single definition of
a valid index) and `@repohive/shared`. Engine packages never import from it. It spawns no subprocess and
does not depend on the CLI. Beyond the index it reads only what [freshness](#freshness) needs.

## What it is, and what it is not

- **It reads what the engine recorded.** It computes no cohesion, coupling, score, decision, confidence or
  community. `blast_radius` walks the recorded edges and counts what it reaches, and summaries count
  recorded values.
- **Its distinctive tool is [`region_decisions`](#6-region_decisions):** for every region, the recorded
  choice to preserve the package boundary or to reconstruct it by community detection, the scores behind
  the choice, and whether the region was measured at all. The other five tools are navigation:
  orientation, one level at a time, search, one node's edges, and change impact.
- **It does not index.** No tool parses or groups source. You produce the index, then point the server at
  it.
- **It is local and read-only.** One process serves one index over stdio.

## Install

Node 24 or later, for whatever `node` your MCP client runs.

Once `@repohive/mcp` is on npm, `npx -y @repohive/mcp` runs it with nothing to install first.

Until then, build it from a checkout of the RepoHIVE repository:

```
npm ci
npm run build --workspace @repohive/mcp
```

The server is then `node /absolute/path/to/repohive/packages/mcp/dist/server.js`.

## Produce an index

With the RepoHIVE CLI:

```
repohive index <java-project>
```

This writes `<java-project>/.repohive/index/`.

Without the CLI, from the RepoHIVE repository root (after `npm install` and `npm run build`):

```
npm run parse -- <java-project>     # writes <java-project>/graph.json
npm run group -- <java-project>     # writes <java-project>/index/
```

The server reads **format version 1**, the compact format the current engine writes. There is no reader
for any other format: an index from an older build fails to load with `UNSUPPORTED_FORMAT_VERSION`.
Re-run the pipeline to rebuild it.

## Client setup

In the examples, `/absolute/path/to/repohive` is your checkout of this repository and
`/absolute/path/to/your-project` is the Java project you indexed. `--index` takes that project directory
or its index directory. Every client starts the same stdio server; only the file that says how differs.

### Claude Code

Pick one command and run it in your Java project's directory. The default scope, `local`, is private to
you and applies to that project only. Everything after `--` is the command Claude Code runs.

```bash
# From npm (after the package is published)
claude mcp add repohive -- npx -y @repohive/mcp
claude mcp add repohive -- npx -y @repohive/mcp --index /absolute/path/to/your-project

# From a built checkout (before publishing)
claude mcp add repohive -- node /absolute/path/to/repohive/packages/mcp/dist/server.js
claude mcp add repohive -- node /absolute/path/to/repohive/packages/mcp/dist/server.js --index /absolute/path/to/your-project
```

Without `--index` the server looks in the directory Claude Code starts it in. If its tools report a
missing index, add `--index`.

To share the entry with everyone who clones the project, add `--scope project` before the name
(`claude mcp add --scope project repohive -- npx -y @repohive/mcp`), or write `.mcp.json` in the project
root yourself. Claude Code asks you to approve a project's servers before it uses them.

```json
{
  "mcpServers": {
    "repohive": {
      "command": "npx",
      "args": ["-y", "@repohive/mcp"]
    }
  }
}
```

The same file for a built checkout, with an explicit index. Drop the last two arguments to let the server
look in its working directory. Absolute paths are specific to your machine, so think before committing
them.

```json
{
  "mcpServers": {
    "repohive": {
      "command": "node",
      "args": [
        "/absolute/path/to/repohive/packages/mcp/dist/server.js",
        "--index",
        "/absolute/path/to/your-project"
      ]
    }
  }
}
```

### Claude Desktop

Claude Desktop does not start servers in a project directory, so **`--index` is required here**. Add the
entry to `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/`, Windows:
`%APPDATA%\Claude\`), then restart Claude Desktop.

```json
{
  "mcpServers": {
    "repohive": {
      "command": "npx",
      "args": ["-y", "@repohive/mcp", "--index", "/absolute/path/to/your-project"]
    }
  }
}
```

Before publishing, use `"command": "node"` and
`"args": ["/absolute/path/to/repohive/packages/mcp/dist/server.js", "--index", "/absolute/path/to/your-project"]`.
If Claude Desktop cannot find `node` or `npx`, give the absolute path to it as the `command`.

### Cursor

Put `.cursor/mcp.json` in the project. Cursor replaces `${workspaceFolder}` with the folder that holds
that file. The project can be indexed after the server has started (see [Launch](#launch)).

```json
{
  "mcpServers": {
    "repohive": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@repohive/mcp", "--index", "${workspaceFolder}"]
    }
  }
}
```

Before publishing, use `"command": "node"` and
`"args": ["/absolute/path/to/repohive/packages/mcp/dist/server.js", "--index", "${workspaceFolder}"]`.

### Any other MCP client

A stdio server entry is a command, its arguments and optionally an environment. Name the index with
`--index` or with `REPOHIVE_INDEX`; many clients wrap entries in an `mcpServers` object as above.

```json
{
  "command": "node",
  "args": ["/absolute/path/to/repohive/packages/mcp/dist/server.js"],
  "env": { "REPOHIVE_INDEX": "/absolute/path/to/your-project" }
}
```

After publishing, the same entry is `"command": "npx"` with `"args": ["-y", "@repohive/mcp"]`.

## Launch

The server speaks MCP over stdio and serves exactly **one** index directory, fixed at launch:

```
node packages/mcp/dist/server.js                       # the working directory
node packages/mcp/dist/server.js --index /abs/path     # an index directory or a project directory
node packages/mcp/dist/server.js /abs/path
REPOHIVE_INDEX=/abs/path node packages/mcp/dist/server.js
```

An index directory is the five-file set produced by the group stage: `repository.json`, `hierarchy.json`,
`nodes.json`, `edges.json`, `metadata.json`.

A path argument wins over `REPOHIVE_INDEX`, and with neither the server uses its working directory. The
path, from any of the three, may be:

1. an **index directory** (it holds `hierarchy.json`), or
2. a **project directory** (it holds `.repohive/index/hierarchy.json`).

The index directory wins when both match. The path is chosen once, at startup, and one line on stderr says
which directory it resolved to and where the path came from. Hosts that start stdio servers in the
project directory therefore need no arguments.

Which of the two the path is gets looked up again on every call, so a project that was never indexed when
the server started is served as soon as it is, with no restart. A working directory is always read as a
project.

**One index per server process, by design.** An agent host configures MCP servers per project, so the
index is launch configuration, not a per-call argument. That keeps every tool call free of repeated path
arguments and means a tool call can never steer the process into reading arbitrary filesystem paths: what
the process reads follows from the path it was launched with. Serving several repositories means launching
several entries. A multi-index registry is a hosted-deployment concern, deliberately out of v1.

A missing or invalid index at launch is a warning, not a crash: every tool call reports the same specific
error (with the pipeline commands to fix it) until a valid index appears.

Diagnostics go to stderr; stdout carries only the protocol. `--help` and `--version` are the exception: they
print to stdout and exit without starting the server. An unknown flag exits with code 2.

## Freshness

**Re-indexing needs no restart.** Loads are cached against a size+mtime signature of the five files, so
re-running the pipeline into the same directory is picked up on the next tool call.

**The server does not re-index.** Edits made after the last run are not in the results until the pipeline
runs again. So that an agent can judge this, every successful result starts with a stamp:

```ts
index: {
  builtAt: string;             // when metadata.json was written (UTC, ISO 8601)
  headAtBuild: string | null;  // commit checked out at that time, 12 characters
  head: string | null;         // commit checked out now
}
```

The index records neither a time nor a commit (identical input must give identical bytes), so both come
from outside it:

- `builtAt` is the file's modification time. Copying an index without preserving times moves it.
- The commits come from git's HEAD reflog, read as a file. `headAtBuild` does not say whether the index
  also holds uncommitted changes.
- Both commits are `null` unless the index sits at `<project>/index` or `<project>/.repohive/index`, that
  project holds the indexed files, and it is in a git checkout with a reflog. `headAtBuild` alone is
  `null` when the reflog starts after the build.

## The tools

Six tools, each annotated read-only, non-destructive, idempotent and closed-world. At initialisation the
server also sends short `instructions` that tell the agent which tool to use when. Every output is JSON
without indentation in the result's text content. Id lists are canonically ordered (ascending id)
except in `blast_radius`, which ranks by what it counted and breaks ties by id. Page and truncation cuts
happen on that order with explicit `truncated` flags and totals. The same index, modification time and
checkout give byte-identical output.

**When to use it.** For what depends on a node, how the repository is structured, and why it is grouped as
it is. To find where something is defined, or to read or search code, the agent's own tools are better; the
server's instructions say so.

**Result size.** One result carries at most 30,000 characters, the `index` stamp included, whatever `limit`
asks for. A client may not pass a larger result to the model: in a test on 2026-11-27, Claude Code 2.1.332
with its default settings delivered results of up to 36,000 characters whole, but saved results of 52,000
characters and more to a file instead. The same day, the largest result of each of the five paged tools on
BroadleafCommerce, about 30,000 characters, was delivered whole. A page cut for size returns fewer than `limit`: while a list is
truncated, call again with the offset plus the returned count. Most defaults are smaller still (15 to 25
entries), enough to answer a first question. A `blast_radius` summary is the exception: it lists every
affected file the cap allows, because a partial list is a wrong answer to "what is affected".

**Records do not repeat themselves.** Output carries nothing derivable from the rest of the record:

- A node's **kind** is its id prefix: `file:`, `class:`, `func:`, `g_` (group), `r_` (repository).
- A **file's name and directory** are in its id. A class or function names its file in `definedInFile`.
- A **group** is labelled by its region id. Where a node is only named in passing (ancestors, children,
  affected groups), the record is a `NodeRef`:

```ts
// NodeRef
{
  id: string;
  regionId?: string | null;  // groups only; null = no region provenance recorded
  name?: string | null;      // groups with a null regionId: derived label, null = nothing derivable
}
```

**Naming a node.** `node_details` and `blast_radius` take an id, and also what someone reading the code
would write: a class's qualified name, a class id without its source-root scope (in a multi-module project
the id is `class:<source root>|<name>`, which cannot be guessed), or a file path without `file:`. Only an
exact, single match counts; a name declared under two source roots fails and lists both.

On failure a tool returns `isError: true` with a message that names the problem and the tool to try
instead (unknown ids point at `find_node`, missing indexes at the pipeline commands).

Output schemas below use TypeScript notation; `X | null` means the field is always present and `null`
carries meaning documented next to it. Nullability is how this server expresses "the engine did not emit
this" — it never invents a value.

### 1. `repository_overview`

The orientation call: make it first. Repository shape, which levels exist (so `hierarchy_at_level` can be
called with real level numbers), the grouping run's parameters, and the honest summary of the recorded
decisions.

Input: none.

```ts
{
  indexDir: string;                    // absolute path being served
  projectDirectory: string | null;     // paths in file ids start here; null = cannot be established
  repositoryId: string;                // "r_<hash>"
  hierarchyDepth: number;              // levels, 0 = repository node
  nodeCount: number;                   // hierarchy nodes incl. groups + repository
  edgeCount: number;                   // leafEdgeCount + crossGroupEdgeCount
  leafEdgeCount: number;
  crossGroupEdgeCount: number;
  averageBranchingFactor: number;
  nodeKindCounts: { repository: number; group: number; file: number; class: number; function: number };
  perLevel: Array<{ level: number; groupNodeCount: number; leafNodeCount: number;
                    leafEdgeCount: number; crossGroupEdgeCount: number }>;
  regionDecisions: DecisionSummary;    // see "Decision honesty" below
  structuralQualityBoundary: number;
  metricWeights: { cohesion: number; coupling: number; modularity: number | null };
  cohesionSquashConstant: number;
  configuration: RunConfiguration | null;  // full resolved run config; null = index predates the field
}
```

### 2. `hierarchy_at_level`

All nodes at one hierarchy level, canonically ordered and paged — level-at-a-time reading instead of
pulling tens of thousands of nodes. Level 0 is the repository node, level 1 the top-level architecture.

Input:

```ts
{
  level: number;    // integer >= 0; out of range fails naming the valid range
  offset?: number;  // integer >= 0, default 0
  limit?: number;   // integer 1..500, default 15
}
```

```ts
{
  level: number;
  totalAtLevel: number;
  offset: number;
  returned: number;
  truncated: boolean;
  nodes: Array<{
    id: string;
    parentId: string | null;           // null only on the repository node
    childCount: number;
    descendantFileCount: number;       // count of file-kind descendants (a file counts itself)
    packagePrefix: string | null;      // groups: derived common package prefix (may be ""); null otherwise
    definedInFile: string | null;      // class/function: the declaring file node
    region: { regionId: string; ordinal: number } | null;  // engine-recorded provenance; null = none recorded
    decision: {                        // joined via regionId; null = no provenance or no recorded decision
      action: "preserve" | "reconstruct";
      assessed: boolean;               // see "Decision honesty"
      score: number;
      decisionConfidence: number;      // NOT informative when assessed is false
      userOverridden: boolean;
    } | null;
  }>;
}
```

### 3. `find_node`

The bridge from names an agent knows — file paths, class/function names, package names, region ids — to
the node ids every other tool takes. Case-insensitive substring match over `id`, `packagePath`,
`directoryPath`, group `packagePrefix` and `regionId`. Exact id matches rank first, then id substrings,
then attribute matches; ties break on ascending id.

Input:

```ts
{
  query: string;    // non-empty substring
  kind?: "file" | "class" | "function" | "group" | "repository";
  offset?: number;  // integer >= 0, default 0
  limit?: number;   // integer 1..100, default 20
}
```

```ts
{
  query: string;
  totalMatches: number;
  offset: number;
  returned: number;
  truncated: boolean;
  matches: Array<{
    id: string;
    level: number;
    matchedOn: "id" | "packagePath" | "directoryPath" | "packagePrefix" | "regionId";
    name?: string | null;              // groups without a region only
    definedInFile: string | null;      // class/function: the declaring file node
    region: { regionId: string; ordinal: number } | null;
  }>;
}
```

### 4. `node_details`

Everything the index records about one node: hierarchy position (root-first ancestors, children), leaf
attributes, region provenance, the full joined decision for groups, and direct one-hop dependency edges
in both directions. This is the surface's answer to "what does X depend on / who depends on X";
`blast_radius` answers "what is affected", for dependents only.

**Which nodes have edges.** The parser records every dependency from a **file** to a **class** it uses.
So a file has `dependencies`, a class has `dependents`, and a function has neither. Each dependency names
the file declaring its target, so the code can be opened without a search. The index records no line
numbers.

Input:

```ts
{
  nodeId: string;      // id, class qualified name or file path (see "Naming a node")
  edgeOffset?: number; // integer >= 0, edges skipped in each direction, default 0
  edgeLimit?: number;  // integer 1..500 per direction, default 25
}
```

```ts
{
  id: string;
  level: number;
  ancestors: NodeRef[];                // root first, one per level; the last is the parent
  childCount: number;
  childrenTruncated: boolean;          // children list is capped at 50
  children: NodeRef[];
  descendantFileCount: number;
  packagePrefix: string | null;        // groups only
  packagePath: string | null;          // leaves: declared Java package
  definedInFile: string | null;
  region: { regionId: string; ordinal: number } | null;
  decision: DecisionRecord | null;     // full record (see region_decisions); groups with provenance only
  edgeOffset: number;
  edgesReturned: number;               // most edges any direction returned; add it to edgeOffset to go on
  // Leaf kinds (file/class/function) carry leaf edges; both null on group/repository nodes:
  dependencies: { total: number; truncated: boolean;
                  edges: Array<{ target: string; definedInFile: string | null; importFrequency: number;
                                 methodCallFrequency: number; sharedTypeCount: number;
                                 strength: number }> } | null;
  dependents:   { total: number; truncated: boolean;
                  edges: Array<{ source: string; importFrequency: number; methodCallFrequency: number;
                                 sharedTypeCount: number; strength: number }> } | null;
  // Group kind carries aggregated cross-group edges to groups of its level; both null on other kinds:
  groupDependencies: { total: number; truncated: boolean;
                       edges: Array<{ target: string; weight: number }> } | null;
  groupDependents:   { total: number; truncated: boolean;
                       edges: Array<{ source: string; weight: number }> } | null;
}
```

### 5. `blast_radius`

Change-impact scoping before an edit: which files depend on a class, a file or a group. The default is the
list of paths; `detail: "full"` adds what each file records using and in which parts of the architecture
they sit.

What a node covers, and so what counts as using it:

| Node | Classes considered | Never counted as affected |
|------|--------------------|---------------------------|
| class | itself | the file declaring it |
| file | those it declares | itself |
| group | those declared in its files | its files |

A function id is an error: dependencies are recorded on classes, so nothing can be said about one method.
The error names the declaring file.

**Depth.** Depth 1, the default, is the files using one of those classes. Each further step takes the
classes those files declare and adds their users. This follows recorded edges and declarations, but it is
an **upper bound**: a file using a class does not mean a change to that class changes what the file offers
others.

**What it cannot see.** Only dependencies visible in Java source are recorded. Beyond imports and declared
types, the parser follows Spring annotation injection (from the injecting file to the implementation), fields
a class uses from a superclass (from the using file to the field's type and what is injected there), class
literals in annotation arguments (`targetEntity = X.class`) and constants read through a type name
(`X.VALUE`). Not followed: wiring through XML, reflection or strings. An imported class is always recorded.
A class in the same package, or behind a wildcard import, can be missed when it is named only in a static
method call or method reference, a cast, `instanceof`, `catch`, a class literal outside an annotation, an
annotation, a type parameter bound or an annotation element's type. A text scan of BroadleafCommerce found no
edge for 141 of 2,830 such same-package and wildcard references (5%). A member or anonymous class using a
field of the enclosing class's superclass is not followed either. So search too when the list must be
complete.

Input:

```ts
{
  nodeId: string;               // class qualified name or id, file path, or group id
  depth?: number;               // integer 1..10, default 1
  detail?: "summary" | "full";  // default "summary"
  offset?: number;              // integer >= 0, entries skipped in each list, default 0
  limit?: number;               // integer 1..2000 per list, default 2000, or 100 with detail "full"
}
```

```ts
{
  nodeId: string;
  definedInFile?: string;              // a queried class: the file declaring it
  depth: number;
  affectedFileCount: number;
  filesByDepth: number[];              // files first reached at each depth
  moreBeyondDepth: boolean;            // a higher depth would add files
  groupCount: number;
  groups?: Array<NodeRef & { files: number }>;  // detail "full" only: nearest group of each file, most files first
  groupsTruncated?: boolean;           // detail "full" only
  offset: number;
  returned: number;                    // most entries any list returned; add it to offset to go on
  files: string[] | AffectedFile[];    // repository paths; nearest depth first, then strongest recorded edges
  truncated: boolean;
}

// AffectedFile, with detail "full"
{
  path: string;                        // the file's id without "file:"; node_details and blast_radius take it
  depth: number;
  importFrequency: number;             // summed over the classes it uses on the way back
  methodCallFrequency: number;
  sharedTypeCount: number;
  via?: string[];                      // those classes; absent when only the queried class could be meant
}
```

### 6. `region_decisions`

The differentiator: the recorded per-region audit trail of the adaptive grouping. For every region the
engine assessed, it recorded cohesion, coupling, the combined structural-quality score, the
preserve/reconstruct action taken (and the automatic action, when a user override diverged), the
confidence, and the group nodes the decision produced. What an agent does with it: calibrate trust in
authored package boundaries (a preserved high-score region is a boundary that held; a reconstructed
region flags a package whose structure did not), and explain why the hierarchy groups files the way it
does.

Input (all optional; filters compose):

```ts
{
  action?: "preserve" | "reconstruct";
  assessed?: boolean;   // true = assessed only; false = unassessed only; omit = all
  regionId?: string;    // exact region id, e.g. "pkg:com.example.orders"; unknown ids fail with guidance
  groupId?: string;     // the one decision that produced this group node (exact regionId join)
  offset?: number;      // integer >= 0, default 0
  limit?: number;       // integer 1..500, default 20
}
```

```ts
{
  structuralQualityBoundary: number;
  metricWeights: { cohesion: number; coupling: number; modularity: number | null };
  cohesionSquashConstant: number;
  communityDetectionSeed: number | null;  // null = index predates recorded configuration
  summary: DecisionSummary;               // over ALL decisions, regardless of filters
  totalMatching: number;
  offset: number;
  returned: number;
  truncated: boolean;
  regions: DecisionRecord[];              // canonical (regionId-ascending) order
}

// DecisionRecord — the recorded fields verbatim, plus the labelled derivations:
{
  regionId: string;                    // "pkg:<package>" or "dir:<directory>"
  assessed: boolean;                   // derived; see "Decision honesty"
  cohesion: number;
  coupling: number;
  modularity: number | null;           // null = the run did not compute modularity
  score: number;                       // combined structural quality in [0, 1]
  action: "preserve" | "reconstruct";
  automaticAction: "preserve" | "reconstruct";  // recorded even when overridden
  userOverridden: boolean;
  decisionConfidence: number;          // |score - boundary|; NOT informative when assessed is false
  groupIds: string[] | null;           // groups this decision produced; null = index predates the field
  memberFileCount: number;             // files whose nearest regioned ancestor carries this region
}
```

## Decision honesty: the `assessed` flag

The engine assigns regions that cannot be measured (fewer than two nodes, or no internal edges) a score
by rule rather than by assessment. In the emitted index those regions are recognizable **only** by
`score === 0 && cohesion === 0` — there is no explicit flag — yet they carry
`decisionConfidence = |score − boundary|`, which for a rule-assigned zero score is the full boundary
distance (0.5 with the default boundary, the dataset **maximum**). Read naively, the regions that were
never assessed look like the most confident decisions in the run. On real repositories this is not an
edge case: on the broadleaf reference index, 216 of 502 regions (43%) are unassessed.

This server therefore:

- exposes every recorded field verbatim, **and** a derived `assessed: boolean` implementing exactly the
  recorded rule `assessed = !(score === 0 && cohesion === 0)`, adjacent to every score/confidence it
  emits;
- never emits a raw preserve/reconstruct split: every summary (`DecisionSummary`) splits actions over
  assessed regions only and counts unassessed regions separately, with an always-present `note`
  explaining the framing:

```ts
// DecisionSummary
{
  totalRegions: number;
  assessedRegions: number;
  unassessedRegions: number;
  assessed: { preserve: number; reconstruct: number };  // never split over unassessed regions
  userOverridden: number;
  note: string;  // the framing, in words, so it travels with the numbers
}
```

Caveat: the rule is exact for indexes produced with the default configuration (`degenerateScore` 0). A
run configured with a non-zero `degenerateScore` would make unassessed regions undetectable from the
emitted fields. That is an engine emission gap; this package does not paper over it by recomputing
degeneracy from the graph.

## Data honesty, generally

The rules the viewer's `Zoom_Map_Adapter` established bind this server too:

- **Read, never recompute.** No tool computes cohesion, coupling, a score, a decision, a confidence, or
  a community. Every such value is read from the index. Fields the engine did not emit are explicit
  `null`s — never invented values.
- **Exact joins only.** A group joins its decision through the engine-recorded `regionId` (and a
  decision names its groups through `groupIds`). Path and package-prefix heuristics are never used for
  joins — such a heuristic existed once in the viewer and was removed. The only prefix-derived values are
  labelled display aids (`name`, `packagePrefix`), and they are never used as identities.
- **Provenance lives where the engine put it.** Group provenance (`regionId`, `ordinal`) is emitted in
  `nodes.json`, not `hierarchy.json` (which holds only the tree). The `Hierarchy` this server works over
  is the **assembled** view returned by `parseIndex()` across all five files — `leafAttributes`,
  `leafEdges` and `crossGroupEdges` are properties of that assembled object, not keys in any single file
  on disk. A group without `regionId` is either a repository fan-out wrapper (belongs to no region by
  construction) or from an index that predates provenance emission; tools say which rather than guessing.
- **Canonical order everywhere.** Id lists ascend; regions sort by regionId; truncation cuts the
  canonical order under an explicit limit with a `truncated` flag. Apart from the `index` stamp, identical
  index input produces byte-identical tool output.

## What v1 deliberately does not do

- **No `index` / `parse` / `group` tool.** Recorded scope decision: a fire-and-forget indexing tool
  drags in a job model (spawn, status, cancellation), and a run over a large repository can outlast an
  interactive tool timeout. Deferred, not impossible. Produce the index with the pipeline, point the
  server at it.
- **Local only.** Stdio transport over a local directory. The engine's read path goes straight to the
  filesystem (`index-parser.ts`), which is exactly right for a local server; a hosted MCP needs the
  read-path storage seam first.
- **No source text.** The index records structure, not file contents. Agents read code with their own
  tools.
- **No multi-index registry, no per-call index paths.** One process, one directory, fixed at launch.
- **No graph computations beyond what the engine recorded** — no path-finding, no centrality, no derived
  metrics.

## Testing

Handlers are pure functions over a loaded view and are tested against a **real** index: `make-fixture`
runs the engine (`indexProject`) over `fixtures/sample-java-project` and writes into the git-ignored
`packages/mcp/.fixture/`. It rebuilds on every run. The pipeline is deterministic, so the fixture is
identical wherever it is generated.

The built server is also run as a child process: driven over stdio by the SDK's own client (with a check
that stdout carried protocol messages only), and by command line for `--help`, `--version` and usage errors.

```
npm test --workspace @repohive/mcp        # builds, rebuilds the fixture, runs every test file
```

To exercise a server against an index of your own, `scripts/smoke.mjs` starts it, calls all six tools over
stdio and prints each call's latency, result size and error flag. It exits non-zero if anything fails:

```
node packages/mcp/scripts/smoke.mjs <index-dir> node packages/mcp/dist/server.js
```

## Licence

AGPL-3.0-or-later, like the rest of RepoHIVE. Direct dependencies: `@modelcontextprotocol/sdk` (MIT),
`zod` (MIT).
