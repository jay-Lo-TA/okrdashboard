import { z } from "zod";
import { HttpError } from "./auth";
import { query } from "./db";
import { schemaFromRules } from "./instruction-rules";
import { defaultOutputSchema } from "./output-contract";
import { compileOutputSchema } from "./output-schema";
import { instructionFromConfig } from "./system-instruction";
import { systemInstructionSchema, type SystemInstruction } from "./types";

export const instructionInput = systemInstructionSchema.extend({
  baseId: z.uuid().nullable().optional(),
  resetSchema: z.boolean().optional(),
  restoreId: z.uuid().optional(),
});

export async function versionById(id: string) {
  const [row] = await query(
    "SELECT id,version,data FROM configurations WHERE kind='workflow' AND id=$1",
    [id],
  );
  if (!row) throw new HttpError(404, "系统指令版本不存在");
  return {
    version: row.version as number,
    id,
    instruction: instructionFromConfig(row.data),
  };
}

export function checkedInstruction(value: SystemInstruction) {
  const outputSchema = value.outputSchema ?? defaultOutputSchema;
  try {
    compileOutputSchema(outputSchema);
  } catch (error) {
    throw new HttpError(
      400,
      error instanceof Error ? error.message : "AI 输出结构配置无效",
    );
  }
  return { ...value, outputSchema };
}

export async function prepareVersion(input: z.infer<typeof instructionInput>) {
  const { baseId, restoreId, resetSchema, ...data } = input;
  if (restoreId) {
    const original = await versionById(restoreId);
    return checkedInstruction({
      ...original.instruction,
      note: data.note || "恢复自 v" + original.version,
    });
  }
  if (data.rules) {
    const base =
      baseId && !resetSchema
        ? (await versionById(baseId)).instruction.outputSchema
        : undefined;
    data.outputSchema = schemaFromRules(data.rules, base);
  }
  return checkedInstruction(data);
}
