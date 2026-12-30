const changes = "okr:session-change";
const reading = "okr:chat:reading";
const retryPrefix = "okr:policy:retry:";

export const policyRetryKey = (id) => retryPrefix + id;

function clearPolicyRetries(keep) {
  try {
    for (const key of Object.keys(sessionStorage))
      if (key.startsWith(retryPrefix) && key !== keep)
        sessionStorage.removeItem(key);
  } catch {
    // Session changes must still finish when browser storage is unavailable.
  }
}

export function saveReading(position) {
  try {
    sessionStorage.setItem(reading, JSON.stringify(position));
  } catch {}
}

export function readPosition(accountId, consume = false) {
  try {
    const position = JSON.parse(sessionStorage.getItem(reading));
    if (consume) sessionStorage.removeItem(reading);
    if (position?.accountId === accountId) return position;
  } catch {}
}

function clearPending() {
  clearPolicyRetries();
  try {
    sessionStorage.removeItem(reading);
    for (const key of Object.keys(sessionStorage))
      if (key.startsWith("okr:workbench:confirmation:"))
        sessionStorage.removeItem(key);
  } catch {}
}

function leave(destination) {
  clearPending();
  document.documentElement.hidden = true;
  // A dirty editor must not keep the previous user's page open.
  window.addEventListener(
    "beforeunload",
    (e) => e.stopImmediatePropagation(),
    true,
  );
  location.replace(destination);
}

export function sessionChanged(destination) {
  try {
    localStorage.setItem(changes, String(Date.now()));
  } catch {}
  leave(destination);
}

function expired() {
  leave(
    "/login?next=" +
      encodeURIComponent(location.pathname + location.search + location.hash),
  );
}

export function requestId() {
  // getRandomValues also works when the dashboard is accessed over a local HTTP address.
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
}

export async function sessionFetch(url, options = {}) {
  const response = await fetch(url, { ...options, cache: "no-store" });
  if (response.status === 401) expired();
  return response;
}

export async function signOut() {
  const response = await sessionFetch("/api/session", { method: "DELETE" });
  if (!response.ok) throw new Error("退出失败，请重试");
  sessionChanged("/login");
}

export function watchSession(id, role) {
  clearPolicyRetries(role === "admin" ? policyRetryKey(id) : undefined);
  const position = readPosition(id);
  if (position) {
    let back = document.querySelector(".chat-link");
    const bar = document.querySelector(".preview-bar");
    if (bar && location.hash.startsWith("#report-kr-")) {
      back = document.createElement("a");
      back.className = "chat-link";
      back.textContent = "返回对话";
      bar.prepend(back);
    }
    if (back)
      back.href =
        "/?conversation=" + encodeURIComponent(position.conversationId);
  }
  async function check() {
    if (document.hidden) return;
    try {
      const response = await sessionFetch("/api/session", {
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) return;
      const account = await response.json();
      if (account.id !== id || account.role !== role) leave("/");
    } catch {}
  }
  const changed = (event) => {
    if (event.key === changes) leave("/login");
  };
  const hide = () => {
    document.documentElement.hidden = true;
  };
  const restore = (event) => {
    if (event.persisted) location.reload();
  };
  const timer = setInterval(check, 15000);
  window.addEventListener("focus", check);
  window.addEventListener("storage", changed);
  window.addEventListener("pagehide", hide);
  window.addEventListener("pageshow", restore);
  document.addEventListener("visibilitychange", check);
  return () => {
    clearInterval(timer);
    window.removeEventListener("focus", check);
    window.removeEventListener("storage", changed);
    window.removeEventListener("pagehide", hide);
    window.removeEventListener("pageshow", restore);
    document.removeEventListener("visibilitychange", check);
  };
}
