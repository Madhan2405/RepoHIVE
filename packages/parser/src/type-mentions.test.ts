/**
 * Types a file names only inside an expression, through the whole pipeline over
 * in-memory sources: each adds one dependency where nothing else records one.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import type { DependencyEdge } from "@repohive/shared";

import { parseProject } from "./orchestrator.js";

/** Path under the source root, without `.java`, to the file's whole text. */
type Sources = Record<string, string>;

async function edgesFrom(name: string, sources: Sources): Promise<DependencyEdge[]> {
  const result = await parseProject({
    source: Object.entries(sources).map(([path, text]) => ({
      path: `src/main/java/${path}.java`,
      bytes: new TextEncoder().encode(text),
    })),
    writeGraph: false,
    workers: 2,
  });
  if (!result.ok) assert.fail(result.errors.map((error) => error.message).join("; "));
  return result.value.graph!.edges.filter((edge) => edge.source === `file:src/main/java/${name}.java`);
}

/** `[target FQN, importFrequency, sharedTypeCount]` of every edge from the file. */
async function dependencies(name: string, sources: Sources): Promise<Array<[string, number, number]>> {
  return (await edgesFrom(name, sources))
    .map((edge): [string, number, number] => [
      edge.target.slice(edge.target.indexOf("|") + 1),
      edge.importFrequency,
      edge.sharedTypeCount,
    ])
    .sort();
}

const type = (packagePath: string, name: string): string => `package ${packagePath};\npublic class ${name} {}\n`;

const LIBRARY: Sources = {
  "app/Handles": "package app;\npublic @interface Handles { Class<?>[] value() default {}; String key() default \"\"; }\n",
  "app/One": type("app", "One"),
  "app/Two": type("app", "Two"),
  "app/Three": "package app;\npublic class Three { public static final String KEY = \"k\"; }\n",
  "lib/Far": type("lib", "Far"),
  "lib/Wild": type("lib", "Wild"),
};

const client = (text: string, imports = ""): Sources => ({ ...LIBRARY, "app/Client": `package app;\n${imports}\n${text}\n` });

/** The dependencies other than the annotation type itself. */
async function named(sources: Sources): Promise<Array<[string, number, number]>> {
  return (await dependencies("app/Client", sources)).filter(([target]) => target !== "app.Handles");
}

test("a class literal in an annotation argument is a dependency", async () => {
  for (const text of [
    "@Handles(One.class) public class Client {}",
    "@Handles(value = One.class) public class Client {}",
    "public class Client { @Handles(One.class) void go() {} }",
    "public class Client { @Handles(One.class) Object field; }",
    "public class Client { void go(@Handles(One.class) int p) {} }",
    "@Handles(One[].class) public class Client {}",
  ]) {
    assert.deepEqual(await named(client(text)), [["app.One", 0, 1]], text);
  }
});

test("lists, qualified names and wildcard imports resolve", async () => {
  assert.deepEqual(
    await named(client("@Handles({One.class, Two.class, lib.Far.class, Wild.class, int.class, String.class}) public class Client {}", "import lib.*;")),
    [
      ["app.One", 0, 1],
      ["app.Two", 0, 1],
      ["lib.Far", 0, 1],
      ["lib.Wild", 0, 1],
    ],
  );
});

test("it counts once, and a recorded dependency is left as it was", async () => {
  assert.deepEqual(
    await named(client("@Handles({One.class, One.class}) public class Client { @Handles(One.class) int a; }")),
    [["app.One", 0, 1]],
  );
  assert.deepEqual(await named(client("@Handles({One.class, One.class}) public class Client { One a; One b; }")), [
    ["app.One", 0, 2],
  ]);
  assert.deepEqual(await named(client("@Handles(Far.class) public class Client {}", "import lib.Far;")), [
    ["lib.Far", 1, 0],
  ]);
});

test("a type the file declares itself is not another file's class of that name", async () => {
  for (const text of [
    "@Handles(Client.class) public class Client {}",
    "@Handles(One.class) public class Client { static class One {} }",
    "public class Client<One> { @Handles(One.class) int a; }",
    "import lib.*;\n@Handles(Wild.class) public class Client {} class Wild {}",
  ]) {
    const found = (await named(client(text))).filter(([target]) => target === "app.One" || target === "app.Client");
    // The type parameter's own bounds and uses are syntax's; nothing is added here.
    assert.deepEqual(found, [], text);
  }
});
