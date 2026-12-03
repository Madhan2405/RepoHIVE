/**
 * The built server as a child process, driven by the SDK's own client over
 * stdio: what a real MCP host sees. Every session also records the child's raw
 * stdout and exit status, so that each one checks that stdout carried protocol
 * messages only and that closing stdin ends the process cleanly.
 */

import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { cpSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { JSONRPCMessageSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describeEngineFailure, indexProject } from "@repohive/engine";
import { FIXTURE_INDEX_DIR, FIXTURE_PROJECT_DIR } from "./make-fixture.js";

const SERVER = fileURLToPath(new URL("./server.js", import.meta.url));

const TOOL_NAMES = [
  "blast_radius",
  "find_node",
  "hierarchy_at_level",
  "node_details",
  "region_decisions",
  "repository_overview",
];

interface Session {
  client: Client;
  stderr(): string;
  /** Close stdin, then check the exit status and everything written to stdout. */
  close(): Promise<void>;
}

async function openSession(args: string[], cwd?: string): Promise<Session> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER, ...args],
    stderr: "pipe",
    ...(cwd === undefined ? {} : { cwd }),
  });
  let stderr = "";
  transport.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));

  // The transport parses stdout and does not expose it, so the raw bytes are
  // read from its child process (a private field of the pinned SDK).
  const stdout: Buffer[] = [];
  let exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
  const start = transport.start.bind(transport);
  transport.start = async () => {
    await start();
    const child = (transport as unknown as { _process?: ChildProcess })._process;
    assert.ok(child?.stdout, "the SDK transport no longer exposes its child process");
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    exited = new Promise((done) => child.once("exit", (code, signal) => done({ code, signal })));
  };

  const client = new Client({ name: "repohive-mcp-test", version: "0.0.0" });
  const errors: Error[] = [];
  client.onerror = (error) => errors.push(error);
  await client.connect(transport);

  return {
    client,
    stderr: () => stderr,
    async close() {
      // Closes the child's stdin, and signals it only if it does not exit.
      await client.close();
      assert.deepEqual(await exited, { code: 0, signal: null }, `exit status; stderr: ${stderr}`);
      assert.deepEqual(errors, []);
      const text = Buffer.concat(stdout).toString("utf8");
      assert.ok(text.endsWith("\n"), "stdout ends with a complete message");
      for (const line of text.slice(0, -1).split("\n")) {
        JSONRPCMessageSchema.parse(JSON.parse(line));
      }
    },
  };
}

async function call(
  session: Session,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; text: string }> {
  const result = (await session.client.callTool({ name, arguments: args })) as CallToolResult;
  assert.equal(result.content.length, 1);
  const [content] = result.content;
  assert.equal(content!.type, "text");
  return { isError: result.isError === true, text: (content as { text: string }).text };
}

async function callOk<T = Record<string, unknown>>(
  session: Session,
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const { isError, text } = await call(session, name, args);
  assert.equal(isError, false, `${name}: ${text}`);
  return JSON.parse(text) as T;
}

test("a session lists six tools, answers each, and returns failures as tool errors", async () => {
  const session = await openSession(["--index", FIXTURE_INDEX_DIR]);
  try {
    assert.equal(session.client.getServerVersion()?.name, "repohive");

    const { tools } = await session.client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), TOOL_NAMES);
    for (const tool of tools) {
      assert.ok(tool.title, `${tool.name} has a title`);
      assert.ok(tool.description, `${tool.name} has a description`);
      assert.deepEqual(
        tool.annotations,
        { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        `${tool.name} is annotated as read-only`,
      );
    }

    const instructions = session.client.getInstructions() ?? "";
    const sentences = instructions.split(/(?<=\.)\s+/);
    assert.ok(sentences.length >= 3 && sentences.length <= 6, `${sentences.length} sentences`);
    for (const name of TOOL_NAMES) assert.ok(instructions.includes(name), `instructions name ${name}`);
    assert.match(instructions, /call repository_overview, then/);
    assert.match(instructions, /use your own search and file tools instead/);
    assert.match(instructions, /assessed field before any score or confidence/);
    // Both are sent to the agent on every turn, so their size is held.
    const fixedCost = instructions.length + JSON.stringify(tools).length;
    assert.ok(fixedCost < 5_000, `instructions and tool list: ${fixedCost} characters`);
    const blast = tools.find((tool) => tool.name === "blast_radius")!.description!;
    assert.match(blast, /not XML, reflection or string wiring/);
    assert.match(blast, /same-package static calls and casts, so search too/);
    assert.match(tools.find((tool) => tool.name === "region_decisions")!.description!, /Read assessed first/);

    const overview = await callOk<{ index: { builtAt: string }; indexDir: string; nodeCount: number }>(
      session,
      "repository_overview",
    );
    assert.deepEqual(Object.keys(overview.index), ["builtAt", "headAtBuild", "head"]);
    assert.match(overview.index.builtAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.equal(overview.indexDir, FIXTURE_INDEX_DIR);
    assert.ok(overview.nodeCount > 0);
    await callOk(session, "hierarchy_at_level", { level: 1 });
    const found = await callOk<{ matches: Array<{ id: string }> }>(session, "find_node", { query: "User" });
    const nodeId = found.matches[0]!.id;
    await callOk(session, "node_details", { nodeId });
    const classes = await callOk<{ matches: Array<{ id: string }> }>(session, "find_node", {
      query: "User",
      kind: "class",
    });
    await callOk(session, "blast_radius", { nodeId: classes.matches[0]!.id, depth: 3, detail: "full" });
    await callOk(session, "region_decisions");

    const unknown = await call(session, "node_details", { nodeId: "class:com.example.Nope" });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /node not found: "class:com\.example\.Nope"/);

    // Arguments the schema rejects are reported the same way.
    const invalid = await call(session, "hierarchy_at_level", { level: -1 });
    assert.equal(invalid.isError, true);
    assert.match(invalid.text, /level/);
  } finally {
    await session.close();
  }
  assert.ok(session.stderr().includes(`index directory ${FIXTURE_INDEX_DIR} (from argv)`), session.stderr());
});

test("with no index at launch the server stays up and each call says what is wrong", async () => {
  const absent = join(tmpdir(), "repohive-mcp-definitely-absent-71b4");
  const session = await openSession([absent]);
  try {
    assert.equal((await session.client.listTools()).tools.length, TOOL_NAMES.length);
    const outcome = await call(session, "repository_overview");
    assert.equal(outcome.isError, true);
    assert.match(outcome.text, /index directory not found/);
    assert.match(outcome.text, /repohive index/);
  } finally {
    await session.close();
  }
  assert.match(session.stderr(), /warning: index directory not found/);
});

test("a server started in a project serves its .repohive/index and follows a re-run", async () => {
  // realpath: the child's working directory is resolved through any symlink.
  const project = realpathSync(mkdtempSync(join(tmpdir(), "repohive-mcp-project-")));
  const index = async (): Promise<void> => {
    const built = await indexProject({ projectDirectory: project });
    if (!built.ok) assert.fail(describeEngineFailure(built));
  };
  try {
    cpSync(join(FIXTURE_PROJECT_DIR, "src"), join(project, "src"), { recursive: true });
    const indexDir = join(project, ".repohive", "index");

    // Started before the project has ever been indexed.
    const session = await openSession([], project);
    try {
      assert.equal((await call(session, "repository_overview")).isError, true);

      await index();
      const first = await callOk<{ indexDir: string; nodeCount: number }>(session, "repository_overview");
      assert.equal(first.indexDir, indexDir);

      writeFileSync(
        join(project, "src", "com", "example", "model", "Ledger.java"),
        "package com.example.model;\n\npublic class Ledger {\n  public int total() {\n    return 0;\n  }\n}\n",
      );
      await index();
      const second = await callOk<{ nodeCount: number }>(session, "repository_overview");
      assert.ok(second.nodeCount > first.nodeCount, `${second.nodeCount} > ${first.nodeCount}`);
      const found = await callOk<{ totalMatches: number }>(session, "find_node", { query: "Ledger" });
      assert.ok(found.totalMatches > 0);
    } finally {
      await session.close();
    }
    assert.ok(session.stderr().includes(`index directory ${indexDir} (from working directory)`), session.stderr());
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
