/**
 * Fields used through inheritance as dependency edges.
 *
 * A class that calls through a field its superclass declares names neither the
 * field's type nor, where the field is injected, the class that runs, so syntax
 * records no dependency for the file that does the calling. This module adds one
 * edge from that file to each, for the fields the class actually uses.
 *
 * Three steps, because finding the field needs the whole project:
 * 1. {@link collectClassFields} reads each class's fields and the names it uses
 *    that could be inherited ones (in the extraction worker);
 * 2. {@link resolveFieldNames} turns type names into node ids (same worker);
 * 3. {@link inheritedFieldEdges} walks each class's superclasses (main thread).
 *    Its result depends only on the set of facts, never on their order.
 *
 * It prefers missing an edge to inventing one. A name declared anywhere in a
 * member as a local or parameter is not read as the field there; anonymous,
 * local and enum-constant bodies are not read at all; a member class sees only
 * its own superclasses, not the enclosing class's; a superclass outside the
 * project ends the search. A private field, or a package-private one reached
 * from another package, is not inherited and hides any above it.
 */

import type { DependencyEdge, NodeId } from "@repohive/shared";
import type { Node } from "web-tree-sitter";

import {
  addedEdges,
  annotationsOf,
  forEachNamedType,
  hasModifier,
  inCanonicalOrder,
  injectedType,
  INJECTING,
  qualifierOf,
  rawNameOf,
  type Injector,
} from "./spring-wiring.js";

/** One declared field. `T` is a type name, then a node id. */
export interface FieldFact<T = string> {
  name: string;
  /** The declared type, the element type for a collection; null when it names no class. */
  type: T | null;
  many: boolean;
  access: "private" | "package" | "open";
  /** Set when the field is annotated for injection. */
  injected: { qualifier: string | null; byMember: boolean } | null;
}

/** What one class contributes. */
export interface ClassFields<T = string> {
  classId: NodeId;
  fileId: NodeId;
  packagePath: string;
  superclass: T | null;
  fields: Array<FieldFact<T>>;
  /** Names used as variables that no local, parameter or own field accounts for. Sorted. */
  inherited: string[];
}

const DECLARATIONS = new Set([
  "class_declaration",
  "interface_declaration",
  "enum_declaration",
  "record_declaration",
  "annotation_type_declaration",
]);

/** Subtrees that hold no use this module reads. */
const UNREAD = new Set([...DECLARATIONS, "class_body", "annotation", "marker_annotation"]);

const named = (node: Node): Node[] => node.namedChildren.filter((child): child is Node => child !== null);

interface Uses {
  /** Names the member declares as locals or parameters. */
  declared: Set<string>;
  /** Bare names used as variables. */
  bare: Set<string>;
  /** Names used as `this.name`, which no local can shadow. */
  ofThis: Set<string>;
  /** Names used as `super.name`, which not even an own field can. */
  ofSuper: Set<string>;
}

/** Record what `node` declares and which variables it names. */
function readUses(node: Node, uses: Uses): void {
  if (UNREAD.has(node.type)) return;
  const field = (name: string): Node | null => node.childForFieldName(name);
  const read = (child: Node | null): void => {
    if (child !== null) readUses(child, uses);
  };
  const declare = (child: Node | null): void => {
    if (child?.type === "identifier") uses.declared.add(child.text);
  };
  /** Read every named child but the one in field `name`. */
  const readBut = (name: string): void => {
    const skipped = field(name)?.id;
    for (const child of named(node)) if (child.id !== skipped) readUses(child, uses);
  };
  switch (node.type) {
    case "identifier":
      uses.bare.add(node.text);
      return;
    case "field_access": {
      const object = field("object");
      const name = field("field");
      if (object?.type === "this" || object?.type === "super") {
        if (name?.type === "identifier") (object.type === "this" ? uses.ofThis : uses.ofSuper).add(name.text);
      } else if (name?.type !== "this") {
        read(object);
      }
      return;
    }
    case "method_invocation":
    case "method_declaration":
    case "constructor_declaration":
      readBut("name");
      return;
    case "variable_declarator":
    case "formal_parameter":
    case "catch_formal_parameter":
    case "enhanced_for_statement":
      declare(field("name"));
      readBut("name");
      return;
    case "resource":
      if (field("name") === null) break;
      declare(field("name"));
      readBut("name");
      return;
    case "instanceof_expression":
      declare(field("name"));
      readBut("name");
      return;
    case "type_pattern":
    case "record_pattern_component":
      for (const child of named(node)) declare(child);
      return;
    case "record_pattern":
      for (const child of named(node)) if (child.type !== "identifier") readUses(child, uses);
      return;
    case "lambda_expression": {
      const parameters = field("parameters");
      if (parameters?.type === "identifier") declare(parameters);
      else if (parameters?.type === "inferred_parameters") for (const child of named(parameters)) declare(child);
      else read(parameters);
      read(field("body"));
      return;
    }
    case "method_reference": {
      const first = named(node)[0];
      if (first !== undefined) readUses(first, uses);
      return;
    }
    case "labeled_statement":
      for (const child of named(node)) if (child.type !== "identifier") readUses(child, uses);
      return;
    case "break_statement":
    case "continue_statement":
      return;
    case "switch_label":
      // A bare name here is an enum constant.
      for (const child of named(node)) if (child.type !== "identifier") readUses(child, uses);
      return;
  }
  for (const child of named(node)) readUses(child, uses);
}

/** The names of every type and type parameter a file declares: not the project's top-level classes. */
function localTypeNames(root: Node): Set<string> {
  const names = new Set<string>();
  const walk = (node: Node, nested: boolean): void => {
    const declares = DECLARATIONS.has(node.type);
    if (declares && nested) {
      const name = node.childForFieldName("name");
      if (name !== null) names.add(name.text);
    }
    if (node.type === "type_parameter") {
      const name = named(node).find((child) => child.type === "type_identifier" || child.type === "identifier");
      if (name !== undefined) names.add(name.text);
    }
    for (const child of named(node)) walk(child, nested || declares);
  };
  walk(root, false);
  return names;
}

function superclassOf(declaration: Node): string | null {
  const clause = named(declaration).find((child) => child.type === "superclass");
  const type = clause === undefined ? undefined : named(clause)[0];
  return type === undefined ? null : rawNameOf(type);
}

function fieldsOf(members: readonly Node[], local: ReadonlySet<string>): FieldFact[] {
  const fields: FieldFact[] = [];
  for (const member of members) {
    if (member.type !== "field_declaration") continue;
    const declared = member.childForFieldName("type");
    const injected = declared === null ? null : injectedType(declared);
    const type = injected === null || local.has(injected.type) ? null : injected.type;
    const annotations = annotationsOf(member);
    const injecting =
      !hasModifier(member, "static") && annotations.some((annotation) => INJECTING.has(annotation.name));
    const access = hasModifier(member, "private")
      ? "private"
      : hasModifier(member, "public") || hasModifier(member, "protected")
        ? "open"
        : "package";
    for (const declarator of named(member)) {
      const name = declarator.type === "variable_declarator" ? declarator.childForFieldName("name") : null;
      if (name === null) continue;
      fields.push({
        name: name.text,
        type,
        many: injected?.many ?? false,
        access,
        injected: injecting
          ? { qualifier: qualifierOf(annotations), byMember: annotations.some((a) => a.name === "Resource") }
          : null,
      });
    }
  }
  return fields;
}

function inheritedNames(members: readonly Node[], own: ReadonlySet<string>): string[] {
  const names = new Set<string>();
  for (const member of members) {
    if (DECLARATIONS.has(member.type)) continue;
    const uses: Uses = { declared: new Set(), bare: new Set(), ofThis: new Set(), ofSuper: new Set() };
    readUses(member, uses);
    for (const name of uses.bare) if (!uses.declared.has(name) && !own.has(name)) names.add(name);
    for (const name of uses.ofThis) if (!own.has(name)) names.add(name);
    for (const name of uses.ofSuper) names.add(name);
  }
  return [...names].sort();
}

/** The field facts of a file's named classes: what they declare, and what they may inherit. */
export function collectClassFields(root: Node, packagePath: string, sourceRoot: string, fileId: NodeId): ClassFields[] {
  const classes: ClassFields[] = [];
  let local: Set<string> | undefined;
  forEachNamedType(root, packagePath, sourceRoot, (declaration, classId) => {
    // Only a class can be a superclass or have one.
    if (declaration.type !== "class_declaration") return;
    const body = declaration.childForFieldName("body");
    const members = body === null ? [] : named(body);
    local ??= localTypeNames(root);
    const fields = fieldsOf(members, local);
    const written = superclassOf(declaration);
    const superclass = written === null || local.has(written) ? null : written;
    classes.push({
      classId,
      fileId,
      packagePath,
      superclass,
      fields,
      inherited: superclass === null ? [] : inheritedNames(members, new Set(fields.map((field) => field.name))),
    });
  });
  return classes;
}

/** Replace type names with class ids. A field keeps its place without one, since it still hides others. */
export function resolveFieldNames(
  classes: readonly ClassFields[],
  resolve: (fileId: NodeId, typeName: string) => NodeId | undefined,
): Array<ClassFields<NodeId>> {
  return classes.map((type) => {
    const id = (name: string | null): NodeId | null => (name === null ? null : (resolve(type.fileId, name) ?? null));
    return {
      ...type,
      superclass: id(type.superclass),
      fields: type.fields.map((field) => ({ ...field, type: id(field.type) })),
    };
  });
}

/** The field a class inherits under `name`, if any, with the class declaring it. */
function inheritedField(
  type: ClassFields<NodeId>,
  name: string,
  byClass: ReadonlyMap<NodeId, ClassFields<NodeId>>,
): { owner: ClassFields<NodeId>; field: FieldFact<NodeId> } | null {
  const seen = new Set<NodeId>([type.classId]);
  let onePackage = true;
  let id = type.superclass;
  while (id !== null && !seen.has(id)) {
    seen.add(id);
    const owner = byClass.get(id);
    if (owner === undefined) return null;
    onePackage &&= owner.packagePath === type.packagePath;
    const field = owner.fields.find((each) => each.name === name);
    if (field !== undefined) {
      const visible = field.access === "open" || (field.access === "package" && onePackage);
      return visible ? { owner, field } : null;
    }
    id = owner.superclass;
  }
  return null;
}

/**
 * The edges inherited fields add to `existing`: from each file to the type of
 * every inherited field its classes use, and to whatever injection puts in that
 * field, counted in `sharedTypeCount` once per class and field.
 */
export function inheritedFieldEdges(
  classes: ReadonlyArray<ClassFields<NodeId>>,
  inject: Injector,
  existing: readonly DependencyEdge[],
): DependencyEdge[] {
  const ordered = inCanonicalOrder(classes);
  const byClass = new Map<NodeId, ClassFields<NodeId>>();
  for (const type of ordered) if (!byClass.has(type.classId)) byClass.set(type.classId, type);

  const added = addedEdges(existing);
  for (const type of ordered) {
    for (const name of type.inherited) {
      const found = inheritedField(type, name, byClass);
      if (found === null || found.field.type === null) continue;
      const { owner, field } = found;
      const declared = found.field.type;
      const put =
        field.injected === null
          ? []
          : inject({ type: declared, member: field.name, many: field.many, ...field.injected }, owner.fileId);
      for (const target of new Set([declared, ...put])) {
        // Nothing for a class of the using file itself.
        if (byClass.get(target)?.fileId !== type.fileId) added.add(type.fileId, target);
      }
    }
  }
  return added.edges();
}
