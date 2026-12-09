import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hostCatalogTools } from "../src/hostCatalog.js";
import { hostCheckoutTools } from "../src/hostCheckoutSchemas.js";

const root = new URL("../../docs/host-commerce/", import.meta.url);
const marketplace = new URL(".agents/plugins/marketplace.json", root);
const name = "pivota-commerce";
const readJson = async path => JSON.parse(await readFile(path, "utf8"));

test("the development marketplace resolves the shared commerce server and a skill covering its tools", async () => {
  const catalog = await readJson(marketplace);
  const entry = catalog.plugins.find(p => p.name === name);
  assert.equal(entry?.source.source, "local");
  const directory = new URL(entry.source.path + "/", root);
  assert.ok(directory.href.startsWith(root.href));
  const manifest = await readJson(new URL("plugin.json", directory));
  assert.equal(manifest.name, name);
  const servers = await readJson(new URL("mcp.json", directory));
  assert.deepEqual(Object.keys(servers.mcpServers), [name]);
  // The distributed package is a template; the installation step sets the staging endpoint.
  assert.deepEqual(servers.mcpServers[name], { type: "streamable-http", url: "https://commerce.example/commerce/mcp" });
  const skill = await readFile(new URL("skills/shop-with-pivota/SKILL.md", directory), "utf8");
  assert.match(skill, /^name: shop-with-pivota$/m);
  for (const { name: tool } of [...hostCatalogTools, ...hostCheckoutTools]) {
    assert.ok(skill.includes("`" + tool + "`"), "Missing skill instruction for " + tool);
  }
});

test("the installed desktop runtime reads the local marketplace server and namespaced skill", {
  skip: process.env.PIVOTA_DESKTOP_PACKAGE_READ !== "1",
  timeout: 15000,
}, async t => {
  // Read the package with the same plugin/read protocol used by the desktop app. No install or MCP call.
  const child = spawn("codex", ["app-server", "--listen", "stdio://"], { stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map();
  const lines = createInterface({ input: child.stdout });
  function failPending(error) {
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  }
  child.once("error", failPending);
  child.once("close", () => failPending(new Error("Desktop package reader closed before answering")));
  child.stdin.on("error", failPending);
  lines.on("line", line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(new Error("Desktop package reader returned an error for request " + message.id));
    else request.resolve(message.result);
  });
  t.after(() => { lines.close(); child.kill(); });
  const send = message => child.stdin.write(JSON.stringify(message) + "\n");
  function request(id, method, params) {
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    });
  }

  await request(1, "initialize", {
    clientInfo: { name: "pivota-package-check", version: "1.0.0" },
    capabilities: { experimentalApi: true, explicitGatewayOauth: true },
  });
  send({ method: "initialized" });
  const { plugin } = await request(2, "plugin/read", { marketplacePath: fileURLToPath(marketplace), pluginName: name });
  assert.equal(plugin.marketplaceName, "pivota-commerce-development");
  assert.deepEqual(plugin.mcpServers, [name]);
  assert.deepEqual(plugin.skills.map(skill => skill.name), ["pivota-commerce:shop-with-pivota"]);
});
