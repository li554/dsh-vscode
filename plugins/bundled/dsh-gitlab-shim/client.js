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

    async function requestJson(url, options) {
      const init = { credentials: "same-origin", cache: "no-store", ...(options || {}) };
      const headers = { accept: "application/json", ...(options && options.body ? { "content-type": "application/json" } : {}) };
      init.headers = { ...headers, ...(options && options.headers ? options.headers : {}) };
      const res = await fetch(url, init);
      let data = null;
      try { data = await res.json(); } catch { /* non-JSON failure response */ }
      return { ok: res.ok, status: res.status, data };
    }

    const pageStyle = {
      maxWidth: "760px",
      padding: "4px 4px 40px",
      display: "flex",
      flexDirection: "column",
      gap: "16px",
      fontSize: "14px",
      lineHeight: 1.55,
      color: "var(--dsw-alias-label-primary, inherit)"
    };
    const cardStyle = {
      display: "flex",
      flexDirection: "column",
      gap: "12px",
      padding: "16px",
      border: "1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.25))",
      borderRadius: "12px",
      background: "var(--dsw-alias-bg-layer-1, transparent)"
    };
    const labelStyle = { display: "flex", flexDirection: "column", gap: "6px", fontSize: "13px", fontWeight: 600 };
    const hintStyle = { fontSize: "12px", fontWeight: 400, color: "var(--dsw-alias-label-secondary, #888)" };
    const inputStyle = {
      boxSizing: "border-box",
      width: "100%",
      padding: "8px 10px",
      borderRadius: "8px",
      border: "1px solid var(--dsw-alias-border-l4, rgba(127,127,127,.38))",
      background: "var(--dsw-alias-bg-base, transparent)",
      color: "var(--dsw-alias-label-primary, inherit)",
      fontFamily: "inherit",
      fontSize: "13px"
    };
    const primaryButton = {
      alignSelf: "flex-start",
      padding: "8px 14px",
      borderRadius: "8px",
      border: "1px solid transparent",
      background: "#3559d6",
      color: "#fff",
      cursor: "pointer",
      fontFamily: "inherit",
      fontSize: "13px",
      fontWeight: 600
    };
    const secondaryButton = {
      padding: "5px 10px",
      borderRadius: "7px",
      border: "1px solid var(--dsw-alias-border-l4, rgba(127,127,127,.38))",
      background: "transparent",
      color: "var(--dsw-alias-label-primary, inherit)",
      cursor: "pointer",
      fontFamily: "inherit",
      fontSize: "12px"
    };
    const messageStyle = (color) => ({
      padding: "9px 12px",
      borderRadius: "8px",
      border: `1px solid color-mix(in srgb, ${color} 40%, transparent)`,
      color,
      fontSize: "13px",
      overflowWrap: "anywhere"
    });

    function GitLabSettings() {
      const [loading, setLoading] = useState(true);
      const [hosts, setHosts] = useState([]);
      const [address, setAddress] = useState("https://gitlab.com");
      const [token, setToken] = useState("");
      const [enabled, setEnabled] = useState(true);
      const [interval, setIntervalValue] = useState("15");
      const [busy, setBusy] = useState("");
      const [notice, setNotice] = useState("");
      const [error, setError] = useState("");

      const refresh = useCallback(async () => {
        try {
          const [credentialResult, settingsResult] = await Promise.all([
            requestJson("/dsh-gitlab-shim/credentials"),
            requestJson("/dsh-gitlab-shim/settings")
          ]);
          if (!credentialResult.ok || !settingsResult.ok) throw new Error("无法读取当前 GitLab 配置");
          setHosts(Array.isArray(credentialResult.data.hosts) ? credentialResult.data.hosts : []);
          const prefs = settingsResult.data.preferences || {};
          setEnabled(prefs.enabled !== false);
          setIntervalValue(String(Math.max(1, Math.round(Number(prefs.intervalMs || 15000) / 1000))));
        } catch (err) {
          setError(String(err && err.message ? err.message : err));
        } finally {
          setLoading(false);
        }
      }, []);

      useEffect(() => {
        void refresh();
      }, [refresh]);

      const saveToken = async (event) => {
        event.preventDefault();
        setNotice("");
        setError("");
        if (!address.trim()) { setError("请输入 GitLab 地址。"); return; }
        if (!token.trim()) { setError("请输入 GitLab 访问令牌。"); return; }
        setBusy("token");
        try {
          const result = await requestJson("/dsh-gitlab-shim/credentials", {
            method: "POST",
            body: JSON.stringify({ action: "save", address: address.trim(), token })
          });
          if (!result.data || !result.data.ok) {
            setError((result.data && result.data.error) || `令牌验证失败（HTTP ${result.status}）`);
            return;
          }
          setToken("");
          if (Array.isArray(result.data.hosts)) setHosts(result.data.hosts);
          const user = result.data.username ? `，用户 ${result.data.username}` : "";
          setNotice(`已验证 ${result.data.host}${user}；后台监控将按当前设置开始检查。`);
        } catch (err) {
          setError("无法连接 DSH 宿主：" + String(err && err.message ? err.message : err));
        } finally {
          setBusy("");
        }
      };

      const removeHost = async (host) => {
        setNotice("");
        setError("");
        setBusy("remove:" + host);
        try {
          const result = await requestJson("/dsh-gitlab-shim/credentials", {
            method: "POST",
            body: JSON.stringify({ action: "remove", host })
          });
          if (!result.data || !result.data.ok) {
            setError((result.data && result.data.error) || `清除令牌失败（HTTP ${result.status}）`);
            return;
          }
          if (Array.isArray(result.data.hosts)) setHosts(result.data.hosts);
          setNotice(`已清除 ${host} 的本地令牌。`);
        } catch (err) {
          setError("无法连接 DSH 宿主：" + String(err && err.message ? err.message : err));
        } finally {
          setBusy("");
        }
      };

      const saveMonitor = async () => {
        setNotice("");
        setError("");
        const seconds = Number(interval);
        if (!Number.isInteger(seconds) || seconds < 5 || seconds > 3600) {
          setError("轮询间隔必须是 5 到 3600 之间的整数秒。");
          return;
        }
        setBusy("settings");
        try {
          const result = await requestJson("/dsh-gitlab-shim/settings", {
            method: "POST",
            body: JSON.stringify({ enabled, intervalMs: seconds * 1000 })
          });
          if (!result.data || !result.data.ok) {
            setError((result.data && result.data.error) || `保存监控设置失败（HTTP ${result.status}）`);
            return;
          }
          const prefs = result.data.preferences;
          setEnabled(prefs.enabled !== false);
          setIntervalValue(String(Math.max(1, Math.round(prefs.intervalMs / 1000))));
          setNotice(prefs.enabled ? `后台监控已启用，每 ${Math.round(prefs.intervalMs / 1000)} 秒检查一次。` : "后台监控已停用，待处理提醒会继续保留。");
        } catch (err) {
          setError("无法连接 DSH 宿主：" + String(err && err.message ? err.message : err));
        } finally {
          setBusy("");
        }
      };

      if (loading) {
        return h("div", { style: pageStyle }, h("div", { style: hintStyle }, "正在读取 GitLab 设置…"));
      }

      return h(
        "div",
        { style: pageStyle, "data-dsh-gitlab-settings": "true" },
        h(
          "div",
          {},
          h("h2", { style: { margin: "0 0 6px", fontSize: "22px", fontWeight: 650 } }, "GitLab 监控"),
          h("div", { style: hintStyle }, "令牌和监控配置只保存在 DSH 数据目录，不写入 VS Code 设置。")
        ),
        notice ? h("div", { role: "status", style: messageStyle("#2e9d63") }, notice) : null,
        error ? h("div", { role: "alert", style: messageStyle("#c94a4a") }, error) : null,
        h(
          "section",
          { style: cardStyle },
          h("h3", { style: { margin: 0, fontSize: "16px", fontWeight: 650 } }, "GitLab 访问令牌"),
          h("div", { style: hintStyle }, "使用具有 api 权限的个人、项目或群组访问令牌。支持 GitLab.com 和通过 http(s) 访问的自建实例。"),
          hosts.length
            ? h(
                "div",
                { style: { display: "flex", flexDirection: "column", gap: "8px" } },
                h("div", { style: { fontSize: "12px", fontWeight: 600, color: "var(--dsw-alias-label-secondary, #888)" } }, "已保存的主机"),
                hosts.map((entry) =>
                  h(
                    "div",
                    {
                      key: entry.host,
                      "data-dsh-gitlab-host": entry.host,
                      style: {
                        display: "flex",
                        alignItems: "center",
                        gap: "10px",
                        padding: "8px 10px",
                        borderRadius: "8px",
                        border: "1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.25))"
                      }
                    },
                    h(
                      "div",
                      { style: { flex: "1 1 auto", minWidth: 0 } },
                      h("div", { style: { fontWeight: 600, overflowWrap: "anywhere" } }, entry.host),
                      h("div", { style: hintStyle }, `${entry.protocol || "https"} · ${entry.username ? "已验证：" + entry.username : "已保存令牌"}`)
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        disabled: Boolean(busy),
                        onClick: () => void removeHost(entry.host),
                        style: { ...secondaryButton, opacity: busy ? 0.6 : 1 }
                      },
                      "清除令牌"
                    )
                  )
                )
              )
            : null,
          h(
            "form",
            { onSubmit: saveToken, style: { display: "flex", flexDirection: "column", gap: "10px" } },
            h(
              "label",
              { style: labelStyle },
              "GitLab 地址",
              h("input", {
                type: "text",
                value: address,
                disabled: Boolean(busy),
                placeholder: "https://gitlab.com",
                autoComplete: "off",
                onChange: (event) => setAddress(event.target.value),
                style: inputStyle
              })
            ),
            h(
              "label",
              { style: labelStyle },
              "访问令牌",
              h("input", {
                type: "password",
                value: token,
                disabled: Boolean(busy),
                autoComplete: "off",
                placeholder: "glpat-…（个人、项目或群组访问令牌）",
                onChange: (event) => setToken(event.target.value),
                style: inputStyle
              })
            ),
            h(
              "div",
              { style: { display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" } },
              h(
                "button",
                { type: "submit", disabled: Boolean(busy), style: { ...primaryButton, opacity: busy ? 0.6 : 1 } },
                busy === "token" ? "正在验证…" : "验证并保存令牌"
              ),
              h("span", { style: hintStyle }, "保存后不再显示令牌；清除或替换即时生效。")
            )
          )
        ),
        h(
          "section",
          { style: cardStyle },
          h("h3", { style: { margin: 0, fontSize: "16px", fontWeight: 650 } }, "后台监控"),
          h("label", { style: { display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" } },
            h("input", {
              type: "checkbox",
              checked: enabled,
              disabled: Boolean(busy),
              onChange: (event) => setEnabled(event.target.checked)
            }),
            h("span", null, "启用后台轮询与 DSH 内提醒")
          ),
          h(
            "label",
            { style: labelStyle },
            "轮询间隔（秒）",
            h("input", {
              type: "number",
              min: 5,
              max: 3600,
              step: 1,
              value: interval,
              disabled: Boolean(busy),
              onChange: (event) => setIntervalValue(event.target.value),
              style: { ...inputStyle, width: "140px" }
            })
          ),
          h(
            "div",
            { style: hintStyle },
            "仅在 VS Code 窗口和 DSH 宿主运行期间生效；不依赖变更页面是否打开。间隔范围 5–3600 秒，默认 15 秒。每次轮询检查你作为作者、指派人或评审人的开放 MR 的新提交与评审请求。"
          ),
          h(
            "button",
            {
              type: "button",
              disabled: Boolean(busy),
              onClick: () => void saveMonitor(),
              style: { ...primaryButton, opacity: busy ? 0.6 : 1 }
            },
            busy === "settings" ? "正在保存…" : "保存监控设置"
          )
        )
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
        ctx.slots.inject("settings.section", () =>
          ctx.slots.register(
            { name: "settings.section", id: "gitlab-shim", order: 80, label: () => "GitLab 监控" },
            GitLabSettings
          )
        );
      }
    };
  }
});
