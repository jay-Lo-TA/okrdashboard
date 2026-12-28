import { z } from "zod";
import {
  missingFocus as computeMissing,
  meetingForReport,
  focusKeys,
} from "../public/meeting-focus.js";
import type { Report, StoredReport, Node } from "./types";
export { focusKeys, focusLabels } from "../public/meeting-focus.js";
export const meetingItemSchema = z.object({
  text: z.string().trim().min(1).max(2000),
  krIds: z.array(z.string()).min(1),
  evidenceIds: z.array(z.string()).min(1),
});
export const meetingResponseSchema = z.object({
  missing: z.array(meetingItemSchema).max(0),
  risks: z.array(meetingItemSchema).max(40),
  resources: z.array(meetingItemSchema).max(40),
  changes: z.array(meetingItemSchema).max(40),
});
export type MeetingItem = {
  text: string;
  krIds: string[];
  evidenceIds: string[];
  manual?: boolean;
};
export type MeetingFocus = Record<(typeof focusKeys)[number], MeetingItem[]>;
export const meetingColumns = ["risks", "resources", "changes"] as const;
export function manualItems(texts: string[]): MeetingItem[] {
  return texts.map((text) => ({
    text,
    manual: true,
    krIds: [],
    evidenceIds: [],
  }));
}
export function missingFocus(nodes: Node[]): MeetingItem[] {
  return computeMissing(nodes);
}
export function editableFocus(report: StoredReport): MeetingFocus {
  return meetingForReport(report);
}
export const focusEditSchema = z.object(
  Object.fromEntries(
    focusKeys.map((k) => [
      k,
      z.array(z.string().trim().min(1).max(2000)).max(50),
    ]),
  ) as Record<(typeof focusKeys)[number], z.ZodArray<z.ZodString>>,
);
export function editFocus(
  report: Report,
  edits: z.infer<typeof focusEditSchema>,
  sourceId: string,
): Report {
  const previous = editableFocus(report);
  const meetingFocus = Object.fromEntries(
    focusKeys.map((k) => [
      k,
      [...new Set(edits[k])].map(
        (text) =>
          previous[k].find((row) => row.text === text) || {
            text,
            krIds: [],
            evidenceIds: [],
            manual: true,
          },
      ),
    ]),
  ) as MeetingFocus;
  return {
    ...report,
    meetingFocus,
    focus: focusKeys.flatMap((k) => meetingFocus[k].map((row) => row.text)),
    editedAt: new Date().toISOString(),
    sourceReportId: sourceId,
  };
}
export function focusChanges(before: StoredReport, after: StoredReport) {
  const previous = editableFocus(before),
    next = editableFocus(after);
  return Object.fromEntries(
    focusKeys.flatMap((key) => {
      const from = previous[key].map((row) => row.text),
        to = next[key].map((row) => row.text);
      return JSON.stringify(from) === JSON.stringify(to)
        ? []
        : [[key, { before: from, after: to }]];
    }),
  );
}
