/**
 * Spring dependency injection as dependency edges.
 *
 * Code that is handed an implementation by the container names only its
 * interface, so syntax alone records no dependency on the class that actually
 * runs. This module adds one edge from the injecting file to each class the
 * container would inject, from what annotations in the Java source declare.
 *
 * Three steps, because deciding needs the whole project:
 * 1. {@link collectWiring} reads one file's declarations (in the extraction
 *    worker, while the syntax tree exists);
 * 2. {@link resolveWiringNames} turns the type names written there into node ids
 *    (in the same worker, once the symbol table exists);
 * 3. {@link injectionEdges} matches every injection point against every bean (on
 *    the main thread). Its result depends only on the set of facts, never on
 *    their order.
 *
 * It prefers missing an edge to inventing one. XML and reflective wiring, custom
 * meta-annotations and names given through constants are not followed; an
 * injection that stays ambiguous after `@Primary` and the member name adds
 * nothing. An edge that source syntax already records is left exactly as it is.
 */

import { compareCanonical, type DependencyEdge, type NodeId } from "@repohive/shared";
import type { Node } from "web-tree-sitter";

import { buildClassId } from "./ids.js";

/** A name the source gives through something this module cannot read. */
const UNREADABLE = "?";

/** One place a value is injected, as written. */
export interface InjectionPoint {
  /** The injected type's name; the element type for a collection. */
  type: string;
  /** The bean name asked for by `@Qualifier`, `@Named` or `@Resource(name)`. */
  qualifier: string | null;
  /** The field, parameter or property name. */
  member: string;
  /** A collection: every matching bean is injected. */
  many: boolean;
  /** `@Resource` without a name: the member name is tried as a bean name first. */
  byMember: boolean;
}

/** A bean made by a `@Bean` method. */
export interface FactoryBean {
  /** The class it constructs, or failing that its declared return type. */
  type: string;
  name: string | null;
  primary: boolean;
}

/** What one declared type contributes. `T` is a type name, then a node id. */
export interface TypeWiring<T = string> {
  classId: NodeId;
  fileId: NodeId;
  /** A class that can be instantiated: not abstract and not an interface. */
  concrete: boolean;
  supertypes: T[];
  /** Present when a stereotype annotation makes the type a bean. */
  bean: { name: string | null; primary: boolean } | null;
  factories: Array<Omit<FactoryBean, "type"> & { type: T }>;
  injections: Array<Omit<InjectionPoint, "type"> & { type: T }>;
}

const STEREOTYPES = new Set([
  "Component",
  "Service",
  "Repository",
  "Controller",
  "RestController",
  "Configuration",
  "ControllerAdvice",
  "RestControllerAdvice",
  "Named",
]);
export const INJECTING = new Set(["Autowired", "Inject", "Resource"]);
/** Wrappers whose type argument is what gets injected. */
const COLLECTIONS = new Set(["List", "Set", "Collection", "Iterable", "SortedSet", "Map"]);
const HOLDERS = new Set(["Optional", "Provider", "ObjectProvider", "ObjectFactory"]);

export interface Annotation {
  name: string;
  /** String arguments by element name; a lone argument is `value`. */
  values: Map<string, string>;
}

function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1).trim();
}

function stringOf(node: Node): string {
  if (node.type === "string_literal") return node.text.slice(1, -1);
  if (node.type === "element_value_array_initializer") {
    const first = node.namedChildren[0];
    return first === undefined || first === null ? UNREADABLE : stringOf(first);
  }
  return UNREADABLE;
}

export function annotationsOf(declaration: Node): Annotation[] {
  const modifiers = declaration.namedChildren.find((child) => child?.type === "modifiers");
  if (modifiers === undefined || modifiers === null) return [];
  const annotations: Annotation[] = [];
  for (const child of modifiers.namedChildren) {
    if (child === null || (child.type !== "annotation" && child.type !== "marker_annotation")) continue;
    const name = child.childForFieldName("name");
    if (name === null) continue;
    const values = new Map<string, string>();
    for (const argument of child.childForFieldName("arguments")?.namedChildren ?? []) {
      if (argument === null || argument.type.endsWith("comment")) continue;
      if (argument.type === "element_value_pair") {
        const key = argument.childForFieldName("key");
        const value = argument.childForFieldName("value");
        if (key !== null && value !== null) values.set(key.text, stringOf(value));
      } else {
        values.set("value", stringOf(argument));
      }
    }
    annotations.push({ name: lastSegment(name.text), values });
  }
  return annotations;
}

export function hasModifier(declaration: Node, keyword: string): boolean {
  const modifiers = declaration.namedChildren.find((child) => child?.type === "modifiers");
  return modifiers?.children.some((child) => child?.type === keyword) ?? false;
}

/** A type as written, without type arguments or annotations. */
export function rawNameOf(type: Node): string | null {
  if (type.type === "type_identifier") return type.text;
  if (type.type === "scoped_type_identifier") return type.text.replace(/\s+/g, "");
  if (type.type === "generic_type" || type.type === "annotated_type") {
    for (const child of type.namedChildren) {
      const name = child === null ? null : rawNameOf(child);
      if (name !== null) return name;
    }
  }
  return null;
}

/** The type that is injected where `type` is declared, and whether many of it are. */
export function injectedType(type: Node): { type: string; many: boolean } | null {
  if (type.type === "array_type") {
    const element = type.childForFieldName("element");
    const name = element === null ? null : rawNameOf(element);
    return name === null ? null : { type: name, many: true };
  }
  const name = rawNameOf(type);
  if (name === null) return null;
  const simple = lastSegment(name);
  if (type.type === "generic_type" && (COLLECTIONS.has(simple) || HOLDERS.has(simple))) {
    const list = type.namedChildren.find((child) => child?.type === "type_arguments");
    const argumentsOf = (list?.namedChildren ?? []).filter((child): child is Node => child !== null);
    let argument = argumentsOf[simple === "Map" ? 1 : 0];
    if (argument?.type === "wildcard") argument = argument.namedChildren.at(-1) ?? undefined;
    const inner = argument === undefined ? null : injectedType(argument);
    return inner === null ? null : { type: inner.type, many: inner.many || COLLECTIONS.has(simple) };
  }
  return { type: name, many: false };
}

/** The bean name a qualifying annotation on a declaration asks for, if any. */
export function qualifierOf(annotations: readonly Annotation[]): string | null {
  for (const annotation of annotations) {
    if (annotation.name === "Qualifier" || annotation.name === "Named") {
      return annotation.values.get("value") ?? null;
    }
    if (annotation.name === "Resource") {
      const name = annotation.values.get("name");
      if (name !== undefined) return name;
    }
  }
  return null;
}

/** Spring's default bean name for a class (`java.beans.Introspector.decapitalize`). */
function defaultBeanName(simpleName: string): string {
  const upper = (c: string): boolean => c !== c.toLowerCase();
  if (simpleName.length > 1 && upper(simpleName[0]!) && upper(simpleName[1]!)) return simpleName;
  return simpleName.charAt(0).toLowerCase() + simpleName.slice(1);
}

function parametersOf(callable: Node, outer: readonly Annotation[], property: string | null): InjectionPoint[] {
  const points: InjectionPoint[] = [];
  const parameters = (callable.childForFieldName("parameters")?.namedChildren ?? []).filter(
    (child): child is Node => child?.type === "formal_parameter",
  );
  for (const parameter of parameters) {
    const annotations = annotationsOf(parameter);
    if (annotations.some((annotation) => annotation.name === "Value")) continue;
    const type = parameter.childForFieldName("type");
    const name = parameter.childForFieldName("name");
    const injected = type === null ? null : injectedType(type);
    if (injected === null || name === null) continue;
    const only = parameters.length === 1;
    points.push({
      ...injected,
      qualifier: qualifierOf(annotations) ?? (only ? qualifierOf(outer) : null),
      member: only && property !== null ? property : name.text,
      byMember: only && outer.some((annotation) => annotation.name === "Resource"),
    });
  }
  return points;
}

/** The one class a method returns by `return new X(...)`, if there is exactly one. */
function constructedType(method: Node): string | null {
  const found = new Set<string>();
  const walk = (node: Node): void => {
    // A nested body's returns are not this method's.
    if (node.type === "class_body" || node.type === "lambda_expression") return;
    if (node.type === "return_statement") {
      const value = node.namedChildren[0];
      if (
        value?.type === "object_creation_expression" &&
        !value.namedChildren.some((child) => child?.type === "class_body")
      ) {
        const type = value.childForFieldName("type");
        const name = type === null ? null : rawNameOf(type);
        if (name !== null) found.add(name);
      }
    }
    for (const child of node.namedChildren) if (child !== null) walk(child);
  };
  const body = method.childForFieldName("body");
  if (body !== null) walk(body);
  return found.size === 1 ? [...found][0]! : null;
}

function supertypeNamesOf(declaration: Node): string[] {
  const names: string[] = [];
  for (const child of declaration.namedChildren) {
    if (child === null) continue;
    if (child.type !== "superclass" && child.type !== "super_interfaces" && child.type !== "extends_interfaces") {
      continue;
    }
    const types = child.namedChildren.flatMap((c) =>
      c === null ? [] : c.type === "type_list" ? c.namedChildren : [c],
    );
    for (const type of types) {
      const name = type === null ? null : rawNameOf(type);
      if (name !== null) names.push(name);
    }
  }
  return names;
}

function wiringOfType(declaration: Node, classId: NodeId, fileId: NodeId, simpleName: string): TypeWiring {
  const annotations = annotationsOf(declaration);
  const concrete =
    declaration.type !== "interface_declaration" &&
    declaration.type !== "annotation_type_declaration" &&
    !hasModifier(declaration, "abstract");
  const stereotype = annotations.find((annotation) => STEREOTYPES.has(annotation.name));
  const bean =
    stereotype === undefined || !concrete
      ? null
      : {
          name: stereotype.values.get("value") ?? defaultBeanName(simpleName),
          primary: annotations.some((annotation) => annotation.name === "Primary"),
        };

  const factories: FactoryBean[] = [];
  const injections: InjectionPoint[] = [];
  const constructors: Node[] = [];
  const members = (declaration.childForFieldName("body")?.namedChildren ?? []).flatMap((child) =>
    child === null ? [] : child.type === "enum_body_declarations" ? child.namedChildren : [child],
  );
  for (const member of members) {
    if (member === null) continue;
    if (member.type === "constructor_declaration") {
      constructors.push(member);
      continue;
    }
    if (member.type !== "field_declaration" && member.type !== "method_declaration") continue;
    const own = annotationsOf(member);
    const injecting = own.some((annotation) => INJECTING.has(annotation.name));
    if (member.type === "field_declaration") {
      if (!injecting || hasModifier(member, "static")) continue;
      const type = member.childForFieldName("type");
      const injected = type === null ? null : injectedType(type);
      const name = member.childForFieldName("declarator")?.childForFieldName("name");
      if (injected === null || name === undefined || name === null) continue;
      injections.push({
        ...injected,
        qualifier: qualifierOf(own),
        member: name.text,
        byMember: own.some((annotation) => annotation.name === "Resource"),
      });
      continue;
    }
    const methodName = member.childForFieldName("name")?.text ?? "";
    const factory = own.find((annotation) => annotation.name === "Bean");
    if (factory !== undefined) {
      const returned = member.childForFieldName("type");
      const type = constructedType(member) ?? (returned === null ? null : rawNameOf(returned));
      if (type !== null) {
        factories.push({
          type,
          name: factory.values.get("name") ?? factory.values.get("value") ?? methodName,
          primary: own.some((annotation) => annotation.name === "Primary"),
        });
      }
    } else if (injecting) {
      const property = /^set[A-Z]/.test(methodName) ? defaultBeanName(methodName.slice(3)) : null;
      injections.push(...parametersOf(member, own, property));
    }
  }

  const annotated = constructors.filter((constructor) =>
    annotationsOf(constructor).some((annotation) => INJECTING.has(annotation.name)),
  );
  // A bean with exactly one constructor is injected through it without being told.
  const injectedThrough = annotated.length > 0 ? annotated : bean !== null && constructors.length === 1 ? constructors : [];
  for (const constructor of injectedThrough) {
    injections.push(...parametersOf(constructor, annotationsOf(constructor), null));
  }

  return { classId, fileId, concrete, supertypes: supertypeNamesOf(declaration), bean, factories, injections };
}

const TYPE_DECLARATIONS = new Set([
  "class_declaration",
  "interface_declaration",
  "enum_declaration",
  "record_declaration",
]);

/** Visit a file's named top-level and member types; local and anonymous classes are left out. */
export function forEachNamedType(
  root: Node,
  packagePath: string,
  sourceRoot: string,
  visit: (declaration: Node, classId: NodeId, simpleName: string) => void,
): void {
  const walk = (node: Node, chain: readonly string[]): void => {
    for (const child of node.namedChildren) {
      if (child === null) continue;
      if (!TYPE_DECLARATIONS.has(child.type)) {
        if (child.type === "enum_body_declarations") walk(child, chain);
        continue;
      }
      const name = child.childForFieldName("name");
      if (name === null) continue;
      const next = [...chain, name.text];
      visit(child, buildClassId(packagePath, next, sourceRoot), name.text);
      const body = child.childForFieldName("body");
      if (body !== null) walk(body, next);
    }
  };
  walk(root, []);
}

/** The wiring facts of a file's named types. Local and anonymous classes cannot be beans. */
export function collectWiring(root: Node, packagePath: string, sourceRoot: string, fileId: NodeId): TypeWiring[] {
  const wiring: TypeWiring[] = [];
  forEachNamedType(root, packagePath, sourceRoot, (declaration, classId, simpleName) => {
    wiring.push(wiringOfType(declaration, classId, fileId, simpleName));
  });
  return wiring;
}

/** Replace type names with class ids, dropping what names nothing in the project. */
export function resolveWiringNames(
  wiring: readonly TypeWiring[],
  resolve: (fileId: NodeId, typeName: string) => NodeId | undefined,
): Array<TypeWiring<NodeId>> {
  return wiring.map((type) => {
    const named = <E extends { type: string }>(entries: readonly E[]): Array<E & { type: NodeId }> =>
      entries.flatMap((entry) => {
        const id = resolve(type.fileId, entry.type);
        return id === undefined ? [] : [{ ...entry, type: id }];
      });
    return {
      ...type,
      supertypes: type.supertypes.flatMap((name) => resolve(type.fileId, name) ?? []),
      factories: named(type.factories),
      injections: named(type.injections),
    };
  });
}

interface Bean {
  classId: NodeId;
  fileId: NodeId;
  name: string | null;
  primary: boolean;
}

const isTestFile = (fileId: NodeId): boolean => /(^file:|\/)src\/test\//.test(fileId);

/** The beans of `candidates` that an injection point receives. */
function chosen(candidates: readonly Bean[], point: TypeWiring<NodeId>["injections"][number]): readonly Bean[] {
  const classesIn = (beans: readonly Bean[]): number => new Set(beans.map((bean) => bean.classId)).size;
  const named = (beans: readonly Bean[], name: string): Bean[] => beans.filter((bean) => bean.name === name);
  let beans = candidates;
  if (point.qualifier !== null) {
    beans = point.qualifier === UNREADABLE ? [] : named(beans, point.qualifier);
  } else if (point.byMember && named(beans, point.member).length > 0) {
    beans = named(beans, point.member);
  }
  if (point.many || classesIn(beans) <= 1) return beans;
  const primary = beans.filter((bean) => bean.primary);
  if (classesIn(primary) === 1) return primary;
  const byName = named(beans, point.member);
  return classesIn(byName) === 1 ? byName : [];
}

/** The classes an injection point of `injectingFile` receives, itself and its own file aside. */
export type Injector = (point: TypeWiring<NodeId>["injections"][number], injectingFile: NodeId) => NodeId[];

/** Match injection points against every bean of the project. */
export function createInjector(types: ReadonlyArray<TypeWiring<NodeId>>): Injector {
  const byClass = new Map<NodeId, TypeWiring<NodeId>>();
  const ordered = inCanonicalOrder(types);
  for (const type of ordered) if (!byClass.has(type.classId)) byClass.set(type.classId, type);

  const beans: Bean[] = [];
  for (const type of ordered) {
    if (type.bean !== null) beans.push({ classId: type.classId, fileId: type.fileId, ...type.bean });
    for (const factory of type.factories) {
      const made = byClass.get(factory.type);
      if (made?.concrete) {
        beans.push({ classId: made.classId, fileId: made.fileId, name: factory.name, primary: factory.primary });
      }
    }
  }

  // Every bean is a candidate for its own class and for everything above it.
  const candidatesFor = new Map<NodeId, Bean[]>();
  for (const bean of beans) {
    const above = new Set<NodeId>([bean.classId]);
    for (const id of above) for (const parent of byClass.get(id)?.supertypes ?? []) above.add(parent);
    for (const id of above) {
      const list = candidatesFor.get(id);
      if (list === undefined) candidatesFor.set(id, [bean]);
      else list.push(bean);
    }
  }

  return (point, injectingFile) => {
    let candidates: readonly Bean[] = candidatesFor.get(point.type) ?? [];
    if (!isTestFile(injectingFile)) candidates = candidates.filter((bean) => !isTestFile(bean.fileId));
    return [
      ...new Set(
        chosen(candidates, point)
          .filter((bean) => bean.fileId !== injectingFile && bean.classId !== point.type)
          .map((bean) => bean.classId),
      ),
    ];
  };
}

export function inCanonicalOrder<T extends { classId: NodeId; fileId: NodeId }>(types: ReadonlyArray<T>): T[] {
  return [...types].sort((a, b) => compareCanonical(a.classId, b.classId) || compareCanonical(a.fileId, b.fileId));
}

/** Edges that syntax does not record, gathered one count at a time and never over a recorded pair. */
export function addedEdges(existing: readonly DependencyEdge[]): {
  add(source: NodeId, target: NodeId): void;
  edges(): DependencyEdge[];
} {
  const key = (source: NodeId, target: NodeId): string => `${source}\u0000${target}`;
  const recorded = new Set(existing.map((edge) => key(edge.source, edge.target)));
  const added = new Map<string, DependencyEdge>();
  return {
    add(source, target) {
      const pair = key(source, target);
      if (recorded.has(pair)) return;
      const edge = added.get(pair);
      if (edge === undefined) {
        added.set(pair, { source, target, importFrequency: 0, methodCallFrequency: 0, sharedTypeCount: 1 });
      } else {
        edge.sharedTypeCount += 1;
      }
    },
    edges: () => [...added.values()],
  };
}

/**
 * The edges injection adds to `existing`: one per injecting file and injected
 * class that no edge joins yet, counted in `sharedTypeCount` once per injection
 * point. A class injected under its own name needs none.
 */
export function injectionEdges(
  types: ReadonlyArray<TypeWiring<NodeId>>,
  existing: readonly DependencyEdge[],
): DependencyEdge[] {
  const inject = createInjector(types);
  const added = addedEdges(existing);
  for (const type of inCanonicalOrder(types)) {
    for (const point of type.injections) {
      for (const target of inject(point, type.fileId)) added.add(type.fileId, target);
    }
  }
  return added.edges();
}
