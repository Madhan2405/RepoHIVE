/**
 * Tool handlers over the REAL fixture index (fixtures/sample-java-project,
 * parsed and grouped by the current engine via make-fixture.ts). No MCP
 * client involved: handlers are pure functions over the loaded view.
 *
 * Assertions favour contract invariants (sums, canonical order, join
 * integrity, honesty framing) over exact engine values, so the suite survives
 * engine-side recalibration; the handful of exact facts asserted (five Java
 * files, known node ids) are stable properties of the checked-in fixture.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { analyzeBlastRadius, compareIds, parseIndex } from "@repohive/core";
import { FIXTURE_INDEX_DIR } from "./make-fixture.js";
import { createIndexStore } from "./store.js";
import { buildIndexView, isAssessed, type IndexView } from "./view.js";
import {
  blastRadius,
  findNode,
  hierarchyAtLevel,
  LIMITS,
  nodeDetails,
  regionDecisions,
  repositoryOverview,
  type AffectedFile,
} from "./tools.js";

if (!existsSync(join(FIXTURE_INDEX_DIR, "metadata.json"))) {
  throw new Error(
    `fixture index missing at ${FIXTURE_INDEX_DIR} - run \`npm test --workspace @repohive/mcp\`, which builds it`,
  );
}

const loaded = createIndexStore(FIXTURE_INDEX_DIR).load();
if (!loaded.ok) throw new Error(`fixture index failed to load: ${loaded.message}`);
const view: IndexView = loaded.view;

function expectOk<T>(result: { ok: true; value: T } | { ok: false; message: string }): T {
  assert.equal(result.ok, true, result.ok ? undefined : result.message);
  return (result as { ok: true; value: T }).value;
}

function expectFail<T>(result: { ok: true; value: T } | { ok: false; message: string }): string {
  assert.equal(result.ok, false, "expected a failure");
  return (result as { ok: false; message: string }).message;
}

function assertAscending(ids: readonly string[], label: string): void {
  for (let i = 1; i < ids.length; i++) {
    assert.ok(compareIds(ids[i - 1]!, ids[i]!) < 0, `${label} not strictly ascending at ${ids[i]}`);
  }
}

const kindOf = (id: string) => view.hierarchy.nodes.get(id)?.kind;

// ---------------------------------------------------------------------------
// repository_overview
// ---------------------------------------------------------------------------

test("repository_overview reports counts that cross-check against the hierarchy", () => {
  const overview = expectOk(repositoryOverview(view));
  assert.ok(overview.repositoryId.startsWith("r_"));
  assert.equal(overview.nodeKindCounts.repository, 1);
  assert.equal(overview.nodeKindCounts.file, 5, "the fixture has five Java files");

  const kindSum = Object.values(overview.nodeKindCounts).reduce((a, b) => a + b, 0);
  assert.equal(kindSum, overview.nodeCount);
  assert.equal(overview.edgeCount, overview.leafEdgeCount + overview.crossGroupEdgeCount);
  assert.equal(overview.perLevel.length, overview.hierarchyDepth + 1);

  // perLevel node counts agree with the assembled hierarchy (the engine
  // counts the level-0 repository node in the group bucket).
  for (const level of overview.perLevel) {
    const idsAtLevel = view.idsByLevel[level.level] ?? [];
    assert.equal(level.groupNodeCount + level.leafNodeCount, idsAtLevel.length);
  }
});

test("repository_overview frames the decision split assessed-only", () => {
  const overview = expectOk(repositoryOverview(view));
  const summary = overview.regionDecisions;
  assert.equal(summary.assessedRegions + summary.unassessedRegions, summary.totalRegions);
  assert.equal(summary.assessed.preserve + summary.assessed.reconstruct, summary.assessedRegions);
  assert.ok(summary.note.length > 0, "the honesty note is always present");
  if (summary.unassessedRegions > 0) {
    assert.match(summary.note, /never assessed/);
    assert.match(summary.note, /score === 0 && cohesion === 0/);
  }
  // Configuration is emitted by this branch's engine; verbatim, not invented.
  assert.notEqual(overview.configuration, null);
});

// ---------------------------------------------------------------------------
// hierarchy_at_level
// ---------------------------------------------------------------------------

test("hierarchy_at_level 0 is exactly the repository node", () => {
  const level0 = expectOk(hierarchyAtLevel(view, { level: 0 }));
  assert.equal(level0.totalAtLevel, 1);
  assert.equal(level0.nodes.length, 1);
  const root = level0.nodes[0]!;
  assert.equal(kindOf(root.id), "repository");
  assert.equal(root.parentId, null);
  assert.equal(root.descendantFileCount, 5);
  assert.equal(root.decision, null);
});

test("hierarchy_at_level joins group decisions through regionId and flags assessment", () => {
  const level1 = expectOk(hierarchyAtLevel(view, { level: 1 }));
  assert.ok(level1.nodes.length > 0);
  assertAscending(
    level1.nodes.map((n) => n.id),
    "level 1 nodes",
  );
  for (const node of level1.nodes) {
    if (kindOf(node.id) !== "group") continue;
    if (node.region === null) {
      assert.equal(node.decision, null, "a group without provenance joins to no decision");
      continue;
    }
    const recorded = view.decisionsByRegion.get(node.region.regionId);
    assert.notEqual(recorded, undefined, `decision recorded for ${node.region.regionId}`);
    assert.notEqual(node.decision, null);
    assert.equal(node.decision!.action, recorded!.action, "action is read, not derived");
    assert.equal(node.decision!.assessed, isAssessed(recorded!));
  }
});

test("hierarchy_at_level pages deterministically over the canonical order", () => {
  const full = expectOk(hierarchyAtLevel(view, { level: 1 }));
  const pageA = expectOk(hierarchyAtLevel(view, { level: 1, limit: 2 }));
  assert.equal(pageA.returned, Math.min(2, full.totalAtLevel));
  assert.equal(pageA.truncated, full.totalAtLevel > 2);
  const pageB = expectOk(hierarchyAtLevel(view, { level: 1, offset: 2, limit: 2 }));
  const stitched = [...pageA.nodes, ...pageB.nodes].map((n) => n.id);
  assert.deepEqual(stitched, full.nodes.slice(0, 4).map((n) => n.id));
});

test("hierarchy_at_level rejects an out-of-range level, naming the valid range", () => {
  const message = expectFail(hierarchyAtLevel(view, { level: view.hierarchy.depth + 1 }));
  assert.match(message, /out of range/);
  assert.ok(message.includes(String(view.hierarchy.depth)));
  const badLimit = expectFail(hierarchyAtLevel(view, { level: 1, limit: 0 }));
  assert.match(badLimit, /limit must be an integer/);
  const badOffset = expectFail(hierarchyAtLevel(view, { level: 1, offset: -1 }));
  assert.match(badOffset, /offset must be a non-negative integer/);
});

// ---------------------------------------------------------------------------
// find_node
// ---------------------------------------------------------------------------

test("find_node bridges names to ids, ranking exact id matches first", () => {
  const byName = expectOk(findNode(view, { query: "Bootstrap" }));
  assert.ok(byName.totalMatches >= 2, "class, file and function nodes all match");
  assert.ok(byName.matches.some((m) => m.id === "file:Bootstrap.java"));

  const exact = expectOk(findNode(view, { query: "file:Bootstrap.java" }));
  assert.equal(exact.matches[0]!.id, "file:Bootstrap.java");
  assert.equal(exact.matches[0]!.matchedOn, "id");

  // Case-insensitive.
  const lower = expectOk(findNode(view, { query: "bootstrap" }));
  assert.equal(lower.totalMatches, byName.totalMatches);
});

test("find_node honours kind filter, limit and reports truncation", () => {
  const filesOnly = expectOk(findNode(view, { query: "example", kind: "file" }));
  assert.ok(filesOnly.matches.length > 0);
  for (const match of filesOnly.matches) assert.equal(kindOf(match.id), "file");

  const capped = expectOk(findNode(view, { query: "example", limit: 1 }));
  assert.equal(capped.returned, 1);
  assert.equal(capped.truncated, true);
  assert.ok(capped.totalMatches > 1);

  const none = expectOk(findNode(view, { query: "zz-no-such-entity-zz" }));
  assert.equal(none.totalMatches, 0);
  assert.deepEqual(none.matches, []);

  const empty = expectFail(findNode(view, { query: "   " }));
  assert.match(empty, /non-empty/);
});

test("find_node matches groups through their region id", () => {
  const groups = expectOk(findNode(view, { query: "pkg:com.example.model", kind: "group" }));
  assert.ok(groups.totalMatches >= 1);
  for (const match of groups.matches) {
    assert.equal(kindOf(match.id), "group");
    assert.notEqual(match.region, null);
  }
});

// ---------------------------------------------------------------------------
// node_details
// ---------------------------------------------------------------------------

test("node_details reads a file node: ancestry, children, one-hop edges", () => {
  const details = expectOk(nodeDetails(view, { nodeId: "file:Bootstrap.java" }));
  assert.equal(details.packagePath, "com.example");

  // Root-first ancestor chain, one per level above the node.
  assert.equal(details.ancestors.length, details.level);
  assert.equal(kindOf(details.ancestors[0]!.id), "repository");
  details.ancestors.forEach((ancestor, level) => {
    assert.equal(view.hierarchy.nodes.get(ancestor.id)?.level, level);
  });

  assert.equal(details.childCount, details.children.length);
  assert.equal(details.childrenTruncated, false);

  // Leaf kinds carry leaf edges; the group channels are explicit nulls.
  assert.notEqual(details.dependencies, null);
  assert.notEqual(details.dependents, null);
  assert.equal(details.groupDependencies, null);
  assert.equal(details.groupDependents, null);
  assert.equal(details.dependencies!.total, details.dependencies!.edges.length);
  assertAscending(
    details.dependencies!.edges.map((e) => e.target),
    "dependency targets",
  );
});

test("node_details reads a group node: full decision record, cross-group edges", () => {
  const level1 = expectOk(hierarchyAtLevel(view, { level: 1 }));
  const group = level1.nodes.find((n) => kindOf(n.id) === "group" && n.region !== null);
  assert.notEqual(group, undefined, "fixture has at least one regioned group");
  const details = expectOk(nodeDetails(view, { nodeId: group!.id }));

  assert.equal(kindOf(details.id), "group");
  assert.notEqual(details.region, null);
  assert.notEqual(details.decision, null);
  assert.equal(details.decision!.regionId, details.region!.regionId);
  assert.equal(details.decision!.assessed, isAssessed(details.decision!));
  if (details.decision!.groupIds !== null) {
    assert.ok(details.decision!.groupIds.includes(group!.id), "decision names the group it produced");
    assertAscending(details.decision!.groupIds, "decision groupIds");
  }

  // Group kinds carry cross-group channels; leaf channels are explicit nulls.
  assert.equal(details.dependencies, null);
  assert.equal(details.dependents, null);
  assert.notEqual(details.groupDependencies, null);
  assert.notEqual(details.groupDependents, null);

  // packagePrefix is present (possibly "") on groups, null elsewhere.
  assert.notEqual(details.packagePrefix, null);
});

test("node_details fails usefully on unknown and empty ids", () => {
  const unknown = expectFail(nodeDetails(view, { nodeId: "file:does/not/Exist.java" }));
  assert.match(unknown, /node not found/);
  assert.match(unknown, /find_node/);
  const empty = expectFail(nodeDetails(view, { nodeId: "  " }));
  assert.match(empty, /non-empty/);
  const badLimit = expectFail(nodeDetails(view, { nodeId: "file:Bootstrap.java", edgeLimit: 0 }));
  assert.match(badLimit, /edgeLimit/);
});

// ---------------------------------------------------------------------------
// blast_radius
// ---------------------------------------------------------------------------

const USER_SERVICE = "class:src|com.example.service.UserService";

test("blast_radius summarises the files using a class and counts the groups holding them", () => {
  const result = expectOk(blastRadius(view, { nodeId: USER_SERVICE }));
  assert.equal(result.definedInFile, view.hierarchy.leafAttributes.get(USER_SERVICE)!.definedInFile);
  assert.ok(result.files.includes("Bootstrap.java"), "a direct user is listed");
  assert.equal(result.depth, 1);
  assert.deepEqual(result.filesByDepth, [result.affectedFileCount]);
  assert.equal(result.files.length, result.affectedFileCount);
  assert.equal(result.truncated, false);
  assert.ok(result.groupCount > 0);
  assert.ok(!("groups" in result) && !("groupsTruncated" in result), "a summary has no group roll-up");
});

test("blast_radius full detail rolls the affected files up by group", () => {
  const result = expectOk(blastRadius(view, { nodeId: USER_SERVICE, detail: "full" }));
  const groups = result.groups!;
  assert.deepEqual([result.groupCount, result.groupsTruncated], [groups.length, false]);
  assert.equal(
    groups.reduce((sum, group) => sum + group.files, 0),
    result.affectedFileCount,
    "each affected file is counted in one group",
  );
  for (const group of groups) assert.equal(kindOf(group.id), "group");
});

test("blast_radius at depth 1 is the engine's reverse reachability over files", () => {
  for (const node of view.hierarchy.nodes.values()) {
    if (node.kind !== "class") continue;
    const own = view.hierarchy.leafAttributes.get(node.id)?.definedInFile;
    const analyzed = analyzeBlastRadius(view.hierarchy, node.id);
    assert.ok(analyzed.ok);
    const expected = analyzed.value.nodes.filter((id) => id !== node.id && id !== own);
    const result = expectOk(blastRadius(view, { nodeId: node.id, limit: LIMITS.blastNodes.max }));
    assert.deepEqual((result.files as string[]).map((path) => `file:${path}`).sort(compareIds), expected, node.id);
  }
});

test("blast_radius full detail gives each file's recorded signals, most referenced first", () => {
  const summary = expectOk(blastRadius(view, { nodeId: USER_SERVICE }));
  const full = expectOk(blastRadius(view, { nodeId: USER_SERVICE, detail: "full" }));
  const records = full.files as AffectedFile[];
  assert.deepEqual(records.map((file) => file.path), summary.files);
  for (const record of records) {
    const edge = view.dependenciesOf.get(`file:${record.path}`)!.find((e) => e.target === USER_SERVICE)!;
    assert.deepEqual(record, {
      path: record.path,
      depth: 1,
      importFrequency: edge.importFrequency,
      methodCallFrequency: edge.methodCallFrequency,
      sharedTypeCount: edge.sharedTypeCount,
    });
  }
  const strengths = records.map(
    (record) => view.dependenciesOf.get(`file:${record.path}`)!.find((e) => e.target === USER_SERVICE)!.strength,
  );
  assert.deepEqual(strengths, [...strengths].sort((a, b) => b - a));
});

test("every path blast_radius lists is accepted by node_details and blast_radius", () => {
  const listed = new Set<string>();
  for (const node of view.hierarchy.nodes.values()) {
    if (node.kind !== "class") continue;
    for (const path of expectOk(blastRadius(view, { nodeId: node.id })).files as string[]) listed.add(path);
  }
  assert.ok(listed.size > 1);
  for (const path of listed) {
    assert.ok(!path.startsWith("file:"), path);
    assert.equal(expectOk(nodeDetails(view, { nodeId: path })).id, `file:${path}`);
    assert.equal(expectOk(blastRadius(view, { nodeId: path })).nodeId, `file:${path}`);
  }
});

/** Three files in a chain: c uses b's class, b uses a's class. */
function chainView(): IndexView {
  const { hierarchy, metadata } = view;
  const root = [...hierarchy.nodes.values()].find((node) => node.kind === "repository")!;
  const nodes = new Map(hierarchy.nodes);
  const leafAttributes = new Map(hierarchy.leafAttributes);
  const leafEdges = [...hierarchy.leafEdges];
  for (const name of ["a", "b", "c"]) {
    const file = `file:chain/${name}.java`;
    const type = `class:chain.${name}`;
    nodes.set(file, { id: file, kind: "file", level: 1, parentId: root.id, childIds: [type] });
    nodes.set(type, { id: type, kind: "class", level: 2, parentId: file, childIds: [] });
    leafAttributes.set(type, { id: type, kind: "class", directoryPath: "chain", definedInFile: file });
  }
  const signals = { importFrequency: 1, methodCallFrequency: 2, sharedTypeCount: 0, strength: 3 };
  leafEdges.push(
    { source: "file:chain/b.java", target: "class:chain.a", ...signals },
    { source: "file:chain/c.java", target: "class:chain.b", ...signals },
    // A cycle back, which must not be walked twice.
    { source: "file:chain/a.java", target: "class:chain.c", ...signals },
  );
  return buildIndexView(FIXTURE_INDEX_DIR, {
    hierarchy: { ...hierarchy, nodes, leafAttributes, leafEdges },
    metadata,
  });
}

test("blast_radius depth follows the classes each affected file declares", () => {
  const chain = chainView();
  const direct = expectOk(blastRadius(chain, { nodeId: "class:chain.a" }));
  assert.deepEqual([direct.files, direct.filesByDepth], [["chain/b.java"], [1]]);
  assert.equal(direct.moreBeyondDepth, true);

  const deeper = expectOk(blastRadius(chain, { nodeId: "class:chain.a", depth: 5, detail: "full" }));
  assert.deepEqual(deeper.filesByDepth, [1, 1], "the queried class's own file is never counted");
  assert.equal(deeper.moreBeyondDepth, false);
  assert.deepEqual(
    (deeper.files as AffectedFile[]).map((file) => [file.path, file.depth, file.via]),
    [
      ["chain/b.java", 1, undefined],
      ["chain/c.java", 2, ["class:chain.b"]],
    ],
  );
});

test("blast_radius reads a file as the classes it declares, and a group as its files", () => {
  const chain = chainView();
  const file = expectOk(blastRadius(chain, { nodeId: "file:chain/a.java" }));
  assert.deepEqual(file.files, ["chain/b.java"]);
  assert.equal(file.definedInFile, undefined);

  for (const node of view.hierarchy.nodes.values()) {
    if (node.kind !== "group") continue;
    const inside = new Set<string>();
    const stack = [node.id];
    while (stack.length > 0) {
      const current = view.hierarchy.nodes.get(stack.pop()!)!;
      if (current.kind === "file") inside.add(current.id);
      else stack.push(...current.childIds);
    }
    const expected = new Set(
      view.hierarchy.leafEdges
        .filter(
          (edge) =>
            !inside.has(edge.source) &&
            inside.has(view.hierarchy.leafAttributes.get(edge.target)!.definedInFile!),
        )
        .map((edge) => edge.source),
    );
    const result = expectOk(blastRadius(view, { nodeId: node.id, limit: LIMITS.blastNodes.max }));
    assert.deepEqual(new Set((result.files as string[]).map((path) => `file:${path}`)), expected, node.id);
  }

  const repository = expectOk(blastRadius(view, { nodeId: view.idsByLevel[0]![0]! }));
  assert.equal(repository.affectedFileCount, 0, "nothing is outside the repository");
});

test("a class can be named without its source root, and a file by its path", () => {
  const id = "class:src|com.example.service.UserService";
  const expected = expectOk(blastRadius(view, { nodeId: id }));
  for (const given of ["class:com.example.service.UserService", "com.example.service.UserService"]) {
    assert.deepEqual(expectOk(blastRadius(view, { nodeId: given })), expected, given);
    assert.equal(expectOk(nodeDetails(view, { nodeId: given })).id, id, given);
  }
  assert.equal(expectOk(nodeDetails(view, { nodeId: "Bootstrap.java" })).id, "file:Bootstrap.java");
  // Part of a name is not a name.
  assert.match(expectFail(blastRadius(view, { nodeId: "UserService" })), /node not found/);
});

test("a name declared under two source roots lists both instead of choosing", () => {
  const { hierarchy, metadata } = view;
  const original = "class:src|com.example.service.UserService";
  const copy = "class:other|com.example.service.UserService";
  const nodes = new Map(hierarchy.nodes);
  nodes.set(copy, { ...nodes.get(original)!, id: copy });
  const doubled = buildIndexView(FIXTURE_INDEX_DIR, { hierarchy: { ...hierarchy, nodes }, metadata });
  const message = expectFail(blastRadius(doubled, { nodeId: "com.example.service.UserService" }));
  assert.match(message, /more than one source root/);
  assert.ok(message.includes(original) && message.includes(copy));
});

test("blast_radius fails usefully on functions and unknown ids", () => {
  const method = [...view.hierarchy.nodes.values()].find((node) => node.kind === "function")!;
  const message = expectFail(blastRadius(view, { nodeId: method.id }));
  assert.match(message, /recorded on classes, not functions/);
  assert.ok(message.includes(view.hierarchy.leafAttributes.get(method.id)!.definedInFile!));

  const unknown = expectFail(blastRadius(view, { nodeId: "file:missing/Nope.java" }));
  assert.match(unknown, /node not found/);
  assert.match(unknown, /find_node/);
  assert.match(expectFail(blastRadius(view, { nodeId: USER_SERVICE, depth: 0 })), /depth must be/);
});

test("dependency edges run from a file to a class, as the tool descriptions say", () => {
  assert.ok(view.hierarchy.leafEdges.length > 0);
  for (const edge of view.hierarchy.leafEdges) {
    assert.equal(view.hierarchy.nodes.get(edge.source)?.kind, "file", edge.source);
    assert.equal(view.hierarchy.nodes.get(edge.target)?.kind, "class", edge.target);
  }
  const file = expectOk(nodeDetails(view, { nodeId: "file:Bootstrap.java" }));
  for (const edge of file.dependencies!.edges) {
    assert.equal(edge.definedInFile, view.hierarchy.leafAttributes.get(edge.target)!.definedInFile);
  }
});

test("records leave out what the id or the region id already says", () => {
  const groups = [...view.hierarchy.nodes.values()].filter((node) => node.kind === "group");
  for (const group of groups) {
    const details = expectOk(nodeDetails(view, { nodeId: group.id }));
    for (const ref of [...details.ancestors, ...details.children]) {
      const node = view.hierarchy.nodes.get(ref.id)!;
      const expected =
        node.kind !== "group"
          ? ["id"]
          : node.regionId !== undefined
            ? ["id", "regionId"]
            : ["id", "regionId", "name"];
      assert.deepEqual(Object.keys(ref), expected, ref.id);
    }
  }
  // A class or function match still points at its file.
  const found = expectOk(findNode(view, { query: "Bootstrap", kind: "class" }));
  assert.equal(found.matches[0]!.definedInFile, "file:Bootstrap.java");
  assert.deepEqual(Object.keys(found.matches[0]!), [
    "id",
    "level",
    "matchedOn",
    "definedInFile",
    "region",
  ]);
});

// ---------------------------------------------------------------------------
// region_decisions
// ---------------------------------------------------------------------------

test("region_decisions lists every recorded decision canonically with the assessed flag", () => {
  const result = expectOk(regionDecisions(view, {}));
  assert.equal(result.totalMatching, view.metadata.regionDecisions.length);
  assert.equal(result.returned, result.regions.length);
  assertAscending(
    result.regions.map((r) => r.regionId),
    "region ids",
  );
  for (const region of result.regions) {
    const recorded = view.decisionsByRegion.get(region.regionId)!;
    assert.equal(region.score, recorded.score, "score is read verbatim");
    assert.equal(region.decisionConfidence, recorded.decisionConfidence);
    assert.equal(region.assessed, !(recorded.score === 0 && recorded.cohesion === 0));
    if (region.groupIds !== null) {
      for (const groupId of region.groupIds) {
        assert.equal(view.hierarchy.nodes.get(groupId)?.regionId, region.regionId, "exact Gap 12 join");
      }
    }
  }
  const summary = result.summary;
  assert.equal(summary.assessed.preserve + summary.assessed.reconstruct, summary.assessedRegions);
  assert.equal(summary.assessedRegions + summary.unassessedRegions, summary.totalRegions);
});

test("region_decisions filters by assessed and action without breaking the frame", () => {
  const all = expectOk(regionDecisions(view, {}));
  const assessedOnly = expectOk(regionDecisions(view, { assessed: true }));
  const unassessedOnly = expectOk(regionDecisions(view, { assessed: false }));
  assert.equal(assessedOnly.totalMatching + unassessedOnly.totalMatching, all.totalMatching);
  for (const region of assessedOnly.regions) assert.equal(region.assessed, true);
  for (const region of unassessedOnly.regions) assert.equal(region.assessed, false);
  // The summary is over ALL decisions regardless of filters.
  assert.deepEqual(assessedOnly.summary, all.summary);

  const reconstructed = expectOk(regionDecisions(view, { action: "reconstruct" }));
  for (const region of reconstructed.regions) assert.equal(region.action, "reconstruct");
});

test("region_decisions joins one group to its producing decision", () => {
  const level1 = expectOk(hierarchyAtLevel(view, { level: 1 }));
  const group = level1.nodes.find((n) => kindOf(n.id) === "group" && n.region !== null)!;
  const result = expectOk(regionDecisions(view, { groupId: group.id }));
  assert.equal(result.totalMatching, 1);
  assert.equal(result.regions[0]!.regionId, group.region!.regionId);

  const notGroup = expectFail(regionDecisions(view, { groupId: "file:Bootstrap.java" }));
  assert.match(notGroup, /not a group/);

  const unknownGroup = expectFail(regionDecisions(view, { groupId: "g_0000000000" }));
  assert.match(unknownGroup, /node not found/);

  const unknownRegion = expectFail(regionDecisions(view, { regionId: "pkg:no.such.region" }));
  assert.match(unknownRegion, /unknown regionId/);
});

test("region_decisions reports a group without provenance instead of guessing", () => {
  // The fixture's groups all carry provenance, so strip one copy's regionId to
  // exercise the honesty branch (a repository fan-out wrapper or a pre-Gap-12
  // index looks exactly like this).
  const parsed = parseIndex(FIXTURE_INDEX_DIR);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const strippedView = (() => {
    const groupNode = [...parsed.value.hierarchy.nodes.values()].find((n) => n.kind === "group")!;
    delete groupNode.regionId;
    delete groupNode.ordinal;
    return { view: buildIndexView(FIXTURE_INDEX_DIR, parsed.value), groupId: groupNode.id };
  })();
  const message = expectFail(regionDecisions(strippedView.view, { groupId: strippedView.groupId }));
  assert.match(message, /no region provenance/);
});

// ---------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------

test("identical input yields byte-identical tool output, called twice and across loads", () => {
  const reloaded = createIndexStore(FIXTURE_INDEX_DIR).load();
  assert.equal(reloaded.ok, true);
  if (!reloaded.ok) return;
  const other = reloaded.view;

  const calls: Array<(over: IndexView) => unknown> = [
    (over) => repositoryOverview(over),
    (over) => hierarchyAtLevel(over, { level: 1 }),
    (over) => findNode(over, { query: "example" }),
    (over) => nodeDetails(over, { nodeId: "file:Bootstrap.java" }),
    (over) => blastRadius(over, { nodeId: "class:src|com.example.service.UserService" }),
    (over) => regionDecisions(over, {}),
  ];
  for (const call of calls) {
    const first = JSON.stringify(call(view));
    assert.equal(JSON.stringify(call(view)), first, "the same call over the same view");
    assert.equal(JSON.stringify(call(other)), first, "the same call over a separate load");
  }
});

test("isAssessed implements exactly the recorded rule", () => {
  assert.equal(isAssessed({ score: 0, cohesion: 0 }), false);
  assert.equal(isAssessed({ score: 0, cohesion: 0.25 }), true);
  assert.equal(isAssessed({ score: 0.1, cohesion: 0 }), true);
  assert.equal(isAssessed({ score: 0.5, cohesion: 1.5 }), true);
});

test("limits are enforced as documented", () => {
  const overLimit = expectFail(findNode(view, { query: "a", limit: LIMITS.findMatches.max + 1 }));
  assert.match(overLimit, new RegExp(`between 1 and ${LIMITS.findMatches.max}`));
});
