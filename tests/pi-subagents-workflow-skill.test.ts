/**
 * pi-subagents 0.27.0 的 `dist/workflow/tool-description.js` 顶层有
 *   fileURLToPath(new URL("../../skills/workflow-authoring/SKILL.md", import.meta.url))
 * Vite 的 `vite:asset-import-meta-url` 会把这种「字面量 + import.meta.url」的 `new URL` 强制内联成
 * data: URL，运行时 `fileURLToPath(dataURL)` 抛
 * `ERR_INVALID_URL_SCHEME: The URL must be of scheme file`，整个 subagents chunk 一 require 就炸
 * （线上表现为对话只剩一句 `Error: The URL must be of scheme file`）。
 * 这里钉住 vite.config.ts 的改写 + 拷贝路径，避免下次升级又被静默带回线上。
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  mainProcessPlugins,
  piSubagentsWorkflowSkillPlugin,
  transformPiSubagentsWorkflowSkill,
  PI_SUBAGENTS_WORKFLOW_SKILL_RELATIVE_PATH,
} from "../vite.config";

const ROOT = process.cwd();
const UPSTREAM_MODULE = path.join(
  ROOT,
  "node_modules/@tintinweb/pi-subagents/dist/workflow/tool-description.js",
);
const UPSTREAM_URL_CALL =
  'new URL("../../skills/workflow-authoring/SKILL.md", import.meta.url)';
const SKILL_DEST = path.join(
  ROOT,
  "dist-electron/main/pi-subagents-skills/workflow-authoring/SKILL.md",
);

function runTransform(source: string, id = UPSTREAM_MODULE): string | null {
  const plugin = piSubagentsWorkflowSkillPlugin();
  const hook = plugin.transform as (code: string, id: string) => string | null;
  return hook(source, id);
}

describe("pi-subagents workflow skill 打包改写", () => {
  it("上游仍是我们认得的那行字面量 new URL，且 SKILL.md 在包内", () => {
    const source = readFileSync(UPSTREAM_MODULE, "utf8");
    expect(source).toContain(UPSTREAM_URL_CALL);
    expect(
      existsSync(
        path.resolve(
          path.dirname(UPSTREAM_MODULE),
          "../../skills/workflow-authoring/SKILL.md",
        ),
      ),
    ).toBe(true);
  });

  it("改写后 new URL 带 @vite-ignore，不再被 vite:asset-import-meta-url 内联", () => {
    const out = runTransform(readFileSync(UPSTREAM_MODULE, "utf8"));
    expect(out).not.toBeNull();
    expect(out).not.toContain(UPSTREAM_URL_CALL);
    expect(out).toContain(
      `new URL(/* @vite-ignore */ ${JSON.stringify(PI_SUBAGENTS_WORKFLOW_SKILL_RELATIVE_PATH)}, import.meta.url)`,
    );
    // 每个 new URL(字面量, import.meta.url) 前都应有 @vite-ignore，否则仍会被内联
    for (const match of (out ?? "").matchAll(
      /\bnew\s+URL\s*\(\s*(['"`][^'"`]+['"`])\s*,\s*import\.meta\.url\s*\)/g,
    )) {
      const before = (out ?? "").slice(0, match.index);
      const openParen = before.lastIndexOf("new URL(");
      expect(before.slice(openParen)).toContain("@vite-ignore");
    }
  });

  it("相对路径按 chunk 位置（dist-electron/main）解析，落在 closeBundle 的拷贝目标上", () => {
    expect(
      path.resolve(
        ROOT,
        "dist-electron/main",
        PI_SUBAGENTS_WORKFLOW_SKILL_RELATIVE_PATH,
      ),
    ).toBe(SKILL_DEST);
    // 打包前的门禁也盯同一路径（scripts/pre-build-check.js）
    expect(
      readFileSync(path.join(ROOT, "scripts/pre-build-check.js"), "utf8"),
    ).toContain(
      "dist-electron/main/pi-subagents-skills/workflow-authoring/SKILL.md",
    );
  });

  it("别的模块 id 不处理；上游换了写法就报错，不静默跳过", () => {
    expect(runTransform("export const x = 1;", "/other/module.js")).toBeNull();
    expect(() =>
      transformPiSubagentsWorkflowSkill("export const x = 1;"),
    ).toThrow(/pi-subagents-workflow-skill/);
  });

  it("主进程入口的插件列表里注册了这个插件（pre，早于 vite:asset-import-meta-url）", () => {
    const plugins = mainProcessPlugins().flat(Infinity) as Array<{
      name?: string;
      enforce?: string;
    }>;
    const plugin = plugins.find(
      (p) => p.name === "pi-subagents-workflow-skill",
    );
    expect(plugin).toBeDefined();
    expect(plugin?.enforce).toBe("pre");
  });
});
