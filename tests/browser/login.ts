import { test as base, expect, type APIRequestContext } from "@playwright/test";

export { expect, type Page } from "@playwright/test";

export async function signIn(
  request: APIRequestContext,
  baseURL: string,
  username = "admin",
) {
  const response = await request.post("/api/session", {
    headers: { origin: new URL(baseURL).origin },
    data: { username, password: "test-password-123" },
  });
  expect(response.status()).toBe(200);
}

export const test = base.extend<{ account: string }>({
  account: ["admin", { option: true }],
  page: async ({ page, baseURL, account }, use) => {
    await signIn(page.request, baseURL!, account);
    await use(page);
  },
});
