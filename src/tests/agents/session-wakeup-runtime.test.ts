import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase, initDatabase } from "../../main/db/database";
import type { DatabaseInstance } from "../../main/db/database";
import type { SessionManager } from "../../main/session/session-manager";
import { createSessionWakeupRuntime } from "../../main/agents/session-wakeup-runtime";
import type { SessionWakeupManager } from "../../main/agents/session-wakeup-manager";

const MIN = 60_000;

let dir: string;
let db: DatabaseInstance;
let manager: SessionWakeupManager | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  dir = mkdtempSync(join(tmpdir(), "session-wakeup-runtime-"));
  db = initDatabase(join(dir, "cowork.db"));
});

afterEach(() => {
  manager?.stop();
  manager = undefined;
  vi.useRealTimers();
  closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

function setup() {
  let notify: ((sessionId: string) => void) | null = null;
  const sendToRenderer = vi.fn();
  const sessionManager = {
    setUserPromptListener: (listener: (sessionId: string) => void) => {
      notify = listener;
    },
    continueSession: vi.fn(async () => {}),
    isSessionRunning: () => false,
    hasSession: () => true,
    getSessionKind: () => "ordinary" as const,
  } as unknown as SessionManager;
  const created = createSessionWakeupRuntime({
    db,
    sessionManager,
    sendToRenderer,
  });
  manager = created;
  created.start();
  return { created, sendToRenderer, notify: () => notify };
}

it("wires the user-prompt callback to the wakeup manager", () => {
  const { created, sendToRenderer, notify } = setup();
  const listener = notify();
  expect(typeof listener).toBe("function");

  // 假定时器只接管 setTimeout，Date.now() 仍是真实时间
  created.schedule("s1", Date.now() + 5 * MIN, "check the build");
  expect(created.getNext("s1")).not.toBeNull();

  listener?.("s1");
  expect(created.getNext("s1")).toBeNull();
  // 渲染层靠这条事件把 chip 归零
  expect(sendToRenderer).toHaveBeenLastCalledWith({
    type: "session-wakeup.update",
    payload: { sessionId: "s1", next: null },
  });
});
