/**
 * Output budgets: a result that was cut says so, and says what there was, so an
 * agent can get the rest. Run over the sample fixture index, and over an
 * enlarged copy of it where the fixture is too small to be cut.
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
  nodeDetails,
  regionDecisions,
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
function enlargedView(count: number): { view: IndexView; classId: string; rootId: string } {
  const { hierarchy, metadata } = loadView();
  const root = [...hierarchy.nodes.values()].find((node) => node.kind === "repository")!;
  const classId = "class:src|com.example.model.User";
  const nodes = new Map(hierarchy.nodes);
  const added = Array.from({ length: count }, (_, i) => `file:added/File${String(i).padStart(5, "0")}.java`);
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
  assert.deepEqual([blast.impactedNodes.length, blast.truncated], [1, true]);
  assert.deepEqual([blast.containingGroups.length, blast.containingGroupsTruncated], [1, true]);
  assert.ok(blast.impactedNodeCount > 1);
  assert.ok(blast.containingGroupCount > 1);

  const regions = expectOk(regionDecisions(view, { limit: 1 }));
  assert.deepEqual(
    [regions.offset, regions.returned, regions.regions.length, regions.truncated],
    [0, 1, 1, true],
  );
  assert.ok(regions.totalMatching > 1);
});

test("with default parameters a long list is cut at the default and flagged", () => {
  const large = enlargedView(LIMITS.blastNodes.default + 1);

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

  const blast = expectOk(blastRadius(large.view, { nodeId: large.classId }));
  assert.equal(blast.impactedNodes.length, LIMITS.blastNodes.default);
  assert.equal(blast.truncated, true);

  const regions = expectOk(regionDecisions(large.view, {}));
  assert.equal(regions.returned, LIMITS.regionDecisions.default);
  assert.equal(regions.truncated, true);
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
