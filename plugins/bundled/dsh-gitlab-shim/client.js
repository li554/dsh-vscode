/**
 * Client half of dsh-gitlab-shim: a shell-level overlay that polls the host's
 * persisted notification queue while the DSH page is visible. It is mounted
 * independently of the change-request page, so background MR events display in
 * DSH itself on any page.
 */
window.__ModuleLoader__.load({
  id: "dsh-gitlab-shim",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;
    const ROUTE = "/dsh-gitlab-shim/notifications";
    const POLL_MS = 5000;
    const DISPLAY_MS = 30000;

    function NotificationCard({ item, onDismiss }) {
      useEffect(() => {
        const timer = setTimeout(() => onDismiss(item.id), DISPLAY_MS);
        return () => clearTimeout(timer);
      }, [item.id, onDismiss]);
      const card = {
        pointerEvents: "auto",
        display: "flex",
        flexDirection: "column",
        gap: "4px",
        width: "100%",
        boxSizing: "border-box",
        padding: "12px 14px 12px 16px",
        border: "1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.28))",
        borderLeft: "4px solid #fc6d26",
        borderRadius: "12px",
        background: "var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-overlay, #222))",
        color: "var(--dsw-alias-label-primary, #f5f5f5)",
        boxShadow: "0 10px 30px rgba(0, 0, 0, 0.22)",
        lineHeight: 1.45,
        fontSize: "13px"
      };
      return h(
        "div",
        { role: "status", "data-dsh-gitlab-notification": item.id, style: card },
        h(
          "div",
          { style: { display: "flex", alignItems: "flex-start", gap: "8px" } },
          h(
            "div",
            { style: { flex: "1 1 auto", minWidth: 0 } },
            h(
              "div",
              { style: { fontSize: "11px", fontWeight: 600, letterSpacing: "0.02em", color: "#fc6d26", marginBottom: "2px" } },
              "GitLab"
            ),
            h(
              "div",
              { style: { fontSize: "13px", fontWeight: 600, overflowWrap: "anywhere" } },
              item.title || "GitLab 有新的变更"
            )
          ),
          h(
            "button",
            {
              type: "button",
              "aria-label": "关闭 GitLab 通知",
              onClick: () => onDismiss(item.id),
              style: {
                flex: "0 0 auto",
                margin: "-4px -4px 0 0",
                border: 0,
                padding: "4px 6px",
                borderRadius: "6px",
                background: "transparent",
                color: "var(--dsw-alias-label-secondary, #aaa)",
                cursor: "pointer",
                fontSize: "18px",
                lineHeight: 1
              }
            },
            "×"
          )
        ),
        item.body
          ? h(
              "div",
              { style: { color: "var(--dsw-alias-label-secondary, #bbb)", overflowWrap: "anywhere" } },
              item.body
            )
          : null,
        item.url
          ? h(
              "a",
              {
                href: item.url,
                target: "_blank",
                rel: "noopener noreferrer",
                style: { alignSelf: "flex-start", marginTop: "4px", color: "var(--dsw-alias-label-primary-bluish, #7ab7ff)", textDecoration: "none", fontWeight: 500 }
              },
              "查看 MR ↗"
            )
          : null
      );
    }

    function GitLabNotifications() {
      const [items, setItems] = useState([]);
      const seen = useRef(new Set());
      const dismiss = useCallback((id) => {
        setItems((current) => current.filter((item) => item.id !== id));
      }, []);

      useEffect(() => {
        let disposed = false;
        let busy = false;
        const poll = async () => {
          if (disposed || busy || document.visibilityState === "hidden") return;
          busy = true;
          try {
            const res = await fetch(ROUTE, { credentials: "same-origin", cache: "no-store" });
            if (res.ok) {
              const data = await res.json();
              const fresh = (Array.isArray(data && data.events) ? data.events : []).filter(
                (event) => event && typeof event.id === "string" && !seen.current.has(event.id)
              );
              if (fresh.length > 0) {
                for (const event of fresh) seen.current.add(event.id);
                setItems((current) => [...current, ...fresh].slice(-5));
                fetch(ROUTE, {
                  method: "POST",
                  credentials: "same-origin",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ ids: fresh.map((event) => event.id) })
                }).catch(() => {});
              }
            }
          } catch {
            /* transient host restart/offline: pending notifications stay queued */
          } finally {
            busy = false;
          }
        };
        const onVisible = () => {
          if (document.visibilityState === "visible") void poll();
        };
        void poll();
        const timer = setInterval(() => void poll(), POLL_MS);
        document.addEventListener("visibilitychange", onVisible);
        window.addEventListener("focus", onVisible);
        return () => {
          disposed = true;
          clearInterval(timer);
          document.removeEventListener("visibilitychange", onVisible);
          window.removeEventListener("focus", onVisible);
        };
      }, []);

      if (items.length === 0) return null;
      return h(
        "div",
        {
          className: "dsh-gitlab-shim-notifications",
          "aria-label": "GitLab 通知",
          "aria-live": "polite",
          style: {
            position: "fixed",
            top: "16px",
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 9999,
            display: "flex",
            flexDirection: "column",
            alignItems: "stretch",
            gap: "8px",
            width: "min(540px, calc(100vw - 32px))",
            pointerEvents: "none"
          }
        },
        items.map((item) => h(NotificationCard, { key: item.id, item, onDismiss: dismiss }))
      );
    }

    return {
      inject: ["slots"],
      apply(ctx) {
        ctx.slots.inject("shell.overlay", () =>
          ctx.slots.register(
            { name: "shell.overlay", id: "dsh-gitlab-shim.notifications", order: 100 },
            GitLabNotifications
          )
        );
      }
    };
  }
});
