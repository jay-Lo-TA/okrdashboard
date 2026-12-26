import type { ReactNode } from "react";
export const metadata = {
  title: "OKR Dashboard",
  description: "飞书 OKR 关系图与进度报告",
};
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN">
      <body style={{ margin: 0 }}>{children}</body>
    </html>
  );
}
