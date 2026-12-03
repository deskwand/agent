// 后台终端的状态文案是动态 key：BashToolBlock / BackgroundTasksSection 都拼
// `chat.shellTask.${status}`，字面量 t() 的 key 检查（renderer-i18n-keys.test.ts）覆盖不到，
// 曾因此漏掉 detached，界面上直接露出原始 key。
//
// 状态集合从 shared 的类型定义读，不在这里重抄一遍 —— 新增状态忘了同步文案就会失败。
// 用源码断言而非渲染，与 accent-wiring.test.ts 同一做法：这类"少一行就静默失效"的接线
// 不值得为它起一套渲染 harness。
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import en from "../../renderer/i18n/locales/en.json";
import zh from "../../renderer/i18n/locales/zh.json";

const source = fs.readFileSync(
  path.join(process.cwd(), "src/shared/shell-task.ts"),
  "utf8",
);
const union = /export type ShellTaskStatus\s*=([\s\S]*?);/.exec(source);
const statuses = [...(union?.[1] ?? "").matchAll(/"([a-z-]+)"/g)].map(
  (match) => match[1],
);

const labels: Record<string, Record<string, string>> = {
  zh: zh.chat.shellTask,
  en: en.chat.shellTask,
};

describe("后台终端状态文案", () => {
  it("每个 ShellTaskStatus 都有中英文文案", () => {
    // 解析落到空集时下面的断言会平凡通过，这里先钉住解析本身还有效。
    expect(statuses.length).toBeGreaterThan(1);

    const missing = Object.entries(labels).flatMap(([locale, localeLabels]) =>
      statuses
        .filter((status) => !localeLabels[status])
        .map((status) => `${locale}:${status}`),
    );

    expect(missing).toEqual([]);
  });
});
