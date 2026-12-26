import { randomUUID } from "node:crypto";
import { z } from "zod";
import { HttpError } from "./auth";
import { query } from "./db";
import {
  checkedInstruction,
  instructionInput,
  prepareVersion,
  versionById,
} from "./instruction-config";
import { renderTrialPreview } from "./render";
import { ownerKey, type TrialJob } from "./trial-types";
import { runSchema, type Node } from "./types";

const submission = z
  .object({
    scope: z.enum(["full", "meeting", "owner", "kr"]),
    target: z.string().min(1).optional(),
    draft: instructionInput.optional(),
    versionIds: z.array(z.uuid()).min(1).max(2).optional(),
  })
  .refine((v) => !!v.draft !== !!v.versionIds, "请选择编辑内容或历史版本")
  .refine(
    (v) => !v.versionIds || new Set(v.versionIds).size === v.versionIds.length,
    "请选择两个不同的版本",
  );

async function targets(id: string) {
  const [snapshot] = await query(
    "SELECT data->'graph'->'nodes' AS nodes FROM snapshots WHERE id=$1",
    [id],
  );
  if (!snapshot) throw new HttpError(404, "快照不存在");
  return Object.values(snapshot.nodes as Record<string, Node>)
    .filter((node) => node.type === "k")
    .map((node) => ({
      id: node.id,
      title: node.title,
      owner: node.owner,
      ownerKey: ownerKey(node),
      status: node.status,
    }));
}

async function enqueue(raw: unknown, adminId: string) {
  const { scope, target, draft, versionIds } = submission.parse(raw);
  const id = randomUUID();
  const run = runSchema.parse({ ...(raw as object), workflowId: id });
  const { snapshotId, modelId, statuses, start, end } = run;
  const krs = await targets(snapshotId);
  if (
    !krs.some(
      (k) =>
        statuses.includes(k.status) &&
        (scope === "kr"
          ? k.id === target
          : scope === "owner"
            ? k.ownerKey === target
            : true),
    )
  )
    throw new HttpError(400, "测试范围内没有符合状态条件的 KR");
  if (
    !(
      await query(
        "SELECT id FROM configurations WHERE id=$1 AND kind='model'",
        [modelId],
      )
    ).length
  )
    throw new HttpError(404, "模型版本不存在");
  const variants = draft
    ? [{ id, version: 0, instruction: await prepareVersion(draft) }]
    : await Promise.all(
        versionIds!.map(async (key) => {
          const v = await versionById(key);
          return { ...v, instruction: checkedInstruction(v.instruction) };
        }),
      );
  const results = variants.map(({ version }) => ({
    version,
    label: version ? "系统指令 v" + version : "当前编辑内容",
    calls: [],
  }));
  const input = {
    snapshotId,
    modelId,
    statuses,
    start,
    end,
    scope,
    target,
    adminId,
    variants,
  };
  const [row] = await query(
    "INSERT INTO jobs(id,kind,status,input,output) VALUES($1,'trial','queued',$2,$3) RETURNING *",
    [id, input, { results }],
  );
  return row;
}

const owned = "kind='trial' AND input->>'adminId'=$1";
export async function handleTrial(
  req: Request,
  parts: string[],
  adminId: string,
) {
  const [, , key, action, index] = parts;
  const get = req.method === "GET";
  const headers = { "Cache-Control": "private, no-store" };
  let row;
  if (parts.length === 4 && get && key === "targets")
    return Response.json(
      { krs: await targets(z.uuid().parse(action)) },
      { headers },
    );
  if (parts.length === 2 && req.method === "POST") {
    row = await enqueue(await req.json(), adminId);
  } else if (parts.length === 3 && get && key === "latest") {
    [row] = await query(
      `SELECT * FROM jobs WHERE ${owned} ORDER BY created_at DESC LIMIT 1`,
      [adminId],
    );
    if (!row) return Response.json(null, { headers });
  } else if (
    parts.length === 4 &&
    req.method === "POST" &&
    action === "retry"
  ) {
    [row] = await query(
      `UPDATE jobs SET status='queued',stage='等待继续测试',error=NULL,started_at=NULL,heartbeat_at=NULL,finished_at=NULL
       WHERE ${owned} AND id=$2 AND status IN ('failed','interrupted') RETURNING *`,
      [adminId, z.uuid().parse(key)],
    );
    if (!row) throw new HttpError(409, "该测试无法继续，请刷新查看进度");
  } else if (
    get &&
    (parts.length === 3 || (parts.length === 5 && action === "preview"))
  ) {
    [row] = await query(`SELECT * FROM jobs WHERE ${owned} AND id=$2`, [
      adminId,
      z.uuid().parse(key),
    ]);
    if (!row) throw new HttpError(404, "测试不存在");
    if (action === "preview") {
      const result = row.output.results[z.enum(["0", "1"]).parse(index)];
      if (!result?.report) throw new HttpError(404, "暂无通过校验的测试结果");
      return new Response(
        await renderTrialPreview(
          result.report,
          row.input.scope === "meeting",
          result.label,
          adminId,
        ),
        {
          headers: {
            ...headers,
            "Content-Type": "text/html; charset=utf-8",
            "Referrer-Policy": "no-referrer",
          },
        },
      );
    }
  } else throw new HttpError(404, "接口不存在");
  const { id, status, stage, error, created_at, output } = row;
  const { adminId: _user, variants: _versions, ...input } = row.input;
  const job: TrialJob = {
    id,
    status,
    stage,
    error,
    created_at,
    input,
    results: output.results,
  };
  return Response.json(job, { status: get ? 200 : 202, headers });
}
