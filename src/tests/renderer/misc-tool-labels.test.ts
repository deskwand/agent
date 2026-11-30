import { afterEach, describe, expect, it } from "vitest";
import i18n from "../../renderer/i18n/config";
import { getToolLabel } from "../../renderer/components/message/toolHelpers";
import { getToolStepLabel } from "../../renderer/utils/tool-step-label";

/**
 * 没有映射分支的工具会回落成英文原名（`return name`），
 * 在中文界面里露出一串蛇形命名。这三个工具补过分支，别退回去。
 */
const NAMES = ["workspace_peers", "ask_user", "ocr"] as const;

afterEach(async () => {
  await i18n.changeLanguage("zh");
});

describe("并行会话 / 追问 / 文字识别的行头文案", () => {
  it.each(NAMES)("%s 在中文下走翻译，不吐原名", async (name) => {
    await i18n.changeLanguage("zh");
    const label = getToolLabel(name, {}, i18n.t);
    expect(label).not.toBe(name);
    expect(label).not.toMatch(/[a-z_]{4,}/);
  });

  it.each(NAMES)("%s 在英文下也走翻译", async (name) => {
    await i18n.changeLanguage("en");
    const label = getToolLabel(name, {}, i18n.t);
    expect(label).not.toBe(name);
    expect(label.length).toBeGreaterThan(0);
  });

  it("单条调用行头用同一份文案", async () => {
    await i18n.changeLanguage("zh");
    expect(getToolStepLabel("workspace_peers", {}, i18n.t).text).toBe(
      i18n.t("tool.actionWorkspacePeers"),
    );
  });
});
