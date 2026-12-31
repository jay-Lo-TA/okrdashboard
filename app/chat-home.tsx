"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Account } from "../lib/auth";
import type { ChatMessage, ChatSource } from "../lib/conversations";
import {
  beijingTime,
  weekReportPath,
  weekSourcePath,
} from "../public/report-format.js";
import { MemoryDialog } from "./memory-dialog";
import { RiskAnswer, RiskSteps } from "./chat-risk";
import {
  readPosition,
  saveReading,
  sessionFetch,
  signOut,
  watchSession,
} from "../public/session.js";

const paths = {
  panel: "M6 4h12q3 0 3 3v10q0 3-3 3H6q-3 0-3-3V7q0-3 3-3ZM9 4v16",
  close: "m6 6 12 12M6 18 18 6",
  write: "M12 4H7q-3 0-3 3v10q0 3 3 3h10q3 0 3-3v-5M10 14l1-4 7-7 3 3-7 7-4 1Z",
  memory: "M5 21V5q0-2 2-2h10q2 0 2 2v16l-7-5Z",
  rename: "M4 20l1-5L17 3l4 4L9 19zM14 6l4 4",
  trash: "M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
  more: "m7 10 5 5 5-5",
  exit: "M10 4H6q-2 0-2 2v12q0 2 2 2h4M10 12h11m-5-5 5 5-5 5",
  send: "M12 20V4M5 11l7-7 7 7",
  stop: "M6 6h12v12H6Z",
  report:
    "M7 3h10q2 0 2 2v14q0 2-2 2H7q-2 0-2-2V5q0-2 2-2ZM9 8h6m-6 4h6m-6 4h3",
  graph: "M9 3h6v5H9zM3 16h6v5H3zM15 16h6v5h-6zM12 8v4M6 16v-4h12v4",
  admin: "M3 4h7v9H3zM14 4h7v5h-7zM3 17h7v3H3zM14 13h7v7h-7z",
};

function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24">
      <path d={paths[name]} />
    </svg>
  );
}

type Message = ChatMessage & { error?: string; depth?: "quick" | "deep" };
type Conversation = { id: string; title: string };

function sourceLink(source: ChatSource, compact: boolean, answerId: string) {
  if (source.type === "shared")
    return {
      href: "/api/chat/sources/" + answerId,
      label: source.title + " · " + beijingTime(source.syncedAt, "second"),
    };
  if (source.type === "week") {
    const report = source.section === "weekly";
    const name = {
      all: "每周填写率",
      missing: "未填 KR",
      filled: "已填 KR",
      logs: "日志原文",
    };
    const label = [
      report
        ? source.anchor === "supplements"
          ? "补填"
          : "已发布周日志"
        : name[source.kind],
      source.title,
      source.createdAt && "创建 " + beijingTime(source.createdAt),
      source.filledAt && beijingTime(source.filledAt, source.filledAtPrecision),
      beijingTime(source.period.end, "second").slice(0, 16) +
        " 截止（北京时间）",
      source.observedAt &&
        "抓取完成 " + beijingTime(source.observedAt, "second"),
      "发布 " + beijingTime(source.publishedAt, "second"),
      source.hasUpdate && "本期已有更新",
    ]
      .filter(Boolean)
      .join(" · ");
    return {
      href: report ? weekReportPath(source) : weekSourcePath(source),
      label: compact
        ? [
            source.title,
            source.cutoffDate + " 截止",
            "已发布周日志",
            source.hasUpdate && "本期已有更新",
          ]
            .filter(Boolean)
            .join(" · ")
        : label,
      title: compact ? label : undefined,
    };
  }
  const target = source.target;
  const name = {
    node: "OKR 关系图",
    summary: "填报统计",
    missing: "未填报",
    kr: "进度日志",
  };
  const time =
    source.type === "graph"
      ? "同步于 " +
        (compact ? beijingTime(source.syncedAt, "second") : source.syncedAt)
      : `${source.period.start} 至 ${source.period.end}`;
  const params = new URLSearchParams({
    view: source.type === "graph" ? "canvas" : "report",
    version: source.versionId,
  });
  if (target.type === "node") params.set("node", target.id);
  else if (target.type === "kr") params.set("anchor", "report-kr-" + target.id);
  else params.set("anchor", target.type === "missing" ? "missing" : "top");
  return {
    href: "/dashboard?" + params,
    label: [name[target.type], source.title, time].filter(Boolean).join(" · "),
  };
}

function sourceLinks(
  message: Message,
): { href: string; label: string; title?: string }[] {
  if (message.noMemory && message.expiredSource) return [];
  if (message.expiredSource)
    return [
      message.expiredSource === "week"
        ? {
            href: "/dashboard?view=report&section=weeks",
            label: "查看当前每周填写率",
          }
        : { href: "/dashboard?view=report", label: "查看当前报告" },
    ];
  const links = message.sources.map((source) =>
    sourceLink(source, !!message.agent, message.id),
  );
  return [...new Map(links.map((link) => [link.href, link])).values()];
}

function Answer({
  message,
  rememberReading,
}: {
  message: Message;
  rememberReading: React.MouseEventHandler<HTMLAnchorElement>;
}) {
  const { agent, status, content } = message;
  const links = status === "completed" ? sourceLinks(message) : [];
  const sources = links.length > 0 && (
    <ul aria-label="回答来源">
      {links.map(({ href, label, title }, index) => (
        <li key={href}>
          <a href={href} title={title} onClick={rememberReading}>
            {links.length > 1 && index + 1 + ". "}
            {label}
          </a>
        </li>
      ))}
    </ul>
  );
  return (
    <>
      {agent && <RiskSteps agent={agent} pending={status === "pending"} />}
      {agent && status === "completed" ? (
        <RiskAnswer
          agent={agent}
          content={content}
          rememberReading={rememberReading}
        >
          {sources}
        </RiskAnswer>
      ) : (
        <>
          {content}
          {sources}
        </>
      )}
      {status === "pending" && !content && !agent && (
        <small>
          {message.depth === "quick" ? "正在快查…" : "正在生成回答…"}
        </small>
      )}
    </>
  );
}

// Local HTTP deployments do not expose crypto.randomUUID.
function newRequestId() {
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
}

async function* chatEvents(response: Response) {
  const reader = response
    .body!.pipeThrough(new TextDecoderStream())
    .getReader();
  let pending = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    const lines = (pending + value).split("\n");
    pending = lines.pop()!;
    for (const line of lines) if (line) yield JSON.parse(line);
  }
}

export function ChatHome({
  account,
  messages: initial = [],
  initialConversationId,
}: {
  account: Account;
  messages?: Message[];
  initialConversationId?: string;
}) {
  const [messages, setMessages] = useState(initial);
  const [conversationId, setConversationId] = useState(initialConversationId);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const listRequest = useRef<AbortController | null>(null);
  const loading = !!conversationId && !messages.length;
  const [draft, setDraft] = useState("");
  const [memory, setMemory] = useState<{
    suggestion?: Pick<Message, "content" | "id">;
  } | null>(null);
  const active = useRef<{
    controller: AbortController;
    started: boolean;
  } | null>(null);
  const log = useRef<HTMLElement>(null);
  const reading = useRef<{
    messageId: string;
    offset: number;
    listTop?: number;
    sourceIndex?: number;
    sourceOffset?: number;
  } | null>(null);
  const follow = useRef(true);
  const last = messages.at(-1);
  const generating = last?.status === "pending";
  const [collapsed, setCollapsed] = useState(false);
  const [mobile, setMobile] = useState(false);
  const home = useRef<HTMLDivElement>(null);
  const drawer = useRef<HTMLDialogElement>(null);
  const drawerClose = useRef<HTMLButtonElement>(null);
  const question = useRef<HTMLTextAreaElement>(null);
  const admin = account.role === "admin";
  useEffect(() => {
    const unwatch = watchSession(account.id, account.role);
    refreshList();
    if (initialConversationId) openConversation(initialConversationId);
    const saved = readPosition(account.id, true);
    if (saved && saved.conversationId === initialConversationId)
      reading.current = saved;
    window.addEventListener("pagehide", clearSession);
    return () => {
      unwatch();
      window.removeEventListener("pagehide", clearSession);
      active.current?.controller.abort();
      listRequest.current?.abort();
    };
  }, [account.id, account.role, initialConversationId]);
  useLayoutEffect(() => {
    const view = log.current;
    if (!view) return;
    const saved = reading.current;
    reading.current = null;
    const anchor = saved && document.getElementById(saved.messageId);
    if (saved && anchor && view.contains(anchor)) {
      const list = anchor.querySelector("ul");
      if (list && saved.listTop) list.scrollTop = saved.listTop;
      view.scrollTop +=
        anchor.getBoundingClientRect().top -
        view.getBoundingClientRect().top -
        saved.offset;
      if (saved.sourceIndex !== undefined) {
        const links = anchor.querySelectorAll("a");
        const link = links[saved.sourceIndex] ?? links[0];
        if (link && saved.sourceOffset !== undefined)
          view.scrollTop +=
            link.getBoundingClientRect().top -
            view.getBoundingClientRect().top -
            saved.sourceOffset;
        link?.focus({ preventScroll: true });
        link?.scrollIntoView({ block: "nearest" });
      }
      follow.current =
        view.scrollHeight - view.clientHeight - view.scrollTop < 32;
    } else if (follow.current) view.scrollTop = view.scrollHeight;
  }, [messages]);
  useEffect(() => {
    const screen = matchMedia("(max-width: 760px)");
    const update = () => setMobile(screen.matches);
    update();
    screen.addEventListener("change", update);
    return () => screen.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const resize = () => {
      home.current!.style.height =
        viewport.scale === 1 ? viewport.height + "px" : "";
    };
    resize();
    viewport.addEventListener("resize", resize);
    return () => viewport.removeEventListener("resize", resize);
  }, []);

  function rememberReading(event: React.MouseEvent<HTMLAnchorElement>) {
    const view = log.current;
    if (!conversationId || !view) return;
    const top = view.getBoundingClientRect().top;
    const anchor =
      event.currentTarget.closest("article") ??
      [...view.children].find((el) => el.getBoundingClientRect().bottom > top);
    if (anchor)
      saveReading({
        accountId: account.id,
        conversationId,
        messageId: anchor.id,
        offset: anchor.getBoundingClientRect().top - top,
        listTop: anchor.querySelector("ul")?.scrollTop,
        sourceOffset: event.currentTarget.getBoundingClientRect().top - top,
        sourceIndex: anchor.contains(event.currentTarget)
          ? [...anchor.querySelectorAll("a")].indexOf(event.currentTarget)
          : undefined,
      });
  }

  async function refreshList() {
    listRequest.current?.abort();
    const request = new AbortController();
    listRequest.current = request;
    try {
      const response = await sessionFetch("/api/conversations", {
        signal: request.signal,
      });
      if (response.status === 401) return;
      if (!response.ok) throw new Error();
      const items = await response.json();
      if (!request.signal.aborted && (await checkAccount(request.signal)))
        setConversations(items);
    } catch {
      if (!request.signal.aborted) alert("无法加载历史对话，请刷新重试。");
    }
  }

  function clearSession() {
    listRequest.current?.abort();
    setConversations([]);
    setMemory(null);
    clearChat();
  }

  // Another tab can replace the session cookie before the next focus check.
  async function checkAccount(signal: AbortSignal) {
    const response = await sessionFetch("/api/session", {
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    });
    if (!response.ok) return false;
    const current = await response.json();
    if (signal.aborted) return false;
    if (current.id === account.id && current.role === account.role) return true;
    clearSession();
    location.replace("/");
    return false;
  }

  function clearChat() {
    active.current?.controller.abort();
    active.current = null;
    follow.current = true;
    reading.current = null;
    setConversationId(undefined);
    setMessages([]);
    setDraft("");
  }

  function selectConversation(id?: string) {
    setConversationId(id);
    const search = id ? "?conversation=" + id : "";
    if (location.search !== search)
      history.replaceState(null, "", "/" + search);
  }

  function newChat() {
    drawer.current?.close();
    clearChat();
    selectConversation();
    question.current!.focus();
  }

  function openConversation(id: string) {
    drawer.current?.close();
    clearChat();
    selectConversation(id);
    const controller = new AbortController();
    const { signal } = controller;
    active.current = { controller, started: true };
    let timer: number;
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });

    // A restored conversation has no local stream. Follow the persisted answer
    // until it finishes, keeping the same stop and retry identifiers.
    async function load() {
      try {
        const response = await sessionFetch("/api/conversations/" + id, {
          signal,
        });
        if (signal.aborted || response.status === 401) return;
        if (response.status === 404) {
          newChat();
          refreshList();
          return;
        }
        if (!response.ok) throw new Error();
        const { messages }: { messages: Message[] } = await response.json();
        if (signal.aborted) return;
        if (!(await checkAccount(signal))) throw new Error();
        setMessages(messages);
        if (messages.at(-1)?.status === "pending")
          timer = window.setTimeout(load, 1000);
        else {
          active.current = null;
          if (timer) refreshList();
        }
      } catch {
        if (signal.aborted) return;
        newChat();
        alert("无法加载对话，请重试。");
      }
    }
    load();
  }

  async function editConversation(
    { id, title }: Conversation,
    method: "DELETE" | "PATCH",
  ) {
    let name: string | undefined;
    if (method === "DELETE") {
      if (
        !confirm(
          "确定删除这条对话？消息和引用将一并删除，独立保存的长期记忆会保留。",
        )
      )
        return;
    } else {
      name = prompt("重命名对话", title)?.trim();
      if (!name || name === title) return;
      if (name.length > 100) return alert("对话名称最多 100 个字符。");
    }
    try {
      const response = await sessionFetch("/api/conversations/" + id, {
        method,
        headers: { "Content-Type": "application/json" },
        body: name ? JSON.stringify({ title: name }) : undefined,
      });
      if (!response.ok && response.status !== 404) throw new Error();
      if (
        (method === "DELETE" || response.status === 404) &&
        new URLSearchParams(location.search).get("conversation") === id
      )
        newChat();
      refreshList();
    } catch {
      alert("对话更新失败，请重试。");
    }
  }

  async function send(retry?: Message) {
    if (loading || active.current || (!retry && !draft.trim())) return;
    const generation = { controller: new AbortController(), started: false };
    const { signal } = generation.controller;
    active.current = generation;
    const history = retry ? messages.slice(0, -2) : messages;
    let turnId = conversationId;
    const requestId = retry?.requestId ?? newRequestId();
    let user: Message = retry
      ? messages.at(-2)!
      : {
          requestId,
          id: requestId,
          role: "user",
          content: draft.trim(),
          status: "completed",
          noMemory: true,
          sources: [],
          attempt: 1,
        };
    let answer: Message = {
      requestId,
      id: retry?.id ?? requestId + "-reply",
      role: "assistant",
      content: "",
      status: "pending",
      sources: [],
      attempt: retry?.attempt ?? 0,
    };
    const render = () => {
      if (active.current === generation && !signal.aborted)
        setMessages([...history, user, answer]);
    };
    const fail = (error: string) => {
      answer = { ...answer, status: "failed", content: "", error };
      render();
    };
    follow.current = true;
    if (!retry) setDraft("");
    question.current?.focus();
    render();
    try {
      if (!(await checkAccount(signal)))
        return fail("无法确认登录状态，请重试。");
      const response = await sessionFetch("/api/chat", {
        method: "POST",
        signal: AbortSignal.any([signal, AbortSignal.timeout(190_000)]),
        headers: {
          "Content-Type": "application/json",
          "X-Chat-Account": account.id,
        },
        body: JSON.stringify({
          requestId,
          conversationId,
          content: user.content,
          retryAttempt: retry?.attempt || undefined,
        }),
      });
      if (signal.aborted) return;
      if (conversationId && response.status === 404) {
        newChat();
        refreshList();
        return;
      }
      if (!response.ok) return fail((await response.json()).error);
      for await (const event of chatEvents(response)) {
        if (signal.aborted || active.current !== generation) return;
        if (event.requestId && event.requestId !== requestId) continue;
        // Another tab may have changed the cookie while this frame was buffered.
        if (!(await checkAccount(signal)))
          return fail("无法确认登录状态，请重试。");
        if (event.type === "start") {
          if (
            generation.started ||
            (conversationId && conversationId !== event.conversationId) ||
            (retry?.attempt &&
              (retry.id !== event.answerId || event.attempt < retry.attempt))
          )
            continue;
          generation.started = true;
          turnId = event.conversationId;
          selectConversation(turnId);
          refreshList();
          user = {
            ...user,
            id: event.questionId,
            content: event.question ?? user.content,
            noMemory: event.reviewing || event.noMemory,
          };
          answer = {
            ...answer,
            id: event.answerId,
            attempt: event.attempt,
            noMemory: event.noMemory,
            depth: event.depth,
          };
        } else if (
          !generation.started ||
          (event.answerId && event.answerId !== answer.id) ||
          (event.attempt !== undefined && event.attempt !== answer.attempt)
        )
          continue;
        else if (event.type === "step") {
          const agent = answer.agent ?? {
            depth: answer.depth ?? "deep",
            summary: "",
            steps: [],
            drafts: [],
            previews: [],
          };
          const steps = [...agent.steps];
          steps[event.step.index - 1] = event.step;
          answer = { ...answer, agent: { ...agent, steps } };
        } else if (event.type === "delta" && !answer.noMemory) {
          answer = { ...answer, content: answer.content + event.content };
        } else if (event.type === "done") {
          if (event.status === "pending")
            return fail("回答仍在生成，请稍后重试。");
          const { status, content, sources, expiredSource, error } = event;
          const noMemory = event.noMemory || answer.noMemory;
          if (noMemory && expiredSource && turnId)
            return openConversation(turnId);
          user = { ...user, content: event.question ?? user.content, noMemory };
          answer = {
            ...answer,
            status,
            content: content ?? "",
            sources: sources ?? [],
            noMemory,
            agent:
              event.agent ??
              (status !== "completed" ? answer.agent : undefined),
            expiredSource,
            error,
          };
          render();
          refreshList();
          return;
        }
        render();
      }
      fail("连接中断，请重试。");
    } catch (error) {
      fail(
        error instanceof DOMException && error.name === "TimeoutError"
          ? "回答超时，请重试。"
          : "连接中断，请重试。",
      );
    } finally {
      if (active.current === generation) active.current = null;
    }
  }

  async function stop() {
    const generation = active.current;
    if (!generation || !last) return;
    try {
      if (generation.started) {
        const response = await sessionFetch("/api/chat/stop", {
          method: "POST",
          signal: AbortSignal.any([
            generation.controller.signal,
            AbortSignal.timeout(10000),
          ]),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            conversationId,
            answerId: last.id,
            attempt: last.attempt,
          }),
        });
        if (
          response.status === 404 &&
          conversationId &&
          active.current === generation
        )
          return openConversation(conversationId);
      }
    } catch {}
    if (active.current !== generation) return;
    generation.controller.abort();
    active.current = null;
    setMessages([
      ...messages.slice(0, -1),
      { ...last, status: "stopped", content: "" },
    ]);
  }

  const sidebar = (
    <div className="chat-sidebar">
      <div className="chat-brand">
        <a href="/">
          <span aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          OKR Dashboard
        </a>
        <button
          className="drawer-only"
          ref={drawerClose}
          aria-label="关闭侧栏"
          onClick={() => drawer.current?.close()}
        >
          <Icon name="close" />
        </button>
      </div>
      <button className="new-chat" onClick={newChat}>
        <Icon name="write" />
        新建对话
      </button>
      {!!conversations.length && (
        <nav className="chat-history" aria-label="历史对话">
          <small>历史对话</small>
          {conversations.map((item) => (
            <div key={item.id}>
              <button
                aria-current={conversationId === item.id}
                title={item.title}
                onClick={() => {
                  if (conversationId === item.id) drawer.current?.close();
                  else openConversation(item.id);
                }}
              >
                <span>{item.title}</span>
              </button>
              <button
                aria-label={"重命名 " + item.title}
                onClick={() => editConversation(item, "PATCH")}
              >
                <Icon name="rename" />
              </button>
              <button
                aria-label={"删除 " + item.title}
                onClick={() => editConversation(item, "DELETE")}
              >
                <Icon name="trash" />
              </button>
            </div>
          ))}
        </nav>
      )}
      <button
        className="manage-memory"
        aria-haspopup="dialog"
        onClick={() => setMemory({})}
      >
        <Icon name="memory" />
        记忆管理
      </button>
      <details>
        <summary>
          <span className="avatar" aria-hidden="true">
            {Array.from(account.username)[0]}
          </span>
          <span className="username">{account.username}</span>
          <small>{admin ? "管理员" : "成员"}</small>
          <Icon name="more" />
        </summary>
        <button
          onClick={() => {
            clearSession();
            signOut().catch(() => alert("退出失败，请重试"));
          }}
        >
          <Icon name="exit" />
          退出登录
        </button>
      </details>
    </div>
  );

  return (
    <div className="chat-home" ref={home}>
      {mobile ? (
        <dialog
          aria-label="对话侧栏"
          ref={drawer}
          onClick={(event) => {
            if (event.target === event.currentTarget) drawer.current?.close();
          }}
        >
          {sidebar}
        </dialog>
      ) : (
        <aside hidden={collapsed} id="chat-sidebar">
          {sidebar}
        </aside>
      )}
      <main>
        <header>
          <button
            className="desktop-only"
            aria-label={collapsed ? "展开侧栏" : "收起侧栏"}
            aria-expanded={!collapsed}
            aria-controls="chat-sidebar"
            onClick={() => setCollapsed(!collapsed)}
          >
            <Icon name="panel" />
          </button>
          <button
            className="drawer-only"
            aria-label="打开侧栏"
            aria-haspopup="dialog"
            onClick={() => {
              drawer.current?.showModal();
              drawerClose.current?.focus();
            }}
          >
            <Icon name="panel" />
          </button>
          AI 对话
          {admin && (
            <a href="/admin">
              <Icon name="admin" />
              管理后台
            </a>
          )}
        </header>
        {messages.length ? (
          <section
            role="log"
            aria-label="对话消息"
            tabIndex={0}
            ref={log}
            onScroll={({ currentTarget: el }) => {
              follow.current =
                el.scrollHeight - el.clientHeight - el.scrollTop < 32;
            }}
          >
            {messages.map((message) => (
              <article
                key={message.id}
                id={"message-" + message.id}
                className={
                  message.role === "assistant" ? "assistant" : undefined
                }
                aria-label={message.role === "user" ? "我" : "助手"}
              >
                {message.role === "user" ? (
                  <div className="user">
                    {message.content || "问题尚未通过检查"}
                  </div>
                ) : (
                  <Answer message={message} rememberReading={rememberReading} />
                )}
                {message.status === "completed" &&
                  message.content &&
                  !message.noMemory &&
                  !message.expiredSource && (
                    <button
                      className="remember"
                      aria-haspopup="dialog"
                      onClick={() =>
                        setMemory({
                          suggestion: {
                            id: message.id,
                            content: message.content,
                          },
                        })
                      }
                    >
                      <Icon name="memory" />
                      记住这条
                    </button>
                  )}
                {(message.status === "stopped" ||
                  message.status === "failed") && (
                  <div className="chat-error">
                    {message.status === "stopped"
                      ? "已停止生成"
                      : message.error || "回答未完成"}
                    {message === last &&
                      messages.at(-2)?.content &&
                      !message.expiredSource && (
                        <button onClick={() => send(message)}>重试</button>
                      )}
                  </div>
                )}
              </article>
            ))}
          </section>
        ) : (
          <h1>{loading ? "正在加载对话…" : "今天想了解什么？"}</h1>
        )}
        <div className="chat-input">
          <div className="composer">
            <textarea
              ref={question}
              rows={1}
              disabled={loading}
              aria-label="提问"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key !== "Enter" ||
                  event.shiftKey ||
                  event.nativeEvent.isComposing ||
                  event.keyCode === 229
                )
                  return;
                event.preventDefault();
                send();
              }}
              placeholder={
                messages.length
                  ? "继续提问…"
                  : "自由提问，或查询 OKR 和本期进展…"
              }
            />
            {generating ? (
              <button aria-label="停止生成" onClick={stop}>
                <Icon name="stop" />
              </button>
            ) : (
              <button
                disabled={!draft.trim()}
                aria-label="发送"
                onClick={() => send()}
              >
                <Icon name="send" />
              </button>
            )}
          </div>
          <nav aria-label="查看看板">
            <a href="/dashboard?view=report" onClick={rememberReading}>
              <Icon name="report" />
              进度日志
            </a>
            <a href="/dashboard?view=canvas" onClick={rememberReading}>
              <Icon name="graph" />
              OKR 关系图
            </a>
          </nav>
        </div>
      </main>
      {memory && (
        <MemoryDialog
          suggestion={memory.suggestion}
          accountId={account.id}
          checkAccount={checkAccount}
          onClose={() => setMemory(null)}
        />
      )}
    </div>
  );
}
