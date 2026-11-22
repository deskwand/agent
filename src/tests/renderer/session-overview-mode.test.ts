// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from "vitest";
import { useAppStore } from "../../renderer/store";

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
});

describe("overview 右栏模式", () => {
  it("toggles the panel without touching the session sidebar", () => {
    const before = useAppStore.getState().sidebarCollapsed;

    useAppStore.getState().toggleOverview();
    expect(useAppStore.getState().rightPanelMode).toBe("overview");
    expect(useAppStore.getState().sidebarCollapsed).toBe(before);

    useAppStore.getState().toggleOverview();
    expect(useAppStore.getState().rightPanelMode).toBeNull();
  });

  it("returns to the overview after closing a review opened from it", () => {
    useAppStore.getState().toggleOverview();
    useAppStore.getState().openReview();
    expect(useAppStore.getState().rightPanelMode).toBe("review");

    useAppStore.getState().closeReview();
    expect(useAppStore.getState().rightPanelMode).toBe("overview");
  });

  it("restores the sidebar snapshot when leaving a review for the overview", () => {
    expect(useAppStore.getState().sidebarCollapsed).toBe(false);

    useAppStore.getState().toggleOverview();
    useAppStore.getState().openReview();
    // 进入 review 是面板家族，自动收起并记快照
    expect(useAppStore.getState().sidebarCollapsed).toBe(true);
    expect(useAppStore.getState().sidebarCollapsedBeforePanels).toBe(false);

    useAppStore.getState().toggleOverview();
    expect(useAppStore.getState().rightPanelMode).toBe("overview");
    expect(useAppStore.getState().sidebarCollapsed).toBe(false);
    expect(useAppStore.getState().sidebarCollapsedBeforePanels).toBeNull();
  });

  it("keeps the sidebar collapsed state when switching to the file browser", () => {
    useAppStore.getState().toggleOverview();
    const collapsed = useAppStore.getState().sidebarCollapsed;

    useAppStore.getState().toggleFileBrowser();
    expect(useAppStore.getState().rightPanelMode).toBe("files");
    expect(useAppStore.getState().sidebarCollapsed).toBe(collapsed);
  });
});

describe("overviewTaskFocusId", () => {
  it("opens the overview panel and selects the task", () => {
    useAppStore.getState().focusOverviewTask("call-1");
    expect(useAppStore.getState().rightPanelMode).toBe("overview");
    expect(useAppStore.getState().overviewTaskFocusId).toBe("call-1");

    useAppStore.getState().clearOverviewTaskFocus();
    expect(useAppStore.getState().overviewTaskFocusId).toBeNull();
  });

  it("opens the panel from another panel mode without dropping the selection", () => {
    useAppStore.getState().toggleFileBrowser();
    expect(useAppStore.getState().rightPanelMode).toBe("files");

    useAppStore.getState().focusOverviewTask("call-2");
    expect(useAppStore.getState().rightPanelMode).toBe("overview");
    expect(useAppStore.getState().overviewTaskFocusId).toBe("call-2");
  });
});

describe("focusOverviewShellTasks", () => {
  it("打开概览面板，但不点名任何子代理行", () => {
    useAppStore.getState().focusOverviewShellTasks();

    const state = useAppStore.getState();
    expect(state.rightPanelMode).toBe("overview");
    expect(state.overviewTaskFocusId).toBeNull();
    expect(state.overviewShellFocusPending).toBe(true);
  });

  it("面板消费后清掉，再点一次又是一次待消费的请求", () => {
    useAppStore.getState().focusOverviewShellTasks();
    useAppStore.getState().clearOverviewShellFocus();
    expect(useAppStore.getState().overviewShellFocusPending).toBe(false);

    useAppStore.getState().focusOverviewShellTasks();
    expect(useAppStore.getState().overviewShellFocusPending).toBe(true);
  });

  it("从 review 切回概览时把侧栏快照还回去", () => {
    useAppStore.getState().toggleOverview();
    useAppStore.getState().openReview();
    // 进入 review 属于面板家族：自动收起并记快照
    expect(useAppStore.getState().sidebarCollapsed).toBe(true);
    expect(useAppStore.getState().sidebarCollapsedBeforePanels).toBe(false);

    useAppStore.getState().focusOverviewShellTasks();

    expect(useAppStore.getState().rightPanelMode).toBe("overview");
    expect(useAppStore.getState().sidebarCollapsed).toBe(false);
    expect(useAppStore.getState().sidebarCollapsedBeforePanels).toBeNull();
  });
});
