import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { currentAccount } from "../lib/auth";
import { ChatHome } from "./chat-home";
import "./home.css";

export const metadata = { title: "OKR Dashboard · AI 对话" };
export const viewport = { interactiveWidget: "resizes-content" };

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{ conversation?: string | string[] }>;
}) {
  const account = await currentAccount({ headers: await headers() });
  if (!account) redirect("/login?next=%2F");
  const id = z
    .uuid()
    .optional()
    .safeParse((await searchParams).conversation);
  if (!id.success) redirect("/");
  return (
    <ChatHome
      key={account.id}
      account={account}
      initialConversationId={id.data}
    />
  );
}
