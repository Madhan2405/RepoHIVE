/**
 * Spring injection edges, through the whole pipeline over in-memory sources:
 * what is wired, what is deliberately not, and that neither file order nor the
 * worker count can change the result.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import type { DependencyEdge } from "@repohive/shared";

import { parseProject } from "./orchestrator.js";

type Sources = Record<string, string>;

const MAIN = "src/main/java/app/";

/** Each source is a type body; the package and the annotation imports are added. */
function javaOf(sources: Sources): Array<{ path: string; bytes: Uint8Array }> {
  return Object.entries(sources).map(([name, body]) => ({
    path: name.includes("/") ? name : `${MAIN}${name}.java`,
    bytes: new TextEncoder().encode(
      `package app;\nimport java.util.*;\nimport javax.annotation.Resource;\nimport org.springframework.stereotype.*;\n${body}\n`,
    ),
  }));
}

async function edgesOf(sources: Sources, workers = 2): Promise<DependencyEdge[]> {
  const result = await parseProject({ source: javaOf(sources), writeGraph: false, workers });
  if (!result.ok) assert.fail(result.errors.map((error) => error.message).join("; "));
  return result.value.graph!.edges;
}

const shortName = (id: string): string => id.slice(Math.max(id.lastIndexOf("."), id.lastIndexOf("|")) + 1);

/** The classes `file` depends on only because they are injected into it. */
async function injectedInto(file: string, sources: Sources): Promise<string[]> {
  const edges = await edgesOf(sources);
  return edges
    .filter((edge) => edge.source === `file:${MAIN}${file}.java` && edge.importFrequency === 0)
    .map((edge) => shortName(edge.target))
    .filter((name) => name.endsWith("Impl") || name.endsWith("Made"))
    .sort();
}

const SERVICE = "public interface Service {}";
const impl = (name: string, annotations = "@Service"): string =>
  `${annotations} public class ${name} implements Service {}`;
const client = (member: string): string => `public class Client { ${member} }`;

test("an injected interface depends on its one implementing bean", async () => {
  const sources = { Service: SERVICE, OnlyImpl: impl("OnlyImpl"), Client: client("@Resource Service service;") };
  const edges = await edgesOf(sources);
  const added = edges.find((edge) => edge.target === "class:src/main/java|app.OnlyImpl")!;
  assert.deepEqual(added, {
    source: `file:${MAIN}Client.java`,
    target: "class:src/main/java|app.OnlyImpl",
    importFrequency: 0,
    methodCallFrequency: 0,
    sharedTypeCount: 1,
  });
  // The dependency on the interface is the one the syntax records.
  assert.ok(edges.some((edge) => edge.target === "class:src/main/java|app.Service"));
});

test("a class that is not a bean, or is abstract, is never injected", async () => {
  const sources = {
    Service: SERVICE,
    PlainImpl: "public class PlainImpl implements Service {}",
    BaseImpl: "@Service public abstract class BaseImpl implements Service {}",
    Client: client("@Resource Service service;"),
  };
  assert.deepEqual(await injectedInto("Client", sources), []);
});

test("a field that is not injected adds nothing", async () => {
  const sources = { Service: SERVICE, OnlyImpl: impl("OnlyImpl"), Client: client("Service service;") };
  assert.deepEqual(await injectedInto("Client", sources), []);
});

test("two candidates stay ambiguous unless a name or @Primary decides", async () => {
  const two = { Service: SERVICE, FirstImpl: impl("FirstImpl"), SecondImpl: impl("SecondImpl") };
  const wired = (member: string, extra: Sources = {}) =>
    injectedInto("Client", { ...two, ...extra, Client: client(member) });

  assert.deepEqual(await wired("@Autowired Service service;"), []);
  assert.deepEqual(await wired("@Autowired Service secondImpl;"), ["SecondImpl"], "default bean name");
  assert.deepEqual(await wired('@Autowired @Qualifier("firstImpl") Service service;'), ["FirstImpl"]);
  assert.deepEqual(await wired('@Resource(name = "secondImpl") Service service;'), ["SecondImpl"]);
  assert.deepEqual(await wired("@Resource Service firstImpl;"), ["FirstImpl"]);
  assert.deepEqual(
    await wired("@Autowired Service service;", { SecondImpl: impl("SecondImpl", "@Service @Primary") }),
    ["SecondImpl"],
  );
});

test("a declared bean name is used, and a name that cannot be read or found wires nothing", async () => {
  const sources = { Service: SERVICE, FirstImpl: impl("FirstImpl", '@Service("blService")') };
  const wired = (member: string) => injectedInto("Client", { ...sources, Client: client(member) });
  assert.deepEqual(await wired('@Resource(name = "blService") Service s;'), ["FirstImpl"]);
  assert.deepEqual(await wired('@Resource(name = "declaredInXml") Service s;'), []);
  assert.deepEqual(await wired("@Resource(name = Names.SERVICE) Service s;"), []);
});

test("collections, arrays and holders inject their element type", async () => {
  const two = { Service: SERVICE, FirstImpl: impl("FirstImpl"), SecondImpl: impl("SecondImpl") };
  for (const member of [
    "@Autowired List<Service> all;",
    "@Autowired Map<String, Service> all;",
    "@Autowired Service[] all;",
    "@Autowired Set<? extends Service> all;",
  ]) {
    assert.deepEqual(await injectedInto("Client", { ...two, Client: client(member) }), ["FirstImpl", "SecondImpl"], member);
  }
  const one = { Service: SERVICE, FirstImpl: impl("FirstImpl") };
  assert.deepEqual(
    await injectedInto("Client", { ...one, Client: client("@Autowired Optional<Service> maybe;") }),
    ["FirstImpl"],
  );
});

test("constructors and setters are injection points", async () => {
  const one = { Service: SERVICE, FirstImpl: impl("FirstImpl") };
  const wired = (body: string) => injectedInto("Client", { ...one, Client: body });
  assert.deepEqual(await wired("@Component public class Client { Client(Service s) {} }"), ["FirstImpl"]);
  assert.deepEqual(await wired("public class Client { @Autowired Client(Service s) {} }"), ["FirstImpl"]);
  assert.deepEqual(await wired("public class Client { @Autowired void setService(Service s) {} }"), ["FirstImpl"]);
  // Not a bean and not annotated: an ordinary constructor.
  assert.deepEqual(await wired("public class Client { Client(Service s) {} }"), []);
  assert.deepEqual(await wired("@Component public class Client { Client(Service s) {} Client() {} }"), []);
});

test("an implementation is found through the types between it and the interface", async () => {
  const sources = {
    Service: SERVICE,
    Narrow: "public interface Narrow extends Service {}",
    Base: "public abstract class Base implements Narrow {}",
    DeepImpl: "@Service public class DeepImpl extends Base {}",
    Client: client("@Autowired Service service;"),
  };
  assert.deepEqual(await injectedInto("Client", sources), ["DeepImpl"]);
});

test("a @Bean method makes the class it constructs a bean", async () => {
  const sources = {
    Service: SERVICE,
    ServiceMade: "public class ServiceMade implements Service {}",
    Config: "@Configuration public class Config { @Bean Service thing() { return new ServiceMade(); } }",
    Client: client('@Resource(name = "thing") Service service;'),
  };
  assert.deepEqual(await injectedInto("Client", sources), ["ServiceMade"]);
});

test("test beans are not wired into main code", async () => {
  const sources = {
    Service: SERVICE,
    OnlyImpl: impl("OnlyImpl"),
    "src/test/java/app/MockImpl.java": impl("MockImpl", "@Service @Primary"),
    Client: client("@Autowired Service service;"),
  };
  assert.deepEqual(await injectedInto("Client", sources), ["OnlyImpl"]);
});

test("an edge the source already records is left as it is", async () => {
  const sources = {
    Service: SERVICE,
    OnlyImpl: impl("OnlyImpl"),
    Client: client("@Autowired Service service; OnlyImpl direct;"),
  };
  const edges = (await edgesOf(sources)).filter((edge) => edge.target.endsWith(".OnlyImpl"));
  assert.deepEqual(
    edges.map((edge) => [edge.importFrequency, edge.sharedTypeCount]),
    [[0, 1]],
    "one type use, not one more for the injection",
  );
});

test("neither the order of the files nor the number of workers changes the edges", async () => {
  const sources: Sources = { Service: SERVICE };
  for (let i = 0; i < 12; i++) {
    sources[`Part${i}Impl`] = impl(`Part${i}Impl`);
    sources[`Client${i}`] = `public class Client${i} { @Autowired List<Service> all; @Autowired Service part${i}Impl; }`;
  }
  const canonical = (edges: DependencyEdge[]): string[] => edges.map((edge) => JSON.stringify(edge)).sort();
  const expected = canonical(await edgesOf(sources, 1));
  const reversed = Object.fromEntries(Object.entries(sources).reverse());
  assert.deepEqual(canonical(await edgesOf(sources, 5)), expected);
  assert.deepEqual(canonical(await edgesOf(reversed, 3)), expected);
});
