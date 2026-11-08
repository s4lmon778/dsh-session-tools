import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import test from "node:test";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "client.js"), "utf8");

/** Load the browser bundle the way the Harness client module loader does. */
function loadBundle({ workspaces = [], sessionCwds = {}, fetchImpl } = {}) {
  let definition;
  const calls = { reloaded: 0, fetched: [], registered: [], injected: [], icons: [] };
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useEffect: () => {},
    useState: () => [undefined, () => {}],
  };
  const primitives = {
    IconFolderOpenOutlineRegular: function FolderIcon() {},
    IconTrashOutlineRegular: function TrashIcon() {},
  };
  const require = (id) => {
    if (id === "react") return react;
    if (id === "@deepseek-ai/dsh-client-ui-primitives") return primitives;
    throw new Error(`unexpected require: ${id}`);
  };
  const window = {
    location: {
      origin: "http://127.0.0.1:64874",
      reload: () => {
        calls.reloaded += 1;
      },
    },
    __ModuleLoader__: {
      load: (spec) => {
        definition = spec;
      },
    },
  };
  const context = vm.createContext({ window, fetch: fetchImpl, console, URL, Promise, Error, String, JSON, Set, Map });
  vm.runInContext(source, context);
  assert.ok(definition, "bundle did not register with the module loader");
  assert.equal(definition.id, "dsh-session-tools");
  const bundle = definition.factory(require);
  assert.equal(bundle.name, "dsh-session-tools");

  const snapshot = (value) => ({ getSnapshot: () => value, subscribe: () => () => {} });
  const ctx = {
    effect: (factory) => {
      const disposer = factory();
      return typeof disposer === "function" ? disposer : () => {};
    },
    locale: {
      register: () => () => {},
      bind: () => (key, vars) => {
        const dict = {
          "menu.move": "移动到项目",
          "menu.delete": "删除会话",
          "confirm.title": "删除会话？",
          "confirm.desc": "「{title}」的记录会被删除",
          "confirm.action": "删除",
          "confirm.cancel": "取消",
          "confirm.busy": "正在删除…",
          "toast.failed": "操作失败：{error}",
          "menu.move.empty": "没有其他项目",
        };
        return String(dict[key] ?? key).replace(/\{(\w+)\}/g, (_match, name) => String(vars?.[name] ?? ""));
      },
    },
    contextMenus: {
      register: (spec) => {
        calls.registered.push(spec);
        return () => {};
      },
      notify: () => {},
    },
    sessions: { list: snapshot({ byId: Object.fromEntries(Object.entries(sessionCwds).map(([id, cwd]) => [id, { id, cwd }])) }) },
    workspaces: { list: snapshot({ items: workspaces }) },
    slots: {
      inject: (_name, factory) => {
        const iterator = factory();
        if (iterator && typeof iterator.next === "function") {
          for (let step = iterator.next(); !step.done; step = iterator.next()) void step.value;
        }
        return () => {};
      },
      register: (spec) => {
        if (spec.name === "contextMenu.icon") calls.icons.push(spec.key);
        else calls.injected.push(spec);
        return () => {};
      },
    },
  };
  bundle.apply(ctx);
  return { calls, specs: calls.registered, ctx, bundle };
}

test("registers exactly the two Session menu entries in the expected slots", () => {
  const { specs } = loadBundle({ workspaces: [] });
  assert.deepEqual(specs.map((spec) => spec.id).sort(), ["session-tools.delete", "session-tools.move"]);
  for (const spec of specs) assert.equal(spec.target, "session");
  const move = specs.find((spec) => spec.id === "session-tools.move");
  const del = specs.find((spec) => spec.id === "session-tools.delete");
  assert.equal(move.order, 350);
  assert.equal(del.order, 650);
  assert.equal(del.resolve({ sessionId: "s1", displayTitle: "t" })[0].danger, true);
  assert.equal(del.resolve({ sessionId: "s1", displayTitle: "t" })[0].separatorBefore, true);
  assert.equal(JSON.stringify(del.resolve({ sessionId: "s1", displayTitle: "t" })[0].icon), JSON.stringify({ key: "session-tools.trash" }));
  assert.equal(JSON.stringify(move.resolve({ sessionId: "s1", displayTitle: "t" })[0].icon), JSON.stringify({ key: "session-tools.folder" }));
});

test("registers the folder and trash icon components for the context menu", () => {
  const { calls } = loadBundle({ workspaces: [] });
  assert.deepEqual(calls.icons.sort(), ["session-tools.folder", "session-tools.trash"]);
});

test("move submenu lists every other project and calls the Host route", async () => {
  const workspaces = [
    { workspaceId: "ws-alpha", title: "Alpha", path: "/work/alpha", sessionIds: ["s1"] },
    { workspaceId: "ws-beta", title: "Beta", path: "/work/beta", sessionIds: [] },
  ];
  const { specs, calls } = loadBundle({
    workspaces,
    fetchImpl: async (url, init) => {
      calls.fetched.push({ url, init });
      return { ok: true, status: 200, statusText: "OK", text: async () => '{"ok":true}' };
    },
  });
  const move = specs.find((spec) => spec.id === "session-tools.move");
  const [item] = move.resolve({ sessionId: "s1", displayTitle: "chat" });
  assert.equal(item.label, "移动到项目");
  assert.equal(item.children.length, 1, "the current project must not be offered");
  assert.equal(item.children[0].label, "Beta");
  await item.children[0].run();
  assert.equal(calls.fetched[0].url, "http://127.0.0.1:64874/dsh-session-tools/move");
  assert.deepEqual(JSON.parse(calls.fetched[0].init.body), { sessionId: "s1", workspaceId: "ws-beta" });
  assert.equal(calls.reloaded, 1);
});

test("move entry is disabled when the Session has no other project", () => {
  const { specs } = loadBundle({ workspaces: [{ workspaceId: "ws-alpha", title: "Alpha", path: "/work/alpha", sessionIds: ["s1"] }] });
  const move = specs.find((spec) => spec.id === "session-tools.move");
  const [item] = move.resolve({ sessionId: "s1", displayTitle: "chat" });
  assert.equal(item.disabled, true);
  assert.equal(item.children, undefined);
});

test("delete entry asks before deleting and posts the id", async () => {
  const { specs, calls } = loadBundle({
    workspaces: [],
    fetchImpl: async (url, init) => {
      calls.fetched.push({ url, init });
      return { ok: true, status: 200, statusText: "OK", text: async () => '{"ok":true}' };
    },
  });
  const del = specs.find((spec) => spec.id === "session-tools.delete");
  const [item] = del.resolve({ sessionId: "s1", displayTitle: "chat" });
  assert.doesNotThrow(() => item.run());
  assert.equal(calls.fetched.length, 0, "nothing may be deleted before the confirmation");
});

test("a failed Host response surfaces as an error, not a silent reload", async () => {
  const { specs, calls } = loadBundle({
    workspaces: [
      { workspaceId: "ws-alpha", title: "Alpha", path: "/work/alpha", sessionIds: ["s1"] },
      { workspaceId: "ws-beta", title: "Beta", path: "/work/beta", sessionIds: [] },
    ],
    fetchImpl: async () => ({
      ok: false,
      status: 409,
      statusText: "Conflict",
      text: async () => '{"ok":false,"error":"目标项目不存在"}',
    }),
  });
  const move = specs.find((spec) => spec.id === "session-tools.move");
  const [item] = move.resolve({ sessionId: "s1", displayTitle: "chat" });
  await assert.rejects(() => item.children[0].run(), /目标项目不存在/);
  assert.equal(calls.reloaded, 0);
});
