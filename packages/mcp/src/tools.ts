/**
 * The six read-only tool handlers, as pure functions over an {@link IndexView}.
 *
 * Each handler takes already-validated input (the MCP layer validates with
 * zod; direct callers get the same checks re-run here) and returns a
 * `ToolResult`: a value to serialize, or an agent-facing error message that
 * names what was wrong and what to try instead.
 *
 * Data-honesty rules, binding for every handler:
 * - Values are READ from the engine's output, never recomputed. Fields the
 *   engine did not emit are explicit `null`s, never invented values.
 * - Group-to-decision joins go through `regionId` / `ordinal` / `groupIds`
 *   only (Gap 12), never a path or package-prefix heuristic.
 * - A preserve/reconstruct split is only ever emitted framed assessed-only
 *   (see `isAssessed` in view.ts for the recorded unassessed-region rule).
 * - Every list is canonically ordered, and truncation is by an explicit
 *   `limit` over that canonical order with a `truncated` flag - so identical
 *   input yields identical output. Every paged list also ends early at
 *   {@link MAX_PAGE_CHARS}; offset plus the returned count says where to go on.
 *
 * Records carry nothing the reader can derive from the rest of them. A node's
 * kind is its id prefix, a file's name and directory are in its path, and a
 * group is labelled by its region id (`name` appears only where it has none).
 */

import type { NodeKind } from "@repohive/shared";
import { compareIds } from "@repohive/core";
import type { HierarchyNode, PerLevelStats, RegionDecision, RunConfiguration } from "@repohive/core";
import { displayNameOf, isAssessed } from "./view.js";
import type { DecisionSummary, IndexView } from "./view.js";

export type ToolResult<T> = { ok: true; value: T } | { ok: false; message: string };

const ok = <T>(value: T): ToolResult<T> => ({ ok: true, value });
const fail = <T>(message: string): ToolResult<T> => ({ ok: false, message });

/**
 * Defaults and bounds shared by the zod schemas (server.ts) and handlers. The
 * defaults answer a first question (blast_radius summaries answer it whole, up
 * to the page budget); paging or a higher limit gets the rest.
 */
export const LIMITS = {
  hierarchyNodes: { default: 15, max: 500 },
  findMatches: { default: 20, max: 100 },
  detailEdges: { default: 25, max: 500 },
  detailChildren: { max: 50 },
  /** A summary lists every affected file by default: a short answer to "what is affected" is a wrong one. */
  blastNodes: { default: 2000, fullDefault: 100, max: 2000 },
  blastDepth: { default: 1, max: 10 },
  regionDecisions: { default: 20, max: 500 },
} as const;

/**
 * The most text one result of a paged tool carries, whatever its `limit`. An
 * agent host may not pass a larger result to the model: Claude Code delivered
 * 36,000 characters whole and saved 52,000 to a file instead (README).
 */
export const MAX_PAGE_CHARS = 30_000;

/** Room a page leaves within that budget for the `index` stamp the server adds. */
export const STAMP_CHARS = 150;

/** The text of a successful result; page sizes are measured on exactly this. */
export function serializeResult(value: unknown): string {
  return JSON.stringify(value);
}

/**
 * `resultOf(n)` for the largest page size `n` up to `count` whose text, with
 * the stamp, fits {@link MAX_PAGE_CHARS}. A page holds at least one item, however large, so
 * that paging by offset always advances.
 */
function fitPage<R>(count: number, resultOf: (size: number) => R): R {
  const budget = MAX_PAGE_CHARS - STAMP_CHARS;
  const fits = (size: number): boolean => serializeResult(resultOf(size)).length <= budget;
  if (count <= 1 || fits(count)) return resultOf(count);
  let low = 1;
  let high = count - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return resultOf(low);
}

/**
 * The node a caller means by `given`: its id, or what someone reading the code
 * would write for it - a class's qualified name or id without the source-root
 * scope, or a file's path without "file:". Only an exact, single match counts.
 */
function lookUp(view: IndexView, given: string): ToolResult<HierarchyNode> {
  const nodeId = given.trim();
  if (nodeId.length === 0) return fail(`nodeId must be a non-empty string. ${ID_SHAPE_HINT}`);
  const { nodes } = view.hierarchy;
  const forms = [nodeId, `class:${nodeId}`, `file:${nodeId}`];
  for (const form of forms) {
    const exact = nodes.get(form);
    if (exact !== undefined) return ok(exact);
    const scoped = view.scopedIdsOf.get(form) ?? [];
    if (scoped.length === 1) return ok(nodes.get(scoped[0]!)!);
    if (scoped.length > 1) {
      return fail(
        `"${nodeId}" is declared in more than one source root. Pass one of: ` +
          scoped.map((id) => `"${id}"`).join(", "),
      );
    }
  }
  return fail(`node not found: "${nodeId}". ${ID_SHAPE_HINT}`);
}

const ID_SHAPE_HINT =
  'Node ids look like "file:src/main/java/com/example/UserService.java", ' +
  '"class:com.example.UserService", "func:com.example.UserService#save(...)" ' +
  '(class/function ids may carry a "<source-root>|" prefix in multi-module repos), ' +
  'or "g_<hash>" for groups. Use find_node to look ids up from a path, package or name.';

function checkBounds(
  name: string,
  value: number | undefined,
  max: number,
): string | null {
  if (value === undefined) return null;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    return `${name} must be an integer between 1 and ${max}, got ${value}`;
  }
  return null;
}

function checkOffset(value: number | undefined, name = "offset"): string | null {
  if (value === undefined) return null;
  if (!Number.isInteger(value) || value < 0) {
    return `${name} must be a non-negative integer, got ${value}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Shared output fragments
// ---------------------------------------------------------------------------

/** Engine-recorded region provenance of a node; null when none was recorded. */
export interface RegionRef {
  regionId: string;
  /** This group's index within its region's canonical group list. */
  ordinal: number;
}

/** A recorded decision, briefly: enough to read the action honestly. */
export interface DecisionBrief {
  action: "preserve" | "reconstruct";
  /** False = the region was never assessed (recorded rule: score and cohesion both 0). */
  assessed: boolean;
  score: number;
  /** |score - boundary|. NOT informative when `assessed` is false. */
  decisionConfidence: number;
  userOverridden: boolean;
}

/** The full recorded decision, verbatim plus the derived `assessed` flag. */
export interface DecisionRecord extends DecisionBrief {
  regionId: string;
  cohesion: number;
  coupling: number;
  /** null when the run did not compute modularity. */
  modularity: number | null;
  automaticAction: "preserve" | "reconstruct";
  /** Group node ids this decision produced; null when the index predates the field. */
  groupIds: string[] | null;
  /** Files whose nearest regioned ancestor carries this region (a count). */
  memberFileCount: number;
}

/**
 * A node named in passing. `regionId` and `name` appear on groups only, whose
 * ids say nothing: the region id, or, where none was recorded, an explicit null
 * and a derived display name.
 */
export interface NodeRef {
  id: string;
  regionId?: string | null;
  name?: string | null;
}

function nodeRefOf(view: IndexView, node: HierarchyNode): NodeRef {
  if (node.kind !== "group") return { id: node.id };
  return node.regionId !== undefined
    ? { id: node.id, regionId: node.regionId }
    : { id: node.id, regionId: null, name: displayNameOf(view, node) };
}

function regionRefOf(node: HierarchyNode): RegionRef | null {
  return node.regionId !== undefined && node.ordinal !== undefined
    ? { regionId: node.regionId, ordinal: node.ordinal }
    : null;
}

function decisionBriefOf(view: IndexView, node: HierarchyNode): DecisionBrief | null {
  if (node.regionId === undefined) return null;
  const decision = view.decisionsByRegion.get(node.regionId);
  if (decision === undefined) return null;
  return {
    action: decision.action,
    assessed: isAssessed(decision),
    score: decision.score,
    decisionConfidence: decision.decisionConfidence,
    userOverridden: decision.userOverridden,
  };
}

function decisionRecordOf(view: IndexView, decision: RegionDecision): DecisionRecord {
  return {
    regionId: decision.regionId,
    assessed: isAssessed(decision),
    cohesion: decision.cohesion,
    coupling: decision.coupling,
    modularity: decision.modularity ?? null,
    score: decision.score,
    action: decision.action,
    automaticAction: decision.automaticAction,
    userOverridden: decision.userOverridden,
    decisionConfidence: decision.decisionConfidence,
    groupIds: decision.groupIds !== undefined ? [...decision.groupIds].sort(compareIds) : null,
    memberFileCount: view.regionMemberFileCount.get(decision.regionId) ?? 0,
  };
}

// ---------------------------------------------------------------------------
// repository_overview
// ---------------------------------------------------------------------------

export interface RepositoryOverview {
  indexDir: string;
  /** The directory the paths in file ids start from; null when it cannot be established. */
  projectDirectory: string | null;
  repositoryId: string;
  /** Levels from the repository node (0) to the deepest leaf. */
  hierarchyDepth: number;
  /** Hierarchy nodes, including group and repository nodes. */
  nodeCount: number;
  /** Leaf edges + aggregated cross-group edges. */
  edgeCount: number;
  leafEdgeCount: number;
  crossGroupEdgeCount: number;
  averageBranchingFactor: number;
  nodeKindCounts: Record<NodeKind, number>;
  perLevel: PerLevelStats[];
  regionDecisions: DecisionSummary;
  structuralQualityBoundary: number;
  metricWeights: { cohesion: number; coupling: number; modularity: number | null };
  cohesionSquashConstant: number;
  /** The run's resolved configuration; null when the index predates the field. */
  configuration: RunConfiguration | null;
}

/**
 * The orientation call: repository shape, which levels exist (so
 * hierarchy_at_level can be called with real level numbers), and the honest
 * summary of the recorded preserve/reconstruct decisions.
 */
export function repositoryOverview(view: IndexView): ToolResult<RepositoryOverview> {
  const { hierarchy, metadata } = view;
  return ok({
    indexDir: view.indexDir,
    projectDirectory: view.projectDirectory,
    repositoryId: hierarchy.repositoryId,
    hierarchyDepth: metadata.hierarchyDepth,
    nodeCount: metadata.nodeCount,
    edgeCount: metadata.edgeCount,
    leafEdgeCount: hierarchy.leafEdges.length,
    crossGroupEdgeCount: metadata.totalCrossGroupEdges,
    averageBranchingFactor: metadata.averageBranchingFactor,
    nodeKindCounts: view.nodeKindCounts,
    perLevel: metadata.perLevel,
    regionDecisions: view.summary,
    structuralQualityBoundary: metadata.structuralQualityBoundary,
    metricWeights: {
      cohesion: metadata.metricWeights.cohesion,
      coupling: metadata.metricWeights.coupling,
      modularity: metadata.metricWeights.modularity ?? null,
    },
    cohesionSquashConstant: metadata.cohesionSquashConstant,
    configuration: metadata.configuration ?? null,
  });
}

// ---------------------------------------------------------------------------
// hierarchy_at_level
// ---------------------------------------------------------------------------

export interface LevelNode {
  id: string;
  parentId: string | null;
  childCount: number;
  /** Count of file-kind descendants (a file counts itself). */
  descendantFileCount: number;
  /** Groups: derived common package prefix of member files; null otherwise. */
  packagePrefix: string | null;
  /** Class and function nodes: the file node declaring it; null otherwise. */
  definedInFile: string | null;
  region: RegionRef | null;
  decision: DecisionBrief | null;
}

export interface HierarchyAtLevel {
  level: number;
  totalAtLevel: number;
  offset: number;
  returned: number;
  truncated: boolean;
  nodes: LevelNode[];
}

export interface HierarchyAtLevelInput {
  level: number;
  offset?: number;
  limit?: number;
}

function levelNodeOf(view: IndexView, node: HierarchyNode): LevelNode {
  const leaf = view.hierarchy.leafAttributes.get(node.id);
  const isGroup = node.kind === "group";
  return {
    id: node.id,
    parentId: node.parentId,
    childCount: node.childIds.length,
    descendantFileCount: view.descendantFileCount.get(node.id) ?? 0,
    packagePrefix: isGroup ? (view.packagePrefixOf.get(node.id) ?? "") : null,
    definedInFile: leaf?.definedInFile ?? null,
    region: regionRefOf(node),
    decision: decisionBriefOf(view, node),
  };
}

/**
 * Level-at-a-time structure: every node at one hierarchy level, canonically
 * ordered and paged. Level 0 is the repository node; level 1 is the top-level
 * architecture. Lets an agent read the tree one slice at a time instead of
 * pulling tens of thousands of nodes.
 */
export function hierarchyAtLevel(
  view: IndexView,
  input: HierarchyAtLevelInput,
): ToolResult<HierarchyAtLevel> {
  const boundsError =
    checkBounds("limit", input.limit, LIMITS.hierarchyNodes.max) ?? checkOffset(input.offset);
  if (boundsError !== null) return fail(boundsError);
  const depth = view.hierarchy.depth;
  if (!Number.isInteger(input.level) || input.level < 0 || input.level > depth) {
    return fail(
      `level ${input.level} is out of range: this hierarchy has levels 0 (repository) to ${depth}. ` +
        `Call repository_overview to see per-level node counts.`,
    );
  }
  const limit = input.limit ?? LIMITS.hierarchyNodes.default;
  const offset = input.offset ?? 0;
  const ids = view.idsByLevel[input.level] ?? [];
  const nodes = ids
    .slice(offset, offset + limit)
    .map((id) => levelNodeOf(view, view.hierarchy.nodes.get(id)!));
  return ok(
    fitPage(nodes.length, (size) => ({
      level: input.level,
      totalAtLevel: ids.length,
      offset,
      returned: size,
      truncated: offset + size < ids.length,
      nodes: nodes.slice(0, size),
    })),
  );
}

// ---------------------------------------------------------------------------
// find_node
// ---------------------------------------------------------------------------

export type MatchedField = "id" | "packagePath" | "directoryPath" | "packagePrefix" | "regionId";

export interface FoundNode {
  id: string;
  level: number;
  /** The first field (in the fixed order id, packagePath, directoryPath, packagePrefix, regionId) that matched. */
  matchedOn: MatchedField;
  /** Groups without a region only: derived display name, null when none. */
  name?: string | null;
  /** Class and function nodes: the file node declaring it; null otherwise. */
  definedInFile: string | null;
  region: RegionRef | null;
}

export interface FindNodeResult {
  query: string;
  totalMatches: number;
  offset: number;
  returned: number;
  truncated: boolean;
  matches: FoundNode[];
}

export interface FindNodeInput {
  query: string;
  kind?: NodeKind;
  offset?: number;
  limit?: number;
}

/**
 * The bridge from names an agent knows (file paths, class names, package
 * names) to the node ids every other tool takes. Case-insensitive substring
 * match; exact id matches rank first, then id substrings, then attribute
 * matches; ties break on ascending id, so results are deterministic.
 */
export function findNode(view: IndexView, input: FindNodeInput): ToolResult<FindNodeResult> {
  const boundsError =
    checkBounds("limit", input.limit, LIMITS.findMatches.max) ?? checkOffset(input.offset);
  if (boundsError !== null) return fail(boundsError);
  const query = input.query.trim();
  if (query.length === 0) return fail("query must be a non-empty string");
  const limit = input.limit ?? LIMITS.findMatches.default;
  const offset = input.offset ?? 0;
  const needle = query.toLowerCase();

  const scored: Array<{ rank: number; node: HierarchyNode; matchedOn: MatchedField }> = [];
  for (const node of view.hierarchy.nodes.values()) {
    if (input.kind !== undefined && node.kind !== input.kind) continue;
    const leaf = view.hierarchy.leafAttributes.get(node.id);
    const fields: Array<[MatchedField, string | undefined]> = [
      ["id", node.id],
      ["packagePath", leaf?.packagePath],
      ["directoryPath", leaf?.directoryPath],
      ["packagePrefix", node.kind === "group" ? view.packagePrefixOf.get(node.id) : undefined],
      ["regionId", node.regionId],
    ];
    for (const [matchedOn, value] of fields) {
      if (value === undefined || value.length === 0) continue;
      const haystack = value.toLowerCase();
      if (!haystack.includes(needle)) continue;
      const rank = matchedOn === "id" ? (haystack === needle ? 0 : 1) : 2;
      scored.push({ rank, node, matchedOn });
      break;
    }
  }
  scored.sort((a, b) => a.rank - b.rank || compareIds(a.node.id, b.node.id));

  const matches = scored.slice(offset, offset + limit).map(({ node, matchedOn }): FoundNode => ({
    id: node.id,
    level: node.level,
    matchedOn,
    ...(node.kind === "group" && node.regionId === undefined
      ? { name: displayNameOf(view, node) }
      : {}),
    definedInFile: view.hierarchy.leafAttributes.get(node.id)?.definedInFile ?? null,
    region: regionRefOf(node),
  }));
  return ok(
    fitPage(matches.length, (size) => ({
      query,
      totalMatches: scored.length,
      offset,
      returned: size,
      truncated: offset + size < scored.length,
      matches: matches.slice(0, size),
    })),
  );
}

// ---------------------------------------------------------------------------
// node_details
// ---------------------------------------------------------------------------

export interface LeafEdgeOut {
  target: string;
  /** The file declaring the target class: where to read it. */
  definedInFile: string | null;
  importFrequency: number;
  methodCallFrequency: number;
  sharedTypeCount: number;
  strength: number;
}

export interface LeafEdgeIn {
  source: string;
  importFrequency: number;
  methodCallFrequency: number;
  sharedTypeCount: number;
  strength: number;
}

/** Cross-group edges join groups of one level: the queried node's. */
export interface GroupEdgeOut {
  target: string;
  weight: number;
}

export interface GroupEdgeIn {
  source: string;
  weight: number;
}

export interface NodeDetails {
  id: string;
  level: number;
  /** Root-first: repository down to the direct parent, one per level. */
  ancestors: NodeRef[];
  childCount: number;
  childrenTruncated: boolean;
  children: NodeRef[];
  descendantFileCount: number;
  packagePrefix: string | null;
  packagePath: string | null;
  definedInFile: string | null;
  region: RegionRef | null;
  /** Full recorded decision for a group with region provenance; null otherwise. */
  decision: DecisionRecord | null;
  /** Edges skipped in each direction, and the most any direction returned here. */
  edgeOffset: number;
  edgesReturned: number;
  /** Direct leaf dependency edges (file/class/function nodes); null on group/repository nodes. */
  dependencies: { total: number; truncated: boolean; edges: LeafEdgeOut[] } | null;
  dependents: { total: number; truncated: boolean; edges: LeafEdgeIn[] } | null;
  /** Aggregated same-level cross-group edges (group nodes); null on other kinds. */
  groupDependencies: { total: number; truncated: boolean; edges: GroupEdgeOut[] } | null;
  groupDependents: { total: number; truncated: boolean; edges: GroupEdgeIn[] } | null;
}

export interface NodeDetailsInput {
  nodeId: string;
  edgeOffset?: number;
  edgeLimit?: number;
}

/**
 * Everything the index records about one node: its place in the hierarchy,
 * leaf attributes, engine-recorded region provenance, the joined decision (for
 * groups), and its direct one-hop edges in both directions - the surface's
 * answer to "what does X depend on / who depends on X" (blast_radius answers
 * the transitive version, in the dependents direction only).
 */
export function nodeDetails(view: IndexView, input: NodeDetailsInput): ToolResult<NodeDetails> {
  const boundsError =
    checkBounds("edgeLimit", input.edgeLimit, LIMITS.detailEdges.max) ??
    checkOffset(input.edgeOffset, "edgeOffset");
  if (boundsError !== null) return fail(boundsError);
  const found = lookUp(view, input.nodeId);
  if (!found.ok) return found;
  const node = found.value;
  const edgeLimit = input.edgeLimit ?? LIMITS.detailEdges.default;
  const edgeOffset = input.edgeOffset ?? 0;

  const ancestors: NodeRef[] = [];
  let cursor = node.parentId !== null ? view.hierarchy.nodes.get(node.parentId) : undefined;
  while (cursor !== undefined) {
    ancestors.push(nodeRefOf(view, cursor));
    cursor = cursor.parentId !== null ? view.hierarchy.nodes.get(cursor.parentId) : undefined;
  }
  ancestors.reverse();

  const children = node.childIds
    .slice(0, LIMITS.detailChildren.max)
    .map((childId) => nodeRefOf(view, view.hierarchy.nodes.get(childId)!));

  const leaf = view.hierarchy.leafAttributes.get(node.id);
  const isLeafKind = node.kind === "file" || node.kind === "class" || node.kind === "function";
  const isGroup = node.kind === "group";

  const outgoing = isLeafKind ? (view.dependenciesOf.get(node.id) ?? []) : [];
  const incoming = isLeafKind ? (view.dependentsOf.get(node.id) ?? []) : [];
  const groupOutgoing = isGroup ? (view.groupDependenciesOf.get(node.id) ?? []) : [];
  const groupIncoming = isGroup ? (view.groupDependentsOf.get(node.id) ?? []) : [];
  const longest = Math.max(
    outgoing.length,
    incoming.length,
    groupOutgoing.length,
    groupIncoming.length,
  );

  const fullDecision =
    isGroup && node.regionId !== undefined
      ? view.decisionsByRegion.get(node.regionId)
      : undefined;

  const resultOf = (size: number): NodeDetails => {
    const channel = <E, O>(edges: readonly E[], outOf: (edge: E) => O) => {
      const page = edges.slice(edgeOffset, edgeOffset + size).map(outOf);
      return { total: edges.length, truncated: edgeOffset + page.length < edges.length, edges: page };
    };
    const leafStrengths = (edge: (typeof outgoing)[number]) => ({
      importFrequency: edge.importFrequency,
      methodCallFrequency: edge.methodCallFrequency,
      sharedTypeCount: edge.sharedTypeCount,
      strength: edge.strength,
    });
    return {
      id: node.id,
      level: node.level,
      ancestors,
      childCount: node.childIds.length,
      childrenTruncated: children.length < node.childIds.length,
      children,
      descendantFileCount: view.descendantFileCount.get(node.id) ?? 0,
      packagePrefix: isGroup ? (view.packagePrefixOf.get(node.id) ?? "") : null,
      packagePath: leaf?.packagePath ?? null,
      definedInFile: leaf?.definedInFile ?? null,
      region: regionRefOf(node),
      decision: fullDecision !== undefined ? decisionRecordOf(view, fullDecision) : null,
      edgeOffset,
      edgesReturned: size,
      dependencies: isLeafKind
        ? channel(outgoing, (edge) => ({
            target: edge.target,
            definedInFile: view.hierarchy.leafAttributes.get(edge.target)?.definedInFile ?? null,
            ...leafStrengths(edge),
          }))
        : null,
      dependents: isLeafKind
        ? channel(incoming, (edge) => ({ source: edge.source, ...leafStrengths(edge) }))
        : null,
      groupDependencies: isGroup
        ? channel(groupOutgoing, (edge) => ({ target: edge.target, weight: edge.weight }))
        : null,
      groupDependents: isGroup
        ? channel(groupIncoming, (edge) => ({ source: edge.source, weight: edge.weight }))
        : null,
    };
  };
  return ok(fitPage(Math.max(0, Math.min(edgeLimit, longest - edgeOffset)), resultOf));
}

// ---------------------------------------------------------------------------
// blast_radius
// ---------------------------------------------------------------------------

/** A group holding affected files: the nearest group above each of them. */
export interface AffectedGroup extends NodeRef {
  files: number;
}

/** One affected file with what it records using, for `detail: "full"`. */
export interface AffectedFile {
  /** The file's path: its id without "file:", which node_details and blast_radius accept. */
  path: string;
  /** 1 = uses a class of the queried node directly. */
  depth: number;
  importFrequency: number;
  methodCallFrequency: number;
  sharedTypeCount: number;
  /** The classes it uses on the way back; left out when only the queried class could be meant. */
  via?: string[];
}

export interface BlastRadiusResult {
  nodeId: string;
  /** A queried class: the file declaring it. */
  definedInFile?: string;
  depth: number;
  affectedFileCount: number;
  /** Affected file count per depth, nearest first; they sum to affectedFileCount. */
  filesByDepth: number[];
  /** Files further away than `depth` exist. */
  moreBeyondDepth: boolean;
  groupCount: number;
  /** Full detail only. Most affected files first. */
  groups?: AffectedGroup[];
  groupsTruncated?: boolean;
  /** Entries skipped in each list, and the most any list returned here. */
  offset: number;
  returned: number;
  /** Nearest first, then most referenced. Paths for a summary, records for full detail. */
  files: Array<string | AffectedFile>;
  truncated: boolean;
}

export interface BlastRadiusInput {
  nodeId: string;
  depth?: number;
  detail?: "summary" | "full";
  offset?: number;
  limit?: number;
}

/** The files and classes a node covers: what changing it changes. */
function coveredBy(view: IndexView, node: HierarchyNode): { files: Set<string>; classes: string[] } {
  if (node.kind === "class") {
    const file = view.hierarchy.leafAttributes.get(node.id)?.definedInFile;
    return { files: new Set(file === undefined ? [] : [file]), classes: [node.id] };
  }
  const files = new Set<string>();
  const stack = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.kind === "file") files.add(current.id);
    else for (const childId of current.childIds) stack.push(view.hierarchy.nodes.get(childId)!);
  }
  return { files, classes: [...files].flatMap((file) => view.classesByFile.get(file) ?? []) };
}

interface Reached {
  id: string;
  depth: number;
  importFrequency: number;
  methodCallFrequency: number;
  sharedTypeCount: number;
  strength: number;
  via: string[];
}

/** The files using any of `classes` that are not in `seen`, with their summed recorded signals. */
function usersOf(view: IndexView, classes: readonly string[], seen: ReadonlySet<string>, depth: number): Reached[] {
  const found = new Map<string, Reached>();
  for (const target of classes) {
    for (const edge of view.dependentsOf.get(target) ?? []) {
      if (seen.has(edge.source)) continue;
      let entry = found.get(edge.source);
      if (entry === undefined) {
        entry = {
          id: edge.source,
          depth,
          importFrequency: 0,
          methodCallFrequency: 0,
          sharedTypeCount: 0,
          strength: 0,
          via: [],
        };
        found.set(edge.source, entry);
      }
      entry.importFrequency += edge.importFrequency;
      entry.methodCallFrequency += edge.methodCallFrequency;
      entry.sharedTypeCount += edge.sharedTypeCount;
      entry.strength += edge.strength;
      entry.via.push(target);
    }
  }
  return [...found.values()].sort((a, b) => b.strength - a.strength || compareIds(a.id, b.id));
}

/** A file id as short as the other tools accept it. */
function pathOf(fileId: string): string {
  return fileId.startsWith("file:") ? fileId.slice("file:".length) : fileId;
}

function nearestGroupOf(view: IndexView, id: string): HierarchyNode | undefined {
  let cursor = view.hierarchy.nodes.get(id);
  while (cursor !== undefined && cursor.kind !== "group") {
    cursor = cursor.parentId !== null ? view.hierarchy.nodes.get(cursor.parentId) : undefined;
  }
  return cursor;
}

/**
 * Change-impact scoping: the files with a recorded dependency on a node, by a
 * walk back over the recorded edges. Depth 1 is the files using a class of the
 * node. Each further depth takes the classes those files declare and finds
 * their users: an upper bound, since a use need not carry a change onwards.
 */
export function blastRadius(view: IndexView, input: BlastRadiusInput): ToolResult<BlastRadiusResult> {
  const boundsError =
    checkBounds("limit", input.limit, LIMITS.blastNodes.max) ??
    checkBounds("depth", input.depth, LIMITS.blastDepth.max) ??
    checkOffset(input.offset);
  if (boundsError !== null) return fail(boundsError);
  const found = lookUp(view, input.nodeId);
  if (!found.ok) return found;
  const node = found.value;
  const nodeId = node.id;
  const declaredIn = view.hierarchy.leafAttributes.get(node.id)?.definedInFile;
  if (node.kind === "function") {
    return fail(
      `dependencies are recorded on classes, not functions, so nothing can be said about "${nodeId}" ` +
        `alone. Ask about the class declaring it, or about its file "${declaredIn}".`,
    );
  }
  const full = input.detail === "full";
  const depth = input.depth ?? LIMITS.blastDepth.default;
  const limit = input.limit ?? (full ? LIMITS.blastNodes.fullDefault : LIMITS.blastNodes.default);
  const offset = input.offset ?? 0;

  const covered = coveredBy(view, node);
  const seen = new Set<string>(covered.files);
  const reached: Reached[] = [];
  const filesByDepth: number[] = [];
  let frontier = covered.classes;
  let moreBeyondDepth = false;
  for (let level = 1; frontier.length > 0; level++) {
    const users = usersOf(view, frontier, seen, level);
    if (users.length === 0) break;
    if (level > depth) {
      moreBeyondDepth = true;
      break;
    }
    for (const user of users) {
      seen.add(user.id);
      reached.push(user);
    }
    filesByDepth.push(users.length);
    frontier = users.flatMap((user) => view.classesByFile.get(user.id) ?? []);
  }

  const filesPerGroup = new Map<string, { node: HierarchyNode; files: number }>();
  for (const file of reached) {
    const group = nearestGroupOf(view, file.id);
    if (group === undefined) continue;
    const entry = filesPerGroup.get(group.id);
    if (entry === undefined) filesPerGroup.set(group.id, { node: group, files: 1 });
    else entry.files++;
  }
  const ranked = [...filesPerGroup.values()].sort(
    (a, b) => b.files - a.files || compareIds(a.node.id, b.node.id),
  );

  // The roll-up is as long as a good part of the file list, so only full detail carries it.
  const groups = full
    ? ranked.slice(offset, offset + limit).map((entry) => ({ ...nodeRefOf(view, entry.node), files: entry.files }))
    : [];
  const onlyOneTarget = node.kind === "class";
  const files = reached.slice(offset, offset + limit).map((file): string | AffectedFile => {
    const path = pathOf(file.id);
    if (!full) return path;
    const { id: _id, strength: _ranking, via, ...signals } = file;
    const record = { path, ...signals };
    return onlyOneTarget && file.depth === 1 ? record : { ...record, via: [...via].sort(compareIds) };
  });

  return ok(
    fitPage(Math.max(files.length, groups.length), (size) => {
      const filePage = files.slice(0, size);
      const groupPage = groups.slice(0, size);
      return {
        nodeId,
        ...(node.kind === "class" && declaredIn !== undefined ? { definedInFile: declaredIn } : {}),
        depth,
        affectedFileCount: reached.length,
        filesByDepth,
        moreBeyondDepth,
        groupCount: ranked.length,
        ...(full ? { groups: groupPage, groupsTruncated: offset + groupPage.length < ranked.length } : {}),
        offset,
        returned: size,
        files: filePage,
        truncated: offset + filePage.length < reached.length,
      };
    }),
  );
}

// ---------------------------------------------------------------------------
// region_decisions
// ---------------------------------------------------------------------------

export interface RegionDecisionsResult {
  structuralQualityBoundary: number;
  metricWeights: { cohesion: number; coupling: number; modularity: number | null };
  cohesionSquashConstant: number;
  /** Recorded community-detection seed; null when the index predates configuration. */
  communityDetectionSeed: number | null;
  /** Summary over ALL recorded decisions, regardless of the filters below. */
  summary: DecisionSummary;
  totalMatching: number;
  offset: number;
  returned: number;
  truncated: boolean;
  regions: DecisionRecord[];
}

export interface RegionDecisionsInput {
  action?: "preserve" | "reconstruct";
  /** true = assessed regions only; false = unassessed only; absent = all. */
  assessed?: boolean;
  regionId?: string;
  /** Return only the decision that produced this group node (exact Gap 12 join). */
  groupId?: string;
  offset?: number;
  limit?: number;
}

/**
 * The recorded per-region preserve/reconstruct decisions - the audit trail of
 * the adaptive grouping, with structural-quality score, cohesion/coupling,
 * confidence, and the group nodes each decision produced. What an agent does
 * with it: calibrate trust in authored package boundaries (preserved,
 * high-score regions are boundaries worth respecting; reconstructed regions
 * flag packages whose structure did not hold), and explain why the hierarchy
 * groups files the way it does.
 */
export function regionDecisions(
  view: IndexView,
  input: RegionDecisionsInput,
): ToolResult<RegionDecisionsResult> {
  const boundsError =
    checkBounds("limit", input.limit, LIMITS.regionDecisions.max) ?? checkOffset(input.offset);
  if (boundsError !== null) return fail(boundsError);
  const limit = input.limit ?? LIMITS.regionDecisions.default;
  const offset = input.offset ?? 0;

  let candidates = view.decisionsSorted;

  if (input.regionId !== undefined) {
    const match = view.decisionsByRegion.get(input.regionId);
    if (match === undefined) {
      return fail(
        `unknown regionId: "${input.regionId}". Region ids look like "pkg:com.example.orders" or ` +
          `"dir:src/orders"; list them with region_decisions (no filters) or find them on group nodes ` +
          `via node_details.`,
      );
    }
    candidates = [match];
  }

  if (input.groupId !== undefined) {
    const groupNode = view.hierarchy.nodes.get(input.groupId);
    if (groupNode === undefined) {
      return fail(`node not found: "${input.groupId}". ${ID_SHAPE_HINT}`);
    }
    if (groupNode.kind !== "group") {
      return fail(
        `"${input.groupId}" is a ${groupNode.kind} node, not a group. Only group nodes join to region decisions.`,
      );
    }
    if (groupNode.regionId === undefined) {
      return fail(
        `group "${input.groupId}" carries no region provenance: it is either a repository fan-out ` +
          `wrapper (belongs to no region by construction) or the index predates provenance emission ` +
          `(Gap 12). No decision maps to it.`,
      );
    }
    const regionId = groupNode.regionId;
    candidates = candidates.filter((decision) => decision.regionId === regionId);
  }

  if (input.action !== undefined) {
    candidates = candidates.filter((decision) => decision.action === input.action);
  }
  if (input.assessed !== undefined) {
    candidates = candidates.filter((decision) => isAssessed(decision) === input.assessed);
  }

  const records = candidates
    .slice(offset, offset + limit)
    .map((decision) => decisionRecordOf(view, decision));
  const resultOf = (size: number): RegionDecisionsResult => ({
    structuralQualityBoundary: view.metadata.structuralQualityBoundary,
    metricWeights: {
      cohesion: view.metadata.metricWeights.cohesion,
      coupling: view.metadata.metricWeights.coupling,
      modularity: view.metadata.metricWeights.modularity ?? null,
    },
    cohesionSquashConstant: view.metadata.cohesionSquashConstant,
    communityDetectionSeed: view.metadata.configuration?.communityDetectionSeed ?? null,
    summary: view.summary,
    totalMatching: candidates.length,
    offset,
    returned: size,
    truncated: offset + size < candidates.length,
    regions: records.slice(0, size),
  });
  return ok(fitPage(records.length, resultOf));
}
