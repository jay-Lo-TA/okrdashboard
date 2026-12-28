import {
  generate,
  type ReportCheckpoint,
  type ReportEvidence,
} from "./reports";
import { decrypt, redact } from "./security";
import { ownerKey, type TrialCall, type TrialScope } from "./trial-types";
import type { Model, Report, Run, Snapshot, SystemInstruction } from "./types";

function selectSnapshot(
  snapshot: Snapshot,
  run: Run,
  scope: TrialScope,
  target?: string,
): Snapshot {
  const selected = Object.values(snapshot.graph.nodes).filter(
    (node) =>
      node.type === "k" &&
      run.statuses.includes(node.status) &&
      (scope === "kr"
        ? node.id === target
        : scope === "owner"
          ? ownerKey(node) === target
          : true),
  );
  if (!selected.length && (scope === "kr" || scope === "owner"))
    throw new Error("测试范围内没有符合状态条件的 KR");
  const ids = new Set(selected.map((node) => node.id));
  const within = (id: string) => ids.has(id);
  const nodes = Object.fromEntries(
    selected.map((node) => [
      node.id,
      {
        ...node,
        children: node.children.filter(within),
        parentResultIds: node.parentResultIds.filter(within),
      },
    ]),
  );
  const logs = snapshot.logs
    .filter((log) => log.krIds.some(within))
    .map((log) => ({ ...log, krIds: log.krIds.filter(within) }));
  return { ...snapshot, graph: { ...snapshot.graph, nodes }, logs };
}

export async function runTrial(
  snapshot: Snapshot | ReportEvidence,
  run: Run,
  model: Model,
  instruction: SystemInstruction,
  version: number,
  options: {
    scope: TrialScope;
    target?: string;
    stage: (s: string) => Promise<void>;
    onCall: (call: TrialCall) => Promise<void>;
    checkpoint?: ReportCheckpoint;
    transport?: typeof fetch;
  },
): Promise<Report> {
  const { scope, target, checkpoint } = options;
  const selected =
    "logs" in snapshot
      ? selectSnapshot(snapshot, run, scope, target)
      : snapshot;
  const key = decrypt(model.encryptedKey);
  const secrets = new Set([
    key,
    JSON.stringify(key).slice(1, -1),
    model.encryptedKey,
  ]);
  // The request contains JSON strings. Keep their closing quotes and delimiters intact.
  function clean(text: string) {
    for (const secret of secrets) {
      if (secret) text = text.replaceAll(secret, "[REDACTED]");
    }
    return redact(
      text
        .replace(/\b(?:Bearer|Basic)\s+[^\s"'\\,;}]+/gi, "[REDACTED]")
        .replace(
          /((?:authorization|api[_-]?key|(?:access[_-]?)?token|app[_-]?secret|password)(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?)[^\s"'\\,;&}]+/gi,
          "$1[REDACTED]",
        ),
    );
  }
  function sanitize<T>(value: T): T {
    return JSON.parse(
      JSON.stringify(value, (_name, item) =>
        typeof item === "string" ? clean(item) : item,
      ),
    );
  }
  try {
    const report = await generate(
      selected,
      run,
      model,
      instruction,
      version,
      (stage) => options.stage(clean(stage)),
      options.transport,
      checkpoint && {
        read: (id) => checkpoint.read(id),
        save: (id, data) => checkpoint.save(id, sanitize(data)),
      },
      {
        meetingOnly: scope === "meeting",
        onCall: (call) => options.onCall(sanitize(call)),
      },
    );
    return sanitize(report);
  } catch (error) {
    throw new Error(
      clean(error instanceof Error ? error.message : "测试运行失败"),
    );
  }
}
