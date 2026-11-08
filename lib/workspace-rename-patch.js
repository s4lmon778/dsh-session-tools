/**
 * Source patch: let the Workspace "重命名" dialog edit the project path too.
 *
 * The shipped `@deepseek-ai/dsh-client-ui-workspace` rename dialog only edits a
 * title. This patch adds a second input bound to the Workspace `path` and, when
 * it changed, calls `POST /dsh-session-tools/workspace-path` before the rename
 * hop. Editing a project's path is not just a registry field: the Host
 * operation also relocates every Session of that project (log header `cwd` +
 * storage directory), which is why the patch reloads the page afterwards.
 *
 * The patch is a set of exact-string replacements against the shipped bundle,
 * applied idempotently and backed up once. A future Harness update replaces the
 * file; this module detects the missing marker and re-applies on next boot.
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Marker that proves the patch is already applied. */
export const PATCH_MARKER = "dsh-session-tools: workspace rename path";

/** Candidate bundle locations, most specific first. */
export function workspaceClientCandidates(env = process.env, argv = process.argv) {
  const out = [];
  const tail = join("node_modules", "@deepseek-ai", "dsh-client-ui-workspace", "lib", "client.js");
  if (env.DSH_WORKSPACE_CLIENT) out.push(env.DSH_WORKSPACE_CLIENT);
  const entry = String(argv[1] || "");
  const marker = "/node_modules/@deepseek-ai/";
  const index = entry.indexOf(marker);
  if (index > 0) out.push(join(entry.slice(0, index), tail));
  // Walk up from the runtime entry and the binary: a desktop install keeps the
  // bundle under <app>/Contents/Resources/app/dsh/node_modules, a dev checkout
  // under <repo>/node_modules, so test both shapes at every level.
  const anchors = [dirname(entry), dirname(process.execPath || ""), process.cwd()];
  for (const anchor of anchors) {
    if (!anchor) continue;
    let dir = anchor;
    for (let depth = 0; depth < 12; depth += 1) {
      out.push(join(dir, tail));
      out.push(join(dir, "app", "dsh", tail));
      out.push(join(dir, "Resources", "app", "dsh", tail));
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  out.push(join("/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh", tail));
  out.push(join(homedir(), "Applications/DeepSeek Harness.app/Contents/Resources/app/dsh", tail));
  try {
    out.push(createRequire(import.meta.url).resolve("@deepseek-ai/dsh-client-ui-workspace/package.json").replace(/package\.json$/, "lib/client.js"));
  } catch {
    /* optional dependency: absent in a bare install */
  }
  return [...new Set(out)];
}

/** The replacement rules, in application order. */
export const RULES = [
  {
    id: "state",
    find: "\t\t\tconst [renameError, setRenameError] = (0, react.useState)(null);\n",
    replace:
      "\t\t\tconst [renameError, setRenameError] = (0, react.useState)(null);\n" +
      "\t\t\t/* dsh-session-tools: workspace rename path — 与名称一起改项目路径 */\n" +
      '\t\t\tconst renameStoredPath = (workspaces.find((w) => renameTarget !== null && w.workspaceId === renameTarget.workspaceId) || {}).path || "";\n' +
      "\t\t\tconst [renamePathDraft, setRenamePathDraft] = (0, react.useState)(renameStoredPath);\n" +
      "\t\t\tconst renamePathTrimmed = renamePathDraft.trim();\n" +
      "\t\t\tconst renamePathChanged = renamePathTrimmed !== \"\" && renamePathTrimmed !== renameStoredPath;\n" +
      '\t\t\tconst renameLocaleZh = t("cancel") === "取消";\n',
  },
  {
    id: "blocked",
    find:
      '\t\t\tconst renameBlocked = renaming || renameTrimmed === "" || renameTarget === null || renameTrimmed === renameTarget.storedTitle || renameDuplicate;\n',
    replace:
      '\t\t\tconst renameBlocked = renaming || renameTrimmed === "" || renameTarget === null || (renameTrimmed === renameTarget.storedTitle && !renamePathChanged) || renameDuplicate;\n',
  },
  {
    id: "confirm",
    find:
      "\t\t\tconst confirmRename = () => {\n" +
      "\t\t\t\tif (renameBlocked) return;\n" +
      "\t\t\t\tsetRenaming(true);\n" +
      "\t\t\t\tsetRenameError(null);\n" +
      "\t\t\t\trenameWorkspace(renameTarget.workspaceId, renameTrimmed).then(() => {\n" +
      "\t\t\t\t\tsetRenaming(false);\n" +
      "\t\t\t\t\tsettleWorkspaceAction();\n" +
      "\t\t\t\t}).catch((reason) => {\n" +
      "\t\t\t\t\tsetRenaming(false);\n" +
      "\t\t\t\t\tsetRenameError(reason instanceof Error ? reason.message : String(reason));\n" +
      "\t\t\t\t});\n" +
      "\t\t\t};\n",
    replace:
      "\t\t\tconst confirmRename = () => {\n" +
      "\t\t\t\tif (renameBlocked) return;\n" +
      "\t\t\t\tsetRenaming(true);\n" +
      "\t\t\t\tsetRenameError(null);\n" +
      "\t\t\t\t/* dsh-session-tools: workspace rename path — 路径变更先走项目重定址 */\n" +
      "\t\t\t\tconst retarget = async () => {\n" +
      "\t\t\t\t\tif (!renamePathChanged) return;\n" +
      '\t\t\t\t\tconst response = await fetch("/dsh-session-tools/workspace-path", {\n' +
      '\t\t\t\t\t\tmethod: "POST",\n' +
      '\t\t\t\t\t\theaders: { "content-type": "application/json" },\n' +
      "\t\t\t\t\t\tbody: JSON.stringify({ workspaceId: renameTarget.workspaceId, path: renamePathTrimmed })\n" +
      "\t\t\t\t\t});\n" +
      "\t\t\t\t\tconst data = await response.json().catch(() => null);\n" +
      "\t\t\t\t\tif (!response.ok || data === null || data.ok !== true) {\n" +
      '\t\t\t\t\t\tthrow new Error((data && data.error) || "HTTP " + response.status);\n' +
      "\t\t\t\t\t}\n" +
      "\t\t\t\t};\n" +
      "\t\t\t\tretarget().then(() => {\n" +
      "\t\t\t\t\tif (renameTrimmed === renameTarget.storedTitle) return null;\n" +
      "\t\t\t\t\treturn renameWorkspace(renameTarget.workspaceId, renameTrimmed);\n" +
      "\t\t\t\t}).then(() => {\n" +
      "\t\t\t\t\tsetRenaming(false);\n" +
      "\t\t\t\t\tif (renamePathChanged) {\n" +
      "\t\t\t\t\t\ttry {\n" +
      "\t\t\t\t\t\t\twindow.location.reload();\n" +
      "\t\t\t\t\t\t} catch (ignored) {}\n" +
      "\t\t\t\t\t\treturn;\n" +
      "\t\t\t\t\t}\n" +
      "\t\t\t\t\tsettleWorkspaceAction();\n" +
      "\t\t\t\t}).catch((reason) => {\n" +
      "\t\t\t\t\tsetRenaming(false);\n" +
      "\t\t\t\t\tsetRenameError(reason instanceof Error ? reason.message : String(reason));\n" +
      "\t\t\t\t});\n" +
      "\t\t\t};\n",
  },
  {
    id: "input",
    find:
      "\t\t\t\t\t\t\t\tconfirmRename();\n" +
      "\t\t\t\t\t\t\t}\n" +
      "\t\t\t\t\t\t}\n" +
      "\t\t\t\t\t}),\n" +
      "\t\t\t\t\trenameDuplicate && (0, react_jsx_runtime.jsx)(\"div\", {\n",
    replace:
      "\t\t\t\t\t\t\t\tconfirmRename();\n" +
      "\t\t\t\t\t\t\t}\n" +
      "\t\t\t\t\t\t}\n" +
      "\t\t\t\t\t}),\n" +
      "\t\t\t\t\t/* dsh-session-tools: workspace rename path — 项目路径输入 */\n" +
      "\t\t\t\t\t(0, react_jsx_runtime.jsx)(\"div\", {\n" +
      '\t\t\t\t\t\tstyle: { marginTop: 14, fontSize: 12, color: "var(--dsw-alias-label-secondary, #9a9a9a)" },\n' +
      '\t\t\t\t\t\tchildren: renameLocaleZh ? "项目路径" : "Project path"\n' +
      "\t\t\t\t\t}),\n" +
      "\t\t\t\t\t(0, react_jsx_runtime.jsx)(\"input\", {\n" +
      "\t\t\t\t\t\tclassName: WorkspaceBrowser_module_css_default.renameInput,\n" +
      "\t\t\t\t\t\tstyle: { marginTop: 6, width: \"100%\" },\n" +
      "\t\t\t\t\t\tvalue: renamePathDraft,\n" +
      '\t\t\t\t\t\t"aria-label": renameLocaleZh ? "项目路径" : "Project path",\n' +
      "\t\t\t\t\t\tspellCheck: false,\n" +
      "\t\t\t\t\t\tdisabled: renaming,\n" +
      "\t\t\t\t\t\tonChange: (e) => {\n" +
      "\t\t\t\t\t\t\tsetRenamePathDraft(e.target.value);\n" +
      "\t\t\t\t\t\t\tsetRenameError(null);\n" +
      "\t\t\t\t\t\t},\n" +
      "\t\t\t\t\t\tonKeyDown: (e) => {\n" +
      '\t\t\t\t\t\t\tif (e.key !== "Enter") return;\n' +
      "\t\t\t\t\t\t\te.preventDefault();\n" +
      "\t\t\t\t\t\t\tconfirmRename();\n" +
      "\t\t\t\t\t\t}\n" +
      "\t\t\t\t\t}),\n" +
      "\t\t\t\t\trenamePathChanged && (0, react_jsx_runtime.jsx)(\"div\", {\n" +
      '\t\t\t\t\t\tstyle: { marginTop: 8, fontSize: 12, color: "var(--dsw-alias-label-tertiary, #8a8a8a)" },\n' +
      '\t\t\t\t\t\tchildren: renameLocaleZh ? "该项目的会话会一起迁移到新目录" : "This project\'s sessions move to the new directory"\n' +
      "\t\t\t\t\t}),\n" +
      '\t\t\t\t\trenameDuplicate && (0, react_jsx_runtime.jsx)("div", {\n',
  },
];

/** Apply every rule to one source string; throws when an anchor is missing. */
export function patchSource(source) {
  let out = source;
  for (const rule of RULES) {
    if (!out.includes(rule.find)) throw new Error(`workspace rename patch: anchor "${rule.id}" not found`);
    out = out.replace(rule.find, rule.replace);
  }
  return out;
}

/**
 * Patch the shipped Workspace client bundle in place (idempotent, one backup).
 * @returns {{ok: boolean, path?: string, status: string, error?: string}}
 */
export function patchWorkspaceRename(options = {}) {
  const candidates = options.files ?? workspaceClientCandidates();
  const file = candidates.find((candidate) => existsSync(candidate));
  if (file === undefined) return { ok: false, status: "missing", error: "workspace client bundle not found" };
  const source = readFileSync(file, "utf8");
  if (source.includes(PATCH_MARKER)) return { ok: true, status: "already", path: file };
  let patched;
  try {
    patched = patchSource(source);
  } catch (error) {
    return { ok: false, status: "anchor-missing", path: file, error: String(error?.message ?? error) };
  }
  if (options.dryRun === true) return { ok: true, status: "dry-run", path: file, source: patched };
  const backup = `${file}.bak-session-tools`;
  if (!existsSync(backup)) copyFileSync(file, backup);
  writeFileSync(file, patched);
  return { ok: true, status: "patched", path: file };
}
