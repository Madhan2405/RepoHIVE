/**
 * Edges for fields used through inheritance, through the whole pipeline over
 * in-memory sources: what a use records, everything that hides or shadows a
 * field, and that neither file order nor the worker count can change the result.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import type { DependencyEdge } from "@repohive/shared";

import { parseProject } from "./orchestrator.js";

/** `package.Name` to the type's body; the package line and imports are added. */
type Sources = Record<string, string>;

const IMPORTS = ["java.util.*", "javax.annotation.Resource", "org.springframework.stereotype.*"];

function javaOf(sources: Sources): Array<{ path: string; bytes: Uint8Array }> {
  return Object.entries(sources).map(([name, body]) => {
    const dot = name.lastIndexOf(".");
    const packagePath = name.slice(0, dot);
    const imports = IMPORTS.map((each) => `import ${each};`);
    // A type in another package of this project is imported where the body names it.
    for (const other of Object.keys(sources)) {
      const simple = other.slice(other.lastIndexOf(".") + 1);
      if (!other.startsWith(`${packagePath}.`) && new RegExp(`\\b${simple}\\b`).test(body)) imports.push(`import ${other};`);
    }
    return {
      path: `src/main/java/${name.replaceAll(".", "/")}.java`,
      bytes: new TextEncoder().encode(`package ${packagePath};\n${imports.join("\n")}\n${body}\n`),
    };
  });
}

async function edgesOf(sources: Sources, workers = 2): Promise<DependencyEdge[]> {
  const result = await parseProject({ source: javaOf(sources), writeGraph: false, workers });
  if (!result.ok) assert.fail(result.errors.map((error) => error.message).join("; "));
  return result.value.graph!.edges;
}

/** The edges from the file of `name` as `[target simple name, sharedTypeCount]`, imports aside. */
async function edgesFrom(name: string, sources: Sources): Promise<Array<[string, number]>> {
  const file = `file:src/main/java/${name.replaceAll(".", "/")}.java`;
  return (await edgesOf(sources))
    .filter((edge) => edge.source === file && edge.importFrequency === 0)
    .map((edge): [string, number] => [edge.target.slice(edge.target.lastIndexOf(".") + 1), edge.sharedTypeCount])
    .sort();
}

/** The classes the file of `name` depends on, other than the superclass it names. */
async function reached(name: string, sources: Sources): Promise<string[]> {
  // A class's edge to itself or to a type it declares is syntax's own.
  const own = name.slice(name.lastIndexOf(".") + 1);
  return (await edgesFrom(name, sources))
    .map(([target]) => target)
    .filter((target) => !/Base|Middle|Inner/.test(target) && target !== own);
}

const HELPER = "public class Helper { public void run() {} }";
const base = (field: string): string => `public class Base { ${field} }`;
const sub = (members: string, parent = "Base"): string => `public class Sub extends ${parent} { ${members} }`;
const USE = "void go() { helper.run(); }";

const project = (field: string, members: string): Sources => ({
  "app.Helper": HELPER,
  "app.Base": base(field),
  "app.Sub": sub(members),
});

test("a call through an inherited field depends on the field's type", async () => {
  const sources = project("protected Helper helper;", USE);
  const edge = (await edgesOf(sources)).find(
    (each) => each.source === "file:src/main/java/app/Sub.java" && each.target.endsWith("app.Helper"),
  );
  assert.deepEqual(edge, {
    source: "file:src/main/java/app/Sub.java",
    target: "class:src/main/java|app.Helper",
    importFrequency: 0,
    methodCallFrequency: 0,
    sharedTypeCount: 1,
  });
});

test("every way of using the field counts, once per field", async () => {
  for (const members of [
    "void go() { helper.run(); helper.run(); }",
    "void go() { this.helper.run(); }",
    "void go() { super.helper.run(); }",
    "Object go() { return helper; }",
    "void go(Helper other) { helper = other; }",
    "void go() { accept(helper); } void accept(Object o) {}",
    "Runnable go() { return helper::run; }",
    "Runnable go() { return () -> helper.run(); }",
    "Object copy = helper;",
  ]) {
    const edges = await edgesFrom("app.Sub", project("protected Helper helper;", members));
    const [, count] = edges.find(([target]) => target === "Helper")!;
    // The parameter's type is itself a recorded use of Helper, so nothing is added there.
    assert.equal(count, 1, members);
  }
  const two = await edgesFrom("app.Sub", project("protected Helper helper; protected Helper spare;", "void go() { helper.run(); spare.run(); }"));
  assert.deepEqual(two.find(([target]) => target === "Helper"), ["Helper", 2]);
});

test("a field the class never uses adds nothing", async () => {
  for (const members of [
    "",
    "void go() {}",
    "void helper() {} void go() { helper(); }",
    "void go(Sub other) { other.helper.run(); }",
    "static class Inner { Object o; }",
  ]) {
    assert.deepEqual(await reached("app.Sub", project("protected Helper helper;", members)), [], members);
  }
});

test("a local, a parameter or the class's own field of that name shadows the inherited one", async () => {
  for (const members of [
    "void go() { Object helper = null; helper.toString(); }",
    "void go(Object helper) { helper.toString(); }",
    "Sub(Object helper) { helper.toString(); }",
    "void go(List<Object> all) { for (Object helper : all) helper.toString(); }",
    "void go() { try { } catch (Exception helper) { helper.toString(); } }",
    "void go(List<Object> all) { all.forEach(helper -> helper.toString()); }",
    "void go(Comparator<Object> c) { c = (helper, other) -> helper.hashCode(); }",
    "void go(Object o) { if (o instanceof String helper) helper.length(); }",
    "private Object helper; void go() { helper.toString(); this.helper.toString(); }",
  ]) {
    assert.deepEqual(await reached("app.Sub", project("protected Helper helper;", members)), [], members);
  }
});

test("a shadowing local does not hide the field from other members or from this.", async () => {
  for (const members of [
    "void a(Object helper) {} void b() { helper.run(); }",
    "void go(Object helper) { this.helper.run(); }",
    "private Object helper; void go() { super.helper.run(); }",
  ]) {
    assert.deepEqual(await reached("app.Sub", project("protected Helper helper;", members)), ["Helper"], members);
  }
});

test("a private field is not inherited, and hides the ones above it", async () => {
  assert.deepEqual(await reached("app.Sub", project("private Helper helper;", USE)), []);
  const hidden: Sources = {
    "app.Helper": HELPER,
    "app.Base": base("protected Helper helper;"),
    "app.Middle": "public class Middle extends Base { private int helper; }",
    "app.Sub": sub(USE, "Middle"),
  };
  assert.deepEqual(await reached("app.Sub", hidden), []);
});

test("a field is found through several superclasses, and the nearest one wins", async () => {
  const sources: Sources = {
    "app.Helper": HELPER,
    "app.Other": "public class Other { public void run() {} }",
    "app.Base": base("protected Helper helper;"),
    "app.Middle": "public class Middle extends Base {}",
    "app.Sub": sub(USE, "Middle"),
  };
  assert.deepEqual(await reached("app.Sub", sources), ["Helper"]);
  sources["app.Middle"] = "public class Middle extends Base { protected Other helper; }";
  assert.deepEqual(await reached("app.Sub", sources), ["Other"]);
});

test("a package-private field is inherited only within its package", async () => {
  assert.deepEqual(await reached("app.Sub", project("Helper helper;", USE)), ["Helper"]);
  const apart: Sources = { "app.Helper": HELPER, "app.Base": base("Helper helper;"), "web.Sub": sub(USE) };
  assert.deepEqual(await reached("web.Sub", apart), []);
  // Leaving the package on the way up loses it too.
  const through: Sources = {
    "app.Helper": HELPER,
    "app.Base": base("Helper helper;"),
    "web.Middle": "public class Middle extends Base {}",
    "app.Sub": sub(USE, "Middle"),
  };
  assert.deepEqual(await reached("app.Sub", through), []);
  assert.deepEqual(await reached("web.Sub", { ...apart, "app.Base": base("public Helper helper;") }), ["Helper"]);
});

test("nothing is guessed where the superclass or the field's type is outside the project", async () => {
  assert.deepEqual(await reached("app.Sub", { "app.Helper": HELPER, "app.Sub": sub(USE, "Elsewhere") }), []);
  assert.deepEqual(await reached("app.Sub", project("protected int helper;", "int go() { return helper; }")), []);
  // A member type of the superclass is not a top-level class that shares its name.
  const nested = project("static class Helper { void run() {} } protected Helper helper;", USE);
  assert.deepEqual(await reached("app.Sub", nested), []);
});

const SERVICE: Sources = {
  "app.Service": "public interface Service { void run(); }",
  "app.OnlyImpl": "@Service public class OnlyImpl implements Service { public void run() {} }",
};

test("an inherited injected field also depends on what injection puts there", async () => {
  const sources: Sources = {
    ...SERVICE,
    "app.Base": base('@Resource(name = "onlyImpl") protected Service service;'),
    "app.Sub": sub("void go() { service.run(); }"),
    "app.Idle": "public class Idle extends Base {}",
  };
  assert.deepEqual(await reached("app.Sub", sources), ["OnlyImpl", "Service"]);
  assert.deepEqual(await reached("app.Idle", sources), []);
});

test("a field that is not injected resolves to its declared type only", async () => {
  const sources: Sources = {
    ...SERVICE,
    "app.Base": base("protected Service service;"),
    "app.Sub": sub("void go() { service.run(); }"),
  };
  assert.deepEqual(await reached("app.Sub", sources), ["Service"]);
});

test("neither file order nor the worker count changes the edges", async () => {
  const sources: Sources = {
    ...SERVICE,
    "app.Helper": HELPER,
    "app.Base": base("@Resource protected Service service; protected Helper helper;"),
    "app.Middle": "public class Middle extends Base {}",
    "app.Sub": sub("void go() { service.run(); helper.run(); }", "Middle"),
    "web.Far": "public class Far extends Sub {}",
  };
  const reversed = Object.fromEntries(Object.entries(sources).reverse());
  const expected = await edgesOf(sources, 1);
  assert.deepEqual(await edgesOf(reversed, 4), expected);
  assert.deepEqual(await edgesOf(sources, 4), expected);
});
