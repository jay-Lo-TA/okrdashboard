import { decrypt, digest } from "./security";
import {
  catalogMetadata,
  roles,
  type Source,
  type Snapshot,
  type Node,
  type ProgressLog,
} from "./types";
export type Field = {
  field_id: string;
  field_name: string;
  type: number;
  property?: {
    table_id?: string | null;
    options?: { id: string; name: string }[] | null;
  } | null;
};
export type RecordRow = {
  record_id: string;
  created_time?: number | string | null;
  fields: Record<string, unknown>;
};
export function sourceKey(source: Pick<Source, "tables">, base: string) {
  const tables = roles.map((role) => source.tables[role].id);
  return "feishu:" + digest(JSON.stringify([base, ...tables]));
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
export class FeishuPermissionError extends Error {
  readonly code = 99991672;
  constructor(
    public stage: string,
    public missingScopes: string[],
  ) {
    super(
      `飞书权限不足 (99991672) · ${stage}。${missingScopes.length ? `接口接受以下权限之一：${missingScopes.join("、")}。` : ""}请在飞书开放平台的“权限管理 → 应用身份权限”开通所需读取权限，再创建并发布新版本，等待审核生效后重试。`,
    );
  }
}

function permissionError(path: string, payload: any) {
  const endpoint = path.split("?")[0];
  const stage = endpoint.startsWith("wiki/")
    ? "解析 Wiki 节点"
    : endpoint.endsWith("/tables")
      ? "读取数据表列表"
      : endpoint.endsWith("/fields")
        ? "读取字段结构"
        : endpoint.endsWith("/records")
          ? "读取记录"
          : "读取数据";
  // Only expose validated scope identifiers, never the raw upstream message/URL.
  const violations = payload.error?.permission_violations;
  const subjects = Array.isArray(violations)
    ? violations
        .filter((v: any) => v?.type === "action_scope_required")
        .map((v: any) => v.subject)
    : [];
  const scopes = [
    ...new Set<string>(
      subjects.filter(
        (s: unknown): s is string =>
          typeof s === "string" &&
          s.length <= 128 &&
          /^[a-z][a-z0-9_]*(?::[a-z0-9_.]+)+$/i.test(s),
      ),
    ),
  ].slice(0, 16);
  return new FeishuPermissionError(stage, scopes);
}

export class Feishu {
  token = "";
  expires = 0;
  constructor(
    private appId: string,
    private secret: string,
    private transport: typeof fetch = fetch,
  ) {}
  async request(path: string, body?: unknown): Promise<any> {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (Date.now() > this.expires) {
        const r = await this.transport(
          "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              app_id: this.appId,
              app_secret: this.secret,
            }),
            signal: AbortSignal.timeout(30000),
          },
        );
        const j = await r.json();
        if (!r.ok || j.code !== 0 || !j.tenant_access_token)
          throw new Error(
            `飞书认证失败 (${j.code ?? r.status})，请检查应用配置`,
          );
        this.token = j.tenant_access_token;
        this.expires = Date.now() + Math.max(1, j.expire - 60) * 1000;
      }
      let r: Response;
      try {
        r = await this.transport(`https://open.feishu.cn/open-apis/${path}`, {
          method: body ? "POST" : "GET",
          headers: {
            Authorization: `Bearer ${this.token}`,
            "Content-Type": "application/json",
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(45000),
        });
      } catch {
        if (attempt < 2) {
          await wait(500 * 2 ** attempt);
          continue;
        }
        throw new Error("飞书请求超时或网络不可用");
      }
      const j = await r.json();
      if (
        (r.status === 429 ||
          r.status >= 500 ||
          [99991663, 99991664].includes(j.code)) &&
        attempt < 2
      ) {
        if (j.code === 99991663 || j.code === 99991664) this.expires = 0;
        await wait(500 * 2 ** attempt);
        continue;
      }
      if (j.code === 99991672) throw permissionError(path, j);
      if (!r.ok || j.code !== 0)
        throw new Error(
          `飞书读取失败 (${j.code ?? r.status})，请检查 API 权限、目标资源授权及字段映射`,
        );
      return j.data;
    }
    throw new Error("飞书请求失败");
  }
  async pages(path: string, key = "items") {
    let page = "",
      items: any[] = [];
    const seen = new Set<string>();
    do {
      const j = await this.request(
        `${path}${path.includes("?") ? "&" : "?"}page_size=100${page ? "&page_token=" + encodeURIComponent(page) : ""}`,
      );
      items.push(...(j[key] || []));
      if (!j.has_more) break;
      if (!j.page_token || seen.has(j.page_token))
        throw new Error("飞书分页游标无效");
      page = j.page_token;
      seen.add(page);
    } while (true);
    return items;
  }
  async resolve(
    url: string,
    observeWiki?: (base: string | null) => Promise<void>,
  ) {
    const u = new URL(url);
    if (
      !/^(?:[\w-]+\.)?feishu\.cn$/.test(u.hostname) ||
      u.protocol !== "https:"
    )
      throw new Error("请输入 https 飞书 Base 或 Wiki 链接");
    const m = u.pathname.match(/^\/(base|wiki)\/([\w]+)(?:\/|$)/);
    if (!m) throw new Error("仅支持 Base 或 Wiki 链接");
    if (m[1] === "base") return m[2];
    const d = await this.request(`wiki/v2/spaces/get_node?token=${m[2]}`);
    const type = d?.node?.obj_type,
      base = d?.node?.obj_token;
    if (typeof type === "string" && type && type !== "bitable") {
      await observeWiki?.(null);
      throw new Error("Wiki 节点不是多维表格");
    }
    if (type !== "bitable" || typeof base !== "string" || !base.trim())
      throw new Error("无法核实 Wiki 目标");
    await observeWiki?.(base);
    return base;
  }
  async catalog(url: string) {
    const token = await this.resolve(url),
      tables = await this.pages(`bitable/v1/apps/${token}/tables`);
    const result = [];
    for (const t of tables) {
      const fields = await this.pages(
        `bitable/v1/apps/${token}/tables/${t.table_id}/fields`,
      );
      const preview = await this.request(
        `bitable/v1/apps/${token}/tables/${t.table_id}/records?page_size=3`,
      );
      result.push({ ...t, fields, preview: preview.items || [] });
    }
    return { token, tables: result };
  }
  async sync(
    source: Source,
    stage: (s: string) => Promise<void>,
    expectedSourceKey?: string,
    observeWiki?: (base: string | null) => Promise<void>,
  ): Promise<Snapshot> {
    const token = await this.resolve(source.url, observeWiki),
      prefix = `bitable/v1/apps/${token}`;
    const key = sourceKey(source, token);
    if (expectedSourceKey !== undefined && key !== expectedSourceKey)
      throw new Error("飞书来源与已绑定的多维表格或四表映射不符，已停止同步");
    for (let attempt = 0; attempt < 3; attempt++) {
      const readStartedAt = new Date().toISOString();
      await stage(`读取四表 · 第 ${attempt + 1} 次`);
      const before = await this.pages(`${prefix}/tables`);
      const raw: Record<string, RecordRow[]> = {},
        versions: Record<string, number> = {};
      const tables = [];
      for (const role of roles) {
        const table = source.tables[role],
          meta = before.find((t) => t.table_id === table.id);
        if (!meta || !Number.isFinite(meta.revision))
          throw new Error(`${role} 表不存在或缺少版本号`);
        versions[role] = meta.revision;
        const tablePath = `${prefix}/tables/${table.id}`;
        const fields: Field[] = await this.pages(`${tablePath}/fields`);
        validateFields(source, role, fields);
        tables.push({
          table_id: table.id,
          name: meta.name || table.id,
          fields,
        });
        const names = new Map(
          fields.map((field) => [field.field_id, field.field_name]),
        );
        const bindings = Object.entries(table.fields).map(([key, { id }]) => ({
          key,
          id,
          name: names.get(id)!,
        }));
        const fieldNames = encodeURIComponent(
          JSON.stringify([...new Set(bindings.map(({ name }) => name))]),
        );
        const records: RecordRow[] = await this.pages(
          `${tablePath}/records?field_names=${fieldNames}${role === "logs" ? "&automatic_fields=true" : ""}`,
        );
        raw[role] = records.map((r) => ({
          record_id: r.record_id,
          ...(role === "logs"
            ? {
                created_time:
                  typeof r.created_time === "number" ||
                  typeof r.created_time === "string"
                    ? r.created_time
                    : null,
              }
            : {}),
          fields: Object.fromEntries(
            bindings.map(({ key, id, name }) => [
              key,
              r.fields[id] ?? r.fields[name] ?? null,
            ]),
          ),
        }));
        if (new Set(records.map((r) => r.record_id)).size !== records.length)
          throw new Error("源表包含重复记录 ID");
      }
      const after = await this.pages(`${prefix}/tables`);
      if (
        roles.some(
          (role) =>
            after.find((t) => t.table_id === source.tables[role].id)
              ?.revision !== versions[role],
        )
      )
        continue;
      await stage("校验关联与数量");
      if (!raw.objectives.length && !raw.keyResults.length)
        throw new Error("未读取到 O 或 KR，请核对应用的数据可见范围");
      const snapshot = normalize(
        source,
        raw,
        versions,
        catalogMetadata({ tables }),
      );
      snapshot.graph.snapshot.readStartedAt = readStartedAt;
      snapshot.sourceKey = key;
      return snapshot;
    }
    throw new Error("同步期间数据持续变化，请稍后重试");
  }
}
export function client(source: Source) {
  return new Feishu(source.appId, decrypt(source.encryptedSecret));
}
export function validateFields(
  source: Source,
  role: (typeof roles)[number],
  fields: Field[],
) {
  const required: Record<string, string[]> = {
    objectives: ["title"],
    keyResults: ["title", "objectiveIds"],
    people: ["name"],
    logs: ["date", "krIds", "body", "author"],
  };
  const bindings = source.tables[role].fields;
  for (const key of required[role])
    if (!bindings[key]) throw new Error(`${role} 缺少必填映射 ${key}`);
  const allowed: Record<string, number[]> = {
    title: [1],
    name: [1, 20],
    date: [5],
    filledAt: [5],
    body: [1],
    reportedProgress: [1, 2, 20],
  };
  const targets: Record<string, string> = {
    parentIds: source.tables.objectives.id,
    krIds: source.tables.keyResults.id,
    objectiveIds: source.tables.objectives.id,
    parentResultIds: source.tables.keyResults.id,
  };
  for (const [key, b] of Object.entries(bindings)) {
    const f = fields.find((f) => f.field_id === b.id);
    if (!f || f.type !== b.type)
      throw new Error(`${role}.${key} 字段已删除或类型变化`);
    if (allowed[key] && !allowed[key].includes(f.type))
      throw new Error(
        `${role}.${key} 字段类型不适用：“${f.field_name}”的类型为 ${f.type}，支持类型 ${allowed[key].join("、")}`,
      );
    if (
      ["owner", "assistants", "author"].includes(key) &&
      [18, 21].includes(f.type) &&
      f.property?.table_id !== source.tables.people.id
    )
      throw new Error("人员关联必须指向参与人表");
    if (
      targets[key] &&
      (![18, 21].includes(f.type) || f.property?.table_id !== targets[key])
    )
      throw new Error(`${role}.${key} 关联表不匹配`);
    if (b.targetTable && f.property?.table_id !== b.targetTable)
      throw new Error("关联字段目标已变化");
  }
}
export function text(v: any): string {
  if (v == null) return "";
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean")
    return String(v);
  if (Array.isArray(v))
    return v
      .map((x) => text(x))
      .filter(Boolean)
      .join("；");
  return text(v.text ?? v.name ?? v.value ?? v.users ?? "");
}
export function refs(v: any): string[] {
  if (!v) return [];
  if (typeof v === "string") return [v];
  if (!Array.isArray(v))
    return refs(v.link_record_ids ?? v.record_ids ?? v.value);
  return v.flatMap((x) =>
    typeof x === "string"
      ? [x]
      : x.record_id
        ? [x.record_id]
        : x.id
          ? [x.id]
          : refs(x.link_record_ids ?? x.record_ids ?? x.value),
  );
}
function date(v: any) {
  if (v == null || v === "") return "";
  const n = Number(v);
  const d =
    typeof v === "number" || /^\d{12,}$/.test(String(v))
      ? new Date(n)
      : new Date(String(v));
  if (!Number.isFinite(d.valueOf())) throw new Error("源表包含无效日期");
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}
function progress(v: unknown, unit: string) {
  const t = text(v);
  if (!t) return "";
  if (unit === "text" || t.includes("%")) return t;
  const n = Number(t);
  if (!Number.isFinite(n)) throw new Error("进度字段不是数值");
  return `${unit === "ratio" ? Math.round(n * 10000) / 100 : n}%`;
}
export function normalize(
  source: Pick<Source, "url" | "tables"> | { url: string; tables?: never },
  raw: Record<string, RecordRow[]>,
  versions: Record<string, number>,
  catalog?: Source["catalog"],
): Snapshot {
  const optionNames = new Map<string, Set<string>>();
  for (const table of catalog?.tables || [])
    for (const field of table.fields)
      for (const option of field.property?.options || []) {
        if (!optionNames.has(option.id)) optionNames.set(option.id, new Set());
        optionNames.get(option.id)!.add(option.name);
      }
  const label = (
    role: "objectives" | "keyResults",
    key: string,
    value: unknown,
  ) => {
    const table = source.tables?.[role];
    const field = catalog?.tables
      .find((t) => t.table_id === table?.id)
      ?.fields.find((f) => f.field_id === table?.fields[key]?.id);
    let result = text(value);
    if (field && [3, 4, 19, 20].includes(field.type))
      result = result.replace(
        /\bopt(?=[A-Za-z0-9]*[A-Z0-9])[A-Za-z0-9]{6,}\b/g,
        (id) => {
          const own = field.property?.options?.find((o) => o.id === id);
          if (own) return own.name;
          const names = [19, 20].includes(field.type)
            ? optionNames.get(id)
            : undefined;
          if (!names?.size)
            throw new Error(
              `${role}.${key}（${field.field_name}）引用选项无法解析，请检查被引用字段的选项和访问权限`,
            );
          if (names.size > 1)
            throw new Error(
              `${role}.${key}（${field.field_name}）引用选项名称冲突，请检查被引用字段`,
            );
          return [...names][0];
        },
      );
    return ["dept", "period"].includes(key)
      ? [...new Set(result.split("；"))].join("；")
      : result;
  };
  const nodes: Record<string, Node> = {},
    people = new Map(raw.people.map((p) => [p.record_id, p.fields]));
  const person = (v: unknown) =>
    refs(v)
      .map((id) => {
        if (people.has(id)) return text(people.get(id)!.name);
        if (id.startsWith("rec")) throw new Error("负责人关联无法解析");
        return "";
      })
      .filter(Boolean)
      .join("；") || text(v);
  for (const role of ["objectives", "keyResults"] as const)
    for (const r of raw[role]) {
      if (nodes[r.record_id]) throw new Error("O 与 KR 记录 ID 冲突");
      const f = r.fields;
      nodes[r.record_id] = {
        id: r.record_id,
        type: role === "objectives" ? "o" : "k",
        title:
          text(f.title) ||
          (role === "objectives" ? "未填写目标" : "未填写关键结果"),
        owner: person(f.owner),
        ownerIds: refs(f.owner),
        dept: label(role, "dept", f.dept),
        period: label(role, "period", f.period),
        status: label(role, "status", f.status),
        progress: progress(
          f.progress,
          source.tables?.[role].progressUnit ?? "text",
        ),
        start: date(f.start),
        end: date(f.end),
        children: [],
        shared: 0,
        assistants: person(f.assistants),
        measure: text(f.measure),
        baseline: text(f.baseline),
        dataSource: text(f.dataSource),
        description: text(f.description),
        priority: label(role, "priority", f.priority),
        rating: label(role, "rating", f.rating),
        objectiveIds: refs(f.objectiveIds),
        parentResultIds: refs(f.parentResultIds),
      };
    }
  const add = (parent: string, child: string) => {
    if (!nodes[parent] || !nodes[child]) throw new Error("存在悬空关联");
    if (!nodes[parent].children.includes(child))
      nodes[parent].children.push(child);
  };
  for (const r of raw.objectives) {
    for (const p of refs(r.fields.parentIds)) {
      if (nodes[p]?.type !== "o") throw new Error("父目标类型错误");
      add(p, r.record_id);
    }
    for (const k of refs(r.fields.krIds)) {
      if (nodes[k]?.type !== "k") throw new Error("目标的 KR 关联类型错误");
      add(r.record_id, k);
      if (!nodes[k].objectiveIds.includes(r.record_id))
        nodes[k].objectiveIds.push(r.record_id);
    }
  }
  for (const n of Object.values(nodes)) {
    for (const p of n.objectiveIds) {
      if (nodes[p]?.type !== "o") throw new Error("所属目标类型错误");
      add(p, n.id);
    }
    for (const p of n.parentResultIds) {
      if (nodes[p]?.type !== "k") throw new Error("父 KR 类型错误");
      add(p, n.id);
    }
  }
  const structure = graphStructure(nodes);
  const logs: ProgressLog[] = raw.logs.map((r) => {
    const f = r.fields,
      krIds = refs(f.krIds);
    if (krIds.some((id) => nodes[id]?.type !== "k"))
      throw new Error("日志关联了不存在的 KR");
    let p: number | undefined;
    const t = text(f.reportedProgress);
    if (t && source.tables) {
      const n = Number(t.replace("%", ""));
      if (!Number.isFinite(n)) throw new Error("日志自报进度无效");
      p =
        source.tables.logs.progressUnit === "ratio" && !t.includes("%")
          ? n * 100
          : n;
      if (p < 0 || p > 100) throw new Error("日志百分比不在 0—100 范围");
    }
    if (p === undefined && krIds.length === 1) {
      const matches = [
        ...text(f.body).matchAll(
          /(?:进度|完成度|完成率)[：:\s]*(\d+(?:\.\d+)?)\s*%/g,
        ),
      ].map((m) => Number(m[1]));
      if (matches.length === 1 && matches[0] <= 100) p = matches[0];
    }
    return {
      recordId: r.record_id,
      date: date(f.date),
      krIds,
      author: person(f.author),
      body: text(f.body),
      reportedProgress: p,
    };
  });
  const extractedAt = new Date().toISOString(),
    graph = {
      ...structure,
      snapshot: {
        source: source.url,
        scope: "all_records",
        extractedAt,
        timezone: "Asia/Shanghai",
        versions,
      },
    };
  return {
    graph,
    logs,
    raw,
    ...(source.tables?.logs.fields.filledAt
      ? { filledAtField: source.tables.logs.fields.filledAt }
      : {}),
    source: source.url,
    extractedAt,
    versions,
    ...(catalog ? { catalog } : {}),
  };
}

export function graphStructure(nodes: Record<string, Node>) {
  for (const n of Object.values(nodes))
    n.shared = n.type === "k" ? n.objectiveIds.length : 0;
  const visiting = new Set<string>(),
    visited = new Set<string>();
  function visit(id: string) {
    if (visiting.has(id)) throw new Error("存在循环关联");
    if (visited.has(id)) return;
    visiting.add(id);
    for (const c of nodes[id].children) visit(c);
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of Object.keys(nodes)) visit(id);
  const childIds = new Set(Object.values(nodes).flatMap((n) => n.children)),
    roots = Object.values(nodes)
      .filter((n) => n.type === "o" && !childIds.has(n.id))
      .map((n) => n.id),
    unlinked = Object.values(nodes)
      .filter((n) => n.type === "k" && !childIds.has(n.id))
      .map((n) => n.id);
  if (unlinked.length) {
    const base = Object.values(nodes)[0];
    nodes["unlinked-results"] = {
      ...base,
      id: "unlinked-results",
      type: "a",
      title: "待核对 KR · 本地分组",
      owner: "",
      ownerIds: [],
      status: "",
      progress: "",
      children: unlinked,
      shared: 0,
      objectiveIds: [],
      parentResultIds: [],
    };
    roots.push("unlinked-results");
  }
  return {
    nodes,
    roots,
    edgeCount: Object.values(nodes).reduce(
      (s, n) => s + n.children.length,
      roots.length,
    ),
    sharedCount: Object.values(nodes).filter((n) => n.shared > 1).length,
  };
}
