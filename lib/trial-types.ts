import type { Node, Report } from "./types";

export type TrialScope = "full" | "kr" | "owner" | "meeting";
export type TrialCall = {
  phase: string;
  request: unknown;
  raw: string;
  durationMs: number;
  usage: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  } | null;
  error?: string;
};
export type TrialJob = {
  id: string;
  status: "queued" | "running" | "succeeded" | "failed" | "interrupted";
  stage: string;
  error: string | null;
  created_at: string;
  input: {
    snapshotId: string;
    modelId: string;
    weekVersionId?: string;
    weekKind?: string;
    legacy?: boolean;
    purpose?: string;
    extracted?: string;
    start: string;
    end: string;
    statuses: string[];
    scope: TrialScope;
    target?: string;
  };
  results: {
    version: number;
    label: string;
    calls: TrialCall[];
    report?: Report;
    error?: string;
  }[];
};
export function ownerKey(node: Node) {
  return node.ownerIds?.join(",") || node.owner || "unassigned";
}
