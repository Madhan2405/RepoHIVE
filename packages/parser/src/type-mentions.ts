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

/** The names of the types and type parameters a file declares; `nested` leaves out its top-level types. */
export function declaredTypeNames(root: Node, which: "all" | "nested"): Set<string> {
  const names = new Set<string>();
  const walk = (node: Node, inside: boolean): void => {
    const declares = DECLARATIONS.has(node.type);
    if (declares && (inside || which === "all")) {
      const name = node.childForFieldName("name");
      if (name !== null) names.add(name.text);
    }
    if (node.type === "type_parameter") {
      const name = named(node).find((child) => child.type === "type_identifier" || child.type === "identifier");
      if (name !== undefined) names.add(name.text);
    }
    for (const child of named(node)) walk(child, inside || declares);
  };
  walk(root, false);
  return names;
}

/** The class name a class literal names, if it names a class. */
function literalName(literal: Node): string | null {
  let type: Node | null | undefined = named(literal)[0];
  while (type?.type === "array_type") type = type.childForFieldName("element");
  return type === null || type === undefined ? null : rawNameOf(type);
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
  if (chain === null) return null;
  const end = chain.findIndex((segment) => /^\p{Lu}/u.test(segment));
  // The capitalised segment must have something read from it.
  return end === -1 || end === chain.length - 1 ? null : chain.slice(0, end + 1).join(".");
}

/** Declarations whose `name` field is a variable. */
const VARIABLES = new Set([
  "variable_declarator",
  "formal_parameter",
  "catch_formal_parameter",
  "enhanced_for_statement",
  "resource",
  "instanceof_expression",
  "enum_constant",
]);

/** The names `node` declares as variables. */
function variablesOf(node: Node): Node[] {
  if (VARIABLES.has(node.type)) {
    const name = node.childForFieldName("name");
    return name === null ? [] : [name];
  }
  if (node.type === "type_pattern" || node.type === "record_pattern_component") return named(node);
  if (node.type !== "lambda_expression") return [];
  const parameters = node.childForFieldName("parameters");
  if (parameters?.type === "identifier") return [parameters];
  return parameters?.type === "inferred_parameters" ? named(parameters) : [];
}

/** The file's type mentions, one per name, in the order first met. */
export function collectTypeMentions(root: Node, fileId: NodeId): RawReference[] {
  const names = new Set<string>();
  /** Names read from, which a variable of the same name would explain instead. */
  const readFrom = new Set<string>();
  const variables = new Set<string>();
  const walk = (node: Node, inAnnotation: boolean): void => {
    if (inAnnotation && node.type === "class_literal") {
      const name = literalName(node);
      if (name !== null) names.add(name);
      return;
    }
    if (node.type === "field_access") {
      const name = accessedType(node);
      if (name !== null) readFrom.add(name);
    }
    for (const name of variablesOf(node)) if (name.type === "identifier") variables.add(name.text);
    const inside = inAnnotation || node.type === "annotation_argument_list";
    for (const child of named(node)) walk(child, inside);
  };
  walk(root, false);
  const first = (name: string): string => name.split(".")[0] as string;
  for (const name of readFrom) if (!variables.has(first(name))) names.add(name);
  if (names.size === 0) return [];

  const declared = declaredTypeNames(root, "all");
  return [...names]
    .filter((name) => !declared.has(first(name)))
    .map((name) => ({ fromNodeId: fileId, targetName: name, kind: "type-mention" }));
}
