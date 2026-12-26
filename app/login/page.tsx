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
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.fromEntries(data)),
      });
      if (!response.ok) {
        setError((await response.json()).error || "登录失败，请重试");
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
        <div className="wordmark">
          <span aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          OKR Dashboard
        </div>
        <h1>登录</h1>
        <p>请使用管理员分配的账号和密码。</p>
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
          密码
          <input
            name="password"
            type="password"
            autoComplete="current-password"
            maxLength={1000}
            required
          />
        </label>
        {error && <div role="alert">{error}</div>}
        <button disabled={busy}>{busy ? "正在登录…" : "登录"}</button>
      </form>
    </main>
  );
}
