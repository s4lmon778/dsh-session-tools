import assert from "node:assert/strict";
import test from "node:test";
import { PATCH_MARKER, patchSource, RULES } from "../lib/workspace-rename-patch.js";

/** A miniature of the shipped dialog region: every anchor the rules need. */
const FIXTURE = [
  "\t\t\tconst [renameError, setRenameError] = (0, react.useState)(null);",
  '\t\t\tconst renameTrimmed = renameDraft.trim();',
  '\t\t\tconst renameBlocked = renaming || renameTrimmed === "" || renameTarget === null || renameTrimmed === renameTarget.storedTitle || renameDuplicate;',
  "\t\t\tconst confirmRename = () => {",
  "\t\t\t\tif (renameBlocked) return;",
  "\t\t\t\tsetRenaming(true);",
  "\t\t\t\tsetRenameError(null);",
  "\t\t\t\trenameWorkspace(renameTarget.workspaceId, renameTrimmed).then(() => {",
  "\t\t\t\t\tsetRenaming(false);",
  "\t\t\t\t\tsettleWorkspaceAction();",
  "\t\t\t\t}).catch((reason) => {",
  "\t\t\t\t\tsetRenaming(false);",
  "\t\t\t\t\tsetRenameError(reason instanceof Error ? reason.message : String(reason));",
  "\t\t\t\t});",
  "\t\t\t};",
  "\t\t\t\t\t\t\t\tconfirmRename();",
  "\t\t\t\t\t\t\t}",
  "\t\t\t\t\t\t}",
  "\t\t\t\t\t}),",
  '\t\t\t\t\trenameDuplicate && (0, react_jsx_runtime.jsx)("div", {',
  "",
].join("\n");

test("patchSource adds the path field, the retarget call and the hint", () => {
  const out = patchSource(FIXTURE);
  assert.ok(out.includes(PATCH_MARKER));
  assert.ok(out.includes("renamePathDraft"));
  assert.ok(out.includes("/dsh-session-tools/workspace-path"));
  assert.ok(out.includes("项目路径"));
  assert.ok(out.includes("window.location.reload()"));
  // The original rename hop survives for the title-only case.
  assert.ok(out.includes("renameWorkspace(renameTarget.workspaceId, renameTrimmed)"));
  // Hooks stay unconditional and in order: the path state follows the error state.
  assert.ok(out.indexOf("renameError, setRenameError") < out.indexOf("renamePathDraft"));
});

test("every rule is applied exactly once", () => {
  const out = patchSource(FIXTURE);
  for (const rule of RULES) assert.equal(out.split(rule.replace).length - 1, 1, rule.id);
});

test("a missing anchor fails loudly instead of half-patching", () => {
  assert.throws(() => patchSource(FIXTURE.replace("const confirmRename = () => {", "const confirmRename = async () => {")), /anchor "confirm" not found/);
});
