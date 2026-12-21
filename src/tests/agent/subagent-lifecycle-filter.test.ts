/**
 * pi-subagents 0.26.2 起把嵌套与 workflow 子代理的生命周期事件也发到 pi.events，
 * 带 parentAgentId / workflowId。本仓 UI 只画顶层子代理卡片，三个监听器必须过滤。
 */
import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

function source(): string {
  return readFileSync(
    join(process.cwd(), "src/main/agent/agent-runner.ts"),
    "utf8",
  );
}

it.each(["subagents:created", "subagents:completed", "subagents:failed"])(
  "ignores nested and workflow events in the %s listener",
  (event) => {
    const text = source();
    const start = text.indexOf(`pi.events?.on?.("${event}"`);
    expect(start, `找不到 ${event} 监听`).toBeGreaterThanOrEqual(0);
    const head = text.slice(start, start + 400);
    expect(head, `${event} 监听缺少层级过滤`).toContain(
      "if (data.parentAgentId || data.workflowId) return;",
    );
  },
);
