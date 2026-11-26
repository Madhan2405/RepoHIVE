#!/usr/bin/env node
/**
 * Drive a repohive-mcp server over stdio through all six tools, with the SDK's
 * own client, and report each call's latency, result size and error flag.
 *
 *   node smoke.mjs <index-dir> <server-command> [server-args...]
 *
 * The server is started as `<server-command> [server-args...] --index <index-dir>`.
 * Exit code: 0 when every call succeeds, 1 when the connection or any call
 * fails, 2 on a usage error.
 *
 * The server loads the index before it accepts a connection, so the `connect`
 * line includes that load; the tool calls after it read the cached index.
 */

import { performance } from "node:perf_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [indexDir, command, ...serverArgs] = process.argv.slice(2);
if (indexDir === undefined || command === undefined) {
  console.error("usage: node smoke.mjs <index-dir> <server-command> [server-args...]");
  process.exit(2);
}

const client = new Client({ name: "repohive-mcp-smoke", version: "0.0.0" });
let failures = 0;

function fail(message) {
  failures++;
  console.log(`FAIL ${message}`);
}

const milliseconds = (since) => `${(performance.now() - since).toFixed(1)} ms`;

/** One tool call and its report line. Returns the parsed result, or null on an error. */
async function call(name, params = {}) {
  const label = `${name} ${JSON.stringify(params)}`;
  const started = performance.now();
  try {
    const result = await client.callTool({ name, arguments: params });
    const latency = milliseconds(started);
    const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    const isError = result.isError === true;
    console.log(`${label}  latency=${latency}  chars=${text.length}  isError=${isError}`);
    if (isError) {
      fail(`${name}: ${text}`);
      return null;
    }
    return JSON.parse(text);
  } catch (cause) {
    fail(`${label} after ${milliseconds(started)}: ${cause instanceof Error ? cause.message : cause}`);
    return null;
  }
}

async function run() {
  const overview = await call("repository_overview");
  // Without an overview the index did not load, and every later call would say the same.
  if (overview === null) return;
  await call("hierarchy_at_level", { level: 1 });

  // The search comes from the served index: a kind it holds nodes of, whose name
  // every id of that kind starts with. Classes first, since they have dependents.
  const kind = ["class", "file"].find((candidate) => overview.nodeKindCounts[candidate] > 0);
  const found = await call(
    "find_node",
    kind === undefined ? { query: overview.repositoryId } : { query: kind, kind },
  );
  const nodeId = found?.matches[0]?.id;
  if (nodeId === undefined) {
    fail("find_node returned no node, so node_details and blast_radius were not called");
  } else {
    await call("node_details", { nodeId });
    await call("blast_radius", { nodeId });
  }

  await call("region_decisions");
  await call("region_decisions", { assessed: true });
  await call("region_decisions", { action: "preserve" });
}

try {
  const started = performance.now();
  await client.connect(
    new StdioClientTransport({ command, args: [...serverArgs, "--index", indexDir] }),
  );
  console.log(`connect  latency=${milliseconds(started)}`);
  await run();
} catch (cause) {
  fail(cause instanceof Error ? cause.message : String(cause));
} finally {
  await client.close();
}

console.log(failures === 0 ? "smoke: ok" : `smoke: ${failures} failure(s)`);
process.exitCode = failures === 0 ? 0 : 1;
