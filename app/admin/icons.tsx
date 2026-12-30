const paths = {
  任务工作台: "M3 4h7v9H3zM14 4h7v5h-7zM3 17h7v3H3zM14 13h7v7h-7z",
  数据源:
    "M4 6a8 3 0 1 0 16 0a8 3 0 1 0-16 0v12a8 3 0 1 0 16 0V6M4 12a8 3 0 1 0 16 0",
  同步记录: "M3 10a9 9 0 1 1 2 8M3 4v6h6M12 7v5l4 2",
  "AI 模型": "M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5",
  "AI 会话管理":
    "M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H9l-6 4zM7 8h10M7 13h6",
  系统指令:
    "M3 6h3m4 0h11M3 18h12m4 0h2M3 12h8m4 0h6M6 4h4v4H6zM11 10h4v4h-4zM15 16h4v4h-4z",
  报告管理: "M5 3h10l4 4v14H5zM14 3v5h5M9 12h6M9 16h5",
  成员管理:
    "M9 4a4 4 0 1 0 0 8 4 4 0 1 0 0-8zM2 21v-1a7 5 0 0 1 14 0v1M16 4a4 4 0 0 1 0 8M18 15q4 1 4 5v1",
  assistant:
    "M10 3c0 5-3 8-8 8 5 0 8 3 8 9 0-6 3-9 8-9-5 0-8-3-8-8zM19 2v5m-2.5-2.5h5M19 16v5m-2.5-2.5h5",
  sync: "M20 10a8 8 0 0 0-14-4L3 9m0-5v5h5m-4 5a8 8 0 0 0 14 4l3-3m0 5v-5h-5",
  "sync-report":
    "M5 3h9l4 4v3M5 3v18h7M9 8h3m-3 4h4M18 12c0 4-2 5-5 5 3 0 5 1 5 5 0-4 2-5 5-5-3 0-5-1-5-5z",
  report: "M4 4h16v16H4zM8 15v-3m4 3V8m4 7v-5",
  send: "M12 20V4M5 11l7-7 7 7",
  arrow: "M4 12h16M14 6l6 6-6 6",
  external: "M5 19 19 5M6 5h13v13",
  inbox: "M3 13l4-9h10l4 9v7H3zM3 13h5l1.5 3h5l1.5-3h5",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2",
  warning: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v6m0 3v.3",
  done: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6",
};

export function Icon({
  name,
  size = 18,
}: {
  name: keyof typeof paths;
  size?: number;
}) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
