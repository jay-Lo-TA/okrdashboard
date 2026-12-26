import Ajv from "ajv";
import {
  defaultOutputSchema,
  type OutputConfiguration,
} from "./output-contract";
function compatible(value: any, base: any, path: string) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value.type !== base.type
  )
    throw new Error(`${path} 的固定字段类型不可更改`);
  for (const k of ["minLength", "minItems"])
    if (
      base[k] !== undefined &&
      !(typeof value[k] === "number" && value[k] >= base[k])
    )
      throw new Error(`${path}.${k} 不能放宽必填约束`);
  for (const k of ["maxLength", "maxItems"])
    if (
      base[k] !== undefined &&
      !(typeof value[k] === "number" && value[k] <= base[k])
    )
      throw new Error(`${path}.${k} 不能超过系统上限`);
  if (value.minLength > value.maxLength || value.minItems > value.maxItems)
    throw new Error(`${path} 的最小值不能超过最大值`);
  if (base.properties) {
    if (value.additionalProperties !== false)
      throw new Error(`${path} 必须保留 additionalProperties:false`);
    if (
      Object.keys(value.properties || {})
        .sort()
        .join() !== Object.keys(base.properties).sort().join()
    )
      throw new Error(`${path} 的固定字段名不可增删`);
    for (const key of base.required || [])
      if (!value.required?.includes(key))
        throw new Error(`${path}.${key} 必须保留为必填字段`);
    for (const key of Object.keys(base.properties))
      compatible(value.properties[key], base.properties[key], `${path}.${key}`);
  }
  if (base.items) compatible(value.items, base.items, `${path}.items`);
}
export function compileOutputSchema(config: OutputConfiguration) {
  if (JSON.stringify(config).length > 60000)
    throw new Error("输出结构配置过长，最多 60,000 字符");
  if ((config.krAnalysis as any).$async || (config.meetingFocus as any).$async)
    throw new Error("AI 输出结构配置不支持异步 Schema");
  const ajv = new Ajv({ strict: true, allErrors: true });
  try {
    compatible(config.krAnalysis, defaultOutputSchema.krAnalysis, "krAnalysis");
    compatible(
      config.meetingFocus,
      defaultOutputSchema.meetingFocus,
      "meetingFocus",
    );
    ajv.addSchema(config.krAnalysis, "krAnalysis");
    const krAnalysis = ajv.getSchema("krAnalysis")!;
    for (const key of ["delay", "resources", "conflict", "risk"]) {
      const signal = ajv.getSchema(
        "krAnalysis#/properties/items/items/properties/signals/properties/" +
          key,
      );
      if (!signal?.("未提及"))
        throw new Error(`signals.${key} 必须允许填写“未提及”`);
    }
    return {
      krAnalysis,
      meetingFocus: ajv.compile(config.meetingFocus),
    };
  } catch (error) {
    throw new Error(
      `AI 输出结构配置无效：${error instanceof Error ? error.message : "未知错误"}`,
    );
  }
}
