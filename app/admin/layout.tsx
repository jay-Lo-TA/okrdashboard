import { headers } from "next/headers";
import { forbidden, redirect } from "next/navigation";
import type { ReactNode } from "react";
import { currentAccount } from "../../lib/auth";

export const metadata = { title: "OKR Dashboard · 管理后台" };

export default async function AdminLayout({
  children,
}: {
  children: ReactNode;
}) {
  const account = await currentAccount({ headers: await headers() });
  if (!account) redirect("/login?next=%2Fadmin");
  if (account.role !== "admin") forbidden();
  return children;
}
