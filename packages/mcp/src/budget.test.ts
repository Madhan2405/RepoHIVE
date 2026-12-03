/**
 * Output budgets: a result that was cut says so, and says what there was, so an
 * agent can get the rest; a paged result never exceeds the page budget.
 * Run over the sample fixture index, and over an enlarged copy of it where the
 * fixture is too small to be cut.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { FIXTURE_INDEX_DIR } from "./make-fixture.js";
import { createIndexStore } from "./store.js";
import {
  blastRadius,
  findNode,
  hierarchyAtLevel,
  LIMITS,
  MAX_PAGE_CHARS,
  nodeDetails,
  regionDecisions,
  serializeResult,
  STAMP_CHARS,
  type ToolResult,
} from "./tools.js";
import { buildIndexView, type IndexView } from "./view.js";

function loadView(): IndexView {
  const loaded = createIndexStore(FIXTURE_INDEX_DIR).load();
  if (!loaded.ok) throw new Error(`fixture index failed to load: ${loaded.message}`);
  return loaded.view;
}

const view = loadView();

function expectOk<T>(result: ToolResult<T>): T {
  if (!result.ok) assert.fail(result.message);
  return result.value;
}

/**
 * The fixture with `count` more files under the repository node, `count` more
 * region decisions, and a dependency from every added file on one class.
 */
function enlargedView(count: number, stem = ""): { view: IndexView; classId: string; rootId: string } {
  const { hierarchy, metadata } = loadView();
  const root = [...hierarchy.nodes.values()].find((node) => node.kind === "repository")!;
  const classId = "class:src|com.example.model.User";
  const nodes = new Map(hierarchy.nodes);
  const added = Array.from({ length: count }, (_, i) => `file:added/${stem}File${String(i).padStart(5, "0")}.java`);
  for (const id of added) {
    nodes.set(id, { id, kind: "file", level: 1, parentId: root.id, childIds: [] });
  }
  nodes.set(root.id, { ...root, childIds: [...root.childIds, ...added] });
  const leafEdges = [
    ...hierarchy.leafEdges,
    ...added.map((source) => ({
      source,
      target: classId,
      importFrequency: 1,
      methodCallFrequency: 0,
      sharedTypeCount: 0,
      strength: 1,
    })),
  ];
  const template = metadata.regionDecisions[0]!;
  const regionDecisionsAdded = added.map((_, i) => ({
    ...template,
    regionId: `pkg:added.region${String(i).padStart(5, "0")}`,
  }));
  return {
    view: buildIndexView(FIXTURE_INDEX_DIR, {
      hierarchy: { ...hierarchy, nodes, leafEdges },
      metadata: { ...metadata, regionDecisions: [...metadata.regionDecisions, ...regionDecisionsAdded] },
    }),
    classId,
    rootId: root.id,
  };
}

test("every list that is cut says so and says how much there was", () => {
  const level = expectOk(hierarchyAtLevel(view, { level: 1, limit: 1 }));
  assert.deepEqual(
    [level.offset, level.returned, level.nodes.length, level.truncated],
    [0, 1, 1, true],
  );
  assert.ok(level.totalAtLevel > 1);

  const found = expectOk(findNode(view, { query: "example", limit: 1 }));
  assert.deepEqual([found.returned, found.matches.length, found.truncated], [1, 1, true]);
  assert.ok(found.totalMatches > 1);

  const file = expectOk(nodeDetails(view, { nodeId: "file:src/com/example/app/Main.java", edgeLimit: 1 }));
  assert.deepEqual([file.dependencies!.edges.length, file.dependencies!.truncated], [1, true]);
  assert.ok(file.dependencies!.total > 1);

  const used = expectOk(nodeDetails(view, { nodeId: "class:src|com.example.model.User", edgeLimit: 1 }));
  assert.deepEqual([used.dependents!.edges.length, used.dependents!.truncated], [1, true]);
  assert.ok(used.dependents!.total > 1);

  const groupChannels = [...view.hierarchy.nodes.values()]
    .filter((node) => node.kind === "group")
    .flatMap((node) => {
      const details = expectOk(nodeDetails(view, { nodeId: node.id, edgeLimit: 1 }));
      return [details.groupDependencies!, details.groupDependents!];
    });
  assert.ok(groupChannels.some((channel) => channel.truncated));
  for (const channel of groupChannels) {
    assert.equal(channel.truncated, channel.total > channel.edges.length);
  }

  const blast = expectOk(blastRadius(view, { nodeId: "class:src|com.example.model.User", limit: 1 }));
  assert.deepEqual([blast.files.length, blast.truncated], [1, true]);
  const rolled = expectOk(blastRadius(view, { nodeId: "class:src|com.example.model.User", limit: 1, detail: "full" }));
  assert.deepEqual([rolled.groups!.length, rolled.groupsTruncated], [1, true]);
  assert.ok(blast.affectedFileCount > 1);
  assert.ok(blast.groupCount > 1);

  const regions = expectOk(regionDecisions(view, { limit: 1 }));
  assert.deepEqual(
    [regions.offset, regions.returned, regions.regions.length, regions.truncated],
    [0, 1, 1, true],
  );
  assert.ok(regions.totalMatching > 1);
});

test("with default parameters a long list is cut at the default and flagged", () => {
  const large = enlargedView(LIMITS.detailChildren.max + 1);

  const level = expectOk(hierarchyAtLevel(large.view, { level: 1 }));
  assert.equal(level.returned, LIMITS.hierarchyNodes.default);
  assert.equal(level.truncated, true);

  const found = expectOk(findNode(large.view, { query: "added" }));
  assert.equal(found.returned, LIMITS.findMatches.default);
  assert.equal(found.truncated, true);

  const used = expectOk(nodeDetails(large.view, { nodeId: large.classId }));
  assert.equal(used.dependents!.edges.length, LIMITS.detailEdges.default);
  assert.equal(used.dependents!.truncated, true);

  const root = expectOk(nodeDetails(large.view, { nodeId: large.rootId }));
  assert.equal(root.children.length, LIMITS.detailChildren.max);
  assert.equal(root.childrenTruncated, true);
  assert.ok(root.childCount > LIMITS.detailChildren.max);

  const detailed = expectOk(blastRadius(large.view, { nodeId: large.classId, detail: "full" }));
  assert.equal(detailed.files.length, Math.min(LIMITS.blastNodes.fullDefault, detailed.affectedFileCount));

  const regions = expectOk(regionDecisions(large.view, {}));
  assert.equal(regions.returned, LIMITS.regionDecisions.default);
  assert.equal(regions.truncated, true);
});

test("by default blast_radius lists every affected file, up to the page budget", () => {
  const whole = enlargedView(LIMITS.blastNodes.fullDefault * 2);
  const all = expectOk(blastRadius(whole.view, { nodeId: whole.classId }));
  assert.ok(all.affectedFileCount > LIMITS.blastNodes.fullDefault * 2);
  assert.deepEqual([all.files.length, all.truncated], [all.affectedFileCount, false]);

  const large = enlargedView(LIMITS.blastNodes.max);
  const cut = expectOk(blastRadius(large.view, { nodeId: large.classId }));
  assert.ok(cut.truncated && cut.files.length < cut.affectedFileCount);
  const length = serializeResult(cut).length;
  assert.ok(length <= MAX_PAGE_CHARS - STAMP_CHARS && length > MAX_PAGE_CHARS - 1000, `${length} characters`);
});

test("the room left for the index stamp holds the longest one", () => {
  const index = { builtAt: "2026-12-04T00:00:00Z", headAtBuild: "0".repeat(12), head: "0".repeat(12) };
  assert.ok(serializeResult({ index }).length <= STAMP_CHARS);
});

/**
 * Read a whole list in pages of the largest size, checking each page against the
 * budget, and return the ids in the order they came.
 */
function readAll<R>(
  call: (offset: number, limit: number) => ToolResult<R>,
  read: (page: R) => { offset: number; returned: number; truncated: boolean; ids: string[] },
  limit: number,
): string[] {
  const ids: string[] = [];
  let cutShort = 0;
  let truncated = true;
  while (truncated) {
    const value = expectOk(call(ids.length, limit));
    const page = read(value);
    assert.equal(page.offset, ids.length);
    assert.equal(page.returned, page.ids.length);
    assert.ok(page.returned > 0, "a page always advances");
    assert.ok(serializeResult(value).length <= MAX_PAGE_CHARS, `${serializeResult(value).length} characters`);
    if (page.truncated && page.returned < limit) {
      cutShort++;
      // The cut is no earlier than it has to be: asking for one more changes nothing.
      assert.equal(read(expectOk(call(ids.length, page.returned + 1))).returned, page.returned);
    }
    ids.push(...page.ids);
    truncated = page.truncated;
  }
  assert.ok(cutShort > 0, "the budget cut at least one page");
  return ids;
}

test("every paged tool ends a page at the budget and offsets read the rest", () => {
  const large = enlargedView(LIMITS.blastNodes.max);

  const nodeIds = readAll(
    (offset, limit) => hierarchyAtLevel(large.view, { level: 1, offset, limit }),
    (page) => ({ ...page, ids: page.nodes.map((node) => node.id) }),
    LIMITS.hierarchyNodes.max,
  );
  assert.deepEqual(nodeIds, large.view.idsByLevel[1]);

  const regionIds = readAll(
    (offset, limit) => regionDecisions(large.view, { offset, limit }),
    (page) => ({ ...page, ids: page.regions.map((region) => region.regionId) }),
    LIMITS.regionDecisions.max,
  );
  assert.deepEqual(
    regionIds,
    large.view.decisionsSorted.map((decision) => decision.regionId),
  );

  const affected = readAll(
    (offset, limit) => blastRadius(large.view, { nodeId: large.classId, offset, limit }),
    (page) => ({ ...page, ids: page.files as string[] }),
    LIMITS.blastNodes.max,
  );
  assert.equal(affected.length, expectOk(blastRadius(large.view, { nodeId: large.classId })).affectedFileCount);
  assert.equal(new Set(affected).size, affected.length);

  const sources = readAll(
    (edgeOffset, edgeLimit) => nodeDetails(large.view, { nodeId: large.classId, edgeOffset, edgeLimit }),
    (page) => ({
      offset: page.edgeOffset,
      returned: page.edgesReturned,
      truncated: page.dependents!.truncated,
      ids: page.dependents!.edges.map((edge) => edge.source),
    }),
    LIMITS.detailEdges.max,
  );
  assert.deepEqual(sources, large.view.dependentsOf.get(large.classId)!.map((edge) => edge.source));

  // The search's page maximum is small, so only long matches reach the budget.
  const long = enlargedView(LIMITS.findMatches.max, "d".repeat(400));
  const matched = readAll(
    (offset, limit) => findNode(long.view, { query: "added", offset, limit }),
    (page) => ({ ...page, ids: page.matches.map((match) => match.id) }),
    LIMITS.findMatches.max,
  );
  assert.equal(matched.length, LIMITS.findMatches.max);
});

test("an offset past the end returns an empty page that is not truncated", () => {
  const classId = "class:src|com.example.model.User";
  const details = expectOk(nodeDetails(view, { nodeId: classId, edgeOffset: 1000 }));
  assert.deepEqual(
    [details.edgesReturned, details.dependents!.edges.length, details.dependents!.truncated],
    [0, 0, false],
  );
  const blast = expectOk(blastRadius(view, { nodeId: classId, offset: 1000, detail: "full" }));
  assert.deepEqual([blast.returned, blast.truncated, blast.groupsTruncated], [0, false, false]);
  const found = expectOk(findNode(view, { query: "example", offset: 1000 }));
  assert.deepEqual([found.returned, found.truncated], [0, false]);
});

test("one record larger than the budget is still returned, so paging advances", () => {
  const { hierarchy, metadata } = loadView();
  const regionId = `pkg:${"a".repeat(MAX_PAGE_CHARS)}`;
  const huge = buildIndexView(FIXTURE_INDEX_DIR, {
    hierarchy,
    metadata: {
      ...metadata,
      regionDecisions: [{ ...metadata.regionDecisions[0]!, regionId }, ...metadata.regionDecisions],
    },
  });
  const page = expectOk(regionDecisions(huge, {}));
  assert.deepEqual([page.returned, page.regions[0]!.regionId, page.truncated], [1, regionId, true]);
});

test("the maximum page sizes are unchanged", () => {
  assert.deepEqual(
    [
      LIMITS.hierarchyNodes.max,
      LIMITS.findMatches.max,
      LIMITS.detailEdges.max,
      LIMITS.blastNodes.max,
      LIMITS.regionDecisions.max,
    ],
    [500, 100, 500, 2000, 500],
  );
});
