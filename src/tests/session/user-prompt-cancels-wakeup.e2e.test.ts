import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase, initDatabase } from "../../main/db/database";
import type { DatabaseInstance } from "../../main/db/database";
import { SessionManager } from "../../main/session/session-manager";
import type { SessionWakeupManager } from "../../main/agents/session-wakeup-manager";
import { createSessionWakeupRuntime } from "../../main/agents/session-wakeup-runtime";

/**
 * 真 SessionManager + 真 runtime 的接线守卫。
 *
 * 另外两个测试各自只测一半：一个用假 SessionManager 捕获回调，一个用真
 * SessionManager 但没有 runtime。`setUserPromptListener` 是单槽且没有类型约束，
 * 一旦接到别的实例上，功能会**静默失效**——只有这里能抓到。
 *
 * processQueue 会拿假 workspace 跑真 runner 并失败，失败被吞进 sendToRenderer
 * 的 error 事件，不影响下面的断言。
 */
const MIN = 60_000;

let dir: string;
let db: DatabaseInstance;
let manager: SessionWakeupManager | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "user-prompt-cancels-wakeup-"));
  db = initDatabase(join(dir, "cowork.db"));
});

afterEach(() => {
  manager?.stop();
  manager = undefined;
  closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

it("a real user prompt cancels a real scheduled wakeup end to end", async () => {
  const sendToRenderer = vi.fn();
  const sessionManager = new SessionManager(db, sendToRenderer);
  manager = createSessionWakeupRuntime({ db, sessionManager, sendToRenderer });
  manager.start();

  const session = sessionManager.createSessionRecord("ordinary");
  manager.schedule(session.id, Date.now() + 5 * MIN, "check the build");
  expect(manager.getNext(session.id)).not.toBeNull();

  await sessionManager
    .continueSession(session.id, "look at this error")
    .catch(() => undefined);

  expect(manager.getNext(session.id)).toBeNull();
  // 渲染层靠这条事件把 chip 归零
  expect(sendToRenderer).toHaveBeenCalledWith({
    type: "session-wakeup.update",
    payload: { sessionId: session.id, next: null },
  });
});
