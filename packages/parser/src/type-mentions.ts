/**
 * Types a file names only inside an expression, where no declared type position
 * or import records them: a class literal in an annotation argument.
 *
 * Each name becomes a `type-mention` reference, which the stitcher resolves like
 * any other and turns into a dependency only where nothing else records one.
 * Names of types the file declares itself are left out, so a member type or a
 * type parameter is never read as another file's class of the same name.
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

/** The file's type mentions, one per name, in the order first met. */
export function collectTypeMentions(root: Node, fileId: NodeId): RawReference[] {
  const names = new Set<string>();
  const walk = (node: Node, inAnnotation: boolean): void => {
    if (inAnnotation && node.type === "class_literal") {
      const name = literalName(node);
      if (name !== null) names.add(name);
      return;
    }
    const inside = inAnnotation || node.type === "annotation_argument_list";
    for (const child of named(node)) walk(child, inside);
  };
  walk(root, false);
  if (names.size === 0) return [];

  const declared = declaredTypeNames(root, "all");
  return [...names]
    .filter((name) => !declared.has(name.split(".")[0] as string))
    .map((name) => ({ fromNodeId: fileId, targetName: name, kind: "type-mention" }));
}
