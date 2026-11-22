import { create } from "zustand";
import { DEFAULT_THEME_ACCENT, DEFAULT_THEME_PRESET } from "../../shared/theme";
import { DEFAULT_CHAT_WIDTH } from "../../shared/chat-width";
import type { NestedToolRuntimeUi } from "../../shared/nested-tool-calls";
import type { ShellTask } from "../../shared/shell-task";
import type { PromptParts } from "../../shared/prompt-parts";
import type { IdeaSummary } from "../../shared/ideas";
import type { SubagentActivity } from "../../shared/subagent-activity";
import { collectCurrentPlan, type CurrentTodos } from "../utils/current-todos";
import { isLingering } from "../utils/execution-clock";
import type {
  Session,
  Message,
  TraceStep,
  TurnState,
  PermissionRequest,
  SudoPasswordRequest,
  Settings,
  AppConfig,
  CloudConfig,
  SandboxSetupProgress,
  SandboxSyncStatus,
  PartialToolResult,
  CompactionState,
  CompactionStatus,
  RetryState,
  QueuedInput,
  SteerRecord,
  SteerFailReason,
  ImageContent,
  FileAttachmentContent,
  AskUserRequest,
} from "../types";
import { applySessionUpdate } from "../utils/session-update";
import {
  CONTEXT_DEFAULT_WIDTH,
  initialPreviewWidth,
  initialReviewWidth,
} from "../utils/panel-width";
import type { RightPanelMode } from "../utils/browser-visibility";
import type { ImageSource } from "../components/ImageLightbox";
import { USAGE_CURRENCIES, type CurrencyCode } from "../../shared/usage";
import { restoreUserMessage } from "../utils/prompt-decorations";
import type { ElementSelection } from "../../shared/ipc-types";
import { pruneDrafts, removeDraft } from "../utils/chat-draft-store";
// 必须是类型 import：hook 那边要真的 import 本模块的 useAppStore，
// 两边都用真值 import 就是循环依赖。类型 import 编译后会被抹掉，不成环。
import type { ReadAloudState } from "../hooks/useReadAloud";
// 同上：划词朗读的会话要真的 import 本模块的 useAppStore。
import type { SelectionSpeechState } from "../utils/tts/selection-speech";
// 类型 import（不是值）：controller 会 import 本模块，两边都用真值 import 就是循环依赖。
import type { CapabilityGateState } from "../capabilities/capability-gate";
// 同上一条：类型 import 编译后会被抹掉，与 hook 那边的真值 import 不成环。
import type { ConversationState } from "../hooks/useVoiceConversation";

export type GlobalNoticeType = "info" | "warning" | "error" | "success";
export type GlobalNoticeAction = "open_api_settings";

export interface GlobalNotice {
  id: string;
  message: string;
  messageKey?: string;
  messageValues?: Record<string, string | number>;
  type: GlobalNoticeType;
  actionLabel?: string;
  action?: GlobalNoticeAction;
}

export interface SessionExecutionClock {
  startAt: number | null;
  endAt: number | null;
}

// Unified per-session state that replaces 8 parallel xxxBySession Maps
export interface SessionState {
  historyHydrated: boolean;
  /** Whether older history exists beyond the in-memory window. */
  hasMoreOlder: boolean;
  /** Id of the oldest message in the in-memory window (paging cursor). */
  oldestMessageId: string | null;
  messages: Message[];
  partialByTurn: Record<string, { message: string; thinking: string }>;
  partialMessage: string;
  partialThinking: string;
  pendingTurns: TurnState[];
  activeTurn: TurnState | null;
  executionClock: SessionExecutionClock;
  /** 最近一条 assistant 消息的生成速度；不落库，重启后为 null。 */
  tokenSpeed?: { tokensPerSecond: number; estimated: boolean } | null;
  traceSteps: TraceStep[];
  contextWindow: number;
  /**
   * 系统侧三块的量级（主进程实测）：系统提示词本体 / 工具声明 / 技能清单。
   * 只当权重用 —— 上下文占用仍然只有 provider 报的那一个精确数。null = 还没量到
   * （本会话还没跑过一轮，或量失败），此时表格退回一行「系统提示词与工具」。
   */
  promptParts?: PromptParts | null;
  compaction: CompactionState;
  retry: RetryState;
  inputQueue: QueuedInput[];
  steerRecords: SteerRecord[];
  partialToolResults: Record<string, PartialToolResult>;
  /**
   * codemode 外层调用的运行时明细，key = 外层工具调用 id。
   * 仅作展示快照；历史权威信息始终以父结果里的 nestedCalls 为准。
   */
  nestedToolCalls?: Record<string, NestedToolRuntimeUi>;
  goalStatus?: {
    status:
      | "active"
      | "paused"
      | "complete"
      | "cleared"
      | "blocked"
      | "budget_limited";
    objective?: string;
    iteration?: number;
    tokensUsed?: number;
    tokenBudget?: number;
    timeUsedSeconds?: number;
    timeBudgetSeconds?: number;
    activePeriodStartedAt?: number;
  };
  backgroundAgents: Array<{
    id: string;
    type: string;
    description: string;
    status: "running" | "done";
  }>;
  /** 后台终端任务，key = 触发它的工具调用 id（卡片 block.id）。可选：老快照/测试夹具没有它。 */
  shellTasks?: Record<string, ShellTask>;
  /** 子代理实时活动快照，key = 触发它的 Agent 工具调用 id（卡片 block.id）。 */
  subagentActivities: Record<string, SubagentActivity>;
  /** 当前生效的任务清单。null = 未知/没有；[] = 没有当前计划（模型显式清空，或新一轮开始）。 */
  currentTodos: CurrentTodos | null;
  /** 当前清单是否被声明「结束」（`done: true`）。清单为空 / 未知时恒为 false。 */
  currentPlanDone: boolean;
  /**
   * 最后一份**非空**清单，**仅供显示**（收尾态用）。
   * 与 `currentTodos` 的分工：后者是"现在生效的是什么"，本字段只是"上一份长什么样"。
   */
  lastNonEmptyTodos: CurrentTodos | null;
  /** 被记住那份清单**自己**声明的 done；后续清空调用不得覆盖它。 */
  lastPlanDone: boolean;
}

// Store window cap. prependOlderMessages allows the window to grow to
// cap + page size before trimming the oldest messages (returning how many
// were trimmed so the render window start can be remapped); trimming on
// every prepend would discard the very page just loaded. Kept in sync
// with the ChatView locals MAX_MEMORY_WINDOW_MESSAGES / LOAD_OLDER_PAGE_SIZE.
const MAX_MEMORY_WINDOW_MESSAGES = 2000;
const MESSAGE_PAGE_SIZE = 1000;

/** 每会话保留的子代理快照条数上限；超出丢最久未更新的那条。 */
export const MAX_SUBAGENT_ACTIVITIES = 32;

/** 「后台任务」面板里最多保留多少条已结束的终端任务。 */
const MAX_FINISHED_SHELL_TASKS = 5;

const DEFAULT_SESSION_STATE: SessionState = {
  historyHydrated: false,
  hasMoreOlder: false,
  oldestMessageId: null,
  messages: [],
  partialByTurn: {},
  partialMessage: "",
  partialThinking: "",
  pendingTurns: [],
  activeTurn: null,
  executionClock: { startAt: null, endAt: null },
  tokenSpeed: null,
  traceSteps: [],
  contextWindow: 0,
  promptParts: null,
  compaction: { status: "idle" },
  retry: { active: false, attempt: 0 },
  inputQueue: [],
  steerRecords: [],
  partialToolResults: {},
  nestedToolCalls: {},
  backgroundAgents: [],
  shellTasks: {},
  subagentActivities: {},
  currentTodos: null,
  currentPlanDone: false,
  lastNonEmptyTodos: null,
  lastPlanDone: false,
};

// Helper to immutably update a single session's state within the record
function patchSession(
  states: Record<string, SessionState>,
  sessionId: string,
  updates: Partial<SessionState>,
): Record<string, SessionState> {
  const current = states[sessionId] ?? DEFAULT_SESSION_STATE;
  return {
    ...states,
    [sessionId]: { ...current, ...updates },
  };
}

// Helper to get a session's state with safe defaults
function getSession(
  states: Record<string, SessionState>,
  sessionId: string,
): SessionState {
  return states[sessionId] ?? DEFAULT_SESSION_STATE;
}

/** 会话是否仍在运行：运行中的历史分页/重载不得清空尚未落入历史的运行时明细。 */
function isSessionRunning(sessions: Session[], sessionId: string): boolean {
  return sessions.some(
    (session) => session.id === sessionId && session.status === "running",
  );
}

import type {
  FeedBodyPayload,
  FeedItemWithMeta,
  FeedPhase,
  FeedRunSummary,
} from "../../shared/feed";
import { FEED_LISTEN_MAX_ITEMS } from "../../shared/feed";
import type { FeedListenItem, FeedListenState } from "../hooks/useFeedListen";
import { feedListenController } from "../hooks/useFeedListen";
import { stopReadAloud } from "../hooks/useReadAloud";

/**
 * 开播请求的令牌（模块级）：只增不减，只有最后一次请求的结果会被采纳。
 * 动作是闭包，调用时模块早已求值完毕，所以声明在下方也不会有 TDZ 问题。
 */
let listenRequestToken = 0;

export type ActiveView =
  | "chat"
  | "ideas"
  | "feed"
  | "apps"
  | "automation"
  | "vault"
  | "settings"
  | "usage"
  | "feedback";

interface AppState {
  // Sessions
  sessions: Session[];
  activeSessionId: string | null;

  // Per-session state (messages, partials, turns, traces, etc.)
  sessionStates: Record<string, SessionState>;

  // UI state
  isLoading: boolean;
  /** Pi 扩展 setEditorText 待写入聊天输入框的内容（写入后清空）。 */
  pendingEditorText: string | null;
  /**
   * 「发到当前会话」的追加通道：与 `pendingEditorText` 分开是因为那个是**覆盖**语义
   * （Pi 扩展 `setEditorText` 的契约），拿它送灵感会冲掉用户正在写的草稿。
   */
  pendingEditorAppend: string | null;
  ideaCaptureOpen: boolean;
  /** 搜索弹窗（⌘K）。侧栏顶部那颗放大镜与快捷键共用这一个开关。 */
  sessionSearchOpen: boolean;
  /** 打开浮层时要预填的文本（划词菜单带进来的）。空串 = 开一个空白浮层。 */
  ideaCaptureSeed: string;
  ideasInbox: IdeaSummary[];
  ideasArchived: IdeaSummary[];
  /** 解析不出来的 md 文件数（用户手改坏了），列表顶部会提示。 */
  ideasSkipped: number;
  /** 已归档的要不要一并显示（默认收起）。不存在"我在哪个列表"——只有一个列表。 */
  showArchivedIdeas: boolean;
  ideasSelectedName: string | null;
  ideasLoading: boolean;
  ideasError: string | null;
  sidebarCollapsed: boolean;
  /** 自动折叠前侧栏是否收起；null = 当前没有生效中的自动折叠 */
  sidebarCollapsedBeforePanels: boolean | null;
  sidebarWidth: number;
  contextPanelWidth: number;
  /** 浏览器面板自己的宽度；null = 用户没拖过，按可用宽度的半屏算 */
  browserWidth: number | null;
  browserWidthManual: boolean;
  activeView: ActiveView;
  // ---- 动态（feed）----
  feedEnabled: boolean;
  feedItems: FeedItemWithMeta[];
  feedUnread: number;
  feedGenPhase: FeedPhase | null;
  feedLastRun: FeedRunSummary | null;
  feedOpenId: string | null;
  feedBody: FeedBodyPayload | null;
  feedBlockedTopics: string[];
  // ---- 收听（feed listen）----
  feedListen: FeedListenState;
  /** 「按下播放但没有可播条目」的一次性提示。 */
  feedListenNotice: "empty" | null;
  setFeedListen: (patch: Partial<FeedListenState>) => void;
  /**
   * 划词朗读的会话状态。放 store 不是为了跨组件共享，而是因为三说话者互停
   * 靠 store 订阅实现（见 hooks/useFeedListen 的 useSpeakerInterrupts）——
   * 状态不进 store，那套互停就看不见它。
   */
  selectionSpeech: SelectionSpeechState;
  setSelectionSpeech: (patch: Partial<SelectionSpeechState>) => void;
  startFeedListen: (opts?: { fromItemId?: string }) => Promise<void>;
  /** 用量页显示货币（ISO 4217）；金额本位永远是 USD。 */
  currency: CurrencyCode;
  /** 当前货币对 USD 的汇率；null = 未取到，界面静默回退美元显示。 */
  currencyRate: number | null;
  settingsTab: string | null;
  /** 打开设置面板时要落到哪一页（目前只有 api 目录页） */
  apiConfigIntent: "catalog" | null;

  rightPanelMode:
    | "files"
    | "browser"
    | "preview"
    | "review"
    | "overview"
    | null;
  previewTabs: PreviewTab[];
  activePreviewTab: string | null;
  /** 进入「上下文面板家族」前是什么（非家族模式）；回到外面世界的出口 */
  familyEntryOrigin: "files" | "browser" | "overview" | null;
  /** 家族内上一块可见的上下文面板；用后即清 */
  lastVisibleContext: "preview" | "review" | null;
  previewWidth: number | null;
  /** 预览宽度是否已被用户手动拖拽过；false 时随布局自动重算 */
  previewWidthManual: boolean;
  /** review 面板宽度；null = 还没打开过 */
  reviewWidth: number | null;
  reviewWidthManual: boolean;
  reviewTargetFile: string | null;

  // Permission
  // 按 toolUseId 索引（插入顺序即到达顺序，支持多会话并发）
  pendingPermissions: Record<string, PermissionRequest>;

  // Sudo password
  pendingSudoPasswords: Record<string, SudoPasswordRequest>;

  // Ask user (ask_user tool): 按toolCallId 索引的待答提问（支持多会话并发）
  pendingAskUsers: Record<string, AskUserRequest>;

  // Settings
  settings: Settings;

  // App Config (API settings)
  appConfig: AppConfig | null;
  /** 跳转高亮：命中的 toolCallId 对应的摘要行/卡片会短暂带 ring。 */
  highlightedToolCallId: string | null;
  /** 跳转时要求展开的那条 process summary；被消费后清回 null（只生效一次）。 */
  pendingExpandToolCallId: string | null;
  /** 概览「后台任务」里被选中的那条（消息区那行 / 输入框 chip 点过来）。
   *  只在一张面板内消费：面板据此展开该行并滚到位，不再回跳消息区。 */
  overviewTaskFocusId: string | null;
  /** 每次点名自增。只靠 id 判"变了没有"的话，同一条被重复点名（面板里已经收起、
   *  消息区又点了一次）不会触发任何 effect —— 那一次点击就成了死路。 */
  overviewTaskFocusNonce: number;
  /** 输入框那枚「N 个后台终端任务」chip 的落点：面板滚到「后台终端」分组后清掉。
   *  用「未消费的请求」而不是编号：面板第一次打开时组件是在请求之后才挂载的，
   *  「变了没有」的判法会把第一次点击吞掉。 */
  overviewShellFocusPending: boolean;
  isConfigured: boolean;
  showConfigModal: boolean;
  setShowLoginModal: (show: boolean) => void;
  showLoginModal: boolean;

  // Cloud auth
  cloudConfig: CloudConfig | null;
  setCloudConfig: (config: CloudConfig | null) => void;
  // Top-up dialog
  topUpOpen: boolean;
  setTopUpOpen: (open: boolean) => void;
  // Cloud — active team
  activeTeamId: string | null;
  setActiveTeamId: (id: string | null) => void;
  activeTeamName: string;
  setActiveTeamName: (name: string) => void;
  // Incremented when skills change (share/delete/publish), triggers tab refresh
  skillRefreshKey: number;
  incrementSkillRefreshKey: () => void;
  hasSeenInitialConfigStatus: boolean;
  globalNotice: GlobalNotice | null;
  /**
   * 已知命令的显示文本：slug → 显示名（无显示名时为 `/<slug>`）。
   * 内置命令由 utils/reference-tokens.ts 的 BUILTIN_COMMAND_NAMES 兜底，
   * 这里存的是 commands.list 回来的全部命令（扩展 + 自定义命令）。
   * 为空时行首的未知 `/word` 退化为纯文本，不会误判。
   */
  commandLabels: ReadonlyMap<string, string>;

  // Working directory
  workingDir: string | null;

  // Sandbox setup
  sandboxSetupProgress: SandboxSetupProgress | null;
  isSandboxSetupComplete: boolean;

  // Sandbox sync (per-session)
  sandboxSyncStatus: SandboxSyncStatus | null;

  // System theme (from OS native theme)
  systemDarkMode: boolean;

  // Update
  updateReady: boolean;
  updateVersion: string;
  updateNotes: string | null;

  // Image lightbox
  lightboxImages: ImageSource[];
  lightboxIndex: number;
  lightboxLoading: boolean;
  lightboxSource: "pasted" | "attached" | "message" | null;
  openLightbox: (
    images: ImageSource[],
    index?: number,
    loading?: boolean,
    source?: "pasted" | "attached" | "message",
  ) => void;
  closeLightbox: () => void;

  // Blocking renderer modals that must cover the native browser view
  browserOcclusionIds: ReadonlySet<string>;
  acquireBrowserOcclusion: (id: string) => void;
  releaseBrowserOcclusion: (id: string) => void;

  // Browser fullscreen
  isBrowserFullscreen: boolean;
  browserFullscreenSnapshot: {
    rightPanelMode:
      | "files"
      | "browser"
      | "preview"
      | "review"
      | "overview"
      | null;
    contextPanelWidth: number;
  } | null;
  enterBrowserFullscreen: () => void;
  exitBrowserFullscreen: () => void;

  // Actions
  setSessions: (sessions: Session[]) => void;
  addSession: (session: Session) => void;
  setPendingEditorText: (text: string | null) => void;
  setPendingEditorAppend: (text: string | null) => void;
  openIdeaCapture: (seed?: string) => void;
  closeIdeaCapture: () => void;
  openSessionSearch: () => void;
  closeSessionSearch: () => void;
  setShowArchivedIdeas: (show: boolean) => void;
  selectIdea: (name: string | null) => void;
  loadIdeas: () => Promise<void>;
  updateSession: (sessionId: string, updates: Partial<Session>) => void;
  removeSession: (sessionId: string) => void;
  removeSessions: (sessionIds: string[]) => void;
  setActiveSession: (sessionId: string | null) => void;

  addMessage: (sessionId: string, message: Message) => void;
  updateMessage: (
    sessionId: string,
    messageId: string,
    updates: Partial<Message>,
  ) => void;
  startExecutionClock: (sessionId: string, startAt: number) => void;
  finishExecutionClock: (sessionId: string, endAt?: number) => void;
  clearExecutionClock: (sessionId: string) => void;
  ensureExecutionClock: (sessionId: string, now: number) => void;
  setTokenSpeed: (
    sessionId: string,
    speed: { tokensPerSecond: number; estimated: boolean },
  ) => void;
  setGoalStatus: (
    sessionId: string,
    goalStatus: SessionState["goalStatus"],
  ) => void;
  addBackgroundAgent: (
    sessionId: string,
    agent: { id: string; type: string; description: string },
  ) => void;
  updateBackgroundAgentStatus: (
    sessionId: string,
    agentId: string,
    status: "running" | "done",
  ) => void;
  removeBackgroundAgent: (sessionId: string, agentId: string) => void;
  upsertShellTask: (sessionId: string, task: ShellTask) => void;
  clearSessionShellTasks: (sessionId: string) => void;
  setSubagentActivity: (sessionId: string, activity: SubagentActivity) => void;
  setMessages: (sessionId: string, messages: Message[]) => void;
  setMessagesTail: (
    sessionId: string,
    messages: Message[],
    hasMore: boolean,
  ) => void;
  /** 回滚后整窗替换：清掉所有随被删消息作废的运行时态。 */
  applyRewind: (
    sessionId: string,
    messages: Message[],
    hasMore: boolean,
  ) => void;
  prependOlderMessages: (
    sessionId: string,
    older: Message[],
    hasMore: boolean,
  ) => number;
  trimMessagesToWindow: (sessionId: string, keepCount: number) => void;
  setPartialMessage: (
    sessionId: string,
    partial: string,
    turnId?: string,
  ) => void;
  clearPartialMessage: (sessionId: string) => void;
  setPartialThinking: (
    sessionId: string,
    delta: string,
    turnId?: string,
  ) => void;
  clearPartialThinking: (sessionId: string) => void;
  activateNextTurn: (
    sessionId: string,
    stepId: string,
    turnId?: string,
  ) => void;
  updateActiveTurnStep: (sessionId: string, stepId: string) => void;
  clearActiveTurn: (sessionId: string, stepId?: string) => void;
  clearPendingTurns: (sessionId: string) => void;
  clearQueuedMessages: (sessionId: string) => void;
  cancelQueuedMessages: (sessionId: string) => void;
  addTraceStep: (sessionId: string, step: TraceStep) => void;
  updateTraceStep: (
    sessionId: string,
    stepId: string,
    updates: Partial<TraceStep>,
  ) => void;
  setTraceSteps: (sessionId: string, steps: TraceStep[]) => void;

  setLoading: (loading: boolean) => void;
  toggleSidebar: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setSidebarWidth: (width: number) => void;
  setContextPanelWidth: (width: number) => void;
  setActiveView: (view: ActiveView) => void;
  refreshFeed: () => Promise<void>;
  setFeedEnabled: (enabled: boolean) => Promise<void>;
  markFeedRead: (id: string) => Promise<void>;
  markAllFeedRead: () => Promise<void>;
  dismissFeedItem: (id: string) => Promise<void>;
  openFeedItem: (id: string, opts?: { markRead?: boolean }) => Promise<void>;
  setFeedBlockedTopics: (topics: string[]) => Promise<void>;
  setFeedPhase: (phase: FeedPhase | null) => void;
  setCurrency: (currency: CurrencyCode) => void;
  setCurrencyRate: (currencyRate: number | null) => void;
  setShowSettings: (show: boolean) => void;
  setShowSchedule: (show: boolean) => void;
  setShowApps: (show: boolean) => void;
  setSettingsTab: (tab: string | null) => void;
  setApiConfigIntent: (intent: "catalog" | null) => void;

  officePreviewBusyPath: string | null;
  setOfficePreviewBusyPath: (path: string | null) => void;

  openPreview: (tab: PreviewTab) => void;
  closePreviewTab: (path: string) => void;
  closePreviewPanel: () => void;
  setPreviewWidth: (width: number) => void;
  setPreviewWidthManual: (manual: boolean) => void;
  setReviewWidth: (width: number) => void;
  setReviewWidthManual: (manual: boolean) => void;
  openReview: () => void;
  closeReview: () => void;
  setReviewTargetFile: (path: string | null) => void;
  toggleFileBrowser: () => void;
  toggleReviewPanel: () => void;
  toggleBrowserPanel: () => void;
  toggleOverview: () => void;
  setBrowserWidth: (width: number | null) => void;
  setBrowserWidthManual: (manual: boolean) => void;

  addPendingPermission: (request: PermissionRequest) => void;
  removePendingPermission: (toolUseId: string) => void;

  addPendingSudoPassword: (request: SudoPasswordRequest) => void;
  removePendingSudoPassword: (toolUseId: string) => void;

  setPendingAskUser: (request: AskUserRequest) => void;
  clearPendingAskUser: (toolCallId: string) => void;

  setSettings: (updates: Partial<Settings>) => void;
  updateSettings: (updates: Partial<Settings>) => void;

  // Config actions
  setAppConfig: (config: AppConfig | null) => void;
  highlightToolCallId: (toolCallId: string) => void;
  clearPendingExpandToolCallId: () => void;
  /** 打开概览面板并选中一条后台任务（消息区那行、输入框 chip 的落点）。 */
  focusOverviewTask: (toolCallId: string) => void;
  clearOverviewTaskFocus: () => void;
  /** 打开概览面板并滚到「后台终端」分组（输入框那枚终端 chip 的落点）。 */
  focusOverviewShellTasks: () => void;
  clearOverviewShellFocus: () => void;
  setIsConfigured: (configured: boolean) => void;
  setShowConfigModal: (show: boolean) => void;
  markInitialConfigStatusSeen: () => void;
  setCommandLabels: (labels: ReadonlyMap<string, string>) => void;
  setGlobalNotice: (notice: GlobalNotice | null) => void;
  clearGlobalNotice: () => void;

  // Working directory actions
  setWorkingDir: (path: string | null) => void;
  /** 开一个新会话：清当前会话、清工作目录、回到聊天视图。 */
  startNewSession: () => void;

  // Sandbox setup actions
  setSandboxSetupProgress: (progress: SandboxSetupProgress | null) => void;
  setSandboxSetupComplete: (complete: boolean) => void;

  // Sandbox sync actions
  setSandboxSyncStatus: (status: SandboxSyncStatus | null) => void;

  // Context window actions
  setSessionContextWindow: (sessionId: string, contextWindow: number) => void;
  setSessionPromptParts: (sessionId: string, parts: PromptParts | null) => void;
  setSessionCompaction: (
    sessionId: string,
    status: CompactionStatus,
    estimatedTokens?: number,
  ) => void;
  dismissSessionCompaction: (sessionId: string) => void;
  setSessionRetry: (sessionId: string, retry: RetryState) => void;
  enqueueInput: (
    sessionId: string,
    text: string,
    images?: ImageContent[],
    files?: FileAttachmentContent[],
    elSelections?: ElementSelection[],
  ) => string;
  removeInput: (sessionId: string, id: string) => void;
  addSteerRecord: (
    sessionId: string,
    text: string,
    anchorMessageId?: string,
  ) => string;
  updateSteerRecord: (
    sessionId: string,
    id: string,
    updates: Partial<Pick<SteerRecord, "status" | "reason">>,
  ) => void;
  failPendingSteerRecords: (
    sessionId: string,
    reason: SteerFailReason,
  ) => string[];

  setPartialToolResult: (
    sessionId: string,
    toolCallId: string,
    result: PartialToolResult | null,
  ) => void;
  /** 替换某个 codemode 外层调用的运行时快照；晚到的 live 不得覆盖权威 final。 */
  setNestedToolCalls: (sessionId: string, runtime: NestedToolRuntimeUi) => void;

  // System theme actions
  setSystemDarkMode: (dark: boolean) => void;

  // Update actions
  setUpdateReady: (version: string | null, notes: string | null) => void;

  // Read aloud actions
  readAloud: ReadAloudState;
  /**
   * 本机能力清单的门：三路安装态、确认弹窗该显示哪一行、队列快照。
   * controller 是模块单例（见 capabilities/capability-gate），这里只是它推过来的视图。
   */
  capabilityGate: CapabilityGateState;
  /**
   * 语音运行时是否开启（浮层打开或最小化成小球）。
   *
   * 放 store 而不是组件 state：欢迎页也可以用语音模式，而创建会话后
   * 应用会切到聊天视图 —— 状态留在 store 里，运行时才能跟着过去，
   * 不会随欢迎页卸载而关掉。
   */
  voiceModeOpen: boolean;
  voiceModeSessionId: string | null;
  /**
   * 正在用麦克风的那一路；`null` = 没有录音。
   *
   * 全应用同一时刻只允许一个占用者：卡片的字段麦克风（`ask-user:<toolCallId>:…`）
   * 与底部聊天框（`chat-input`）靠它互相让路 —— `useVoiceInput` 没有跨实例总线，
   * 两路一起跑就是两路 getUserMedia 抢同一支麦克风。规则见
   * `src/renderer/utils/voice/voice-owner.ts`。
   */
  voiceInputOwner: string | null;
  setVoiceInputOwner: (owner: string | null) => void;
  /** 最小化到悬浮小球：运行时仍在，只是不占满屏。 */
  voiceModeMinimized: boolean;
  setVoiceModeMinimized: (minimized: boolean) => void;
  /** 语音静音：从 VoiceModeHost 的局部 state 上移 —— header 卡片要能写回它。 */
  voiceModeMuted: boolean;
  setVoiceModeMuted: (muted: boolean) => void;
  /**
   * 迷你卡片要显示的那一行字幕（含「已静音」这类状态文案）；null = 没有语音会话。
   * 存的是**算好的字符串**：字幕规则只留在宿主一处，header 端零规则。
   */
  voiceMiniCaption: string | null;
  setVoiceMiniCaption: (caption: string | null) => void;
  /**
   * 顶栏那颗星球该长什么样（`ConversationState`）；null = 没有语音会话。
   *
   * 与 caption 成对写入却各管一头：caption 决定**有没有**这个图标（null 就消失），
   * 这个决定球**是哪个样**。错误态不做特殊处理 —— 全屏浮层也是拿 `view.state`
   * 直接查表的（`orb-state.ts` 那张表两个视图共用），两边不许各判一套。
   */
  voiceMiniState: ConversationState | null;
  setVoiceMiniState: (state: ConversationState | null) => void;
  openVoiceMode: (sessionId: string) => void;
  closeVoiceMode: () => void;
  setReadAloud: (patch: Partial<ReadAloudState>) => void;
  setCapabilityGate: (patch: Partial<CapabilityGateState>) => void;
}

const defaultSettings: Settings = {
  theme: "light",
  themePreset: DEFAULT_THEME_PRESET,
  themeAccent: DEFAULT_THEME_ACCENT,
  uiFontSize: 14,
  chatWidth: DEFAULT_CHAT_WIDTH,
  petEnabled: false,
  defaultTools: [
    "askuserquestion",
    "todowrite",
    "todoread",
    "webfetch",
    "websearch",
    "read",
    "write",
    "edit",
    "list_directory",
    "glob",
    "grep",
  ],
  permissionRules: [
    { tool: "read", action: "allow" },
    { tool: "glob", action: "allow" },
    { tool: "grep", action: "allow" },
    { tool: "write", action: "ask" },
    { tool: "edit", action: "ask" },
    { tool: "bash", action: "ask" },
  ],
  memoryStrategy: "auto",
  maxContextTokens: 180000,
  autoSkillLearning: false,
  telemetryEnabled: true,
};

/**
 * 用量页显示货币的初始值：先读用户选择，再跟随界面语言（zh → CNY，其余 → USD）。
 *
 * 语言不 import i18n：`i18n/config` 顶层会 `i18n.use(initReactI18next)`，而不少
 * 组件测试只 mock 了 react-i18next 的 `useTranslation`——顶层 import 会让那些文件
 * 在模块加载阶段就炸（见 office-preview-runner.ts 的实测注释）。LanguageDetector
 * 自己会把解析结果缓存进 localStorage 的 `i18nextLng`，直接读它即可。
 */
function readStoredCurrency(): CurrencyCode {
  try {
    const stored = localStorage.getItem("deskwand.usageCurrency");
    if (stored && (USAGE_CURRENCIES as readonly string[]).includes(stored)) {
      return stored as CurrencyCode;
    }
    // 首次启动时 store 模块比 i18n.init 先求值（main.tsx 先 import App），
    // i18nextLng 还不存在 —— 兜底读平台语言，否则中文用户第一次打开是 USD
    const detected = localStorage.getItem("i18nextLng") ?? navigator.language;
    if (detected?.startsWith("zh")) return "CNY";
  } catch {
    /* localStorage unavailable */
  }
  return "USD";
}

/** 高亮的自动清除句柄：连点时必须先清旧的，否则新高亮会被旧定时器提前清掉。 */
let highlightTimer: ReturnType<typeof setTimeout> | null = null;

export const useAppStore = create<AppState>((set, get) => ({
  // Initial state
  sessions: [],
  activeSessionId: null,
  sessionStates: {},
  isLoading: false,
  pendingEditorText: null,
  pendingEditorAppend: null,
  ideaCaptureOpen: false,
  sessionSearchOpen: false,
  ideaCaptureSeed: "",
  ideasInbox: [],
  ideasArchived: [],
  ideasSkipped: 0,
  showArchivedIdeas: false,
  ideasSelectedName: null,
  ideasLoading: false,
  ideasError: null,
  sidebarCollapsed: false,
  sidebarCollapsedBeforePanels: null,
  sidebarWidth: 280,
  contextPanelWidth: CONTEXT_DEFAULT_WIDTH,
  browserWidth: null as number | null,
  browserWidthManual: false,
  activeView: "chat",
  feedEnabled: false,
  feedItems: [],
  feedUnread: 0,
  feedGenPhase: null,
  feedLastRun: null,
  feedOpenId: null,
  feedBody: null,
  feedBlockedTopics: [],
  feedListen: {
    session: null,
    status: "idle",
    progress: null,
    skipped: 0,
  },
  feedListenNotice: null,
  selectionSpeech: { status: "idle" },
  currency: readStoredCurrency(),
  currencyRate: null,
  settingsTab: null,
  apiConfigIntent: null,
  rightPanelMode: null as
    | "files"
    | "browser"
    | "preview"
    | "review"
    | "overview"
    | null,
  previewTabs: [] as PreviewTab[],
  officePreviewBusyPath: null as string | null,
  activePreviewTab: null as string | null,
  familyEntryOrigin: null as "files" | "browser" | "overview" | null,
  lastVisibleContext: null as "preview" | "review" | null,
  previewWidth: null as number | null,
  previewWidthManual: false,
  reviewWidth: null as number | null,
  reviewWidthManual: false,
  reviewTargetFile: null,
  pendingPermissions: {},
  pendingSudoPasswords: {},
  pendingAskUsers: {},
  settings: defaultSettings,
  appConfig: null,
  highlightedToolCallId: null,
  pendingExpandToolCallId: null,
  overviewTaskFocusId: null,
  overviewTaskFocusNonce: 0,
  overviewShellFocusPending: false,
  isConfigured: false,
  cloudConfig: null,
  topUpOpen: false,
  activeTeamId: null,
  activeTeamName: "",
  skillRefreshKey: 0,
  showLoginModal: false,
  showConfigModal: false,
  hasSeenInitialConfigStatus: false,
  globalNotice: null,
  commandLabels: new Map<string, string>(),
  workingDir: null,
  sandboxSetupProgress: null,
  isSandboxSetupComplete: false,
  sandboxSyncStatus: null,
  systemDarkMode: false,
  updateReady: false,
  updateVersion: "",
  updateNotes: null,
  lightboxImages: [] as ImageSource[],
  lightboxIndex: 0,
  lightboxLoading: false,
  lightboxSource: null as "pasted" | "attached" | "message" | null,
  browserOcclusionIds: new Set<string>(),
  isBrowserFullscreen: false,
  browserFullscreenSnapshot: null as {
    rightPanelMode:
      | "files"
      | "browser"
      | "preview"
      | "review"
      | "overview"
      | null;
    contextPanelWidth: number;
  } | null,
  voiceModeOpen: false,
  voiceModeSessionId: null,
  voiceModeMinimized: false,
  voiceModeMuted: false,
  voiceInputOwner: null,
  voiceMiniCaption: null,
  voiceMiniState: null,
  readAloud: {
    messageId: null,
    status: "idle",
    currentIndex: 0,
    total: 0,
  } as ReadAloudState,
  capabilityGate: {
    installs: { voiceInput: null, voice: null, ocr: null },
    prompt: null,
    running: null,
    positions: {},
  },

  // Session actions
  setSessions: (sessions) => {
    // 会话全量列表只在启动时经 session.list 进来，所以这一行就是"启动剪枝"，
    // 清掉已被删会话残留的草稿 key。
    pruneDrafts(sessions.map((session) => session.id));
    set({ sessions });
  },

  setPendingEditorText: (text) => set({ pendingEditorText: text }),

  setPendingEditorAppend: (text) => set({ pendingEditorAppend: text }),
  // 每次都写 seed：这样「快捷键开一个空白浮层」不会捡到上一次划词留下的文本。
  openIdeaCapture: (seed?: string) =>
    set({ ideaCaptureOpen: true, ideaCaptureSeed: seed ?? "" }),
  closeIdeaCapture: () => set({ ideaCaptureOpen: false }),
  openSessionSearch: () => set({ sessionSearchOpen: true }),
  closeSessionSearch: () => set({ sessionSearchOpen: false }),
  setShowArchivedIdeas: (showArchivedIdeas) => set({ showArchivedIdeas }),
  selectIdea: (ideasSelectedName) => set({ ideasSelectedName }),

  loadIdeas: async () => {
    set({ ideasLoading: true, ideasError: null });
    try {
      const list = await window.electronAPI.ideas.list();
      set((state) => {
        const visible = selectVisibleIdeas({
          showArchivedIdeas: state.showArchivedIdeas,
          ideasInbox: list.inbox,
          ideasArchived: list.archived,
        });
        // 选中项可能已被删或已被筛掉 → 回落到第一条（没有就 null）。
        const stillVisible = visible.some(
          (idea) => idea.name === state.ideasSelectedName,
        );
        return {
          ideasInbox: list.inbox,
          ideasArchived: list.archived,
          ideasSkipped: list.skipped,
          ideasLoading: false,
          ideasSelectedName: stillVisible
            ? state.ideasSelectedName
            : (visible[0]?.name ?? null),
        };
      });
    } catch (error) {
      set({ ideasLoading: false, ideasError: String(error) });
    }
  },

  addSession: (session) =>
    set((state) => ({
      sessions: [session, ...state.sessions],
      sessionStates: {
        ...state.sessionStates,
        [session.id]: { ...DEFAULT_SESSION_STATE, historyHydrated: true },
      },
    })),

  updateSession: (sessionId, updates) =>
    set((state) => ({
      sessions: applySessionUpdate(state.sessions, sessionId, updates),
    })),

  removeSession: (sessionId) => {
    set((state) => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { [sessionId]: _, ...restSessionStates } = state.sessionStates;
      return {
        sessions: state.sessions.filter((s) => s.id !== sessionId),
        sessionStates: restSessionStates,
        activeSessionId:
          state.activeSessionId === sessionId ? null : state.activeSessionId,
      };
    });
    // 会话没了，它的草稿也没意义 —— 死草稿会挤占配额，让活草稿静默丢图。
    removeDraft(sessionId);
  },

  removeSessions: (sessionIds) => {
    set((state) => {
      const idSet = new Set(sessionIds);
      const newSessionStates: Record<string, SessionState> = {};
      for (const key of Object.keys(state.sessionStates)) {
        if (!idSet.has(key)) newSessionStates[key] = state.sessionStates[key];
      }

      return {
        sessions: state.sessions.filter((s) => !idSet.has(s.id)),
        sessionStates: newSessionStates,
        activeSessionId:
          state.activeSessionId && idSet.has(state.activeSessionId)
            ? null
            : state.activeSessionId,
      };
    });
    for (const sessionId of sessionIds) removeDraft(sessionId);
  },

  setActiveSession: (sessionId) => {
    try {
      if (sessionId) localStorage.setItem("deskwand.lastSessionId", sessionId);
      else localStorage.removeItem("deskwand.lastSessionId");
    } catch {
      /* ignore */
    }
    set((state) => {
      if (sessionId === state.activeSessionId) {
        return { activeSessionId: sessionId };
      }
      const next = isContextMode(state.rightPanelMode)
        ? state.familyEntryOrigin
        : state.rightPanelMode;
      return {
        ...clearedPreview(),
        ...sidebarSyncForMode(state, next),
        rightPanelMode: next,
        familyEntryOrigin: null,
        lastVisibleContext: null,
        activeSessionId: sessionId,
      };
    });
  },

  // Message actions
  addMessage: (sessionId, message) =>
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      const messages = ss.messages;
      let updatedMessages = messages;
      let updatedPendingTurns = ss.pendingTurns;

      if (message.role === "user") {
        updatedMessages = [...messages, message];
        updatedPendingTurns = [
          ...ss.pendingTurns,
          {
            turnId: message.turnId || message.id,
            userMessageId: message.id,
            startedAt: Date.now(),
          },
        ];
      } else {
        const activeTurn = ss.activeTurn;
        if (activeTurn?.userMessageId) {
          const anchorIndex = messages.findIndex(
            (item) => item.id === activeTurn.userMessageId,
          );
          if (anchorIndex >= 0) {
            let insertIndex = anchorIndex + 1;
            while (insertIndex < messages.length) {
              if (messages[insertIndex].role === "user") break;
              insertIndex += 1;
            }
            updatedMessages = [
              ...messages.slice(0, insertIndex),
              message,
              ...messages.slice(insertIndex),
            ];
          } else {
            updatedMessages = [...messages, message];
          }
        } else {
          updatedMessages = [...messages, message];
        }
      }

      // 计划切片：只有本次追加的消息里存在"生效的 todo_write"时才更新。
      // 被拒的清单会被 collectCurrentPlan 跳过，所以它永远进不了切片 ——
      // 与消息流里那张卡片显示"未生效"的结论一致。
      const plan =
        message.role === "assistant" ? collectCurrentPlan([message]) : null;
      // 收尾态的数据源：非空清单被记住（连同它自己声明的 done）；人消息一到就清掉。
      const rememberPlan =
        plan && plan.todos.length > 0
          ? { lastNonEmptyTodos: plan.todos, lastPlanDone: plan.done }
          : {};
      // 真人消息到达 = 用户开始下一件事 → **上一轮的计划整块退场**：pill 不该在
      // 新一轮里继续挂着上一轮（已经做完的）清单，模型下次更新会把它带回来。
      //
      // 用 `[]` 而不是 `null`：null 会命中 hydrate 两条路径的重建守卫
      // （`currentTodos === null` → 从消息窗口重新扫），把上一轮的计划又读回来。
      const isRealUserMessage =
        message.role === "user" && !message.autoGenerated;
      const clearRemembered = isRealUserMessage
        ? {
            currentTodos: [],
            currentPlanDone: false,
            lastNonEmptyTodos: null,
            lastPlanDone: false,
          }
        : // 自动续跑（goal / 子代理完成通告）注入的提示也是 role: "user"，但它不是
          // 用户发的、更不是回合边界（同一约定见 utils/subagent-card.ts 的
          // collectCurrentRoundToolCallIds）——它还在一轮中间，**不能**把正在飞的
          // 计划抹掉；只退收尾态（与本次改动之前的行为一致）。
          message.role === "user"
          ? { lastNonEmptyTodos: null, lastPlanDone: false }
          : {};

      const shouldClearPartial = message.role === "assistant";
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          messages: updatedMessages,
          pendingTurns: updatedPendingTurns,
          // null 表示本条消息没带新清单 → 保持原值；[] 是有效值，必须写入（清空生效）
          ...(plan
            ? { currentTodos: plan.todos, currentPlanDone: plan.done }
            : {}),
          ...rememberPlan,
          ...clearRemembered,
          ...(shouldClearPartial
            ? {
                partialByTurn: message.turnId
                  ? Object.fromEntries(
                      Object.entries(ss.partialByTurn).filter(
                        ([key]) => key !== message.turnId,
                      ),
                    )
                  : ss.partialByTurn,
                partialMessage: "",
                partialThinking: "",
                ...(message.tokenUsage
                  ? { compaction: { status: "idle" } }
                  : {}),
              }
            : {}),
        }),
      };
    }),

  updateMessage: (sessionId, messageId, updates) =>
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      const idx = ss.messages.findIndex((m) => m.id === messageId);
      if (idx === -1) return {};
      const updatedMessages = ss.messages.map((m) =>
        m.id === messageId ? { ...m, ...updates } : m,
      );
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          messages: updatedMessages,
        }),
      };
    }),

  startExecutionClock: (sessionId, startAt) =>
    set((state) => {
      const { executionClock } = getSession(state.sessionStates, sessionId);
      // 正在跑：排队发送不能把当前这一轮的起点往后推。
      // live 的定义是 endAt === null —— 与 isTurnClockLive 保持一致。
      if (executionClock.startAt !== null && executionClock.endAt === null) {
        return {};
      }
      // 上一轮的速度不得跨进新回合 —— 估算值和精确值一样清。
      // 精确值也会残留（上一轮 message_end 之后仍在 state 里），而速度现在贴在
      // 坞里那枚秒表后面：`已运行 0s · 38 tok/s` 里的 38 若来自上一轮，就是一句
      // 看得见的谎（首 token 还没到，新的采样更晚才有）。
      // 收尾窗口不受影响：回合结束后不会调本 action，5s 内仍显示上一轮的值。
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          executionClock: { startAt, endAt: null },
          tokenSpeed: null,
        }),
      };
    }),

  finishExecutionClock: (sessionId, endAt) =>
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      if (ss.executionClock.startAt === null) return {};
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          executionClock: {
            startAt: ss.executionClock.startAt,
            endAt: endAt ?? Date.now(),
          },
        }),
      };
    }),

  clearExecutionClock: (sessionId) =>
    set((state) => ({
      sessionStates: patchSession(state.sessionStates, sessionId, {
        executionClock: { startAt: null, endAt: null },
      }),
    })),

  ensureExecutionClock: (sessionId, now) =>
    set((state) => {
      const { executionClock } = getSession(state.sessionStates, sessionId);
      // 已在进行中：不动，避免每次 status 事件都把起点往后推。
      if (executionClock.startAt !== null && executionClock.endAt === null) {
        return {};
      }
      // 5s 内续跑：同一任务，保留原点。`?? now` 是死分支
      // （finishExecutionClock 在 startAt 为 null 时提前返回，
      //  所以 isLingering 为真时 startAt 必非 null），只是为了让类型收窄。
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          executionClock: {
            startAt: isLingering(executionClock, now)
              ? (executionClock.startAt ?? now)
              : now,
            endAt: null,
          },
        }),
      };
    }),

  setTokenSpeed: (sessionId, speed) =>
    set((state) => ({
      sessionStates: patchSession(state.sessionStates, sessionId, {
        tokenSpeed: speed,
      }),
    })),

  setGoalStatus: (sessionId, goalStatus) =>
    set((state) => ({
      sessionStates: patchSession(state.sessionStates, sessionId, {
        goalStatus,
      }),
    })),

  addBackgroundAgent: (sessionId, agent) =>
    set((state) => {
      const current = state.sessionStates[sessionId] ?? DEFAULT_SESSION_STATE;
      // Idempotent: skip if this agent is already tracked
      if (current.backgroundAgents.some((a) => a.id === agent.id)) {
        return {};
      }
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          backgroundAgents: [
            ...current.backgroundAgents,
            { ...agent, status: "running" as const },
          ],
        }),
      };
    }),

  updateBackgroundAgentStatus: (sessionId, agentId, status) =>
    set((state) => {
      const current = state.sessionStates[sessionId] ?? DEFAULT_SESSION_STATE;
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          backgroundAgents: current.backgroundAgents.map((a) =>
            a.id === agentId ? { ...a, status } : a,
          ),
        }),
      };
    }),

  removeBackgroundAgent: (sessionId, agentId) =>
    set((state) => {
      const current = state.sessionStates[sessionId] ?? DEFAULT_SESSION_STATE;
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          backgroundAgents: current.backgroundAgents.filter(
            (a) => a.id !== agentId,
          ),
        }),
      };
    }),

  upsertShellTask: (sessionId, task) =>
    set((state) => {
      const current = state.sessionStates[sessionId] ?? DEFAULT_SESSION_STATE;
      const next: Record<string, ShellTask> = {
        ...(current.shellTasks ?? {}),
        [task.toolCallId]: task,
      };
      // 已结束的只留最近若干条：卡片本身还在消息流里，store 只服务「后台任务」
      // 面板，没必要无限增长。
      const finished = Object.values(next).filter(
        (item) => item.status !== "detached",
      );
      if (finished.length > MAX_FINISHED_SHELL_TASKS) {
        finished
          .sort((a, b) => (a.settledAt ?? 0) - (b.settledAt ?? 0))
          .slice(0, finished.length - MAX_FINISHED_SHELL_TASKS)
          .forEach((item) => {
            delete next[item.toolCallId];
          });
      }
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          shellTasks: next,
        }),
      };
    }),

  clearSessionShellTasks: (sessionId) =>
    set((state) => {
      const current = state.sessionStates[sessionId] ?? DEFAULT_SESSION_STATE;
      if (Object.keys(current.shellTasks ?? {}).length === 0) return {};
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          shellTasks: {},
        }),
      };
    }),

  setSubagentActivity: (sessionId, activity) =>
    set((state) => {
      const current = state.sessionStates[sessionId] ?? DEFAULT_SESSION_STATE;
      const next: Record<string, SubagentActivity> = {
        ...current.subagentActivities,
      };
      // 先删后插：让对象插入序 = 「最近更新序」，淘汰时丢最久未更新的那条。
      // 不重插的话，一个一直在刷新的活跃卡片会因插入得早而被先删。
      delete next[activity.parentToolCallId];
      next[activity.parentToolCallId] = activity;
      const keys = Object.keys(next);
      if (keys.length > MAX_SUBAGENT_ACTIVITIES) {
        for (const key of keys.slice(
          0,
          keys.length - MAX_SUBAGENT_ACTIVITIES,
        )) {
          delete next[key];
        }
      }
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          subagentActivities: next,
        }),
      };
    }),

  setMessages: (sessionId, messages) =>
    set((state) => ({
      sessionStates: patchSession(state.sessionStates, sessionId, {
        messages: messages.map(restoreUserMessage),
        historyHydrated: true,
        // 完整重载且会话不在运行时，历史只从父结果读取，旧运行时明细作废。
        ...(isSessionRunning(state.sessions, sessionId)
          ? {}
          : { nestedToolCalls: {} }),
      }),
    })),

  setMessagesTail: (sessionId, messages, hasMore) =>
    set((state) => {
      const restored = messages.map(restoreUserMessage);
      const existing = state.sessionStates[sessionId]?.currentTodos ?? null;
      const rebuilt = existing === null ? collectCurrentPlan(restored) : null;
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          messages: restored,
          hasMoreOlder: hasMore,
          oldestMessageId: messages[0]?.id ?? null,
          historyHydrated: true,
          // 外层整窗重载且会话不在运行时，清掉旧的运行时明细；
          // 运行中重载（切回活动会话）必须保留，分页 prepend 不受影响。
          ...(isSessionRunning(state.sessions, sessionId)
            ? {}
            : { nestedToolCalls: {} }),
          // 只在还没有切片时重建：应用重启后首次水合必须从消息恢复，
          // 而后续的分页/压缩重载不能覆盖已经累积好的切片。
          ...(rebuilt
            ? { currentTodos: rebuilt.todos, currentPlanDone: rebuilt.done }
            : {}),
          // 首次水合重建出的就是非空清单 → 一并作为"最后一份非空"记住；
          // 重建出「已清空」时不写 —— 重启后不显示收尾态，也不显示「已完成」
          ...(rebuilt && rebuilt.todos.length > 0
            ? { lastNonEmptyTodos: rebuilt.todos, lastPlanDone: rebuilt.done }
            : {}),
        }),
      };
    }),

  applyRewind: (sessionId, messages, hasMore) => {
    const restored = messages.map(restoreUserMessage);
    // collectCurrentPlan 返回 CurrentPlan | null（null = 保留区里没有生效的清单）
    const plan = collectCurrentPlan(restored);
    // 被删消息可能正在朗读：音频在 hook 的闭包里，只改 store 会留下无人可停的音频
    stopReadAloud();
    set((state) => ({
      sessionStates: patchSession(state.sessionStates, sessionId, {
        messages: restored,
        hasMoreOlder: hasMore,
        oldestMessageId: restored[0]?.id ?? null,
        historyHydrated: true,
        nestedToolCalls: {},
        partialByTurn: {},
        partialToolResults: {},
        backgroundAgents: [],
        shellTasks: {},
        steerRecords: [],
        currentTodos: plan ? plan.todos : null,
        currentPlanDone: plan ? plan.done : false,
        ...(plan && plan.todos.length > 0
          ? { lastNonEmptyTodos: plan.todos, lastPlanDone: plan.done }
          : {}),
      }),
    }));
    get().clearQueuedMessages(sessionId);
  },

  prependOlderMessages: (sessionId, older, hasMore) => {
    let trimmedCount = 0;
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      const merged = [...older.map(restoreUserMessage), ...ss.messages];
      // 刻意用**裁剪前**的 merged：裁剪丢的是最旧的一头，而"最后一次
      // todo_write"完全可能就在刚加载进来的那一页里 —— 用裁剪后的窗口会得到
      // "明明有计划却显示没有"的假阴性。代价是极少数情况下切片会引用一条
      // 已被裁掉的消息，但那恰好是"当前生效的计划"，显示它是对的。
      const rebuiltFromPaging =
        ss.currentTodos === null ? collectCurrentPlan(merged) : null;
      let messages = merged;
      const cap = MAX_MEMORY_WINDOW_MESSAGES + MESSAGE_PAGE_SIZE;
      if (merged.length > cap) {
        trimmedCount = merged.length - MAX_MEMORY_WINDOW_MESSAGES;
        messages = merged.slice(trimmedCount);
      }
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          messages,
          hasMoreOlder: hasMore,
          oldestMessageId: messages[0]?.id ?? ss.oldestMessageId,
          historyHydrated: true,
          // 首页尾窗里可能还没有 todo_write（它在更早的分页里），所以补建也放在这里：
          // 一旦切片已有值就不再覆盖（后续分页不会改变"最后一次"是谁）。
          ...(rebuiltFromPaging
            ? {
                currentTodos: rebuiltFromPaging.todos,
                currentPlanDone: rebuiltFromPaging.done,
              }
            : {}),
          ...(rebuiltFromPaging && rebuiltFromPaging.todos.length > 0
            ? {
                lastNonEmptyTodos: rebuiltFromPaging.todos,
                lastPlanDone: rebuiltFromPaging.done,
              }
            : {}),
        }),
      };
    });
    return trimmedCount;
  },

  trimMessagesToWindow: (sessionId, keepCount) =>
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      if (ss.messages.length <= keepCount) return {};
      const messages = ss.messages.slice(-keepCount);
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          messages,
          oldestMessageId: messages[0]?.id ?? null,
        }),
      };
    }),

  setPartialMessage: (sessionId, partial, turnId) =>
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      const key = turnId || ss.activeTurn?.turnId || "default";
      const current = ss.partialByTurn[key] || { message: "", thinking: "" };
      const partialByTurn = {
        ...ss.partialByTurn,
        [key]: {
          ...current,
          message: partial ? current.message + partial : "",
        },
      };
      const activeKey = ss.activeTurn?.turnId || key;
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          partialByTurn,
          partialMessage: partialByTurn[activeKey]?.message || "",
        }),
      };
    }),

  clearPartialMessage: (sessionId) =>
    set((state) => ({
      sessionStates: patchSession(state.sessionStates, sessionId, {
        partialMessage: "",
      }),
    })),

  setPartialThinking: (sessionId, delta, turnId) =>
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      const key = turnId || ss.activeTurn?.turnId || "default";
      const current = ss.partialByTurn[key] || { message: "", thinking: "" };
      const partialByTurn = {
        ...ss.partialByTurn,
        [key]: { ...current, thinking: delta ? current.thinking + delta : "" },
      };
      const activeKey = ss.activeTurn?.turnId || key;
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          partialByTurn,
          partialThinking: partialByTurn[activeKey]?.thinking || "",
        }),
      };
    }),

  clearPartialThinking: (sessionId) =>
    set((state) => ({
      sessionStates: patchSession(state.sessionStates, sessionId, {
        partialThinking: "",
      }),
    })),

  activateNextTurn: (sessionId, stepId, turnId) =>
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      if (ss.pendingTurns.length === 0) {
        return {
          sessionStates: patchSession(state.sessionStates, sessionId, {
            activeTurn: null,
            partialMessage: "",
            partialThinking: "",
          }),
        };
      }

      const nextTurnIndex = turnId
        ? ss.pendingTurns.findIndex((turn) => turn.turnId === turnId)
        : 0;
      if (nextTurnIndex === -1) return {};
      const nextTurn = ss.pendingTurns[nextTurnIndex];
      const rest = ss.pendingTurns.filter(
        (_, index) => index !== nextTurnIndex,
      );
      const updatedMessages = ss.messages.map((message) =>
        message.id === nextTurn.userMessageId
          ? { ...message, localStatus: undefined }
          : message,
      );

      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          messages: updatedMessages,
          pendingTurns: rest,
          activeTurn: { ...nextTurn, stepId },
          partialMessage: ss.partialByTurn[nextTurn.turnId]?.message || "",
          partialThinking: ss.partialByTurn[nextTurn.turnId]?.thinking || "",
        }),
      };
    }),

  updateActiveTurnStep: (sessionId, stepId) =>
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      if (!ss.activeTurn || ss.activeTurn.stepId === stepId) return {};
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          activeTurn: { ...ss.activeTurn, stepId },
          partialMessage: ss.partialByTurn[ss.activeTurn.turnId]?.message || "",
          partialThinking:
            ss.partialByTurn[ss.activeTurn.turnId]?.thinking || "",
        }),
      };
    }),

  clearActiveTurn: (sessionId, stepId) =>
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      if (!ss.activeTurn) return {};
      if (stepId && ss.activeTurn.stepId !== stepId) return {};
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          activeTurn: null,
          partialMessage: "",
          partialThinking: "",
        }),
      };
    }),

  clearPendingTurns: (sessionId) =>
    set((state) => ({
      sessionStates: patchSession(state.sessionStates, sessionId, {
        pendingTurns: [],
      }),
    })),

  clearQueuedMessages: (sessionId) =>
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      let hasQueued = false;
      const updatedMessages = ss.messages.map((message) => {
        if (message.localStatus === "queued") {
          hasQueued = true;
          return { ...message, localStatus: undefined };
        }
        return message;
      });
      // Also remove any queued message IDs from pendingTurns
      const queuedIds = new Set(
        ss.messages.filter((m) => m.localStatus === "queued").map((m) => m.id),
      );
      const updatedPendingTurns = ss.pendingTurns.filter(
        (turn) => !queuedIds.has(turn.userMessageId),
      );
      if (!hasQueued) return {};
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          messages: updatedMessages,
          pendingTurns: updatedPendingTurns,
        }),
      };
    }),

  cancelQueuedMessages: (sessionId) =>
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      const pendingIds = new Set(
        ss.pendingTurns.map((turn) => turn.userMessageId),
      );
      if (pendingIds.size === 0) return {};
      const updatedMessages = ss.messages.map((message) =>
        pendingIds.has(message.id)
          ? { ...message, localStatus: "cancelled" as const }
          : message,
      );
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          messages: updatedMessages,
          pendingTurns: [],
        }),
      };
    }),

  addTraceStep: (sessionId, step) =>
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          traceSteps: [...ss.traceSteps, step],
        }),
      };
    }),

  updateTraceStep: (sessionId, stepId, updates) =>
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          traceSteps: ss.traceSteps.map((step) =>
            step.id === stepId ? { ...step, ...updates } : step,
          ),
        }),
      };
    }),

  setTraceSteps: (sessionId, steps) =>
    set((state) => ({
      sessionStates: patchSession(state.sessionStates, sessionId, {
        traceSteps: steps,
        historyHydrated: true,
      }),
    })),

  // UI actions
  setLoading: (loading) => set({ isLoading: loading }),
  toggleSidebar: () =>
    set((state) => ({
      sidebarCollapsed: !state.sidebarCollapsed,
      sidebarCollapsedBeforePanels: null,
    })),
  setSidebarCollapsed: (collapsed) =>
    set({ sidebarCollapsed: collapsed, sidebarCollapsedBeforePanels: null }),
  setSidebarWidth: (width) => set({ sidebarWidth: width }),
  setContextPanelWidth: (width) => set({ contextPanelWidth: width }),
  setActiveView: (activeView) => set({ activeView }),
  refreshFeed: async () => {
    const snapshot = await window.electronAPI.feed.list();
    if (!snapshot) return;
    set({
      feedEnabled: snapshot.enabled,
      // imageUrl 由主进程签好，渲染层不拼 scheme
      feedItems: snapshot.items,
      feedUnread: snapshot.unreadCount,
      feedLastRun: snapshot.lastRun,
    });
  },
  setFeedEnabled: async (enabled) => {
    const result = await window.electronAPI.feed.setEnabled(enabled);
    set({ feedEnabled: result.enabled });
    await get().refreshFeed();
  },
  markFeedRead: async (id) => {
    set({ feedUnread: await window.electronAPI.feed.markRead(id) });
    await get().refreshFeed();
  },
  markAllFeedRead: async () => {
    set({ feedUnread: await window.electronAPI.feed.markAllRead() });
    await get().refreshFeed();
  },
  dismissFeedItem: async (id) => {
    set({ feedUnread: await window.electronAPI.feed.dismiss(id) });
    await get().refreshFeed();
  },
  openFeedItem: async (id, opts) => {
    // 整行都是点击区，重复点已打开的条目很常见：直接早退，省掉三次 IPC 与重复标记已读
    if (get().feedOpenId === id) return;
    set({ feedOpenId: id, feedBody: null });
    const unread =
      opts?.markRead === false
        ? get().feedUnread
        : await window.electronAPI.feed.markRead(id);
    const body = await window.electronAPI.feed.getBody(id);
    // 两次取数期间用户可能又点了别的条目：丢掉过期结果，
    // 否则右栏会出现「B 的标题 + A 的正文」（未读计数由随后的 refreshFeed 拉回）
    if (get().feedOpenId !== id) return;
    set({ feedBody: body, feedUnread: unread });
    await get().refreshFeed();
  },
  setFeedBlockedTopics: async (topics) => {
    const result = await window.electronAPI.feed.setBlockedTopics(topics);
    set({ feedBlockedTopics: result.blockedTopics });
  },
  setFeedListen: (patch) =>
    set((s) => ({ feedListen: { ...s.feedListen, ...patch } })),
  // 与 setReadAloud / setFeedListen 同形：每次都是新对象，zustand 的引用比较才能触发重渲染。
  setSelectionSpeech: (patch) =>
    set((s) => ({ selectionSpeech: { ...s.selectionSpeech, ...patch } })),

  startFeedListen: async (opts) => {
    const items = get().feedItems;
    const fromIndex = opts?.fromItemId
      ? items.findIndex((item) => item.id === opts.fromItemId)
      : items.findIndex((item) => item.read_at === null);
    const from = fromIndex >= 0 ? fromIndex : 0;
    const candidates = items
      .slice(from, from + FEED_LISTEN_MAX_ITEMS)
      .map((item) => item.id);
    // 连点入口（播放中点「听全部」再点右栏「听这条」）只采纳**最后一次**：
    // 否则起点取决于两次 IPC 谁先回来，而不是用户先点谁。
    const token = (listenRequestToken += 1);
    // 消息朗读与收听不共存：先停掉再等 IPC —— 不然往返期间两路音频会叠着出声。
    stopReadAloud();
    const scripts = await window.electronAPI.feed.getScripts(candidates);
    if (token !== listenRequestToken) return; // 被后一次点击取代

    const usable: FeedListenItem[] = [];
    for (const item of items) {
      if (!candidates.includes(item.id)) continue;
      const script = scripts[item.id];
      if (!script) continue;
      usable.push({
        id: item.id,
        title: item.title,
        sourceHost: item.source_host,
        imageUrl: item.imageUrl,
        script,
      });
    }
    // 「什么叫可播」只由控制器判一次（空稿 / 切句后为空都在那边），
    // 这里不再复制一套 —— 两套判定的缝隙会让按钮按下去毫无反应。
    const result = feedListenController().start(usable, {
      onItemChanged: (id) => {
        // 跟随不写已读：follow 是「帮你看一眼」，不是「替你读过了」。
        if (get().feedItems.some((item) => item.id === id)) {
          void get().openFeedItem(id, { markRead: false });
        }
      },
      onItemFinished: (id) => {
        void get().markFeedRead(id);
      },
      onAborted: () => {
        // 开场就失败 / 上下文建不起来：用户可能不在动态页，所以走全局提示。
        get().setGlobalNotice({
          id: "feed-listen-failed",
          message: "",
          messageKey: "feed.listenFailed",
          type: "error",
        });
      },
    });
    set({ feedListenNotice: result === "empty" ? "empty" : null });
  },
  setFeedPhase: (phase) => set({ feedGenPhase: phase }),
  setCurrency: (currency) => {
    // 同一货币早退：setCurrency 会清汇率，而汇率只按 currency 变化重新拉取，
    // 重复设置同一货币会清掉汇率却不再取回来（金额退回美元显示）
    if (get().currency === currency) return;
    try {
      localStorage.setItem("deskwand.usageCurrency", currency);
    } catch {
      /* localStorage unavailable */
    }
    // 切换货币必须清汇率：留着旧币种的 rate 会把新币种换算错
    set({ currency, currencyRate: null });
  },
  setCurrencyRate: (currencyRate) => set({ currencyRate }),
  setShowSettings: (show) => set({ activeView: show ? "settings" : "chat" }),
  setShowSchedule: (show) => set({ activeView: show ? "automation" : "chat" }),
  setShowApps: (show) => set({ activeView: show ? "apps" : "chat" }),
  setSettingsTab: (tab) => set({ settingsTab: tab }),
  setApiConfigIntent: (intent) => set({ apiConfigIntent: intent }),
  setReviewTargetFile: (path) => set({ reviewTargetFile: path }),
  toggleFileBrowser: () =>
    set((state) => {
      const next = state.rightPanelMode === "files" ? null : "files";
      return {
        ...sidebarSyncForMode(state, next),
        lastVisibleContext: null,
        rightPanelMode: next,
      };
    }),

  toggleOverview: () =>
    set((state) => {
      const next =
        state.rightPanelMode === "overview" ? null : ("overview" as const);
      // 概览本身不收起侧栏，但「从 review 里点回概览」必须把快照还回去，
      // 否则 sidebarCollapsedBeforePanels 会变成没人再读的孤儿。
      return {
        ...sidebarSyncForMode(state, next),
        rightPanelMode: next,
        lastVisibleContext: null,
      };
    }),

  openReview: () =>
    set((state) => {
      const sidebarPatch = sidebarSyncForMode(state, "review");
      const collapsedAfterPatch =
        sidebarPatch.sidebarCollapsed ?? state.sidebarCollapsed;
      return {
        ...enterContextPanel(state, "review"),
        ...sidebarPatch,
        rightPanelMode: "review" as const,
        reviewWidth:
          state.reviewWidthManual && state.reviewWidth !== null
            ? state.reviewWidth
            : initialReviewWidth(
                window.innerWidth,
                collapsedAfterPatch,
                state.sidebarWidth,
              ),
      };
    }),

  closeReview: () =>
    set((state) => {
      if (state.rightPanelMode !== "review") return {};
      const leave = leaveContextPanel(state);
      return {
        ...sidebarSyncForMode(state, leave.rightPanelMode),
        ...leave,
      };
    }),

  toggleReviewPanel: () =>
    set((state) => {
      if (state.rightPanelMode === "review") {
        const leave = leaveContextPanel(state);
        return {
          ...sidebarSyncForMode(state, leave.rightPanelMode),
          ...leave,
        };
      }
      const sidebarPatch = sidebarSyncForMode(state, "review");
      const collapsedAfterPatch =
        sidebarPatch.sidebarCollapsed ?? state.sidebarCollapsed;
      return {
        ...enterContextPanel(state, "review"),
        ...sidebarPatch,
        rightPanelMode: "review" as const,
        reviewWidth:
          state.reviewWidthManual && state.reviewWidth !== null
            ? state.reviewWidth
            : initialReviewWidth(
                window.innerWidth,
                collapsedAfterPatch,
                state.sidebarWidth,
              ),
      };
    }),
  toggleBrowserPanel: () =>
    set((state) => {
      if (state.rightPanelMode === "browser") {
        return {
          ...sidebarSyncForMode(state, null),
          lastVisibleContext: null,
          rightPanelMode: null,
        };
      }
      return {
        ...sidebarSyncForMode(state, "browser"),
        lastVisibleContext: null,
        rightPanelMode: "browser",
        browserWidth: null,
        browserWidthManual: false,
      };
    }),
  setBrowserWidth: (width) => set({ browserWidth: width }),
  setBrowserWidthManual: (manual) => set({ browserWidthManual: manual }),

  setOfficePreviewBusyPath: (path) => set({ officePreviewBusyPath: path }),

  openPreview: (tab) =>
    set((state) => {
      const existing = state.previewTabs.find((item) => item.path === tab.path);
      const sidebarPatch = sidebarSyncForMode(state, "preview");
      const collapsedAfterPatch =
        sidebarPatch.sidebarCollapsed ?? state.sidebarCollapsed;
      return {
        ...sidebarPatch,
        // 已在标签里的文件只聚焦，不改写标签文案；但「播放」这类请求要生效。
        previewTabs: existing
          ? state.previewTabs.map((item) =>
              item.path === tab.path && tab.autoPlay
                ? { ...item, autoPlay: true }
                : item,
            )
          : [...state.previewTabs, tab],
        activePreviewTab: tab.path,
        ...enterContextPanel(state, "preview"),
        rightPanelMode: "preview" as const,
        previewWidth:
          state.previewWidthManual && state.previewWidth !== null
            ? state.previewWidth
            : initialPreviewWidth(
                window.innerWidth,
                collapsedAfterPatch,
                state.sidebarWidth,
              ),
      };
    }),

  closePreviewTab: (path) =>
    set((state) => {
      const index = state.previewTabs.findIndex((item) => item.path === path);
      if (index === -1) return {};
      const remaining = state.previewTabs.filter((item) => item.path !== path);
      if (remaining.length === 0) {
        const leave = leaveContextPanel(state);
        return {
          ...clearedPreview(),
          ...sidebarSyncForMode(state, leave.rightPanelMode),
          ...leave,
        };
      }
      if (state.activePreviewTab !== path) {
        return { previewTabs: remaining };
      }
      const nextIndex = Math.min(index, remaining.length - 1);
      return {
        previewTabs: remaining,
        activePreviewTab: remaining[nextIndex].path,
      };
    }),

  closePreviewPanel: () =>
    set((state) => {
      const leave = leaveContextPanel(state);
      return {
        ...clearedPreview(),
        ...sidebarSyncForMode(state, leave.rightPanelMode),
        ...leave,
      };
    }),

  setPreviewWidth: (width) => set({ previewWidth: width }),
  setPreviewWidthManual: (manual) => set({ previewWidthManual: manual }),
  setReviewWidth: (width) => set({ reviewWidth: width }),
  setReviewWidthManual: (manual) => set({ reviewWidthManual: manual }),

  // Permission actions
  addPendingPermission: (request) =>
    set((s) => ({
      pendingPermissions: {
        ...s.pendingPermissions,
        [request.toolUseId]: request,
      },
    })),
  removePendingPermission: (toolUseId) =>
    set((s) => {
      if (!(toolUseId in s.pendingPermissions)) return s;
      const rest = { ...s.pendingPermissions };
      delete rest[toolUseId];
      return { pendingPermissions: rest };
    }),

  // Sudo password actions
  addPendingSudoPassword: (request) =>
    set((s) => ({
      pendingSudoPasswords: {
        ...s.pendingSudoPasswords,
        [request.toolUseId]: request,
      },
    })),
  removePendingSudoPassword: (toolUseId) =>
    set((s) => {
      if (!(toolUseId in s.pendingSudoPasswords)) return s;
      const rest = { ...s.pendingSudoPasswords };
      delete rest[toolUseId];
      return { pendingSudoPasswords: rest };
    }),

  // Ask user actions
  setPendingAskUser: (request) =>
    set({
      pendingAskUsers: {
        ...get().pendingAskUsers,
        [request.toolCallId]: request,
      },
    }),

  clearPendingAskUser: (toolCallId) => {
    const next = { ...get().pendingAskUsers };
    delete next[toolCallId];
    set({ pendingAskUsers: next });
  },

  // Settings actions
  setSettings: (updates) =>
    set((state) => ({
      settings: { ...state.settings, ...updates },
    })),
  updateSettings: (updates) => {
    if (typeof window !== "undefined" && window.electronAPI) {
      window.electronAPI.send({
        type: "settings.update",
        payload: updates as Record<string, unknown>,
      });
    }
    set((state) => ({
      settings: { ...state.settings, ...updates },
    }));
  },

  // Config actions
  setAppConfig: (config) => set({ appConfig: config }),

  highlightToolCallId: (toolCallId) => {
    if (highlightTimer) clearTimeout(highlightTimer);
    set({
      highlightedToolCallId: toolCallId,
      pendingExpandToolCallId: toolCallId,
    });
    highlightTimer = setTimeout(() => {
      highlightTimer = null;
      set({ highlightedToolCallId: null });
    }, 2000);
  },

  clearPendingExpandToolCallId: () => set({ pendingExpandToolCallId: null }),
  focusOverviewTask: (toolCallId) =>
    set((state) => ({
      ...sidebarSyncForMode(state, "overview"),
      rightPanelMode: "overview",
      overviewTaskFocusId: toolCallId,
      overviewTaskFocusNonce: state.overviewTaskFocusNonce + 1,
      // 概览不属于「上下文面板」家族，进去时把快照还回去（同 toggleOverview）。
      lastVisibleContext: null,
    })),
  clearOverviewTaskFocus: () => set({ overviewTaskFocusId: null }),
  focusOverviewShellTasks: () =>
    set((state) => ({
      ...sidebarSyncForMode(state, "overview"),
      rightPanelMode: "overview",
      overviewShellFocusPending: true,
      // 概览不属于「上下文面板」家族，进去时把快照还回去（同 toggleOverview）。
      lastVisibleContext: null,
    })),
  clearOverviewShellFocus: () => set({ overviewShellFocusPending: false }),
  setIsConfigured: (configured) => set({ isConfigured: configured }),
  setActiveTeamId: (id) => set({ activeTeamId: id }),
  setActiveTeamName: (name) => set({ activeTeamName: name }),
  incrementSkillRefreshKey: () =>
    set((s) => ({ skillRefreshKey: s.skillRefreshKey + 1 })),

  setCloudConfig: (config) => {
    set({ cloudConfig: config });
    try {
      if (config) {
        localStorage.setItem("deskwand.cloud", JSON.stringify(config));
      } else {
        localStorage.removeItem("deskwand.cloud");
      }
    } catch {
      /* localStorage unavailable */
    }
  },
  setTopUpOpen: (open: boolean) => set({ topUpOpen: open }),
  setShowLoginModal: (show) => set({ showLoginModal: show }),
  setShowConfigModal: (show) => set({ showConfigModal: show }),
  markInitialConfigStatusSeen: () => set({ hasSeenInitialConfigStatus: true }),
  setCommandLabels: (labels) => set({ commandLabels: labels }),
  setGlobalNotice: (notice) => set({ globalNotice: notice }),
  clearGlobalNotice: () => set({ globalNotice: null }),

  // Working directory actions
  setWorkingDir: (path) => set({ workingDir: path }),

  startNewSession: () => {
    // 与 setWorkingDir 不同，setActiveSession 不是纯 setter：它还会清
    // localStorage 的 deskwand.lastSessionId，所以这里必须调动作本身。
    const store = useAppStore.getState();
    store.setActiveSession(null);
    store.setWorkingDir(null);
    store.setActiveView("chat");
  },

  // Sandbox setup actions
  setSandboxSetupProgress: (progress) =>
    set({ sandboxSetupProgress: progress }),
  setSandboxSetupComplete: (complete) =>
    set({ isSandboxSetupComplete: complete }),

  // Sandbox sync actions
  setSandboxSyncStatus: (status) => set({ sandboxSyncStatus: status }),

  // Context window actions
  setSessionContextWindow: (sessionId, contextWindow) =>
    set((state) => ({
      sessionStates: patchSession(state.sessionStates, sessionId, {
        contextWindow,
      }),
    })),

  setSessionPromptParts: (sessionId, parts) =>
    set((state) => ({
      sessionStates: patchSession(state.sessionStates, sessionId, {
        promptParts: parts,
      }),
    })),

  setSessionCompaction: (sessionId, status, estimatedTokens) =>
    set((state) => {
      const current = getSession(state.sessionStates, sessionId).compaction;
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          compaction: {
            status,
            ...(status === "success"
              ? { estimatedTokens: estimatedTokens ?? null }
              : current.estimatedTokens !== undefined
                ? { estimatedTokens: current.estimatedTokens }
                : {}),
          },
        }),
      };
    }),

  setSessionRetry: (sessionId, retry) =>
    set((state) => ({
      sessionStates: patchSession(state.sessionStates, sessionId, { retry }),
    })),

  dismissSessionCompaction: (sessionId) =>
    set((state) => {
      const current = getSession(state.sessionStates, sessionId).compaction;
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          compaction: { ...current, status: "idle" },
        }),
      };
    }),

  enqueueInput: (sessionId, text, images, files, elSelections) => {
    const id = `queue-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ts = Date.now();
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          inputQueue: [
            ...ss.inputQueue,
            { id, text, ts, images, files, elSelections },
          ],
        }),
      };
    });
    return id;
  },

  removeInput: (sessionId, id) =>
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          inputQueue: ss.inputQueue.filter((item) => item.id !== id),
        }),
      };
    }),

  addSteerRecord: (sessionId, text, anchorMessageId) => {
    const id = `steer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ts = Date.now();
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          steerRecords: [
            ...ss.steerRecords,
            { id, text, status: "injecting" as const, ts, anchorMessageId },
          ],
        }),
      };
    });
    return id;
  },

  updateSteerRecord: (sessionId, id, updates) =>
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      const target = ss.steerRecords.find((r) => r.id === id);
      if (!target) return {};
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          steerRecords: ss.steerRecords.map((r) =>
            r.id === id ? { ...r, ...updates } : r,
          ),
        }),
      };
    }),

  failPendingSteerRecords: (sessionId, reason) => {
    const failedIds: string[] = [];
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      let changed = false;
      const records = ss.steerRecords.map((r) => {
        if (r.status === "injecting") {
          changed = true;
          failedIds.push(r.id);
          return { ...r, status: "failed" as const, reason };
        }
        return r;
      });
      return changed
        ? {
            sessionStates: patchSession(state.sessionStates, sessionId, {
              steerRecords: records,
            }),
          }
        : {};
    });
    return failedIds;
  },

  setPartialToolResult: (sessionId, toolCallId, result) =>
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      const current = ss.partialToolResults;
      if (result === null) {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { [toolCallId]: _, ...rest } = current;
        return {
          sessionStates: patchSession(state.sessionStates, sessionId, {
            partialToolResults: rest,
          }),
        };
      }
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          partialToolResults: { ...current, [toolCallId]: result },
        }),
      };
    }),

  setNestedToolCalls: (sessionId, runtime) =>
    set((state) => {
      const ss = getSession(state.sessionStates, sessionId);
      const id = runtime.snapshot.parentToolCallId;
      const previous = ss.nestedToolCalls?.[id];
      // 权威最终记录落地后，晚到的 live 事件不得把它降级；
      // 旧 input 也不回填进 final 快照。
      if (
        previous?.snapshot.source === "final" &&
        runtime.snapshot.source === "live"
      ) {
        return {};
      }
      return {
        sessionStates: patchSession(state.sessionStates, sessionId, {
          nestedToolCalls: { ...ss.nestedToolCalls, [id]: runtime },
        }),
      };
    }),

  // System theme actions
  setSystemDarkMode: (dark) => set({ systemDarkMode: dark }),

  // Update actions
  setUpdateReady: (version, notes) =>
    set({
      updateReady: version !== null,
      updateVersion: version || "",
      updateNotes: notes,
    }),

  // Image lightbox actions
  openLightbox: (images, index = 0, loading = false, source) =>
    set({
      lightboxImages: images,
      lightboxIndex: index,
      lightboxLoading: loading,
      lightboxSource: source ?? null,
    }),
  closeLightbox: () =>
    set({
      lightboxImages: [],
      lightboxIndex: 0,
      lightboxLoading: false,
      lightboxSource: null,
    }),

  acquireBrowserOcclusion: (id) =>
    set((state) => {
      if (state.browserOcclusionIds.has(id)) return state;
      const browserOcclusionIds = new Set(state.browserOcclusionIds);
      browserOcclusionIds.add(id);
      return { browserOcclusionIds };
    }),

  releaseBrowserOcclusion: (id) =>
    set((state) => {
      if (!state.browserOcclusionIds.has(id)) return state;
      const browserOcclusionIds = new Set(state.browserOcclusionIds);
      browserOcclusionIds.delete(id);
      return { browserOcclusionIds };
    }),

  setVoiceModeMinimized: (minimized) => set({ voiceModeMinimized: minimized }),
  setVoiceModeMuted: (muted) => set({ voiceModeMuted: muted }),
  setVoiceInputOwner: (owner) => set({ voiceInputOwner: owner }),
  setVoiceMiniCaption: (caption) => set({ voiceMiniCaption: caption }),
  setVoiceMiniState: (state) => set({ voiceMiniState: state }),

  openVoiceMode: (sessionId) => {
    if (!get().sessions.some((s) => s.id === sessionId && s.kind === "voice"))
      return;
    set({
      voiceModeOpen: true,
      voiceModeSessionId: sessionId,
      voiceModeMinimized: false,
      // 换会话即归零：与「宿主重建」的既有语义一致
      voiceModeMuted: false,
      voiceMiniCaption: null,
      voiceMiniState: null,
    });
  },
  closeVoiceMode: () =>
    set({
      voiceModeOpen: false,
      voiceModeSessionId: null,
      voiceModeMinimized: false,
      voiceMiniCaption: null, // 图标据此消失
      voiceMiniState: null,
    }),

  // Read aloud actions：每次都是新对象，zustand 的引用比较才能触发重渲染。
  setReadAloud: (patch) =>
    set((s) => ({ readAloud: { ...s.readAloud, ...patch } })),
  setCapabilityGate: (patch) =>
    set((s) => ({ capabilityGate: { ...s.capabilityGate, ...patch } })),

  // Browser fullscreen actions
  enterBrowserFullscreen: () =>
    set((state) => ({
      browserFullscreenSnapshot: {
        rightPanelMode: state.rightPanelMode,
        contextPanelWidth: state.contextPanelWidth,
      },
      isBrowserFullscreen: true,
    })),

  exitBrowserFullscreen: () =>
    set((state) => {
      const snapshot = state.browserFullscreenSnapshot;
      if (!snapshot) {
        return { isBrowserFullscreen: false, browserFullscreenSnapshot: null };
      }
      return {
        isBrowserFullscreen: false,
        browserFullscreenSnapshot: null,
        ...sidebarSyncForMode(state, snapshot.rightPanelMode),
        rightPanelMode: snapshot.rightPanelMode,
        contextPanelWidth: snapshot.contextPanelWidth,
      };
    }),
}));

// Expose helpers for nav-server (CLI-driven UI navigation via executeJavaScript)
if (typeof window !== "undefined") {
  const w = window as unknown as Record<string, unknown>;

  w.__getNavStatus = () => {
    const s = useAppStore.getState();
    return {
      activeView: s.activeView,
      showSettings: s.activeView === "settings",
      activeSessionId: s.activeSessionId || null,
      sessionCount: (s.sessions || []).length,
    };
  };

  w.__navigate = async (page: string, tab?: string, sessionId?: string) => {
    const store = useAppStore.getState();
    if (page === "welcome") {
      store.setShowSettings(false);
      store.setActiveSession(null);
    } else if (page === "settings") {
      store.setSettingsTab(tab || "general");
      store.setShowSettings(true);
    } else if (page === "session") {
      if (!sessionId || typeof sessionId !== "string") return false;
      const exists = store.sessions.some((s) => s.id === sessionId);
      if (!exists) return false;
      store.setShowSettings(false);
      const hasHydratedState =
        store.sessionStates[sessionId]?.historyHydrated === true;
      if (
        !hasHydratedState &&
        typeof window.electronAPI?.invoke === "function"
      ) {
        try {
          const [page, traceSteps] = await Promise.all([
            window.electronAPI.invoke({
              type: "session.getMessagesPage",
              payload: { sessionId, beforeId: null, limit: 1000 },
            }),
            window.electronAPI.invoke({
              type: "session.getTraceSteps",
              payload: { sessionId },
            }),
          ]);
          const pageResult = page as {
            messages?: unknown;
            hasMore?: unknown;
          } | null;
          store.setMessagesTail(
            sessionId,
            Array.isArray(pageResult?.messages) ? pageResult.messages : [],
            Boolean(pageResult?.hasMore),
          );
          store.setTraceSteps(
            sessionId,
            Array.isArray(traceSteps) ? traceSteps : [],
          );
        } catch {
          store.setMessagesTail(sessionId, [], false);
          store.setTraceSteps(sessionId, []);
        }
      }
      store.setActiveSession(sessionId);
    }
    return true;
  };
}

// 预览面板：右侧槽位的第三种模式。
/** 预览标签，`path` 同时作为标签 id。 */
export interface PreviewTab {
  path: string;
  name: string;
  autoPlay?: boolean;
}

/** 预览的内容状态；家族内切换不动它，只在关闭预览与切换会话时清。 */
const clearedPreview = () => ({
  previewTabs: [] as PreviewTab[],
  officePreviewBusyPath: null as string | null,
  activePreviewTab: null as string | null,
});

const PANEL_MODES: readonly RightPanelMode[] = ["preview", "browser", "review"];
const isPanelMode = (mode: RightPanelMode) => PANEL_MODES.includes(mode);

/** 侧栏同步补丁：只可能写这两个字段。 */
type SidebarSyncPatch = Partial<
  Pick<AppState, "sidebarCollapsed" | "sidebarCollapsedBeforePanels">
>;

/**
 * 右侧槽位模式变化时同步侧栏：
 * - 从「非面板」进入 preview/browser：自动收起并记快照
 * - 从 preview/browser 离开到「非面板」：若快照非空则还原
 * - 面板家族内部切换（preview↔browser）与「非面板 ↔ 非面板」：一律不动
 */
const sidebarSyncForMode = (
  state: Pick<
    AppState,
    "rightPanelMode" | "sidebarCollapsed" | "sidebarCollapsedBeforePanels"
  >,
  nextMode: RightPanelMode,
): SidebarSyncPatch => {
  const fromPanel = isPanelMode(state.rightPanelMode);
  const toPanel = isPanelMode(nextMode);
  if (!fromPanel && toPanel) {
    return {
      sidebarCollapsed: true,
      sidebarCollapsedBeforePanels: state.sidebarCollapsed,
    };
  }
  if (fromPanel && !toPanel && state.sidebarCollapsedBeforePanels !== null) {
    return {
      sidebarCollapsed: state.sidebarCollapsedBeforePanels,
      sidebarCollapsedBeforePanels: null,
    };
  }
  return {};
};

const isContextMode = (mode: RightPanelMode): mode is "preview" | "review" =>
  mode === "preview" || mode === "review";

type FamilyPatch = Partial<
  Pick<AppState, "familyEntryOrigin" | "lastVisibleContext">
>;

/** 进入 / 家族内切换「上下文面板」时的记账。 */
const enterContextPanel = (
  state: Pick<AppState, "rightPanelMode" | "lastVisibleContext">,
  next: "preview" | "review",
): FamilyPatch => {
  if (state.rightPanelMode === next) return {};
  if (isContextMode(state.rightPanelMode)) {
    return { lastVisibleContext: state.rightPanelMode };
  }
  return { familyEntryOrigin: state.rightPanelMode, lastVisibleContext: null };
};

/** 关闭当前「上下文面板」：优先回上一块上下文面板，否则回进入家族前的模式。 */
const leaveContextPanel = (
  state: Pick<
    AppState,
    "lastVisibleContext" | "familyEntryOrigin" | "previewTabs"
  >,
): Pick<AppState, "rightPanelMode" | "lastVisibleContext"> => {
  const candidate = state.lastVisibleContext ?? state.familyEntryOrigin;
  // 防御：结不显示一块没有标签的预览面板
  const next =
    candidate === "preview" && state.previewTabs.length === 0
      ? state.familyEntryOrigin
      : candidate;
  return { rightPanelMode: next, lastVisibleContext: null };
};

/**
 * 列表里此刻可见的想法：未归档的永远在前，已归档的按开关决定要不要附在后面。
 *
 * 只有一个列表 —— 没有"当前在哪个状态里"这回事，所以归档项不是另一个视图，
 * 而是列表末尾一段灰掉的内容。
 */
export function selectVisibleIdeas(state: {
  showArchivedIdeas: boolean;
  ideasInbox: IdeaSummary[];
  ideasArchived: IdeaSummary[];
}): IdeaSummary[] {
  return state.showArchivedIdeas
    ? [...state.ideasInbox, ...state.ideasArchived]
    : state.ideasInbox;
}
