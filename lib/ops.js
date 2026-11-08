/**
 * Host-side session management operations: hard-delete one Session (and its
 * delegated children) and move one Session into another Workspace.
 *
 * Both operations work on the same durable facts the Session list is derived
 * from: the JSONL log (header `cwd`), the Workspace registry (ordered
 * `sessionIds`), and the live stores. The routes that call these functions run
 * in the Host process, so the in-memory caches the registry keeps are updated
 * in place; the browser then reloads and re-reads everything from disk.
 */
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  encodeSegment,
  findLogFile,
  findSessionDir,
  projectKey,
  readLogText,
  rewriteHeaderLine,
  sessionRoot,
  writeLogText,
} from "./paths.js";

/** Resolve one Host service without throwing when the deployment omits it. */
function service(ctx, name) {
  try {
    return ctx.get(name);
  } catch {
    return undefined;
  }
}

/** Persisted headers, keyed by session id. */
async function sessionHeaders(ctx) {
  const persistence = service(ctx, "sessionPersistence");
  if (!persistence || typeof persistence.list !== "function") return new Map();
  const snapshots = await persistence.list();
  const map = new Map();
  for (const snapshot of snapshots) {
    const header = snapshot?.header;
    if (header && typeof header.id === "string") map.set(header.id, header);
  }
  return map;
}

/** Every session delegated by `rootId`, breadth-first, root excluded from the tail. */
function descendantsOf(headers, rootId) {
  const children = new Map();
  for (const header of headers.values()) {
    const parent = header.parentSession;
    if (typeof parent !== "string") continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(header.id);
  }
  const out = [];
  const queue = [...(children.get(rootId) ?? [])];
  const seen = new Set([rootId]);
  while (queue.length > 0) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    queue.push(...(children.get(id) ?? []));
  }
  return out;
}

/** Stop whatever work the Session is running; a running turn would rewrite the log we are about to touch. */
async function stopSession(ctx, sessionId) {
  const agents = service(ctx, "agents");
  const agent = agents?.get?.(sessionId);
  if (!agent) return false;
  const running = agent.status === "running" || (agent.phase?.kind !== undefined && agent.phase.kind !== "idle");
  if (!running) return false;
  try {
    await Promise.resolve(agent.cancel({ kind: "user" }, { keepInbox: true }));
  } catch {
    /* a Session that refuses cancellation is still detached below */
  }
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const idle = agent.status !== "running" && (agent.phase?.kind === undefined || agent.phase.kind === "idle");
    if (idle) return true;
    await new Promise((done) => setTimeout(done, 80));
  }
  return true;
}

/** Remove one live Session from the Host store so it stops being listed and appended. */
function detachLiveSession(ctx, sessionId) {
  const store = service(ctx, "sessions")?.store;
  const entry = store?.get?.(sessionId);
  if (!entry) return false;
  try {
    if (typeof entry.detach === "function") {
      entry.detach();
      return true;
    }
  } catch {
    /* fall through: the log delete below still wins on the next list */
  }
  try {
    store.delete(sessionId);
    return true;
  } catch {
    return false;
  }
}

/** Close every open persistence handle of one Session (releases the write claim). */
async function closeHandles(ctx, sessionId) {
  const persistence = service(ctx, "sessionPersistence");
  const handles = persistence?.openHandles;
  if (!handles || typeof handles[Symbol.iterator] !== "function") return 0;
  let closed = 0;
  for (const handle of [...handles]) {
    if (handle?.id !== sessionId) continue;
    try {
      await handle.close?.();
      closed += 1;
    } catch {
      /* closing is best effort; the delete/move below is authoritative */
    }
  }
  return closed;
}

/** Drop one id from every registry account: workspace membership, pins, archive set, header cache. */
async function forgetInRegistry(ctx, sessionId) {
  const registry = service(ctx, "workspaceRegistry");
  if (!registry) return;
  for (const workspace of registry.list?.() ?? []) {
    try {
      if (workspace.sessionIds.includes(sessionId)) await workspace.detachSession(sessionId);
    } catch {
      /* keep pruning the remaining accounts */
    }
  }
  try {
    await registry.unarchiveSession(sessionId);
  } catch {
    /* idempotent on the Host; a stale id is not an error here */
  }
  try {
    await registry.unpinSession(sessionId);
  } catch {
    /* same */
  }
  for (const map of [registry.headers, registry.sessionPaths, registry.missingSessionPaths, registry.invalidSessionPaths]) {
    try {
      map?.delete?.(sessionId);
    } catch {
      /* caches are optional */
    }
  }
}

/** Workspaces offered as a move target. */
export async function listWorkspaces(ctx) {
  const registry = service(ctx, "workspaceRegistry");
  const items = (registry?.list?.() ?? []).map((workspace) => ({
    workspaceId: workspace.id,
    title: workspace.title,
    path: workspace.path,
    sessionIds: [...(workspace.sessionIds ?? [])],
  }));
  return { ok: true, workspaces: items };
}

/**
 * Hard-delete one Session: stop its work, detach it, remove its log directory,
 * remove its delegated children, and clear every registry account of the ids.
 */
export async function deleteSession(ctx, sessionId) {
  const id = String(sessionId || "");
  if (!id) return { ok: false, error: "缺少会话 ID" };
  const headers = await sessionHeaders(ctx);
  let header = headers.get(id);
  // A Session created but never written to disk lives only in the Host store;
  // it still has to be deletable.
  const liveOnly = header === undefined && service(ctx, "sessions")?.get?.(id) !== undefined;
  if (header === undefined && liveOnly) header = service(ctx, "sessions").get(id).header;
  if (header === undefined) return { ok: false, error: "会话不存在或已经被删除" };
  const ids = [id, ...descendantsOf(headers, id)];
  const root = sessionRoot(ctx);
  const removed = [];
  const missing = [];
  const stopped = [];

  for (const target of ids) {
    if (await stopSession(ctx, target)) stopped.push(target);
    detachLiveSession(ctx, target);
    await closeHandles(ctx, target);
  }

  for (const target of ids) {
    const dir = findSessionDir(root, target);
    if (dir === undefined) {
      missing.push(target);
    } else {
      try {
        rmSync(dir, { recursive: true, force: true });
        removed.push(dir);
      } catch (error) {
        return { ok: false, error: `删除会话目录失败：${error instanceof Error ? error.message : String(error)}` };
      }
    }
    // Registry accounts are cleared even when the log was never materialized.
    await forgetInRegistry(ctx, target);
  }
  if (removed.length === 0 && missing.length > 0 && !liveOnly) {
    return { ok: false, error: "找不到该会话的存储目录，未做任何删除" };
  }
  return { ok: true, deleted: ids, removed, stopped, liveOnly, sessionId: id };
}

/** Rewrite one Session log header `cwd` and relocate its directory under the new project key. */
async function relocateSession(ctx, sessionId, newCwd, root) {
  const fromDir = findSessionDir(root, sessionId);
  if (fromDir === undefined) return { ok: false, error: "该会话还没有写入磁盘（先发一条消息，再移动）" };
  const logPath = findLogFile(fromDir);
  if (logPath === undefined) return { ok: false, error: "会话日志文件缺失" };

  await stopSession(ctx, sessionId);
  detachLiveSession(ctx, sessionId);
  await closeHandles(ctx, sessionId);

  let rewritten;
  try {
    const { text, compressed } = readLogText(logPath);
    const result = rewriteHeaderLine(text, { cwd: newCwd });
    const toDir = join(root, projectKey(newCwd), encodeSegment(sessionId));
    mkdirSync(toDir, { recursive: true });
    for (const name of readdirSync(fromDir)) {
      const from = join(fromDir, name);
      if (from === logPath) continue;
      try {
        copyFileSync(from, join(toDir, name));
      } catch {
        /* session-local side artifacts are optional */
      }
    }
    writeLogText(join(toDir, basename(logPath)), result.text, compressed);
    rmSync(fromDir, { recursive: true, force: true });
    rewritten = { header: result.header, next: result.next, dir: toDir };
  } catch (error) {
    return { ok: false, error: `改写会话日志失败：${error instanceof Error ? error.message : String(error)}` };
  }

  const registry = service(ctx, "workspaceRegistry");
  registry?.headers?.set?.(sessionId, rewritten.next);
  registry?.sessionPaths?.set?.(sessionId, newCwd);
  registry?.missingSessionPaths?.delete?.(sessionId);
  registry?.invalidSessionPaths?.delete?.(sessionId);
  return { ok: true, dir: rewritten.dir, header: rewritten.header, next: rewritten.next };
}

/**
 * Move one Session into another Workspace: rewrite the log header `cwd`, move
 * the session directory under the target project key, and re-account the id in
 * the registry. The Session keeps its own history and id.
 */
export async function moveSession(ctx, sessionId, workspaceId) {
  const id = String(sessionId || "");
  const targetId = String(workspaceId || "");
  if (!id || !targetId) return { ok: false, error: "缺少会话或项目 ID" };
  const registry = service(ctx, "workspaceRegistry");
  if (!registry) return { ok: false, error: "工作区注册表不可用" };
  const target = registry.get(targetId);
  if (!target) return { ok: false, error: "目标项目不存在" };
  const headers = await sessionHeaders(ctx);
  const header = headers.get(id);
  if (header === undefined) return { ok: false, error: "会话不存在" };
  if (header.cwd === target.path) {
    return { ok: true, unchanged: true, sessionId: id, workspaceId: targetId };
  }
  const root = sessionRoot(ctx);
  const relocated = await relocateSession(ctx, id, target.path, root);
  if (!relocated.ok) return relocated;

  for (const workspace of registry.list?.() ?? []) {
    try {
      if (workspace.id !== target.id && workspace.sessionIds.includes(id)) await workspace.detachSession(id);
    } catch {
      /* the attach below still decides membership */
    }
  }
  try {
    await target.attachSession(id);
  } catch (error) {
    return {
      ok: false,
      error: `会话文件已迁移，但项目归属校验失败：${error instanceof Error ? error.message : String(error)}`,
      sessionId: id,
      workspaceId: targetId,
    };
  }
  return {
    ok: true,
    sessionId: id,
    workspaceId: targetId,
    from: header.cwd,
    to: target.path,
    dir: relocated.dir,
  };
}

/**
 * Repoint one Workspace at another directory. Every Session of the project
 * moves with it (log header `cwd` + storage directory), so the membership the
 * user sees stays intact instead of collapsing into "未分组".
 */
export async function retargetWorkspace(ctx, workspaceId, rawPath) {
  const id = String(workspaceId || "");
  const nextPath = String(rawPath || "").trim();
  if (!id || !nextPath) return { ok: false, error: "缺少项目 ID 或新路径" };
  const registry = service(ctx, "workspaceRegistry");
  if (!registry) return { ok: false, error: "工作区注册表不可用" };
  const workspace = registry.get(id);
  if (!workspace) return { ok: false, error: "项目不存在" };
  if (!nextPath.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(nextPath)) {
    return { ok: false, error: "请填写绝对路径" };
  }
  let normalized;
  try {
    normalized = await realpath(nextPath);
  } catch {
    return { ok: false, error: `目录不存在：${nextPath}` };
  }
  let stats;
  try {
    stats = await stat(normalized);
  } catch {
    return { ok: false, error: `目录不可读：${nextPath}` };
  }
  if (!stats.isDirectory()) return { ok: false, error: `不是目录：${nextPath}` };
  if (normalized === workspace.path) return { ok: true, unchanged: true, workspaceId: id };
  const clash = (registry.list?.() ?? []).find((candidate) => candidate.id !== id && candidate.path === normalized);
  if (clash) return { ok: false, error: `该目录已属于项目「${clash.title}」` };

  const root = sessionRoot(ctx);
  const headers = await sessionHeaders(ctx);
  const members = [...(workspace.sessionIds ?? [])];
  const moving = new Set(members);
  for (const member of members) {
    for (const child of descendantsOf(headers, member)) {
      if (headers.get(child)?.cwd === workspace.path) moving.add(child);
    }
  }

  const moved = [];
  const failed = [];
  for (const sessionId of moving) {
    if (headers.get(sessionId)?.cwd !== workspace.path) continue;
    const relocated = await relocateSession(ctx, sessionId, normalized, root);
    if (relocated.ok) moved.push(sessionId);
    else failed.push({ sessionId, error: relocated.error });
  }
  if (failed.length > 0 && moved.length === 0) {
    return { ok: false, error: `会话未能迁移：${failed[0].error}` };
  }

  try {
    await workspace.mutate((record) => ({ ...record, path: normalized }));
  } catch (error) {
    return { ok: false, error: `写入项目路径失败：${error instanceof Error ? error.message : String(error)}` };
  }
  return {
    ok: true,
    workspaceId: id,
    from: workspace.path,
    to: normalized,
    moved,
    failed,
  };
}
