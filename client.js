/**
 * dsh-session-tools — browser half.
 *
 * Registers two Session context-menu entries the shipped Harness does not
 * provide:
 *   · 移动到项目 — a submenu listing every other Workspace; the Session log
 *     header's `cwd`, its project directory and its registry membership move.
 *   · 删除会话 — a destructive entry that asks for confirmation and then
 *     removes the Session log, its delegated children and every registry
 *     account of the id.
 *
 * Both call the Host routes registered by ./lib/index.js and reload the page so
 * every derived list (Session list, Workspace tree, search index) is rebuilt
 * from the mutated durable state.
 */
window.__ModuleLoader__.load({
  id: "dsh-session-tools",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const react = require("react");
    const h = react.createElement;
    const { useEffect, useState } = react;

    /** Icon components come from the shipped primitives bundle; menus degrade to text-only when absent. */
    let primitives = null;
    try {
      primitives = require("@deepseek-ai/dsh-client-ui-primitives");
    } catch {
      primitives = null;
    }

    const name = "dsh-session-tools";
    const inject = ["contextMenus", "locale", "sessions", "workspaces", "slots"];
    const NS = "sessionTools";

    const zh = {
      "menu.move": "移动到项目",
      "menu.move.empty": "没有其他项目",
      "menu.delete": "删除会话",
      "confirm.title": "删除会话？",
      "confirm.desc": "「{title}」的对话记录、子智能体会话与项目归属都会从本机删除，无法恢复。",
      "confirm.action": "删除",
      "confirm.cancel": "取消",
      "confirm.busy": "正在删除…",
      "move.busy": "正在移动…",
      "toast.deleted": "会话已删除",
      "toast.moved": "已移动到「{title}」",
      "toast.failed": "操作失败：{error}",
      "toast.reload": "刷新页面以查看结果",
    };

    const en = {
      "menu.move": "Move to project",
      "menu.move.empty": "No other project",
      "menu.delete": "Delete session",
      "confirm.title": "Delete this session?",
      "confirm.desc": "The transcript of \"{title}\", its delegated child sessions and its project membership are removed from this machine. This cannot be undone.",
      "confirm.action": "Delete",
      "confirm.cancel": "Cancel",
      "confirm.busy": "Deleting…",
      "move.busy": "Moving…",
      "toast.deleted": "Session deleted",
      "toast.moved": "Moved to \"{title}\"",
      "toast.failed": "Failed: {error}",
      "toast.reload": "Reload the page to see the result",
    };

    /* ---------------------------------------------------------------- store */

    /** One pending confirmation, shared by every mounted dialog. */
    const dialogState = { value: null };
    const dialogListeners = new Set();

    function openDialog(next) {
      dialogState.value = next;
      for (const listener of dialogListeners) listener();
    }

    function closeDialog() {
      const current = dialogState.value;
      dialogState.value = null;
      for (const listener of dialogListeners) listener();
      current?.onCancel?.();
    }

    function useDialog() {
      const [, bump] = useState(0);
      useEffect(() => {
        const listener = () => bump((value) => value + 1);
        dialogListeners.add(listener);
        return () => dialogListeners.delete(listener);
      }, []);
      return dialogState.value;
    }

    /* ------------------------------------------------------------------ api */

    function apiUrl(path) {
      try {
        return new URL(path, window.location.origin).toString();
      } catch {
        return path;
      }
    }

    async function apiJson(path, body) {
      const response = await fetch(apiUrl(path), {
        method: "POST",
        cache: "no-store",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      const text = await response.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        throw new Error(`${response.status} non-json response`);
      }
      if (!response.ok || !data?.ok) throw new Error(data?.error || `${response.status} ${response.statusText}`);
      return data;
    }

    function reloadPage() {
      try {
        window.location.reload();
      } catch {
        /* the next manual refresh picks the change up */
      }
    }

    /* --------------------------------------------------------------- dialog */

    const styles = {
      backdrop: {
        position: "fixed",
        inset: 0,
        zIndex: 2147483000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "rgba(0, 0, 0, 0.42)",
        backdropFilter: "blur(2px)",
      },
      panel: {
        width: "min(420px, calc(100vw - 48px))",
        boxSizing: "border-box",
        padding: "20px 22px 16px",
        borderRadius: 14,
        border: "1px solid var(--dsw-alias-border-subtle, rgba(255,255,255,0.12))",
        background: "var(--dsw-alias-bg-layer-2, #232323)",
        color: "var(--dsw-alias-text-primary, #f2f2f2)",
        boxShadow: "0 24px 64px rgba(0,0,0,0.45)",
        font: "14px/1.55 -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
      },
      title: { margin: "0 0 8px", fontSize: 16, fontWeight: 600 },
      desc: { margin: "0 0 18px", color: "var(--dsw-alias-text-secondary, #b6b6b6)", wordBreak: "break-word" },
      row: { display: "flex", justifyContent: "flex-end", gap: 8 },
      button: {
        padding: "7px 14px",
        borderRadius: 9,
        border: "1px solid var(--dsw-alias-border-subtle, rgba(255,255,255,0.14))",
        background: "transparent",
        color: "inherit",
        font: "inherit",
        cursor: "pointer",
      },
      danger: {
        padding: "7px 14px",
        borderRadius: 9,
        border: "1px solid transparent",
        background: "var(--dsw-alias-danger, #d9534f)",
        color: "#fff",
        font: "inherit",
        cursor: "pointer",
      },
    };

    function ConfirmDialog() {
      const pending = useDialog();
      if (pending === null) return null;
      return h(
        "div",
        {
          style: styles.backdrop,
          role: "presentation",
          onMouseDown: (event) => {
            if (event.target === event.currentTarget) closeDialog();
          },
          onKeyDown: (event) => {
            if (event.key === "Escape") closeDialog();
          },
        },
        h(
          "div",
          { style: styles.panel, role: "dialog", "aria-modal": "true", "aria-label": pending.title },
          h("p", { style: styles.title }, pending.title),
          h("p", { style: styles.desc }, pending.description),
          h(
            "div",
            { style: styles.row },
            h(
              "button",
              { type: "button", style: styles.button, onClick: () => closeDialog() },
              pending.cancelLabel,
            ),
            h(
              "button",
              {
                type: "button",
                style: styles.danger,
                disabled: pending.busy === true,
                onClick: () => {
                  if (pending.busy === true) return;
                  openDialog({ ...pending, busy: true });
                  Promise.resolve(pending.onConfirm()).catch((error) => {
                    openDialog({ ...pending, busy: false, error: String(error?.message ?? error) });
                  });
                },
              },
              pending.busy === true ? pending.busyLabel : pending.confirmLabel,
            ),
          ),
          pending.error
            ? h("p", { style: { ...styles.desc, margin: "12px 0 0", color: "var(--dsw-alias-danger, #d9534f)" } }, pending.error)
            : null,
        ),
      );
    }

    /* ------------------------------------------------------------------ app */

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), "session-tools: locale");
      const t = ctx.locale.bind(NS);

      const icons = {
        "session-tools.folder": primitives?.IconFolderOpenOutlineRegular,
        "session-tools.trash": primitives?.IconTrashOutlineRegular,
      };
      if (ctx.slots?.inject && icons["session-tools.folder"] !== undefined) {
        ctx.slots.inject("contextMenu.icon", function* registerSessionToolIcons() {
          for (const [key, Icon] of Object.entries(icons)) {
            if (Icon === undefined) continue;
            yield ctx.slots.register({ name: "contextMenu.icon", key }, Icon);
          }
        });
      }

      const workspacesOf = () => ctx.workspaces.list.getSnapshot()?.items ?? [];
      const notifyFailure = (error) => {
        const text = t("toast.failed").replace("{error}", String(error?.message ?? error));
        try {
          ctx.contextMenus.notify(text);
        } catch {
          /* a toast is nice to have; the dialog keeps the error visible */
        }
      };

      ctx.effect(
        () =>
          ctx.contextMenus.register({
            id: "session-tools.move",
            target: "session",
            order: 350,
            observe: () => [ctx.workspaces.list, ctx.sessions.list, ctx.locale],
            resolve: ({ sessionId }) => {
              const items = workspacesOf();
              const current = items.find((workspace) => (workspace.sessionIds ?? []).includes(sessionId));
              const targets = items.filter((workspace) => workspace.workspaceId !== current?.workspaceId);
              if (targets.length === 0) {
                return [{ id: "move", label: t("menu.move"), icon: { key: "session-tools.folder" }, disabled: true }];
              }
              return [
                {
                  id: "move",
                  label: t("menu.move"),
                  icon: { key: "session-tools.folder" },
                  failureLabel: t("toast.failed").replace("{error}", t("menu.move.empty")),
                  children: targets.map((workspace) => ({
                    id: `move:${workspace.workspaceId}`,
                    label: workspace.title || workspace.path,
                    failureLabel: t("toast.failed").replace("{error}", "move"),
                    run: async () => {
                      try {
                        await apiJson("/dsh-session-tools/move", { sessionId, workspaceId: workspace.workspaceId });
                        reloadPage();
                      } catch (error) {
                        notifyFailure(error);
                        throw error;
                      }
                    },
                  })),
                },
              ];
            },
          }),
        "session-tools: move menu",
      );

      ctx.effect(
        () =>
          ctx.contextMenus.register({
            id: "session-tools.delete",
            target: "session",
            order: 650,
            observe: () => [ctx.locale],
            resolve: ({ sessionId, displayTitle }) => [
              {
                id: "delete",
                label: t("menu.delete"),
                icon: { key: "session-tools.trash" },
                danger: true,
                separatorBefore: true,
                failureLabel: t("toast.failed").replace("{error}", "delete"),
                run: () =>
                  openDialog({
                    title: t("confirm.title"),
                    description: t("confirm.desc").replace("{title}", String(displayTitle ?? sessionId)),
                    confirmLabel: t("confirm.action"),
                    cancelLabel: t("confirm.cancel"),
                    busyLabel: t("confirm.busy"),
                    onConfirm: async () => {
                      await apiJson("/dsh-session-tools/delete", { sessionId });
                      reloadPage();
                    },
                    onCancel: () => {},
                  }),
              },
            ],
          }),
          "session-tools: delete menu",
      );

      // The dialog lives in the shell overlay so it survives menu teardown.
      if (ctx.slots?.inject) {
        ctx.slots.inject("shell.overlay", () =>
          ctx.slots.register({ name: "shell.overlay", id: "dsh-session-tools-dialog", order: 90 }, () =>
            h(ConfirmDialog, null),
          ),
        );
      }
    }

    exports.name = name;
    exports.inject = inject;
    exports.apply = apply;
    return module.exports;
  },
});
