/**
 * dsh-session-tools — Host half.
 *
 * Adds two Session operations the shipped Harness does not expose: hard delete
 * (log + registry accounts) and move to another Workspace (log header `cwd` +
 * project directory + registry accounts). The browser half registers the two
 * context-menu entries and calls these routes.
 */
import { deleteSession, listWorkspaces, moveSession, retargetWorkspace } from "./ops.js";
import { patchWorkspaceRename } from "./workspace-rename-patch.js";

/** Host plugin name, used by the profile patch row. */
export const name = "dsh-session-tools";

/** No eager service dependency: routes are registered through `ctx.inject`. */
export const inject = [];

const PREFIX = "/dsh-session-tools";

/** Reply with one JSON document. */
function sendJson(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  response.end(text);
}

/** Refuse cross-site callers: a plugin route mutates durable state. */
function sameOrigin(request, response) {
  const origin = String(request.headers.origin || "");
  if (origin === "null") {
    sendJson(response, 403, { ok: false, error: "cross-origin request refused" });
    return false;
  }
  if (origin === "") return true;
  let originHost = "";
  try {
    originHost = new URL(origin).host;
  } catch {
    sendJson(response, 403, { ok: false, error: "cross-origin request refused" });
    return false;
  }
  const host = String(request.headers.host || "");
  if (originHost.toLowerCase() !== host.toLowerCase()) {
    sendJson(response, 403, { ok: false, error: "cross-origin request refused" });
    return false;
  }
  return true;
}

/** Read one bounded JSON body. */
async function readJsonBody(request, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error("request body too large");
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("request body is not JSON");
  }
}

/**
 * Keep the Workspace rename dialog patched across Harness updates: the bundle
 * is a shipped artifact, so a reinstall restores the original and the extra
 * path field would silently disappear until the next boot re-applies it.
 */
function ensureRenamePatch(ctx, config) {
  if (config?.patchWorkspaceRename === false) return;
  try {
    const result = patchWorkspaceRename();
    if (result.status === "patched") {
      ctx.logger?.info?.(`dsh-session-tools: workspace rename dialog patched (${result.path}); restart to serve it`);
    } else if (result.status === "anchor-missing" || result.status === "missing") {
      ctx.logger?.warn?.(`dsh-session-tools: rename dialog patch skipped: ${result.error ?? result.status}`);
    }
  } catch (error) {
    ctx.logger?.warn?.(`dsh-session-tools: rename dialog patch failed: ${String(error)}`);
  }
}

/**
 * Register the routes once the web server is mounted.
 * @param ctx - Host plugin context.
 * @param config - plugin config (`patchWorkspaceRename: false` disables the bundle patch).
 */
export function apply(ctx, config) {
  ensureRenamePatch(ctx, config);
  ctx.inject(["webServer"], (host) => {
    host.effect(() => {
      const disposers = [];
      const route = (path, handler, label) => {
        try {
          const dispose = host.webServer.register({ kind: "exact", path: `${PREFIX}${path}`, handler }, label);
          if (typeof dispose === "function") disposers.push(dispose);
        } catch (error) {
          ctx.logger?.warn?.(`dsh-session-tools: ${label} route not registered: ${String(error)}`);
        }
      };

      route("/workspaces", async (request, response) => {
        if (!sameOrigin(request, response)) return;
        if (request.method !== "GET") {
          response.writeHead(405, { allow: "GET" });
          response.end();
          return;
        }
        try {
          sendJson(response, 200, await listWorkspaces(ctx));
        } catch (error) {
          sendJson(response, 500, { ok: false, error: String(error?.message ?? error) });
        }
      }, "session-tools: workspaces");

      route("/delete", async (request, response) => {
        if (!sameOrigin(request, response)) return;
        if (request.method !== "POST") {
          response.writeHead(405, { allow: "POST" });
          response.end();
          return;
        }
        try {
          const body = await readJsonBody(request);
          const result = await deleteSession(ctx, body?.sessionId);
          sendJson(response, result.ok ? 200 : 409, result);
        } catch (error) {
          sendJson(response, 500, { ok: false, error: String(error?.message ?? error) });
        }
      }, "session-tools: delete");

      route("/workspace-path", async (request, response) => {
        if (!sameOrigin(request, response)) return;
        if (request.method !== "POST") {
          response.writeHead(405, { allow: "POST" });
          response.end();
          return;
        }
        try {
          const body = await readJsonBody(request);
          const result = await retargetWorkspace(ctx, body?.workspaceId, body?.path);
          sendJson(response, result.ok ? 200 : 409, result);
        } catch (error) {
          sendJson(response, 500, { ok: false, error: String(error?.message ?? error) });
        }
      }, "session-tools: workspace path");

      route("/move", async (request, response) => {
        if (!sameOrigin(request, response)) return;
        if (request.method !== "POST") {
          response.writeHead(405, { allow: "POST" });
          response.end();
          return;
        }
        try {
          const body = await readJsonBody(request);
          const result = await moveSession(ctx, body?.sessionId, body?.workspaceId);
          sendJson(response, result.ok ? 200 : 409, result);
        } catch (error) {
          sendJson(response, 500, { ok: false, error: String(error?.message ?? error) });
        }
      }, "session-tools: move");

      return () => {
        for (const dispose of disposers) {
          try {
            dispose();
          } catch {
            /* already removed */
          }
        }
      };
    }, "dsh-session-tools: routes");
  });
}
