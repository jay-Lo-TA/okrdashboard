import {
  randomBytes,
  scryptSync,
  timingSafeEqual,
  createHash,
  createHmac,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";
export function hashPassword(value: string) {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${scryptSync(value, salt, 64).toString("hex")}`;
}
export function verifyPassword(value: string, stored: string) {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const actual = scryptSync(value, salt, 64),
    expected = Buffer.from(hash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
export const digest = (s: string) =>
  createHash("sha256").update(s).digest("hex");
function key() {
  const s = process.env.APP_ENCRYPTION_KEY || "";
  if (!/^[a-f0-9]{64}$/i.test(s))
    throw new Error("APP_ENCRYPTION_KEY 必须是 64 位十六进制密钥");
  return Buffer.from(s, "hex");
}
export function signReportPreview(payload: string) {
  return createHmac("sha256", key())
    .update("report-preview:")
    .update(payload)
    .digest("hex");
}
export function encrypt(s: string) {
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(s, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), data]
    .map((x) => x.toString("base64"))
    .join(".");
}
export function decrypt(s: string) {
  const [iv, tag, data] = s.split(".").map((x) => Buffer.from(x, "base64"));
  const cipher = createDecipheriv("aes-256-gcm", key(), iv);
  cipher.setAuthTag(tag);
  return Buffer.concat([cipher.update(data), cipher.final()]).toString("utf8");
}
export function redact(s: string) {
  return s
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/(sk-|cli_secret_)[\w-]+/g, "[REDACTED]");
}
export const safeJson = (v: unknown) =>
  JSON.stringify(v).replace(/</g, "\\u003c");
export const escapeHtml = (v: unknown) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
