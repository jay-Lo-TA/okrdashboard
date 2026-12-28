import js from "@eslint/js";
import next from "@next/eslint-plugin-next";
import { defineConfig, globalIgnores } from "eslint/config";
import hooks from "eslint-plugin-react-hooks";
import globals from "globals";
import ts from "typescript-eslint";

const serverModule =
  /(?:^|\/)lib\/(?:api|auth|db|feishu|instruction-config|migrations|model-client|render|report-schedule|reports|security|trial-api|trial-engine|workbench-assistant)(?:\.[jt]s)?$/;

export default defineConfig([
  globalIgnores([
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "test-results/**",
    "playwright-report/**",
    "backups/**",
    ".local/**",
    ".workbuddy/**",
    "demo/**",
  ]),
  js.configs.recommended,
  {
    linterOptions: { noInlineConfig: true },
    rules: {
      "no-eval": "error",
      "no-new-func": "error",
      "no-irregular-whitespace": [
        "error",
        { skipJSXText: true, skipTemplates: true },
      ],
    },
  },
  {
    files: ["**/*.{ts,tsx}"],
    extends: [ts.configs.recommended],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { ignoreRestSiblings: true },
      ],
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-floating-promises": [
        "error",
        {
          // node:test 自行跟踪注册的测试，测试函数内的异步调用仍须处理。
          allowForKnownSafeCalls: [
            { from: "package", package: "node", name: "test" },
          ],
        },
      ],
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/switch-exhaustiveness-check": "error",
    },
  },
  {
    files: ["app/**/*.{ts,tsx}"],
    extends: [next.configs["core-web-vitals"], hooks.configs.flat.recommended],
    rules: {
      "react-hooks/exhaustive-deps": "error",
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "Program:has(> ExpressionStatement[directive='use client']) " +
            ":matches(ImportDeclaration, ImportExpression, ExportNamedDeclaration, ExportAllDeclaration)" +
            `[importKind!='type'][exportKind!='type'][source.value=${serverModule}]`,
          message:
            "客户端请通过 API 访问服务端数据。仅需类型时使用 import type。",
        },
      ],
    },
  },
  {
    files: ["tests/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.property.name='only']",
          message: "移除 .only，避免遗漏其他测试。调试时请用命令行筛选。",
        },
      ],
    },
  },
  {
    files: ["public/**/*.js"],
    languageOptions: { globals: globals.browser },
  },
]);
