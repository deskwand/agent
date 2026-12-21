/**
 * pi-subagents 补丁面 + 消费方契约检查。
 *
 * 边界说明（诚实记录本检查覆盖到什么、不覆盖什么）：
 *
 * 覆盖：
 *  1. 我们的最小补丁面仍在（registry 条目上的 `listAgents`、每次激活登记的
 *     registry list）—— 它同时是我们与 `session-tap.ts` 之间的契约。
 *  2. **宿主侧前提仍在**：`AgentManager.listAgents()` 声明与上游自己的调用点、
 *     registry 清理点、上游已原生提供的旧补丁替代品（前台 `fgRec.toolCallId`、
 *     会话记录回落 `findAgentRecordEntry`）。这些与我们的补丁无关，能独立于
 *     「补丁是否应用」而失败。
 *  3. 版本 lockstep：`patches/` 下 pi-subagents 的补丁文件名必须与已安装版本逐字相等。
 *
 * 不覆盖：
 *  - 真正的运行期激活（需要 pi 会话 + 真实 spawn 的子代理）。那由打包版人工回归
 *    清单里的「子代理」一项承担。
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const PKG_ROOT = join(process.cwd(), "node_modules/@tintinweb/pi-subagents");
const DIST = join(PKG_ROOT, "dist");

function read(relative: string): string {
  return readFileSync(join(DIST, relative), "utf8");
}

function installedVersion(): string {
  const pkg = JSON.parse(
    readFileSync(join(PKG_ROOT, "package.json"), "utf8"),
  ) as { version: string };
  return pkg.version;
}

function patchPath(): string {
  return join(
    process.cwd(),
    `patches/@tintinweb+pi-subagents+${installedVersion()}.patch`,
  );
}

describe("deskwand pi-subagents patch surfaces", () => {
  const index = read("index.js");

  it("exposes listAgents on the manager registry entry", () => {
    expect(index).toContain("listAgents: () => manager.listAgents()");
  });

  it("keeps the per-activation registry list used for toolCallId pairing", () => {
    expect(index).toContain('Symbol.for("pi-subagents:manager-list")');
    expect(index).toContain("registryList.add(registryEntry)");
    expect(index).toContain("registryList.delete(registryEntry)");
  });

  // 本地 node_modules 是打过补丁的，光查它无法发现「重生成时丢了 hunk」
  it("the patch text carries both wirings", () => {
    const text = readFileSync(patchPath(), "utf8");
    for (const wiring of [
      "listAgents: () => manager.listAgents()",
      'Symbol.for("pi-subagents:manager-list")',
      "registryList.add(registryEntry)",
      "registryList.delete(registryEntry)",
    ]) {
      expect(text, `补丁缺少接线：${wiring}`).toContain(wiring);
    }
    // 旧补丁那几块（回落 / 状态条目 / 前台续跑落盘）在 0.27 已归上游，不该流回补丁
    for (const gone of [
      "result-history",
      "subagents:result-state",
      "persistAgentResult",
      "startForegroundResume",
    ]) {
      expect(text, `补丁里不该再有：${gone}`).not.toContain(gone);
    }
  });

  it("ships exactly one pi-subagents patch, matching the installed version", () => {
    const patches = readdirSync(join(process.cwd(), "patches")).filter((name) =>
      name.startsWith("@tintinweb+pi-subagents+"),
    );
    expect(patches).toEqual([
      `@tintinweb+pi-subagents+${installedVersion()}.patch`,
    ]);
  });
});

describe("pi-subagents host-side assumptions still hold (independent of our patch)", () => {
  const index = read("index.js");

  it("AgentManager still declares listAgents()", () => {
    const manager = read("agent-manager.js");
    expect(manager).toContain("listAgents() {");
    expect(read("agent-manager.d.ts")).toContain(
      "listAgents(): AgentRecord[];",
    );
  });

  it("the package itself still calls manager.listAgents()", () => {
    for (const file of [
      "index.js",
      "ui/agent-widget.js",
      "ui/agent-mention.js",
      "ui/fleet-list.js",
    ]) {
      expect(read(file), `${file} 不再调用 manager.listAgents()`).toContain(
        "manager.listAgents()",
      );
    }
  });

  it("still keeps the upstream replacements for the dropped patch parts", () => {
    // 旧补丁这几件事在 0.27 已由上游原生提供；哪天上游移除了，我们要知道
    expect(index).toContain("fgRec.toolCallId = toolCallId;");
    expect(index).toContain(
      "findAgentRecordEntry(ctx, savedId, tombstone === undefined)",
    );
    expect(index).toContain("manager.resume(");
    expect(read("agent-record-entry.js")).toContain(
      'AGENT_RECORD_ENTRY_TYPE = "subagents:record"',
    );
  });

  it("still reads reportUsage from the subagents settings", () => {
    expect(read("settings.js")).toContain("reportUsage: false");
  });
});
