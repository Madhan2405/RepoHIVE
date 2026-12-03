/**
 * Types a file names only inside an expression, where no declared type position
 * or import records them: a class literal in an annotation argument, and the
 * class a constant is read from (`Type.VALUE`).
 *
 * Each name becomes a `type-mention` reference, which the stitcher resolves like
 * any other and turns into a dependency only where nothing else records one.
 * Names of types the file declares itself are left out, so a member type or a
 * type parameter is never read as another file's class of the same name. In
 * `a.b.c`, the type is taken to end at the first segment that starts with a
 * capital, and a name the file declares as a variable anywhere is never one.
 */

import type { NodeId } from "@repohive/shared";
import type { Node } from "web-tree-sitter";

import { rawNameOf } from "./spring-wiring.js";
import type { RawReference } from "./types.js";

export const DECLARATIONS: ReadonlySet<string> = new Set([
  "class_declaration",
  "interface_declaration",
  "enum_declaration",
  "record_declaration",
  "annotation_type_declaration",
]);

const named = (node: Node): Node[] => node.namedChildren.filter((child): child is Node => child !== null);

/** The descendants of `node` of the given types, found without handing every node to JavaScript. */
function descendants(node: Node, types: readonly string[]): Node[] {
  return node.descendantsOfType([...types]).filter((found): found is Node => found !== null);
}

/** The names of the types and type parameters a file declares; `nested` leaves out its top-level types. */
export function declaredTypeNames(root: Node, which: "all" | "nested"): Set<string> {
  const names = new Set<string>();
  for (const node of descendants(root, [...DECLARATIONS, "type_parameter"])) {
    if (node.type === "type_parameter") {
      const name = named(node).find((child) => child.type === "type_identifier" || child.type === "identifier");
      if (name !== undefined) names.add(name.text);
    } else if (which === "all" || node.parent?.type !== "program") {
      const name = node.childForFieldName("name");
      if (name !== null) names.add(name.text);
    }
  }
  return names;
}

/** `a.b.C` of `a.b.C.D`: the segments up to the first capitalised one; null when there is none. */
function outerType(segments: readonly string[]): string | null {
  const end = segments.findIndex((segment) => /^\p{Lu}/u.test(segment));
  return end === -1 ? null : segments.slice(0, end + 1).join(".");
}

/** The class a class literal names, the outer one for a member type; null if it names no class. */
function literalName(literal: Node): string | null {
  let type: Node | null | undefined = named(literal)[0];
  while (type?.type === "array_type") type = type.childForFieldName("element");
  const name = type === null || type === undefined ? null : rawNameOf(type);
  return name === null ? null : (outerType(name.split(".")) ?? name);
}

/** `["a", "B", "C"]` for the field access `a.B.C`; null for anything but a chain of names. */
function chainOf(node: Node | null): string[] | null {
  if (node?.type === "identifier") return [node.text];
  if (node?.type !== "field_access") return null;
  const field = node.childForFieldName("field");
  if (field?.type !== "identifier") return null;
  const chain = chainOf(node.childForFieldName("object"));
  chain?.push(field.text);
  return chain;
}

/** The type a field access reads from, if its chain names one. */
function accessedType(access: Node): string | null {
  const chain = chainOf(access);
  // The last segment is what is read, so the type must end before it.
  return chain === null ? null : outerType(chain.slice(0, -1));
}

/** Declarations whose `name` field is a variable. */
const NAMED_VARIABLES = [
  "variable_declarator",
  "formal_parameter",
  "catch_formal_parameter",
  "enhanced_for_statement",
  "resource",
  "instanceof_expression",
  "enum_constant",
];

/** Every name the file declares as a variable. */
function variableNames(root: Node): Set<string> {
  const names: Array<Node | null> = [];
  for (const node of descendants(root, NAMED_VARIABLES)) names.push(node.childForFieldName("name"));
  for (const node of descendants(root, ["type_pattern", "record_pattern_component"])) names.push(...named(node));
  for (const node of descendants(root, ["lambda_expression"])) {
    const parameters = node.childForFieldName("parameters");
    if (parameters?.type === "identifier") names.push(parameters);
    else if (parameters?.type === "inferred_parameters") names.push(...named(parameters));
  }
  return new Set(names.filter((name) => name?.type === "identifier").map((name) => (name as Node).text));
}

function isAnnotationArgument(node: Node): boolean {
  for (let above = node.parent; above !== null; above = above.parent) {
    if (above.type === "annotation_argument_list") return true;
  }
  return false;
}

/** The file's type mentions, one per name: class literals first, then what constants are read from. */
export function collectTypeMentions(root: Node, fileId: NodeId): RawReference[] {
  const names = new Set<string>();
  for (const literal of descendants(root, ["class_literal"])) {
    const name = isAnnotationArgument(literal) ? literalName(literal) : null;
    if (name !== null) names.add(name);
  }
  const first = (name: string): string => name.split(".")[0] as string;
  /** Names read from, which a variable of the same name would explain instead. */
  const readFrom: string[] = [];
  for (const access of descendants(root, ["field_access"])) {
    const name = accessedType(access);
    if (name !== null) readFrom.push(name);
  }
  if (readFrom.length > 0) {
    const variables = variableNames(root);
    for (const name of readFrom) if (!variables.has(first(name))) names.add(name);
  }
  if (names.size === 0) return [];

  const declared = declaredTypeNames(root, "all");
  return [...names]
    .filter((name) => !declared.has(first(name)))
    .map((name) => ({ fromNodeId: fileId, targetName: name, kind: "type-mention" }));
}
