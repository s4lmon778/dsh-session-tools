import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deleteSession, listWorkspaces, moveSession, retargetWorkspace } from "../lib/ops.js";
import { compressText, encodeSegment, hasHeaderFrame, projectKey, readLogText } from "../lib/paths.js";

const A = "/work/alpha";
const B = "/work/beta";

/** A fake Workspace entity with the registry methods the plugin uses. */
function entity(id, path, sessionIds = []) {
  const record = { id, path, title: id, sessionIds: [...sessionIds] };
  return {
    get id() {
      return record.id;
    },
    get path() {
      return record.path;
    },
    get title() {
      return record.title;
    },
    get sessionIds() {
      return record.sessionIds;
    },
    async detachSession(sessionId) {
      record.sessionIds = record.sessionIds.filter((value) => value !== sessionId);
    },
    async attachSession(sessionId) {
      if (record.sessionIds.includes(sessionId)) return;
      record.sessionIds = [sessionId, ...record.sessionIds];
    },
    async mutate(update) {
      record.path = update({ ...record }).path;
    },
  };
}

/** A fake Host context exposing exactly the services the plugin touches. */
function makeHost(root, { workspaces, headers, pinned = [], archived = [] } = {}) {
  const persistence = {
    root,
    openHandles: new Set(),
    list: async () => [...headers.values()].map((header) => ({ header })),
  };
  const registry = {
    headers: new Map(),
    sessionPaths: new Map(),
    missingSessionPaths: new Set(),
    invalidSessionPaths: new Map(),
    pinned,
    archived,
    list: () => workspaces,
    get: (id) => workspaces.find((workspace) => workspace.id === id),
    async unarchiveSession(id) {
      const index = registry.archived.indexOf(id);
      if (index >= 0) registry.archived.splice(index, 1);
    },
    async unpinSession(id) {
      const index = registry.pinned.indexOf(id);
      if (index >= 0) registry.pinned.splice(index, 1);
    },
  };
  const services = {
    sessionPersistence: persistence,
    workspaceRegistry: registry,
    sessions: { store: new Map() },
    agents: { get: () => undefined },
  };
  return { ctx: { get: (name) => services[name] }, registry, services };
}

/** Write one session log under the project key of `cwd`. */
function seedSession(root, { id, cwd, parentSession, lines = [] }) {
  const dir = join(root, projectKey(cwd), encodeSegment(id));
  mkdirSync(dir, { recursive: true });
  const header = { type: "session", version: 4, id, createdAt: 1, cwd, isSeeded: false, delegationDepth: 0, ...(parentSession ? { parentSession } : {}) };
  const body = [JSON.stringify(header), ...lines.map((line) => JSON.stringify(line))].join("\n") + "\n";
  writeFileSync(join(dir, "session.v4.jsonl.zstd"), compressText(body));
  writeFileSync(join(dir, "session.lock"), "");
  return { dir, header };
}

test("moveSession relocates the log, rewrites cwd and re-accounts the id", async () => {
  const root = mkdtempSync(join(tmpdir(), "st-ops-"));
  const id = "session-1111";
  const { dir: fromDir } = seedSession(root, { id, cwd: A, lines: [{ type: "turn/start", seq: 0, data: { turn: 0 } }] });
  const alpha = entity("ws-alpha", A, [id]);
  const beta = entity("ws-beta", B);
  const headers = new Map([[id, { type: "session", version: 4, id, cwd: A, createdAt: 1 }]]);
  const { ctx, registry } = makeHost(root, { workspaces: [alpha, beta], headers, pinned: [id], archived: [id] });

  const result = await moveSession(ctx, id, "ws-beta");
  assert.equal(result.ok, true, result.error);
  assert.equal(result.to, B);
  assert.equal(existsSync(fromDir), false);
  const toDir = join(root, projectKey(B), encodeSegment(id));
  assert.equal(existsSync(toDir), true);
  // The lock/side artifacts travel with the log.
  assert.deepEqual(readdirSync(toDir).sort(), ["session.lock", "session.v4.jsonl.zstd"]);
  assert.equal(hasHeaderFrame(readFileSync(join(toDir, "session.v4.jsonl.zstd"))), true, "header frame must stay one line");
  const { text } = readLogText(join(toDir, "session.v4.jsonl.zstd"));
  assert.equal(JSON.parse(text.split("\n")[0]).cwd, B);
  assert.equal(text.split("\n")[1].includes('"turn/start"'), true);
  // Registry: out of alpha, into beta, header cache and path index refreshed.
  assert.deepEqual(alpha.sessionIds, []);
  assert.deepEqual(beta.sessionIds, [id]);
  assert.equal(registry.headers.get(id).cwd, B);
  assert.equal(registry.sessionPaths.get(id), B);
  // Pin/archive accounts survive a move (the Session still exists).
  assert.deepEqual(registry.pinned, [id]);
  assert.deepEqual(registry.archived, [id]);
});

test("moveSession is a no-op when the Session already lives in that project", async () => {
  const root = mkdtempSync(join(tmpdir(), "st-ops-"));
  const id = "session-2222";
  seedSession(root, { id, cwd: A });
  const alpha = entity("ws-alpha", A, [id]);
  const headers = new Map([[id, { type: "session", version: 4, id, cwd: A, createdAt: 1 }]]);
  const { ctx } = makeHost(root, { workspaces: [alpha, entity("ws-beta", B)], headers });
  const result = await moveSession(ctx, id, "ws-alpha");
  assert.equal(result.ok, true);
  assert.equal(result.unchanged, true);
});

test("moveSession refuses an unknown target workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "st-ops-"));
  const id = "session-3333";
  seedSession(root, { id, cwd: A });
  const headers = new Map([[id, { type: "session", version: 4, id, cwd: A, createdAt: 1 }]]);
  const { ctx } = makeHost(root, { workspaces: [entity("ws-alpha", A, [id])], headers });
  const result = await moveSession(ctx, id, "ws-nope");
  assert.equal(result.ok, false);
  assert.match(result.error, /目标项目不存在/);
});

test("deleteSession removes the log and every registry account of the id", async () => {
  const root = mkdtempSync(join(tmpdir(), "st-ops-"));
  const id = "session-4444";
  const { dir } = seedSession(root, { id, cwd: A });
  const alpha = entity("ws-alpha", A, [id]);
  const headers = new Map([[id, { type: "session", version: 4, id, cwd: A, createdAt: 1 }]]);
  const { ctx, registry } = makeHost(root, { workspaces: [alpha], headers, pinned: [id], archived: [id] });
  registry.sessionPaths.set(id, A);

  const result = await deleteSession(ctx, id);
  assert.equal(result.ok, true, result.error);
  assert.equal(existsSync(dir), false);
  assert.deepEqual(alpha.sessionIds, []);
  assert.deepEqual(registry.pinned, []);
  assert.deepEqual(registry.archived, []);
  assert.equal(registry.sessionPaths.has(id), false);
});

test("deleteSession also removes delegated child sessions", async () => {
  const root = mkdtempSync(join(tmpdir(), "st-ops-"));
  const parent = "session-5555";
  const child = "session-6666";
  const grandchild = "session-7777";
  const parentSeed = seedSession(root, { id: parent, cwd: A });
  const childSeed = seedSession(root, { id: child, cwd: A, parentSession: parent });
  const grandchildSeed = seedSession(root, { id: grandchild, cwd: A, parentSession: child });
  const headers = new Map([
    [parent, { type: "session", version: 4, id: parent, cwd: A, createdAt: 1 }],
    [child, { type: "session", version: 4, id: child, cwd: A, createdAt: 2, parentSession: parent }],
    [grandchild, { type: "session", version: 4, id: grandchild, cwd: A, createdAt: 3, parentSession: child }],
  ]);
  const { ctx } = makeHost(root, { workspaces: [entity("ws-alpha", A, [parent])], headers });
  const result = await deleteSession(ctx, parent);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual([...result.deleted].sort(), [parent, child, grandchild].sort());
  assert.equal(existsSync(parentSeed.dir), false);
  assert.equal(existsSync(childSeed.dir), false);
  assert.equal(existsSync(grandchildSeed.dir), false);
});

test("deleteSession reports a missing session instead of touching anything", async () => {
  const root = mkdtempSync(join(tmpdir(), "st-ops-"));
  const { ctx } = makeHost(root, { workspaces: [], headers: new Map() });
  const result = await deleteSession(ctx, "session-missing");
  assert.equal(result.ok, false);
  assert.match(result.error, /不存在/);
});

test("listWorkspaces projects id, title, path and membership", async () => {
  const root = mkdtempSync(join(tmpdir(), "st-ops-"));
  const { ctx } = makeHost(root, {
    workspaces: [entity("ws-alpha", A, ["s1"]), entity("ws-beta", B)],
    headers: new Map(),
  });
  const result = await listWorkspaces(ctx);
  assert.deepEqual(result.workspaces.map((workspace) => workspace.workspaceId), ["ws-alpha", "ws-beta"]);
  assert.deepEqual(result.workspaces[0].sessionIds, ["s1"]);
});

test("deleteSession can remove a live session that never materialized", async () => {
  const root = mkdtempSync(join(tmpdir(), "st-ops-"));
  const id = "session-live-only";
  const alpha = entity("ws-alpha", A, [id]);
  const { ctx, services } = makeHost(root, { workspaces: [alpha], headers: new Map() });
  services.sessions.store.set(id, { id, session: { header: { type: "session", version: 4, id, cwd: A, createdAt: 1 } }, detach() { services.sessions.store.delete(id); } });
  services.sessions.get = (sessionId) => services.sessions.store.get(sessionId)?.session;
  const result = await deleteSession(ctx, id);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.liveOnly, true);
  assert.deepEqual(alpha.sessionIds, []);
  assert.equal(services.sessions.store.has(id), false);
});

test("retargetWorkspace moves every session of the project and repoints the record", async () => {
  const root = mkdtempSync(join(tmpdir(), "st-ops-"));
  const first = "session-aaaa";
  const second = "session-bbbb";
  const child = "session-cccc";
  seedSession(root, { id: first, cwd: A });
  seedSession(root, { id: second, cwd: A });
  seedSession(root, { id: child, cwd: A, parentSession: first });
  const targetDir = realpathSync(mkdtempSync(join(tmpdir(), "st-proj-")));
  const workspace = entity("ws-alpha", A, [first, second]);
  const headers = new Map([
    [first, { type: "session", version: 4, id: first, cwd: A, createdAt: 1 }],
    [second, { type: "session", version: 4, id: second, cwd: A, createdAt: 1 }],
    [child, { type: "session", version: 4, id: child, cwd: A, createdAt: 1, parentSession: first }],
  ]);
  const { ctx, registry } = makeHost(root, { workspaces: [workspace], headers });

  const result = await retargetWorkspace(ctx, "ws-alpha", targetDir);
  assert.equal(result.ok, true, result.error);
  assert.equal(workspace.path, targetDir);
  // Membership survives: the record keeps both sessions and the child came along too.
  assert.deepEqual(workspace.sessionIds, [first, second]);
  assert.deepEqual(result.moved.sort(), [first, second, child].sort());
  for (const id of [first, second, child]) {
    assert.equal(existsSync(join(root, projectKey(targetDir), encodeSegment(id))), true, id);
    assert.equal(registry.sessionPaths.get(id), targetDir);
  }
  assert.equal(existsSync(join(root, projectKey(A), encodeSegment(first))), false);
});

test("retargetWorkspace refuses a missing directory, a file and a taken path", async () => {
  const root = mkdtempSync(join(tmpdir(), "st-ops-"));
  const id = "session-dddd";
  const alphaDir = realpathSync(mkdtempSync(join(tmpdir(), "st-alpha-")));
  seedSession(root, { id, cwd: alphaDir });
  const alpha = entity("ws-alpha", alphaDir, [id]);
  const takenDir = realpathSync(mkdtempSync(join(tmpdir(), "st-taken-")));
  const beta = entity("ws-beta", takenDir);
  const headers = new Map([[id, { type: "session", version: 4, id, cwd: alphaDir, createdAt: 1 }]]);
  const { ctx } = makeHost(root, { workspaces: [alpha, beta], headers });

  const missing = await retargetWorkspace(ctx, "ws-alpha", join(root, "does-not-exist"));
  assert.equal(missing.ok, false);
  assert.match(missing.error, /目录不存在/);

  const filePath = join(root, "a-file");
  writeFileSync(filePath, "x");
  const notDir = await retargetWorkspace(ctx, "ws-alpha", filePath);
  assert.equal(notDir.ok, false);
  assert.match(notDir.error, /不是目录/);

  const clash = await retargetWorkspace(ctx, "ws-alpha", takenDir);
  assert.equal(clash.ok, false);
  assert.match(clash.error, /已属于项目/);

  const same = await retargetWorkspace(ctx, "ws-alpha", alphaDir);
  assert.equal(same.ok, true);
  assert.equal(same.unchanged, true);
});
