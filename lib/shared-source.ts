import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { HttpError } from "./auth";
import { transaction } from "./db";
import { sourceKey } from "./feishu";
import { digest } from "./security";
import { sourceSchema, type Source } from "./types";
import { lockReview } from "./week-publications";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const grant = z.strictObject({
  configId: z.uuid(),
  version: z.int().positive(),
  name: z.string(),
  sourceKey: z.string().regex(/^feishu:[a-f0-9]{64}$/),
  mapping: hash,
});
const change = z.strictObject({
  revision: z.int().nonnegative(),
  target: hash.nullable(),
});
const preview = change.extend({ token: z.uuid() });
const publication = preview.extend({ confirm: z.literal(true) });

type Database = Pick<PoolClient, "query">;
type WikiCheck = {
  id: string;
  sourceKey: string;
  historical?: {
    configId: string;
    snapshotId: string;
    revision: number;
    tables: Source["tables"];
  };
};

// Match the tenant and the node used by Feishu.resolve, ignoring view parameters.
function wikiNode(url: string) {
  if (!URL.canParse(url)) return;
  const u = new URL(url);
  const token = u.pathname.match(/^\/wiki\/(\w+)(?:\/|$)/)?.[1];
  if (u.protocol === "https:" && token) return u.origin + "/wiki/" + token;
}

// Suspend the current Wiki grant before contacting Feishu. Only a successful
// capture can resume it. A confirmed change permanently drops the old grant.
export async function beginWikiCheck(
  db: Database,
  configId: string,
): Promise<WikiCheck | undefined> {
  const id = randomUUID();
  const {
    rows: [row],
  } = await db.query(
    `
    UPDATE app_state a SET share_preview=NULL,share_revision=share_revision+1,
      share_check=jsonb_build_object('id',$2::text,'status',coalesce(share_check->>'status','unknown'))
    FROM snapshots s JOIN okr_snapshots o ON o.snapshot_id=s.id
    WHERE a.id=1 AND s.id=a.snapshot_id AND s.source_config_id=$1
      AND s.source_config_id=(SELECT id FROM configurations WHERE kind='source' ORDER BY version DESC LIMIT 1)
    RETURNING o.source_key`,
    [configId, id],
  );
  if (row) return { id, sourceKey: row.source_key };

  // An older configuration has no positive authority. Only a definite
  // change observed on the same Wiki in the same application is relevant.
  const {
    rows: [active],
  } = await db.query(
    `
    SELECT a.snapshot_id,a.share_revision,o.source_key,c.id,c.data->'tables' AS tables,
      c.data->>'url' AS url,h.data->>'url' AS observed_url
    FROM app_state a JOIN snapshots s ON s.id=a.snapshot_id
    JOIN okr_snapshots o ON o.snapshot_id=s.id AND o.source_key=s.data->>'sourceKey'
    JOIN configurations c ON c.id=s.source_config_id AND c.data->>'url'=o.source_url
    JOIN configurations h ON h.id=$1 AND h.kind='source' AND h.version<c.version
      AND h.data->>'appId'=c.data->>'appId'
    WHERE a.id=1 AND c.id=(SELECT id FROM configurations WHERE kind='source' ORDER BY version DESC LIMIT 1)`,
    [configId],
  );
  if (!active) return;
  const wiki = wikiNode(active.url);
  if (!wiki || wiki !== wikiNode(active.observed_url)) return;
  const tables = sourceSchema.shape.tables.safeParse(active.tables);
  if (!tables.success) return;
  return {
    id,
    sourceKey: active.source_key,
    historical: {
      configId: active.id,
      snapshotId: active.snapshot_id,
      revision: active.share_revision,
      tables: tables.data,
    },
  };
}

export async function invalidateWikiTarget(
  db: Database,
  check: WikiCheck,
  key: string | null,
) {
  if (key === check.sourceKey) return;
  const prior = check.historical;
  await db.query(
    `UPDATE app_state SET shared_source=NULL,share_preview=NULL,share_revision=share_revision+1,
      share_check=jsonb_build_object('id',$1::text,'status','changed')
    WHERE id=1 AND CASE WHEN $2::uuid IS NULL THEN share_check->>'id'=$1
      ELSE snapshot_id=$2 AND share_revision=$3 AND
        $4::uuid=(SELECT id FROM configurations WHERE kind='source' ORDER BY version DESC LIMIT 1)
      END`,
    [check.id, prior?.snapshotId, prior?.revision, prior?.configId],
  );
}

export async function activateSnapshot(
  db: Database,
  id: string,
  check?: WikiCheck,
) {
  // Keep the capture for its own job/report. Only the latest saved
  // configuration may replace the current snapshot and resume sharing.
  if (check?.historical) return;
  const result = await db.query(
    `UPDATE app_state SET snapshot_id=CASE WHEN
       (SELECT source_config_id FROM snapshots WHERE id=$1)=
       (SELECT id FROM configurations WHERE kind='source' ORDER BY version DESC LIMIT 1)
       THEN $1 ELSE snapshot_id END
    WHERE id=1 AND ($2::text IS NULL OR share_check->>'id'=$2)`,
    [id, check?.id],
  );
  if (!result.rowCount) throw new Error("同步来源已变化，请重新同步");
}

// Select only binding metadata. A Wiki's resolved Base is known only from
// a completed sync; the URL or an old backfilled observation is insufficient.
async function load(db: Database) {
  const {
    rows: [row],
  } = await db.query(`
    SELECT a.share_check->>'status' AS verification, a.share_revision AS revision,a.shared_source AS designated,a.share_preview AS preview,
      c.id,c.version,c.name,c.data->'tables' AS tables,c.data->>'url' AS url,
      c.data->>'appId' AS app,o.snapshot_id,o.source_key,o.observed_at
    FROM app_state a
    LEFT JOIN snapshots s ON s.id=a.snapshot_id
    LEFT JOIN configurations c ON c.id=s.source_config_id AND c.kind='source'
      AND c.id=(SELECT id FROM configurations WHERE kind='source' ORDER BY version DESC LIMIT 1)
    LEFT JOIN okr_snapshots o ON a.share_check IS NULL AND o.snapshot_id=s.id AND o.source_scope='all_records'
      AND o.source_key=s.data->>'sourceKey' AND o.source_url=c.data->>'url'
      AND o.source_url=s.data->>'source' AND o.observed_at<=clock_timestamp()
      AND o.read_started_at<=o.observed_at
      AND NOT EXISTS (SELECT FROM snapshots newer WHERE newer.source_config_id=c.id AND newer.id<>s.id AND newer.created_at>=s.created_at)
    WHERE a.id=1`);
  const designated = grant.nullable().parse(row.designated);
  const tables = sourceSchema.shape.tables.safeParse(row.tables);
  const location = row.url?.match(
    /^https:\/\/(?:[\w-]+\.)?feishu\.cn\/(base|wiki)\/(\w+)(?:[/?#]|$)/,
  );
  const binding =
    row.source_key &&
    tables.success &&
    location &&
    (location[1] === "wiki" ||
      sourceKey({ tables: tables.data }, location[2]) === row.source_key)
      ? grant.safeParse({
          configId: row.id,
          version: row.version,
          name: row.name,
          sourceKey: row.source_key,
          mapping: digest(JSON.stringify([row.url, row.app, row.tables])),
        }).data
      : undefined;
  const active =
    binding &&
    designated &&
    binding.configId === designated.configId &&
    binding.version === designated.version &&
    binding.sourceKey === designated.sourceKey &&
    binding.mapping === designated.mapping;
  const state = {
    revision: row.revision as number,
    ...(row.id && row.verification
      ? {
          verification: row.verification as "changed" | "unknown",
        }
      : {}),
    current: binding
      ? {
          configId: binding.configId,
          name: binding.name,
          version: binding.version,
          syncedAt: row.observed_at.toISOString() as string,
          fingerprint: digest(JSON.stringify([binding, row.snapshot_id])),
        }
      : null,
    shared: !!active,
    designated: designated
      ? { name: designated.name, version: designated.version }
      : null,
  };
  return {
    state,
    binding,
    preview: row.preview,
    snapshotId: row.snapshot_id as string,
  };
}

export function readSourceSharing() {
  return transaction(async (db) => (await load(db)).state);
}

// Server-side authorization must re-read the live binding, never trust
// the admin page, a caller-supplied snapshot, or a source name.
export async function currentSharedSource(db: Database) {
  const { state, binding, snapshotId } = await load(db);
  if (!state.shared || !binding) return null;
  return {
    configId: binding.configId,
    sourceKey: binding.sourceKey,
    snapshotId,
    revision: state.revision,
  };
}

export function changeSourceSharing(
  action: "preview" | "cancel" | "publish",
  raw: unknown,
  actor: { id: string; session: string },
) {
  const input = (
    action === "publish" ? publication : action === "cancel" ? preview : change
  ).parse(raw);
  return transaction(async (db) => {
    // Serialize with source configuration saves and capture pointer updates.
    await db.query("SELECT pg_advisory_xact_lock(726452)");
    await lockReview(db, actor.id, actor.session);
    const { state, binding, preview: stored } = await load(db);
    const conflict = () =>
      new HttpError(409, "共享设置或同步来源已变化，请刷新后重新预览。");
    if (
      input.revision !== state.revision ||
      (input.target === null
        ? !state.designated
        : !binding ||
          state.shared ||
          state.current?.fingerprint !== input.target)
    )
      throw conflict();
    const token = "token" in input ? input.token : randomUUID();
    const proof = digest(
      JSON.stringify([actor.session, state, input.target, token]),
    );
    if (action === "preview") {
      await db.query("UPDATE app_state SET share_preview=$1 WHERE id=1", [
        proof,
      ]);
      return { ...input, token };
    }
    if (stored !== proof) throw conflict();
    if (action === "cancel") {
      await db.query("UPDATE app_state SET share_preview=NULL WHERE id=1");
      return { cancelled: true };
    }
    await db.query(
      "UPDATE app_state SET shared_source=$1,share_revision=share_revision+1,share_preview=NULL WHERE id=1",
      [input.target === null ? null : binding],
    );
    return { revision: state.revision + 1 };
  });
}
