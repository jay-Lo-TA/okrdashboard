"use client";
import { useState, type FormEvent } from "react";
import { sessionChanged } from "../../public/session.js";
import "./style.css";

function destination() {
  const next = new URLSearchParams(location.search).get("next");
  if (!next?.startsWith("/") || next.startsWith("//") || next.includes("\\"))
    return "/";
  return new URL(next, location.origin).origin === location.origin ? next : "/";
}

export default function Login() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [mode, setMode] = useState<"login" | "first" | "change">("login");
  const changing = mode !== "login";
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    if (changing && data.get("newPassword") !== data.get("confirmation")) {
      setError("两次输入的新密码不一致");
      return;
    }
    data.delete("confirmation");
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.fromEntries(data)),
      });
      if (!response.ok) {
        if (response.status === 409) setMode("first");
        else setError((await response.json()).error || "登录失败，请重试");
        setBusy(false);
        return;
      }
      sessionChanged(destination());
    } catch {
      setError("暂时无法登录，请稍后重试");
      setBusy(false);
    }
  }
  return (
    <main className="sign-in">
      <form onSubmit={submit} method="post">
        <a className="wordmark" href="/">
          <span aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          OKR Dashboard
        </a>
        <h1>{changing ? "修改密码" : "登录"}</h1>
        <p>
          {mode === "first"
            ? "首次登录，请设置自己的密码，至少 12 个字符。"
            : changing
              ? "新密码至少 12 个字符。修改成功后，其他设备将退出登录。"
              : "请使用管理员分配的账号和密码。"}
        </p>
        <label>
          账号
          <input
            name="username"
            autoComplete="username"
            maxLength={200}
            required
          />
        </label>
        <label>
          {changing ? "当前密码" : "密码"}
          <input
            name="password"
            type="password"
            autoComplete="current-password"
            maxLength={1000}
            required
          />
        </label>
        {changing && (
          <>
            <label>
              新密码
              <input
                name="newPassword"
                type="password"
                autoComplete="new-password"
                autoFocus={mode === "first"}
                minLength={12}
                maxLength={1000}
                required
              />
            </label>
            <label>
              确认新密码
              <input
                name="confirmation"
                type="password"
                autoComplete="new-password"
                minLength={12}
                maxLength={1000}
                required
              />
            </label>
          </>
        )}
        {error && <div role="alert">{error}</div>}
        <button disabled={busy}>
          {busy ? "正在登录…" : changing ? "修改并登录" : "登录"}
        </button>
        <button
          className="switch-mode"
          type="button"
          disabled={busy}
          onClick={() => {
            setError("");
            setMode(changing ? "login" : "change");
          }}
        >
          {changing ? "返回登录" : "修改密码"}
        </button>
      </form>
    </main>
  );
}
