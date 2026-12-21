/**
 * @module main/agent/agent-runner
 *
 * AI query execution engine (1514 lines).
 *
 * Responsibilities:
 * - Runs AI conversations via the pi-coding-agent SDK (createAgentSession)
 * - Routes providers via pi-ai SDK for model resolution
 * - Bridges MCP tools into SDK ToolDefinition format
 * - Streams responses back as ServerEvents (stream.message, stream.partial, trace.step)
 * - Skills injection, system prompt assembly, permission handling
 *
 * Dependencies: session-manager, mcp-client-extension, config-store, skills-manager
 */
import {
  AgentSessionRuntime,
  createAgentSession,
  SessionManager as PiSessionManager,
  SettingsManager as PiSettingsManager,
  createCodingTools,
  createPowerShellToolDefinition,
  type AgentSession as PiAgentSession,
  type ToolDefinition,
  type ToolExposure,
  type BashToolOptions,
  type InlineExtension,
  type ExtensionFactory,
  type ModelRuntime,
  type SessionEntry,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import { withBashIntentParam } from "./bash-intent-param";
import { BackgroundShellTaskManager } from "./background-shell-task-manager";
import {
  createShellDetachHub,
  foregroundSecondsFor,
  withShellBackground,
  type ShellDetachHub,
} from "./shell-tool-background";
import type { ShellTask } from "../../shared/shell-task";
import { createNestedToolCallTracker } from "./nested-tool-call-tracker";
import { measureSessionPromptParts } from "./prompt-parts";
import type { PromptParts } from "../../shared/prompt-parts";
import { TokenSpeedReporter } from "./token-speed";
import {
  createTurnProfileExtension,
  filterAppendPromptForSessionKind,
  isVoiceSession,
  resolveSessionTurnPolicy,
  resolveTurnThinkingLevel,
  type TurnProfile,
  type TurnProfileName,
} from "./turn-profiles";
import {
  createNestedToolSessionEventHandler,
  isMetadataOnlyCodemodeUpdate,
} from "./nested-tool-events";
import { Type } from "@sinclair/typebox";
import {
  getAuthPath,
  registerSessionModelRuntime,
  unregisterSessionModelRuntime,
} from "./shared-model-runtime";
import {
  createSessionModelRuntime,
  getOrCreateSessionRuntime,
} from "./session-runtime-cache";
import type {
  Session,
  Message,
  TraceStep,
  ServerEvent,
  ContentBlock,
  ImageContent,
} from "../../renderer/types";
import { v4 as uuidv4 } from "uuid";
import type { PathResolver } from "../sandbox/path-resolver";
import {
  collectImageAttachmentPaths,
  collectPromptImagesFromBlocks,
  messageHasImages,
} from "./prompt-image-extract";
import {
  appendElementContext,
  collectSyntheticContextText,
} from "./element-context-message";
import { appendSpeakerTone } from "./speaker-tone-message";
import type { EmotionSignal } from "../../shared/voice-emotion";
import {
  log,
  logWarn,
  logError,
  logCtx,
  logCtxWarn,
  logCtxError,
  logTiming,
} from "../utils/logger";
import { trackEvent } from "../telemetry-events";
import { featureForTool } from "../telemetry-feature-from-tool";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import { execFileSync, spawn } from "child_process";
import { app, BrowserWindow } from "electron";
import { setMaxListeners } from "node:events";
import { getSandboxAdapter } from "../sandbox/sandbox-adapter";
import { pathConverter } from "../sandbox/wsl-bridge";
import { SandboxSync } from "../sandbox/sandbox-sync";
import {
  extractArtifactsFromText,
  buildArtifactTraceSteps,
} from "../utils/artifact-parser";
import { getDefaultShell } from "../utils/shell-resolver";
import type { SkillsAdapter } from "../skills/skills-adapter";
import type { AgentRuntimeExtensionManager } from "../extensions/agent-runtime-extension-manager";
import { PiExtensionHost } from "../extensions/pi-extension-host";
import { buildSkillsSignature } from "../skills/external-skill-policy";
import { buildInterceptedPrompt } from "../extensions/pi-command-registry";
import { getPiUiBridge, resetUiState } from "../extensions/ui/pi-ui-runtime";
import {
  PiSessionBridge,
  type PiReplacedContext,
} from "../extensions/pi-session-bridge";
import { configStore } from "../config/config-store";
import { bundleContext } from "./bundle-context";
import {
  cleanupRetiredSkillLinks,
  RETIRED_SKILL_NAMES,
} from "../skills/retired-skills";
import { getVaultSkillsRoot } from "../vault/paths";
import { resolveBundledBinDir, resolveBundledBinDirs } from "./bundled-paths";
import { registerDeskWandProviders } from "./subagent/provider-bridge";
import { createDeskwandToolsExtension } from "./subagent/deskwand-tools-extension";
import { createDeskwandMcpExtension } from "../mcp/mcp-client-extension";
import { createDeskwandCodemodeExtension } from "./codemode-extension";
import {
  AGENT_TOOL_NAME,
  registerAgentNameHook,
} from "./subagent/agent-name-hook";
import {
  createSubagentTap,
  diffRegistryEntries,
  type SubagentTap,
  type TapRegistryEntry,
  readManagerRegistry,
  releaseManagerRegistryEntry,
} from "./subagent/session-tap";
import {
  deployBuiltinAgents,
  migrateAgentModelSpecs,
} from "./subagent/agent-list";
import crypto from "node:crypto";
import {
  createVisionDescribeTool,
  createDeskWandVisionTool,
} from "./tools/vision-describe";
import { createOcrTool, shouldRegisterOcrTool } from "./tools/ocr";
import { getOcrEngine } from "../ocr/engine";
import {
  isInstalled as isOcrInstalled,
  modelDir as ocrModelDir,
  runtimeDir as ocrRuntimeDir,
} from "../ocr/installer";
import { createTtsTool } from "./tools/tts";
import { createSetVoiceTool } from "./tools/set-voice";
import { getEngineHost } from "../engine/engine-host";
import { DEFAULT_VOICE_MODE, resolveTtsSource } from "../../shared/voice-mode";
import { getTtsService } from "../tts/service";
import { speakCloudOnce } from "../tts/speak-once";
import { getCloudProvider } from "../tts/cloud";
import { createOfficeTools } from "./tools/office/office-tools";
import { codemodeOnly } from "./tools/tool-exposure";
import { createTodoTools } from "./tools/todo-tools";
import {
  createWorkspacePeersTool,
  type WorkspacePeersResult,
} from "./tools/workspace-peers";
import { createAskUserTools } from "./tools/ask-user-tools";
import { createToolCallGuardExtension } from "./tool-call-guard-extension";
import type { ToolCallGuard } from "../extensions/agent-runtime-extension";
import { webAccessCache } from "./tools/web-access/cache";
import { resolveWebAccessProviderAuth } from "./tools/web-access/config-adapter";
import { createWebAccessTools } from "./tools/web-access/web-tools";
import type { VisionModelConfig } from "../../shared/api-model-presets";
import type { AskUserPromptList, AskUserResult } from "../../shared/ask-user";
import type { WebAccessErrorCode } from "../../shared/web-access";
import { getDatabase } from "../db/database";
import { normalizeTokenUsage } from "../usage/normalize-usage";
import { buildChatUsageRecord } from "../usage/usage-records";
import { recordUsage } from "../usage/usage-store";
import { DESKWAND_API_URL } from "../../shared/oauth-config";
import type { BrowserViewManager } from "../browser/browser-view-manager";
import { BROWSER_CDP_PORT } from "../browser/browser-view-manager";
import { TurnFinalizer, type TurnFinalizerOptions } from "./turn-finalizer";
import type { Browser, Page, Locator } from "playwright-core";
import {
  resolveMessageEndPayload,
  toUserFacingErrorText,
  getErrorSuffix,
  categorizeErrorText,
  type ErrorCategory,
} from "./agent-runner-message-end";
import { detectInsufficientCredits, toErrorText } from "./credits-error";
import { buildPiSessionRuntimeSignature } from "./pi-session-runtime";
import { resolveCompactionSettingsForWindow } from "./compaction-settings";
import { ThinkTagStreamParser } from "./think-tag-parser";
import { normalizeToolExecutionResultForUi } from "./tool-result-utils";
import { modelResolutionService } from "../model/model-resolution-service";
import { MEMORY_POLICY_SCHEMA_VERSION } from "../memory/memory-policy";
import { piSessionFileContainsLegacyMemoryContext } from "./pi-session-safety";
import {
  isSudoAuthFailure,
  planSudoCommand,
  sanitizeSudoOutput,
  SUDO_AUTH_FAILURE_TEXT,
} from "./sudo-command";
import { t } from "../i18n";

export { piSessionFileContainsLegacyMemoryContext };

// Virtual workspace path shown to the model (hides real sandbox path)
const VIRTUAL_WORKSPACE_PATH = "/workspace";

/**
 * Estimate chars-per-token ratio based on content language.
 * CJK characters tokenize at ~1.5 chars/token vs ~4 for English.
 */
function estimateCharsPerToken(sampleText: string): number {
  if (!sampleText || sampleText.length === 0) return 4;
  const sample = sampleText.substring(0, 500);
  const cjkCount = (
    sample.match(/[\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af]/g) ||
    []
  ).length;
  const cjkRatio = cjkCount / sample.length;
  return 4 - cjkRatio * 2.5; // Range: 1.5 (pure CJK) ~ 4 (pure English)
}

/**
 * One-time enrichment of process.env.PATH for build (production) mode.
 *
 * In dev mode, Electron inherits the user's full shell PATH, so Skill commands
 * like `python3` and `node` just work. In build mode, `process.env.PATH` is
 * minimal (often just `/usr/bin:/bin`).
 *
 * This function:
 * 1. Prepends bundled bin dirs (highest priority) — in dev mode too
 * 2. Restores the user's login-shell PATH (safe: uses execFileSync, not execSync)
 * 3. Deduplicates all entries
 * 4. Writes the result back to `process.env.PATH`
 *
 * Called once before the first `createCodingTools()` — subsequent calls are no-ops.
 */
let pathEnriched = false;

/**
 * Merge path lists with bundled entries taking priority, preserving order and
 * dropping duplicates. On Windows comparison is case-insensitive.
 */
function mergePaths(
  bundledDirs: string[],
  shellPaths: string[],
  currentPaths: string[],
  delimiter: string,
  platform: NodeJS.Platform,
): string {
  const seen = new Set<string>();
  const merged: string[] = [];

  for (const p of [...bundledDirs, ...shellPaths, ...currentPaths]) {
    if (!p.trim()) continue;
    const normalized = platform === "win32" ? p.toLowerCase() : p;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    merged.push(p);
  }

  return merged.join(delimiter);
}

async function enrichProcessPathForBuild(): Promise<void> {
  if (pathEnriched) return;
  pathEnriched = true;

  const platform = process.platform;
  const delimiter = platform === "win32" ? ";" : ":";

  // Bundled binaries to put on PATH. In dev mode only the helper-bin directory
  // is prepended: most dev machines do not have officecli, but they do have
  // their own node/python, and prepending our copies over them (as an earlier
  // revision of this change did) would silently shadow the developer's
  // toolchain for every command the model runs.
  const bundledDirs: string[] = app.isPackaged
    ? resolveBundledBinDirs(bundleContext())
    : [resolveBundledBinDir(bundleContext())].filter(
        (dir): dir is string => dir !== null,
      );

  // officecli checks for updates in the background by default. Measured
  // behaviour on a clean HOME: without this, the first run creates
  // ~/.officecli/config.json with autoUpdate=true and performs a network update
  // check; with it, no config file is written and no request is made.
  // Process-level on purpose — Skills invoke officecli through the bash tool,
  // never through our own tool layer.
  process.env.OFFICECLI_SKIP_UPDATE = "1";

  if (!app.isPackaged) {
    process.env.PATH = mergePaths(
      bundledDirs,
      [],
      (process.env.PATH || "").split(delimiter),
      delimiter,
      platform,
    );
    log(
      `[AgentRunner] Dev mode — prepended ${bundledDirs.length} bundled dirs to PATH`,
    );
    return;
  }

  const currentPaths = (process.env.PATH || "")
    .split(delimiter)
    .filter((p: string) => p.trim());

  // 1. Restore user's login-shell PATH
  let shellPaths: string[] = [];
  if (platform === "darwin" || platform === "linux") {
    try {
      const shell = getDefaultShell();
      const output = (
        execFileSync(shell, ["-l", "-c", "echo $PATH"], {
          encoding: "utf-8",
          timeout: 5000,
          env: { ...process.env, HOME: os.homedir() },
        }) as string
      ).trim();
      if (output) {
        shellPaths = output.split(":").filter((p: string) => p.trim());
        log(
          `[AgentRunner] Restored ${shellPaths.length} paths from login shell`,
        );
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logWarn(`[AgentRunner] Could not restore shell PATH: ${message}`);
    }
  } else if (platform === "win32") {
    try {
      const output = (
        execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            "[Environment]::GetEnvironmentVariable('Path', 'User') + ';' + [Environment]::GetEnvironmentVariable('Path', 'Machine')",
          ],
          { encoding: "utf-8", timeout: 5000 },
        ) as string
      ).trim();
      if (output) {
        shellPaths = output.split(";").filter((p: string) => p.trim());
        log(
          `[AgentRunner] Restored ${shellPaths.length} paths from Windows registry`,
        );
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logWarn(`[AgentRunner] Could not restore Windows PATH: ${message}`);
    }
  }

  // 2. bundledDirs was already computed at the top of this function (it is
  // needed in dev mode too).

  // 3. Merge: bundled (highest) → shell → current process, deduplicate
  process.env.PATH = mergePaths(
    bundledDirs,
    shellPaths,
    currentPaths,
    delimiter,
    platform,
  );
  log(
    `[AgentRunner] Enriched process.env.PATH: ${bundledDirs.length} bundled + ${shellPaths.length} shell + ${currentPaths.length} process`,
  );
}

// Shared pi-ai auth storage — created once, reused across sessions.

/**
 * Get shell environment with proper PATH (including node, npm, etc.)
 * GUI apps on macOS don't inherit shell PATH, so we need to extract it
 */

/** 提取 Pi entry 消息的文本内容（fork 物化用）。 */
function extractTextContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (b): b is { type?: string; text?: string } =>
        b !== null && typeof b === "object",
    )
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join(" ")
    .trim();
}

function safeStringify(value: unknown, space = 0): string {
  try {
    return JSON.stringify(value, null, space);
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    return `[Unserializable: ${details}]`;
  }
}

function summarizeMessageForLog(message: unknown): Record<string, unknown> {
  if (!message || typeof message !== "object") {
    return { present: false };
  }

  const typedMessage = message as {
    role?: unknown;
    stopReason?: unknown;
    content?: unknown[];
    usage?: unknown;
  };
  const content = Array.isArray(typedMessage.content)
    ? typedMessage.content
    : [];

  return {
    present: true,
    role: typeof typedMessage.role === "string" ? typedMessage.role : undefined,
    stopReason: typedMessage.stopReason ?? undefined,
    contentBlocks: content.length,
    contentTypes: content.slice(0, 8).map((block) => {
      if (!block || typeof block !== "object") {
        return typeof block;
      }
      const type = (block as { type?: unknown }).type;
      return typeof type === "string" ? type : "unknown";
    }),
    usage: normalizeTokenUsage(typedMessage.usage),
  };
}

interface AgentRunnerOptions {
  sendToRenderer: (event: ServerEvent) => void;
  saveMessage?: (message: Message) => void;
  requestSudoPassword?: (
    sessionId: string,
    toolUseId: string,
    command: string,
  ) => Promise<string | null>;
  /** ask_user 回调；仅主会话注入（子代理在 extension 中过滤该工具）。 */
  requestAskUser?: (
    sessionId: string,
    toolCallId: string,
    questions: AskUserPromptList,
  ) => Promise<AskUserResult>;
  /** Turn finalizer options (for background skill/memory review). */
  turnFinalizer?: TurnFinalizerOptions;
  /** Extra tools to register beyond the standard set. Used by background review. */
  customTools?: ToolDefinition[];
  /** Called when a background subagent completes, so the host can trigger auto-continue. */
  onBackgroundAgentComplete?: (sessionId: string, agentId: string) => void;
  /** 后台终端任务结算后回调（回填 + 续跑）。 */
  onShellTaskSettled?: (sessionId: string, task: ShellTask) => void;
  /** 扩展 newSession/fork 时创建 DeskWand 会话记录（不 enqueue prompt）。 */
  createSessionRecord?: (title: string, cwd?: string) => Session | null;
  /** 对指定会话发起 prompt（扩展 newSession 的 withSession 转发）。 */
  enqueuePromptForSession?: (sessionId: string, prompt: string) => void;
  /** 按 Pi session 文件查找 DeskWand 会话（switchSession 用）。 */
  findSessionByPiFile?: (piFile: string) => Session | null;
  /** 通知 renderer 激活指定会话（switchSession 用）。 */
  activateSession?: (sessionId: string) => void;
  /** 按会话 id 查询基本信息（冷启动手动压缩时从 JSONL 重建 pi session 用）。 */
  getSessionInfo?: (sessionId: string) => Session | null;
  /**
   * 工具开始执行时上报「动过什么」—— `workspace_peers` 的内存活动表数据源。
   * 用 `tool_execution_start` 的 `args`，因为 `trace_steps.tool_input` 在那一刻还是 `{}`。
   */
  recordToolActivity?: (
    sessionId: string,
    toolName: string,
    args: unknown,
  ) => void;
  /**
   * 同工作目录下其他会话的并行活动 —— `workspace_peers` 工具的数据源。
   * 不注入就不注册该工具（后台 review runner 与测试都不需要它）。
   */
  listWorkspacePeers?: (
    selfSessionId: string,
    selfCwd: string,
  ) => WorkspacePeersResult;
}

interface CachedPiSession {
  session: PiAgentSession;
  runtime?: AgentSessionRuntime;
  modelId: string;
  thinkingLevel: string;
  runtimeSignature: string;
  skillsSignature?: string;
  toolsSignature?: string;
  extensionSignature: string;
  ollamaNumCtx?: { value: number };
  /** Extension commands registered via pi.registerCommand (e.g. /subagents-doctor) */
  extensionCommands?: { name: string; description: string }[];
  /** JSONL session file path for persistence across restarts */
  piSessionFile?: string;
  /** 本轮档案（设计 §3.1）。每轮 run() 无条件覆盖，所以不需要清理。 */
  turnProfile?: TurnProfile;
  /** 上一次报给渲染层的「系统提示词 / 工具 / 技能」量级，用来跳过重复上报。 */
  promptParts?: PromptParts;
  /** ModelRuntime this cold-start created (unregister after dispose). */
  createdRuntime?: ModelRuntime;
}

/**
 * AgentRunner - Uses @earendil-works/pi-coding-agent SDK
 *
 * Environment variables should be set before running:
 *   ANTHROPIC_BASE_URL=https://openrouter.ai/api
 *   ANTHROPIC_AUTH_TOKEN=your_openrouter_api_key
 *   ANTHROPIC_API_KEY="" (must be empty)
 */
export class AgentRunner {
  private sendToRenderer: (event: ServerEvent) => void;
  private saveMessage?: (message: Message) => void;
  private onBackgroundAgentComplete?: (
    sessionId: string,
    agentId: string,
  ) => void;
  private _backgroundAgentIds = new Set<string>();
  /** 后台终端任务状态机（按 sessionId 分桶）。 */
  private readonly shellTasks = new BackgroundShellTaskManager({
    onEvent: (task) =>
      this.sendToRenderer({ type: "shellTask.lifecycle", payload: task }),
  });
  /** sessionId → detach hub（toolCallId → 回调）。 */
  private readonly shellDetachHubs = new Map<string, ShellDetachHub>();
  private onShellTaskSettled?: (sessionId: string, task: ShellTask) => void;
  private requestSudoPassword?: (
    sessionId: string,
    toolUseId: string,
    command: string,
  ) => Promise<string | null>;
  private requestAskUser?: (
    sessionId: string,
    toolCallId: string,
    questions: AskUserPromptList,
  ) => Promise<AskUserResult>;
  private pathResolver: PathResolver;
  /** Per-session tool-call guard, refreshed every turn (pi sessions are cached). */
  private readonly toolCallGuards = new Map<string, ToolCallGuard>();
  /** 每个会话一个子代理活动 tap；会话释放时一并销毁。 */
  private subagentTaps = new Map<string, SubagentTap>();
  /** 本会话激活时登记进插件全局列表的条目；必须由我们主动摘掉（见 releaseSubagentSession）。 */
  private subagentRegistryEntries = new Map<string, TapRegistryEntry>();
  private _skillsAdapter?: SkillsAdapter;

  /** 技能来源可后置注入（`SkillsManager` 在 `SessionManager` 之后才建）。 */
  setSkillsAdapter(adapter: SkillsAdapter | undefined): void {
    this._skillsAdapter = adapter;
  }
  private extensionManager?: AgentRuntimeExtensionManager;
  private _browserViewManager: BrowserViewManager | null = null;
  private _browser: Browser | null = null;
  private _browserPage: Page | null = null;
  private _snapshotRefMap: Map<
    string,
    { role: string; name?: string; placeholder?: string; value?: string }
  > | null = null;
  private activeControllers: Map<string, AbortController> = new Map();
  private piSessions: Map<string, CachedPiSession> = new Map();
  private sessionModelRuntimes: Map<string, ModelRuntime> = new Map();
  /** requestId → { text }，steer() 入队成功但尚未被消费的引导（送达确认用）。 */
  private pendingSteerDeliveries: Map<
    string,
    Array<{ requestId: string; text: string }>
  > = new Map();
  /** 每 session 最近一次 queue_update 的 steering 队列长度（送达判定基线）。 */
  private lastSteeringLengths: Map<string, number> = new Map();
  private getSessionInfo: ((sessionId: string) => Session | null) | undefined;
  /** Sessions whose compaction is currently in flight (double-trigger guard). */
  private compactInFlight: Set<string> = new Set();
  /** Cold-start compaction sessions (opened from persisted JSONL), keyed by session id. */
  private coldStartCompactionSessions: Map<string, PiAgentSession> = new Map();
  private piSessionBridge: PiSessionBridge | undefined;
  private createSessionRecord:
    | ((title: string, cwd?: string) => Session | null)
    | undefined;
  private enqueuePromptForSession:
    | ((sessionId: string, prompt: string) => void)
    | undefined;
  private findSessionByPiFile: ((piFile: string) => Session | null) | undefined;
  private activateSession: ((sessionId: string) => void) | undefined;
  private _turnFinalizer: TurnFinalizer | null = null;
  onSessionFileCreated?: (sessionId: string, path: string) => void;
  private _customTools: ToolDefinition[] = [];
  private _recordToolActivity?: (
    sessionId: string,
    toolName: string,
    args: unknown,
  ) => void;
  private _listWorkspacePeers?: (
    selfSessionId: string,
    selfCwd: string,
  ) => WorkspacePeersResult;
  private static readonly MAX_CACHED_SESSIONS = 50;

  // Per-instance caches — invalidated when the underlying config changes.
  private _skillsSetupDone = false;
  private _skillsSetupInProgress = false;

  /**
   * 扩展 newSession/fork 桥接：创建 DeskWand 会话记录 + 关联新 Pi SessionManager。
   * replacedContext 为轻量桥接（只实现 sendUserMessage/sendMessage 转发到新会话，
   * 不借用旧会话的运行时 ctx——SDK 语义：旧 ctx 已失效）。
   */
  private async createDeskWandSessionForExtension(
    cwd: string,
    title?: string,
    piSessionFile?: string,
  ): Promise<{
    sessionId: string;
    piSessionManager: PiSessionManager;
    replacedContext: PiReplacedContext;
  } | null> {
    if (!this.createSessionRecord) return null;
    const session = this.createSessionRecord(title ?? "Extension session", cwd);
    if (!session) return null;
    const userDeskWandDir = this.getAppDeskWandDir();
    const sessionDir = path.join(userDeskWandDir, "pi-sessions", session.id);
    // fork 场景：关联已分叉的 Pi session 文件；否则新建空文件
    const piSessionManager = piSessionFile
      ? PiSessionManager.open(piSessionFile, sessionDir)
      : PiSessionManager.create(cwd, sessionDir);
    if (piSessionFile) {
      this.onSessionFileCreated?.(session.id, piSessionFile);
    }
    const replacedContext: PiReplacedContext = {
      sendUserMessage: async (content: string | unknown[]) => {
        const text =
          typeof content === "string" ? content : JSON.stringify(content);
        this.enqueuePromptForSession?.(session.id, text);
      },
      sendMessage: async (message: {
        content?: string;
        customType?: string;
      }) => {
        const text =
          typeof message.content === "string"
            ? `[${message.customType ?? "extension"}] ${message.content}`
            : JSON.stringify(message);
        this.enqueuePromptForSession?.(session.id, text);
      },
      // 默认 ui 面；bridge 在 withSession 时用 uiAdapter 覆盖
      ui: { setEditorText: () => {} },
    };
    return { sessionId: session.id, piSessionManager, replacedContext };
  }

  /**
   * 物化 Pi branch 消息到 DeskWand 会话数据库（fork 场景）。
   * entries 为 Pi SessionEntry[]；只物化 user/assistant 文本消息。
   */
  private async materializeMessagesForExtension(
    sessionId: string,
    entries: unknown[],
  ): Promise<void> {
    if (!this.saveMessage) return;
    const now = Date.now();
    let seq = 0;
    for (const entry of entries) {
      const e = entry as {
        type?: string;
        message?: { role?: string; content?: unknown };
      };
      if (e.type !== "message" || !e.message) continue;
      const role = e.message.role;
      if (role !== "user" && role !== "assistant") continue;
      const text = extractTextContent(e.message.content);
      if (!text) continue;
      this.saveMessage({
        id: `fork-${sessionId}-${seq++}`,
        sessionId,
        role,
        content: [{ type: "text", text }],
        timestamp: now + seq,
      });
    }
  }

  /**
   * Clear SDK session cache for a session
   * Called when session's cwd changes - SDK sessions are bound to cwd
   */
  clearSdkSession(sessionId: string): void {
    const cached = this.piSessions.get(sessionId);
    const runtime = this.sessionModelRuntimes.get(sessionId);
    if (runtime) {
      unregisterSessionModelRuntime(runtime);
      this.sessionModelRuntimes.delete(sessionId);
    }
    this.toolCallGuards.delete(sessionId);
    if (cached) {
      this.disposeCachedPiSession(cached);
      // 会话关闭/淘汰：解绑扩展 UI（关闭 TUI Modal、清终端输入订阅）
      resetUiState();
      this.piSessions.delete(sessionId);
      this.pendingSteerDeliveries.delete(sessionId);
      this.lastSteeringLengths.delete(sessionId);
      this.releaseSubagentSession(sessionId);
      log("[AgentRunner] Disposing pi session for:", sessionId);
    }
  }

  /**
   * 释放一个会话的子代理资源：退订活动 tap，并从插件的全局 manager 列表里摘掉本会话登记的条目。
   *
   * 为什么必须自己做：补丁把摘除挂在 `session_shutdown`，而 DeskWand 的宿用
   * `createAgentSession` + `session.dispose()`，它**不发** `session_shutdown`
   * （pi-coding-agent/dist/core/agent-session.js:825-837），不管就会随会话数线性泄漏。
   */
  private releaseSubagentSession(sessionId: string): void {
    this.subagentTaps.get(sessionId)?.disposeSession(sessionId);
    this.subagentTaps.delete(sessionId);
    const entry = this.subagentRegistryEntries.get(sessionId);
    if (entry) {
      releaseManagerRegistryEntry(entry);
      this.subagentRegistryEntries.delete(sessionId);
    }
  }

  /**
   * 收尾一个缓存的 pi 会话。
   *
   * 走 `runtime.dispose()`：它先发 `session_shutdown`（内置 MCP 扩展据此关闭该会话的全部
   * 连接 → 子进程 stdin 关闭 → 自行退出），再 `session.dispose()`。因此**它是异步的**，
   * 且 `session.dispose()`（含内部的 `agent.abort()`）会比今天晚 1-3s 生效 —— 调用方都已经把
   * entry 从 map 里摘掉，功能上无影响；不要在这里 await（8 个调用点都是同步上下文）。
   *
   * 「晚 1-3s」已核实无影响：中止路径不依赖 dispose —— `cancel()` 在丢弃会话之前已经
   * 显式调过 `cached.session.abort()`（见本文件 `cancel()`）。
   */
  private disposeCachedPiSession(cached: CachedPiSession): void {
    if (!cached.runtime) {
      // 唯一没有 runtime 的构造点是冷启动压缩的临时会话：它没有 DeskBand 的 inline MCP 扩展
      // （SDK 的默认 loader 仍会加载磁盘扩展），所以没有 MCP 连接要关。
      // 正常路径也留一行日志：将来若有构造点加载了扩展却忘了带 runtime，
      // 这里会把它暴露出来，而不是静默回到「进程不回收」。
      logWarn(
        "[AgentRunner] disposing a cached session without an MCP runtime:",
        cached.session.sessionFile ?? "(no session file)",
      );
      try {
        cached.session.dispose();
      } catch (e) {
        logWarn("[AgentRunner] pi session dispose error:", e);
      }
      return;
    }
    void cached.runtime
      .dispose()
      .catch((e) =>
        logWarn("[AgentRunner] pi session runtime dispose error:", e),
      );
  }

  clearAllSdkSessions(): void {
    for (const sessionId of Array.from(this.piSessions.keys())) {
      this.clearSdkSession(sessionId);
    }
  }

  /**
   * 读某会话的 pi JSONL entries，供 SessionManager.entriesReader 消费。
   * 优先从常驻 cache 拿；否则用 pi_session_file 冷开。无 JSONL 返回 null。
   */
  getSessionEntries(sessionId: string): SessionEntry[] | null {
    const cached = this.piSessions.get(sessionId);
    if (cached?.session?.sessionManager) {
      return cached.session.sessionManager.getEntries();
    }
    const session = this.getSessionInfo?.(sessionId);
    if (session?.piSessionFile) {
      return PiSessionManager.open(session.piSessionFile).getEntries();
    }
    return null;
  }

  /**
   * 从源 JSONL 截断式分叉：复制 root → forkEntryId 路径的消息到新会话 JSONL。
   * 线性化（只保留 message entry，丢 branch/compaction/label 树结构），
   * 与 deskwand 现有 fork 语义一致（截断到指定助手消息）。
   */
  async forkSessionFile(
    sourceFile: string,
    newSessionId: string,
    cwd: string | undefined,
    forkEntryId: string,
  ): Promise<string | null> {
    const source = PiSessionManager.open(sourceFile);
    const branch = source.getBranch(forkEntryId);
    if (branch.length === 0) return null;
    const sessionDir = path.join(
      app.getPath("userData"),
      "pi-sessions",
      newSessionId,
    );
    const target = PiSessionManager.create(
      cwd ?? app.getPath("userData"),
      sessionDir,
      { id: newSessionId },
    );
    for (const entry of branch) {
      if (entry.type !== "message") continue;
      const role = (entry.message as { role?: string }).role;
      if (role === "user" || role === "assistant" || role === "toolResult") {
        target.appendMessage(
          entry.message as unknown as Parameters<
            typeof target.appendMessage
          >[0],
        );
      }
    }
    return target.getSessionFile() ?? null;
  }

  /** 该会话是否正在压缩（回滚期间必须没人在写文件）。 */
  isCompacting(sessionId: string): boolean {
    return this.compactInFlight.has(sessionId);
  }

  /**
   * 原地截断本会话的 JSONL 到 keepEntryId：先释放并**等待** dispose 常驻 pi 会话，
   * 再重写文件。
   *
   * 顺序不能反：`_persist` 是 `appendFileSync(path)` 按路径追加，释放没结束就重写，
   * 迟到的追加（_flushPendingCustomMessages、dispose() 里的 agent.abort()）会带着
   * 已删条目的 parentId 落进新文件、成为新 leaf —— 下一次 getBranch() 会把整段
   * 保留历史静默丢掉。
   */
  async rewindSessionFile(
    sessionId: string,
    file: string,
    keepEntryId: string,
  ): Promise<{ backupPath: string; keptEntries: number }> {
    await this.disposeCachedPiSessionForRewind(sessionId);
    return rewriteSessionFileTo(file, keepEntryId);
  }

  /** clearSdkSession 的 await 版本：同一套清理，但等 dispose 真正结束。 */
  private async disposeCachedPiSessionForRewind(
    sessionId: string,
  ): Promise<void> {
    const cached = this.piSessions.get(sessionId);
    const modelRuntime = this.sessionModelRuntimes.get(sessionId);
    if (modelRuntime) {
      unregisterSessionModelRuntime(modelRuntime);
      this.sessionModelRuntimes.delete(sessionId);
    }
    this.toolCallGuards.delete(sessionId);
    if (!cached) return;
    this.piSessions.delete(sessionId);
    resetUiState();
    this.pendingSteerDeliveries.delete(sessionId);
    this.lastSteeringLengths.delete(sessionId);
    this.releaseSubagentSession(sessionId);

    const dispose = cached.runtime
      ? cached.runtime.dispose()
      : Promise.resolve(cached.session.dispose());
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        dispose,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(t("errors.rewindFailed"))),
            REWIND_DISPOSE_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (error) {
      // 超时/失败也不把它丢在无人回收的状态：让它自己跑完（MCP 子进程要靠它退场），
      // 只吞掉失败，不阻塞回滚的报错
      void dispose.catch(() => {});
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Call after the user installs / removes a skill / plugin so the next query re-links everything. */
  invalidateSkillsSetup(): void {
    this._skillsSetupDone = false;
    this._skillsSetupInProgress = false;
    // Clear all cached pi sessions so they are recreated with fresh
    // extension commands on the next message. Without this, an existing
    // session would reuse its stale ExtensionRunner and never see newly
    // installed plugin commands (e.g. /subagents-doctor).
    this.clearAllSdkSessions();
  }

  /**
   * Return extension commands from all active cached sessions.
   * Only commands from sessions that have gone through createAgentSession
   * are included, so the menu reflects what can actually be intercepted.
   */
  getExtensionCommands(): { name: string; description: string }[] {
    const seen = new Set<string>();
    const result: { name: string; description: string }[] = [];
    for (const cached of this.piSessions.values()) {
      for (const cmd of cached.extensionCommands ?? []) {
        if (seen.has(cmd.name)) continue;
        seen.add(cmd.name);
        result.push(cmd);
      }
    }
    return result;
  }

  // TODO: Credentials should be served via a secure MCP tool or IPC channel,
  // not injected as plaintext into the system prompt. The getCredentialsPrompt()
  // method was removed to eliminate credential leakage risk.

  /**
   * Fallback skill path resolution when SkillsAdapter is not provided.
   */
  private legacySkillPaths(): string[] {
    const paths: string[] = [];
    const builtin = this.getBuiltinSkillsPath();
    if (builtin && fs.existsSync(builtin)) paths.push(builtin);
    const global = this.getRuntimeSkillsDir();
    if (global && fs.existsSync(global)) paths.push(global);
    // 技能密库：Agent 从解密后的目录树读取，目录不存在时跳过。
    const vaultSkills = getVaultSkillsRoot();
    if (fs.existsSync(vaultSkills)) paths.push(vaultSkills);
    return paths;
  }

  private async resolveSkillPaths(): Promise<{
    skillPaths: string[];
    extensionPaths: string[];
  }> {
    const basePaths = this._skillsAdapter
      ? await this._skillsAdapter.getSkillPaths()
      : this.legacySkillPaths();
    const mergedPaths = new Set(
      basePaths.filter((item): item is string =>
        Boolean(item && fs.existsSync(item)),
      ),
    );

    return {
      skillPaths: Array.from(mergedPaths),
      extensionPaths: [], // pi SDK manages extensions via settings.json
    };
  }

  /**
   * Get the built-in skills directory (shipped with the app)
   */
  private getBuiltinSkillsPath(): string {
    // In development, skills are in the project's .deskwand/skills directory
    // In production, they're extracted via extraResources to resources/skills
    const appPath = app.getAppPath();
    const unpackedPath = appPath.replace(/\.asar$/, ".asar.unpacked");

    const possiblePaths = [
      // Development: relative to this file
      path.join(__dirname, "..", "..", "..", ".deskwand", "skills"),
      // Production: extraResources extracts .deskwand/skills → resources/skills
      // This is the preferred production path (real directory, no asar issues)
      path.join(process.resourcesPath || "", "skills"),
      // Legacy: in app.asar.unpacked (for older builds with asarUnpack)
      ...(this.physicalDirExists(path.join(unpackedPath, ".deskwand", "skills"))
        ? [path.join(unpackedPath, ".deskwand", "skills")]
        : []),
      // Last resort: read from inside the asar archive (Electron intercepts this)
      path.join(appPath, ".deskwand", "skills"),
    ];

    for (const p of possiblePaths) {
      if (fs.existsSync(p)) {
        log("[AgentRunner] Found built-in skills at:", p);
        return p;
      }
    }

    logWarn("[AgentRunner] No built-in skills directory found");
    return "";
  }

  /**
   * Check if a directory physically exists on disk, bypassing Electron's
   * asar interception.
   */
  private physicalDirExists(dirPath: string): boolean {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/consistent-type-imports
      const originalFs = require("original-fs") as typeof import("fs");
      return (
        originalFs.existsSync(dirPath) &&
        originalFs.statSync(dirPath).isDirectory()
      );
    } catch {
      return false;
    }
  }

  private getAppDeskWandDir(): string {
    return app.getPath("userData");
  }

  private getRuntimeSkillsDir(): string {
    return path.join(app.getPath("home"), ".deskwand", "skills");
  }

  private getUserDeskWandSkillsDir(): string {
    return path.join(app.getPath("home"), ".deskwand", "skills");
  }

  private getUserVisionImagesDir(): string {
    return path.join(app.getPath("home"), ".deskwand", "vision_images");
  }

  private syncUserSkillsToAppDir(appSkillsDir: string): void {
    const userSkillsDir = this.getUserDeskWandSkillsDir();
    if (!fs.existsSync(userSkillsDir)) {
      return;
    }

    const entries = fs.readdirSync(userSkillsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const sourcePath = path.join(userSkillsDir, entry.name);
      const targetPath = path.join(appSkillsDir, entry.name);

      if (fs.existsSync(targetPath)) {
        try {
          const stat = fs.lstatSync(targetPath);
          if (!stat.isSymbolicLink()) {
            continue;
          }
          fs.unlinkSync(targetPath);
        } catch {
          continue;
        }
      }

      try {
        fs.symlinkSync(sourcePath, targetPath, "dir");
      } catch (err) {
        try {
          this.copyDirectorySync(sourcePath, targetPath);
        } catch (copyErr) {
          logWarn(
            "[AgentRunner] Failed to import user skill:",
            entry.name,
            copyErr,
          );
        }
      }
    }
  }

  private copyDirectorySync(source: string, target: string): void {
    if (!fs.existsSync(target)) {
      fs.mkdirSync(target, { recursive: true });
    }

    const entries = fs.readdirSync(source);
    for (const entry of entries) {
      const sourcePath = path.join(source, entry);
      const targetPath = path.join(target, entry);
      const stat = fs.statSync(sourcePath);

      if (stat.isDirectory()) {
        this.copyDirectorySync(sourcePath, targetPath);
      } else {
        fs.copyFileSync(sourcePath, targetPath);
      }
    }
  }

  constructor(
    options: AgentRunnerOptions,
    pathResolver: PathResolver,
    skillsAdapter?: SkillsAdapter,
    extensionManager?: AgentRuntimeExtensionManager,
    browserViewManager?: BrowserViewManager,
  ) {
    this.sendToRenderer = options.sendToRenderer;
    this.saveMessage = options.saveMessage;
    this.onBackgroundAgentComplete = options.onBackgroundAgentComplete;
    this.onShellTaskSettled = options.onShellTaskSettled;
    this.requestSudoPassword = options.requestSudoPassword;
    this.requestAskUser = options.requestAskUser;
    this.createSessionRecord = options.createSessionRecord;
    this.enqueuePromptForSession = options.enqueuePromptForSession;
    this.findSessionByPiFile = options.findSessionByPiFile;
    this.activateSession = options.activateSession;
    this.getSessionInfo = options.getSessionInfo;
    this.pathResolver = pathResolver;
    this._skillsAdapter = skillsAdapter;
    this.extensionManager = extensionManager;
    this._browserViewManager = browserViewManager ?? null;

    log("[AgentRunner] Initialized with pi-coding-agent SDK");
    log(
      "[AgentRunner] Skills enabled: settingSources=[user, project], Skill tool enabled",
    );
    if (this._browserViewManager) {
      log("[AgentRunner] Internal browser support enabled");
    }
    if (options.turnFinalizer) {
      this._turnFinalizer = new TurnFinalizer(options.turnFinalizer);
      log("[AgentRunner] Turn finalizer (background review) enabled");
    }
    this._customTools = options.customTools || [];
    this._recordToolActivity = options.recordToolActivity;
    this._listWorkspacePeers = options.listWorkspacePeers;
  }

  // ---- browser automation (Playwright over CDP) ----

  private _isRetryableBrowserPageError(error: unknown): boolean {
    const text = toErrorText(error).toLowerCase();
    return (
      text.includes("detached frame") ||
      text.includes("execution context was destroyed") ||
      text.includes("cannot find context") ||
      text.includes("target closed") ||
      text.includes("session closed") ||
      text.includes("most likely because of a navigation")
    );
  }

  private _resetBrowserState(reason: string): void {
    logWarn(`[AgentRunner] Resetting browser automation state: ${reason}`);
    this._browserPage = null;
    this._snapshotRefMap = null;
    if (this._browser) {
      try {
        this._browser.close();
      } catch {
        // Ignore cleanup failures; we'll reconnect on demand.
      }
    }
    this._browser = null;
  }

  private async _isBrowserPageUsable(page: Page): Promise<boolean> {
    if (page.isClosed()) {
      return false;
    }
    try {
      // Probe frame liveness — page.title() will throw if the frame is detached
      await page.title();
      return true;
    } catch (error) {
      if (this._isRetryableBrowserPageError(error)) {
        logWarn(
          `[AgentRunner] Cached browser page became stale: ${toErrorText(error)}`,
        );
        return false;
      }
      throw error;
    }
  }

  private async _withBrowserPage<T>(
    operation: string,
    action: (page: Page) => Promise<T>,
  ): Promise<T> {
    try {
      const page = await this._getOrCreateBrowserPage();
      return await action(page);
    } catch (error) {
      if (!this._isRetryableBrowserPageError(error)) {
        throw error;
      }
      logWarn(
        `[AgentRunner] ${operation} hit stale browser state; retrying once: ${toErrorText(error)}`,
      );
      this._resetBrowserState(`${operation} retry`);
      const page = await this._getOrCreateBrowserPage();
      return await action(page);
    }
  }

  private async _getOrCreateBrowserPage(): Promise<Page> {
    this._browserViewManager?.show();

    if (
      this._browserPage &&
      (await this._isBrowserPageUsable(this._browserPage))
    ) {
      return this._browserPage;
    }
    this._browserPage = null;

    const { chromium } = await import("playwright-core");

    if (!this._browser || !this._browser.isConnected()) {
      this._browser = await chromium.connectOverCDP(
        `http://127.0.0.1:${BROWSER_CDP_PORT}`,
      );
      this._browser.on("disconnected", () => {
        this._browserPage = null;
        this._browser = null;
      });
    }

    const bvm = this._browserViewManager;
    const appUrl = bvm?.getAppWindowUrl() ?? "";
    const pages = this._browser.contexts()[0]?.pages() ?? [];
    const internalPages = pages.filter((p) => {
      const u = p.url();
      if (appUrl && (u === appUrl || u.startsWith(appUrl + "/"))) return false;
      if (u.startsWith("devtools://")) return false;
      if (u.startsWith("chrome-extension://")) return false;
      return true;
    });

    if (internalPages.length === 0) {
      throw new Error(
        "No internal browser page found via CDP. Is the browser panel open?",
      );
    }

    this._browserPage = internalPages[0];
    return this._browserPage;
  }

  // ---- unified locator resolution ----

  /**
   * Resolve a user-supplied selector to a Playwright Locator.
   * Supports: @eN snapshot refs, CSS selectors, visible text.
   */
  private _resolveLocator(page: Page, selector: string): Locator {
    const refMatch = /^@e(\d+)$/.exec(selector);
    if (refMatch && this._snapshotRefMap) {
      const info = this._snapshotRefMap.get(selector);
      if (info) {
        const { role, name, placeholder } = info;
        if (role === "textbox" || role === "searchbox") {
          if (placeholder) return page.getByPlaceholder(placeholder);
          if (name)
            return page.getByRole(role as "textbox" | "searchbox", { name });
        }
        if (role === "button")
          return page.getByRole("button", { name: name || "" });
        if (role === "link")
          return page.getByRole("link", { name: name || "" });
        if (role === "checkbox")
          return page.getByRole("checkbox", { name: name || "" });
        if (role === "radio")
          return page.getByRole("radio", { name: name || "" });
        if (role === "combobox" || role === "listbox")
          return page.getByRole(role as "combobox" | "listbox", {
            name: name || "",
          });
        if (name) return page.getByRole(role as "button", { name });
      }
      throw new Error(
        `Snapshot ref "${selector}" not found in current snapshot. Run internal_browser_snapshot first.`,
      );
    }
    return page.locator(selector);
  }

  private _invalidateSnapshotRefs(): void {
    this._snapshotRefMap = null;
  }

  // ---- internal browser tools ----

  /** Build Playwright-powered browser automation tools. */
  private buildInternalBrowserTools(): ToolDefinition[] {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const td = (t: any): any => t;
    const bvm = this._browserViewManager;
    if (!bvm) return [];

    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;

    const withPage = <T>(
      operation: string,
      action: (page: Page) => Promise<T>,
    ) => self._withBrowserPage(operation, action);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // The "name" shown in snapshot output is the accessible name (derived from
    // label / aria-label / text content), NOT the HTML name attribute. When
    // writing CSS selectors, inspect the real DOM or use @eN refs for targeting.
    function flattenA11y(axNodes: Record<string, any>[]): string[] {
      const lines: string[] = [];
      const refMap = new Map<
        string,
        { role: string; name?: string; placeholder?: string; value?: string }
      >();
      let refIndex = 0;
      const interactiveRoles = new Set([
        "button",
        "link",
        "textbox",
        "searchbox",
        "combobox",
        "listbox",
        "checkbox",
        "radio",
        "switch",
        "tab",
        "menuitem",
        "option",
        "slider",
        "spinbutton",
        "heading",
        "listitem",
      ]);
      const nodeMap = new Map<string, (typeof axNodes)[0]>();
      for (const n of axNodes) {
        nodeMap.set(n.nodeId, n);
      }
      // Find root nodes: nodes whose nodeId is not referenced as childId by any other node
      const childIdSet = new Set(axNodes.flatMap((n) => n.childIds ?? []));
      const rootNodes = axNodes.filter(
        (n) => !n.ignored && !childIdSet.has(n.nodeId),
      );
      const starts =
        rootNodes.length > 0 ? rootNodes : axNodes.filter((n) => !n.ignored);
      function walk(node: (typeof axNodes)[0], depth: number) {
        if (node.ignored) {
          // Still walk children — ignored wrapper may contain interactive nodes
          for (const cid of node.childIds ?? []) {
            const child = nodeMap.get(cid);
            if (child) walk(child, depth);
          }
          return;
        }
        const role = node.role?.value?.toLowerCase() ?? "";
        if (interactiveRoles.has(role)) {
          refIndex++;
          const ref = `@e${refIndex}`;
          const indent = "  ".repeat(depth);
          const parts: string[] = [`${indent}${ref} [${role}`];
          const name = node.name?.value;
          if (name) parts.push(`name="${name}"`);
          const props = node.properties ?? [];
          const getProp = (pn: string) =>
            props.find(
              (p: { name: string; value?: { value?: unknown } }) =>
                p.name === pn,
            )?.value?.value;
          const val = getProp("valuetext") ?? getProp("value");
          if (val !== undefined && val !== "") parts.push(`value="${val}"`);
          const checked = getProp("checked");
          if (checked === "mixed" || checked === "true") parts.push("checked");
          if (getProp("disabled") === "true") parts.push("disabled");
          const placeholder = getProp("placeholder");
          if (placeholder) parts.push(`placeholder="${placeholder}"`);
          lines.push(`${parts.join(" ")}]`);
          refMap.set(ref, {
            role,
            name: name || undefined,
            placeholder: placeholder || undefined,
            value: val || undefined,
          });
        }
        for (const cid of node.childIds ?? []) {
          const child = nodeMap.get(cid);
          if (child) walk(child, depth + (interactiveRoles.has(role) ? 1 : 0));
        }
      }
      for (const root of starts) walk(root, 0);
      self._snapshotRefMap = refMap;
      return lines;
    }

    // ---- tools ----

    const navigate = {
      name: "internal_browser_navigate",
      label: "Navigate page",
      description: "Navigate the current internal browser page to a URL.",
      parameters: Type.Object({
        url: Type.String({ description: "URL to navigate to" }),
      }),
      async execute(
        _tcId: any,
        params: any,
        _signal: any,
        _onUpd: any,
        _ctx: any,
      ) {
        const { url } = params as { url: string };
        self._invalidateSnapshotRefs();
        // file:// must go through main-process loadURL to bypass renderer sandbox
        if (url.startsWith("file://")) {
          bvm.navigate(url);
          return {
            content: [{ type: "text" as const, text: `Navigated to ${url}` }],
          };
        }
        return withPage("internal_browser_navigate", async (page) => {
          await page.goto(url, {
            waitUntil: "domcontentloaded",
            timeout: 30000,
          });
          return {
            content: [
              { type: "text" as const, text: `Navigated to ${page.url()}` },
            ],
          };
        });
      },
    };

    const screenshot = {
      name: "internal_browser_screenshot",
      label: "Take screenshot",
      description: "Take a screenshot of the current internal browser page.",
      parameters: Type.Object({
        fullPage: Type.Optional(
          Type.Boolean({ description: "Capture full scrollable page" }),
        ),
      }),
      async execute(
        _tcId: any,
        params: any,
        _signal: any,
        _onUpd: any,
        _ctx: any,
      ) {
        const { fullPage } = params as { fullPage?: boolean };
        return withPage("internal_browser_screenshot", async (page) => {
          const buf = (await page.screenshot({
            fullPage: fullPage ?? false,
            type: "png",
          })) as Buffer;
          const base64 = buf.toString("base64");
          // Save to disk so vision_describe can read it in the same turn
          const filename = `browser_screenshot_${Date.now()}.png`;
          const visionDir = self.getUserVisionImagesDir();
          fs.mkdirSync(visionDir, { recursive: true });
          const absPath = path.join(visionDir, filename);
          fs.writeFileSync(absPath, buf);
          // Prune old browser screenshots, keep last 20
          try {
            const existing = fs
              .readdirSync(visionDir)
              .filter(
                (f) =>
                  f.startsWith("browser_screenshot_") && f.endsWith(".png"),
              )
              .map((f) => ({
                name: f,
                mtime: fs.statSync(path.join(visionDir, f)).mtimeMs,
              }))
              .sort((a, b) => b.mtime - a.mtime);
            for (const f of existing.slice(20)) {
              fs.unlinkSync(path.join(visionDir, f.name));
            }
          } catch {
            // Non-critical, ignore cleanup errors
          }
          return {
            content: [
              {
                type: "text" as const,
                text: `Screenshot saved (${(buf.length / 1024).toFixed(1)} KB). Use vision_describe(path="${absPath}") to examine it.`,
              },
            ],
            details: {
              openCoworkImages: [{ data: base64, mimeType: "image/png" }],
            },
          };
        });
      },
    };

    const clickTool = {
      name: "internal_browser_click",
      label: "Click element",
      description:
        "Click an element on the page by CSS selector, @eN snapshot ref, or text content.",
      parameters: Type.Object({
        selector: Type.String({
          description:
            "CSS selector, @eN snapshot ref, or visible text to click",
        }),
      }),
      async execute(
        _tcId: any,
        params: any,
        _signal: any,
        _onUpd: any,
        _ctx: any,
      ) {
        const { selector } = params as { selector: string };
        return withPage("internal_browser_click", async (page) => {
          await self._resolveLocator(page, selector).click({ timeout: 5000 });
          return {
            content: [{ type: "text" as const, text: `Clicked "${selector}"` }],
          };
        });
      },
    };

    const fillTool = {
      name: "internal_browser_fill",
      label: "Fill input",
      description:
        "Fill a form field. Clears any existing content then types the text. Works with <input>, <textarea>, <select>, and contenteditable elements.",
      parameters: Type.Object({
        selector: Type.String({
          description: "CSS selector or @eN ref of the input element",
        }),
        text: Type.String({ description: "Text to fill" }),
      }),
      async execute(
        _tcId: any,
        params: any,
        _signal: any,
        _onUpd: any,
        _ctx: any,
      ) {
        const { selector, text } = params as { selector: string; text: string };
        return withPage("internal_browser_fill", async (page) => {
          // Use force:true to skip Playwright's actionability checks.
          // On complex pages (e.g. Baidu), locator.fill() often fails with
          // "not clickable" / "element is not visible" even though the input
          // is perfectly functional. force:true types directly into the element
          // while still dispatching all necessary DOM events (focus, input, change).
          try {
            await self
              ._resolveLocator(page, selector)
              .fill(text, { timeout: 5000, force: true });
          } catch (forceErr) {
            if (self._isRetryableBrowserPageError(forceErr)) {
              throw forceErr; // Stale page — let _withBrowserPage retry
            }
            // force:true also failed — fall back to raw DOM manipulation
            logWarn(
              `[AgentRunner] fill force:true failed, trying DOM fallback: ${toErrorText(forceErr)}`,
            );
            try {
              await page.evaluate(
                ({ sel, txt }: { sel: string; txt: string }) => {
                  let el = document.querySelector(sel) as
                    | HTMLInputElement
                    | HTMLTextAreaElement
                    | HTMLSelectElement
                    | null;
                  if (!el) {
                    // Fuzzy fallback: try to extract name= from a CSS attribute selector
                    const m = sel.match(/\[name=["']([^"']*)["']\]/);
                    if (m) {
                      const all = document.querySelectorAll(
                        "input, textarea, select",
                      );
                      el = (Array.from(all).find(
                        (e) => e.getAttribute("name") === m[1],
                      ) ?? null) as
                        | HTMLInputElement
                        | HTMLTextAreaElement
                        | HTMLSelectElement
                        | null;
                    }
                  }
                  if (!el || !("value" in el))
                    throw new Error(`Cannot fill: ${sel}`);
                  el.focus();
                  el.value = txt;
                  el.dispatchEvent(new Event("input", { bubbles: true }));
                  el.dispatchEvent(new Event("change", { bubbles: true }));
                },
                { sel: selector, txt: text },
              );
            } catch (domErr) {
              logWarn(
                `[AgentRunner] fill DOM fallback also failed: ${toErrorText(domErr)}`,
              );
              throw forceErr; // Re-throw the force:true error
            }
          }
          return {
            content: [
              {
                type: "text" as const,
                text: `Filled "${text}" into "${selector}"`,
              },
            ],
          };
        });
      },
    };

    const scrollTool = {
      name: "internal_browser_scroll",
      label: "Scroll page",
      description:
        "Scroll the page by pixel deltas. Positive dy scrolls down, positive dx scrolls right.",
      parameters: Type.Object({
        dx: Type.Optional(
          Type.Number({ description: "Horizontal delta (default 0)" }),
        ),
        dy: Type.Optional(
          Type.Number({ description: "Vertical delta (default 0)" }),
        ),
      }),
      async execute(
        _tcId: any,
        params: any,
        _signal: any,
        _onUpd: any,
        _ctx: any,
      ) {
        const { dx, dy } = params as { dx?: number; dy?: number };
        return withPage("internal_browser_scroll", async (page) => {
          await page.evaluate(({ x, y }) => window.scrollBy(x ?? 0, y ?? 0), {
            x: dx ?? 0,
            y: dy ?? 0,
          });
          return {
            content: [
              {
                type: "text" as const,
                text: `Scrolled by (${dx ?? 0}, ${dy ?? 0})`,
              },
            ],
          };
        });
      },
    };

    const hoverTool = {
      name: "internal_browser_hover",
      label: "Hover element",
      description: "Hover the mouse over an element.",
      parameters: Type.Object({
        selector: Type.String({
          description: "CSS selector or @eN ref of the element to hover",
        }),
      }),
      async execute(
        _tcId: any,
        params: any,
        _signal: any,
        _onUpd: any,
        _ctx: any,
      ) {
        const { selector } = params as { selector: string };
        return withPage("internal_browser_hover", async (page) => {
          await self._resolveLocator(page, selector).hover({ timeout: 5000 });
          return {
            content: [{ type: "text" as const, text: `Hovered "${selector}"` }],
          };
        });
      },
    };

    const selectTool = {
      name: "internal_browser_select",
      label: "Select option",
      description:
        "Select an option from a <select> dropdown by value or label.",
      parameters: Type.Object({
        selector: Type.String({
          description: "CSS selector or @eN ref of the <select> element",
        }),
        value: Type.String({ description: "Option value or label to select" }),
      }),
      async execute(
        _tcId: any,
        params: any,
        _signal: any,
        _onUpd: any,
        _ctx: any,
      ) {
        const { selector, value } = params as {
          selector: string;
          value: string;
        };
        return withPage("internal_browser_select", async (page) => {
          try {
            await self
              ._resolveLocator(page, selector)
              .selectOption(value, { timeout: 5000 });
          } catch (err) {
            if (!self._isRetryableBrowserPageError(err)) {
              // DOM fallback for custom select widgets (Bootstrap, React, etc.)
              // that don't respond to native selectOption()
              logWarn(
                `[AgentRunner] select locator failed, trying DOM fallback: ${toErrorText(err)}`,
              );
              try {
                await page.evaluate(
                  ({ sel, val }: { sel: string; val: string }) => {
                    const el = document.querySelector(
                      sel,
                    ) as HTMLSelectElement | null;
                    if (!el || el.tagName !== "SELECT")
                      throw new Error(`Not a <select>: ${sel}`);
                    // Match by option value first, then by label text (exact, trimmed).
                    // Playwright's selectOption(label) can match imprecisely when
                    // multiple options share substrings.
                    const options = Array.from(el.options);
                    let target = options.find((o) => o.value === val);
                    if (!target)
                      target = options.find(
                        (o) => o.text.trim() === val.trim(),
                      );
                    if (target) {
                      el.value = target.value;
                      el.dispatchEvent(new Event("input", { bubbles: true }));
                      el.dispatchEvent(new Event("change", { bubbles: true }));
                    } else {
                      throw new Error(
                        `Option "${val}" not found in <select> ${sel} (checked by value and label)`,
                      );
                    }
                  },
                  { sel: selector, val: value },
                );
              } catch (domErr) {
                logWarn(
                  `[AgentRunner] select DOM fallback also failed: ${toErrorText(domErr)}`,
                );
                throw err;
              }
            } else {
              throw err;
            }
          }
          return {
            content: [
              {
                type: "text" as const,
                text: `Selected "${value}" in "${selector}"`,
              },
            ],
          };
        });
      },
    };

    const pressTool = {
      name: "internal_browser_press",
      label: "Press key",
      description:
        "Press a keyboard key. Use for Enter, Escape, Tab, Backspace, arrow keys, or combos like Control+A.",
      parameters: Type.Object({
        key: Type.String({
          description:
            "Key to press (e.g. Enter, Escape, Tab, ArrowDown, Control+A)",
        }),
      }),
      async execute(
        _tcId: any,
        params: any,
        _signal: any,
        _onUpd: any,
        _ctx: any,
      ) {
        const { key } = params as { key: string };
        return withPage("internal_browser_press", async (page) => {
          await page.keyboard.press(
            key as Parameters<typeof page.keyboard.press>[0],
          );
          return {
            content: [{ type: "text" as const, text: `Pressed "${key}"` }],
          };
        });
      },
    };

    const snapshotTool = {
      name: "internal_browser_snapshot",
      label: "Take text snapshot",
      description:
        "Capture an accessibility text snapshot of the current page. Returns interactive elements as @eN [role] references. @eN refs can be used in subsequent click, fill, hover, and select calls within the same page. Note: the 'name' shown is the accessible name (derived from label/aria-label/text), not the HTML name attribute.",
      parameters: Type.Object({}),
      async execute(
        _tcId: any,
        _params: any,
        _signal: any,
        _onUpd: any,
        _ctx: any,
      ) {
        return withPage("internal_browser_snapshot", async (page) => {
          const cdp = await page.context().newCDPSession(page);
          try {
            await cdp.send("Accessibility.enable");
            const { nodes } = await cdp.send("Accessibility.getFullAXTree");
            const lines = flattenA11y(nodes);
            const text =
              lines.length > 0
                ? lines.join("\n").substring(0, 15000)
                : "(no interactive elements found)";
            return { content: [{ type: "text" as const, text }] };
          } finally {
            await cdp.detach().catch(() => {});
          }
        });
      },
    };

    const evaluateTool = {
      name: "internal_browser_evaluate",
      label: "Evaluate JavaScript",
      description: "Execute JavaScript in the context of the current page.",
      parameters: Type.Object({
        script: Type.String({ description: "JavaScript code to execute" }),
      }),
      async execute(
        _tcId: any,
        params: any,
        _signal: any,
        _onUpd: any,
        _ctx: any,
      ) {
        const { script } = params as { script: string };
        return withPage("internal_browser_evaluate", async (page) => {
          const result = await page.evaluate(script);
          const text =
            typeof result === "string"
              ? result
              : result === undefined
                ? "(no return value)"
                : JSON.stringify(result);
          return {
            content: [
              {
                type: "text" as const,
                text,
              },
            ],
          };
        });
      },
    };

    const waitForTool = {
      name: "internal_browser_wait_for",
      label: "Wait for element",
      description:
        "Wait for text, a CSS selector, network idle, or a URL pattern.",
      parameters: Type.Object({
        text: Type.Optional(Type.String({ description: "Text to wait for" })),
        selector: Type.Optional(
          Type.String({ description: "CSS selector to wait for" }),
        ),
        timeout: Type.Optional(
          Type.Integer({ description: "Max wait time in ms (default 10000)" }),
        ),
        state: Type.Optional(
          Type.String({ description: "Wait state: 'networkidle' or 'load'" }),
        ),
        url: Type.Optional(
          Type.String({
            description:
              "URL glob pattern to wait for (e.g. **/dashboard). Note: triggers only on navigation; the current URL is checked first — if it already matches the wait returns immediately.",
          }),
        ),
      }),
      async execute(
        _tcId: any,
        params: any,
        _signal: any,
        _onUpd: any,
        _ctx: any,
      ) {
        const { text, selector, timeout, state, url } = params as {
          text?: string;
          selector?: string;
          timeout?: number;
          state?: string;
          url?: string;
        };
        return withPage("internal_browser_wait_for", async (page) => {
          const ms = timeout ?? 10000;
          if (state === "networkidle") {
            await page.waitForLoadState("networkidle", { timeout: ms });
          } else if (state === "load") {
            await page.waitForLoadState("load", { timeout: ms });
          } else if (url) {
            const urlRe = new RegExp(
              "^" +
                url
                  .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
                  .replace(/\*\*/g, ".*")
                  .replace(/\*/g, "[^/]*") +
                "$",
            );
            if (!urlRe.test(page.url())) {
              await page.waitForURL((u) => urlRe.test(u.toString()), {
                timeout: ms,
              });
            }
          } else if (selector) {
            await page.locator(selector).waitFor({ timeout: ms });
          } else if (text) {
            await page.getByText(text).first().waitFor({ timeout: ms });
          }
          const what = url
            ? `URL pattern "${url}"`
            : state
              ? `state "${state}"`
              : selector
                ? `selector "${selector}"`
                : `text "${text}"`;
          return {
            content: [
              { type: "text" as const, text: `Wait satisfied for ${what}` },
            ],
          };
        });
      },
    };

    const getStateTool = {
      name: "internal_browser_get_state",
      label: "Get page state",
      description: "Get the current page URL and title.",
      parameters: Type.Object({}),
      async execute(
        _tcId: any,
        _params: any,
        _signal: any,
        _onUpd: any,
        _ctx: any,
      ) {
        return withPage("internal_browser_get_state", async (page) => {
          const [url, title] = await Promise.all([page.url(), page.title()]);
          return {
            content: [
              { type: "text" as const, text: JSON.stringify({ url, title }) },
            ],
          };
        });
      },
    };

    return codemodeOnly([
      td(navigate),
      td(screenshot),
      td(clickTool),
      td(fillTool),
      td(scrollTool),
      td(hoverTool),
      td(selectTool),
      td(pressTool),
      td(snapshotTool),
      td(evaluateTool),
      td(waitForTool),
      td(getStateTool),
    ]);
  }
  /**
   * Wrap the bash tool in the coding tools array to intercept sudo commands.
   * A plain leading `sudo <command>` prompts the user for a password and runs with
   * `-S` so sudo reads it from the stdin pipe; anything else is passed through or
   * refused (see ./sudo-command).
   */
  private wrapBashToolForSudo(
    tools: ToolDefinition[],
    sessionId: string,
    effectiveCwd: string,
  ): ToolDefinition[] {
    if (!this.requestSudoPassword) return tools;

    const requestSudoPassword = this.requestSudoPassword;

    return tools.map((tool) => {
      if (tool.name !== "bash") return tool;

      const originalExecute = tool.execute;
      return {
        ...tool,
        execute: async (
          toolCallId: string,
          params: { command: string; timeout?: number },
          signal: AbortSignal | undefined,
          onUpdate: ((update: unknown) => void) | undefined,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ctx: any,
        ) => {
          const command = params.command;
          const plan = planSudoCommand(command);

          if (plan.disposition === "refuse") {
            log("[AgentRunner] Sudo command refused:", command, plan.refusal);
            return {
              content: [{ type: "text" as const, text: plan.refusal ?? "" }],
              details: undefined as unknown,
            };
          }

          if (plan.disposition !== "inject") {
            // "none": no sudo here; "passthrough": sudo present but nothing needs a
            // password (sudo -n, credential-cache maintenance, timestamp-only).
            return originalExecute(toolCallId, params, signal, onUpdate, ctx);
          }

          log("[AgentRunner] Sudo command detected, requesting password");
          const password = await requestSudoPassword(
            sessionId,
            toolCallId,
            command,
          );

          if (!password) {
            log("[AgentRunner] Sudo password cancelled by user");
            return {
              content: [
                {
                  type: "text" as const,
                  text: "Command cancelled: user denied sudo password. Do not retry; ask the user how to proceed.",
                },
              ],
              details: undefined as unknown,
            };
          }

          // plan.command already carries `-S` (plus `-p ''` unless the caller set a
          // prompt), so sudo reads the password from the stdin pipe below instead of
          // the terminal. The password never reaches argv or the environment.
          log(
            "[AgentRunner] Executing sudo command with password injection (via stdin pipe)",
          );
          try {
            const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
            const shellArgs =
              process.platform === "win32"
                ? ["/c", plan.command]
                : ["-c", plan.command];
            // 上游包装把 timeout 抬到了后台上限（1800s）；这条路不经 pi 的超时
            // 机制，必须自己折回前台语义，否则一条交互式命令能挂住整轮半小时。
            const timeoutMs = foregroundSecondsFor(params.timeout) * 1000;
            const result = await new Promise<{
              output: string;
              exitCode: number | null;
            }>((resolve, reject) => {
              const child = spawn(shell, shellArgs, {
                stdio: ["pipe", "pipe", "pipe"],
                cwd: effectiveCwd,
              });
              let stdout = "";
              let stderr = "";
              const timer = setTimeout(() => {
                child.kill("SIGKILL");
                reject(
                  new Error(`Sudo command timed out after ${timeoutMs}ms`),
                );
              }, timeoutMs);
              // 本轮被中止（Esc / 取消后台任务）时也要把子进程带走，
              // 否则它会在后台活到 pid 自己退出。
              const onAbort = () => {
                child.kill("SIGKILL");
              };
              if (signal) {
                if (signal.aborted) onAbort();
                else signal.addEventListener("abort", onAbort, { once: true });
              }
              child.stdout.on("data", (chunk: Buffer) => {
                stdout += chunk.toString();
              });
              child.stderr.on("data", (chunk: Buffer) => {
                stderr += chunk.toString();
              });
              child.on("error", (err) => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                reject(err);
              });
              child.on("close", (code) => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                resolve({ output: stdout + stderr, exitCode: code });
              });
              child.stdin.write(password + "\n");
              child.stdin.end();
            });
            if (isSudoAuthFailure(result.exitCode, result.output)) {
              log(
                "[AgentRunner] Sudo authentication failed; not retrying, handing off to the user",
              );
              return {
                content: [
                  { type: "text" as const, text: SUDO_AUTH_FAILURE_TEXT },
                ],
                details: undefined as unknown,
              };
            }

            const cleaned = sanitizeSudoOutput(result.output);
            return {
              content: [
                { type: "text" as const, text: cleaned || "(no output)" },
              ],
              details: undefined as unknown,
            };
          } catch (sudoErr) {
            logError("[AgentRunner] Sudo command failed:", sudoErr);
            throw sudoErr instanceof Error
              ? sudoErr
              : new Error(String(sudoErr));
          }
        },
      } as ToolDefinition;
    });
  }

  /**
   * Wrap the bash tool to inject a default timeout when the model omits one.
   * The pi-coding-agent SDK's bash tool has no default timeout, which means
   * commands can run indefinitely if the model doesn't specify a timeout.
   */
  private static wrapBashToolWithDefaultTimeout(
    tools: ToolDefinition[],
  ): ToolDefinition[] {
    const DEFAULT_BASH_TIMEOUT_SECONDS = 120;

    return tools.map((tool) => {
      if (tool.name !== "bash") return tool;

      const originalExecute = tool.execute;
      return {
        ...tool,
        execute: async (
          toolCallId: string,
          params: { command: string; timeout?: number },
          signal: AbortSignal | undefined,
          onUpdate: ((update: unknown) => void) | undefined,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ctx: any,
        ) => {
          const effectiveParams =
            params.timeout != null
              ? params
              : { ...params, timeout: DEFAULT_BASH_TIMEOUT_SECONDS };
          return originalExecute(
            toolCallId,
            effectiveParams,
            signal,
            onUpdate,
            ctx,
          );
        },
      } as ToolDefinition;
    });
  }

  async run(
    session: Session,
    prompt: string,
    existingMessages: Message[],
    turnId?: string,
    piSessionFile?: string | null,
    autoGenerated?: boolean,
    turnProfile?: TurnProfileName,
    /** 本轮说话人情感（语音轮才有）。 */
    turnEmotion?: EmotionSignal,
  ): Promise<AgentTurnOutcome> {
    const runStartTime = Date.now();
    logCtx("[AgentRunner] run() started");

    // 本轮任务的最终结果判据：桌宠只认明确的成功／失败／取消，绝不按
    // “没抛错”推断成功。声明在 try 之前，catch 里也要写它。
    const outcomeTracker = new TurnOutcomeTracker();

    const controller = new AbortController();
    // 每个 turn 都会走 run()，而 pi session 是缓存的、后台子代理跨 turn 存活：
    // tap 必须按会话复用。每次新建会遗弃上一个 tap 的未退订订阅，并让建会话时
    // 注册的 subagents:completed/failed 监听（其闭包指向首次创建的 tap）对不上号。
    let subagentTap = this.subagentTaps.get(session.id);
    if (!subagentTap) {
      subagentTap = createSubagentTap({
        send: (activity) =>
          this.sendToRenderer({ type: "subagent.activity", payload: activity }),
      });
      this.subagentTaps.set(session.id, subagentTap);
    }
    try {
      // SDK 会在同一 AbortSignal 上挂载较多监听器，放开上限避免无意义告警干扰排错。
      setMaxListeners(0, controller.signal);
    } catch {
      // 旧运行时不支持 EventTarget 调整监听上限时忽略即可。
    }
    this.activeControllers.set(session.id, controller);

    // Sandbox isolation state (defined outside try for finally access)
    let sandboxPath: string | null = null;
    let useSandboxIsolation = false;

    // Helper to convert real sandbox paths back to virtual workspace paths in output
    // Cache the compiled regex to avoid recompilation on every call
    let sandboxPathRegex: RegExp | null = null;
    const sanitizeOutputPaths = (content: string): string => {
      if (!sandboxPath || !useSandboxIsolation) return content;
      if (!sandboxPathRegex) {
        sandboxPathRegex = new RegExp(
          sandboxPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
          "g",
        );
      }
      // Replace real sandbox path with virtual workspace path
      return content.replace(sandboxPathRegex, VIRTUAL_WORKSPACE_PATH);
    };

    const thinkingStepId = uuidv4();
    let turnCompletedNormally = false;

    try {
      this.pathResolver.registerSession(session.id, session.mountedPaths);
      logTiming("pathResolver.registerSession", runStartTime);

      // Note: User message is now added by the frontend immediately for better UX
      // No need to send it again from backend

      // Send initial thinking trace
      this.sendTraceStep(session.id, {
        id: thinkingStepId,
        type: "thinking",
        status: "running",
        title: "Processing request...",
        timestamp: Date.now(),
      });
      logTiming("sendTraceStep (thinking)", runStartTime);

      // Use session's cwd - each session has its own working directory
      const workingDir = session.cwd || undefined;
      logCtx("[AgentRunner] Working directory:", workingDir || "(none)");

      // Initialize sandbox sync if WSL mode is active
      const sandbox = getSandboxAdapter();

      if (sandbox.isWSL && sandbox.wslStatus?.distro && workingDir) {
        log("[AgentRunner] WSL mode active, initializing sandbox sync...");

        // Only show sync UI for new sessions (first message)
        const isNewSession = !SandboxSync.hasSession(session.id);

        if (isNewSession) {
          // Notify UI: syncing files (only for new sessions)
          this.sendToRenderer({
            type: "sandbox.sync",
            payload: {
              sessionId: session.id,
              phase: "syncing_files",
              message: "Syncing files to sandbox...",
              detail: "Copying project files to isolated WSL environment",
            },
          });
        }

        const syncResult = await SandboxSync.initSync(
          workingDir,
          session.id,
          sandbox.wslStatus.distro,
        );

        if (syncResult.success) {
          sandboxPath = syncResult.sandboxPath;
          useSandboxIsolation = true;
          log(`[AgentRunner] Sandbox initialized: ${sandboxPath}`);
          log(
            `[AgentRunner]   Files: ${syncResult.fileCount}, Size: ${syncResult.totalSize} bytes`,
          );

          if (isNewSession) {
            // Update UI with file count (only for new sessions)
            this.sendToRenderer({
              type: "sandbox.sync",
              payload: {
                sessionId: session.id,
                phase: "syncing_skills",
                message: "Configuring skills...",
                detail: "Copying built-in skills to sandbox",
                fileCount: syncResult.fileCount,
                totalSize: syncResult.totalSize,
              },
            });
          }

          // Copy skills to sandbox ~/.deskwand/skills/
          const builtinSkillsPath = this.getBuiltinSkillsPath();
          try {
            const distro = sandbox.wslStatus!.distro!;
            const sandboxSkillsPath = `${sandboxPath}/.deskwand/skills`;

            // Create .deskwand/skills directory in sandbox
            execFileSync(
              "wsl",
              ["-d", distro, "-e", "mkdir", "-p", sandboxSkillsPath],
              {
                encoding: "utf-8",
                timeout: 10000,
              },
            );

            if (builtinSkillsPath && fs.existsSync(builtinSkillsPath)) {
              // Use rsync via execFileSync with array args to avoid shell injection
              const wslSourcePath = pathConverter.toWSL(builtinSkillsPath);
              log(
                `[AgentRunner] Copying skills with rsync: ${wslSourcePath}/ -> ${sandboxSkillsPath}/`,
              );

              execFileSync(
                "wsl",
                [
                  "-d",
                  distro,
                  "-e",
                  "rsync",
                  "-av",
                  wslSourcePath + "/",
                  sandboxSkillsPath + "/",
                ],
                {
                  encoding: "utf-8",
                  timeout: 120000, // 2 min timeout for large skill directories
                },
              );
            }

            const appSkillsDir = this.getRuntimeSkillsDir();
            if (!fs.existsSync(appSkillsDir)) {
              fs.mkdirSync(appSkillsDir, { recursive: true });
            }
            this.syncUserSkillsToAppDir(appSkillsDir);

            if (fs.existsSync(appSkillsDir)) {
              const wslSourcePath = pathConverter.toWSL(appSkillsDir);
              log(
                `[AgentRunner] Copying app skills with rsync: ${wslSourcePath}/ -> ${sandboxSkillsPath}/`,
              );

              execFileSync(
                "wsl",
                [
                  "-d",
                  distro,
                  "-e",
                  "rsync",
                  "-avL",
                  wslSourcePath + "/",
                  sandboxSkillsPath + "/",
                ],
                {
                  encoding: "utf-8",
                  timeout: 120000, // 2 min timeout for large skill directories
                },
              );
            }

            // List copied skills for verification
            const copiedSkills = execFileSync(
              "wsl",
              ["-d", distro, "-e", "ls", sandboxSkillsPath],
              {
                encoding: "utf-8",
                timeout: 10000,
              },
            )
              .trim()
              .split(/\r?\n/)
              .filter(Boolean);

            log(`[AgentRunner] Skills copied to sandbox: ${sandboxSkillsPath}`);
            log(`[AgentRunner]   Skills: ${copiedSkills.join(", ")}`);
          } catch (error) {
            logError("[AgentRunner] Failed to copy skills to sandbox:", error);
          }

          if (isNewSession) {
            // Notify UI: sync complete (only for new sessions)
            this.sendToRenderer({
              type: "sandbox.sync",
              payload: {
                sessionId: session.id,
                phase: "ready",
                message: "Sandbox ready",
                detail: `Synced ${syncResult.fileCount} files`,
                fileCount: syncResult.fileCount,
                totalSize: syncResult.totalSize,
              },
            });
          }
        } else {
          logError("[AgentRunner] Sandbox sync failed:", syncResult.error);
          log("[AgentRunner] Falling back to /mnt/ access (less secure)");

          if (isNewSession) {
            // Notify UI: error (only for new sessions)
            this.sendToRenderer({
              type: "sandbox.sync",
              payload: {
                sessionId: session.id,
                phase: "error",
                message:
                  "Sandbox file sync failed, falling back to direct access mode",
                detail: "Falling back to direct access mode (less secure)",
              },
            });
          }
        }
      }

      // Initialize sandbox sync if Lima mode is active
      if (sandbox.isLima && sandbox.limaStatus?.instanceRunning && workingDir) {
        log("[AgentRunner] Lima mode active, initializing sandbox sync...");

        const { LimaSync } = await import("../sandbox/lima-sync");

        // Only show sync UI for new sessions (first message)
        const isNewLimaSession = !LimaSync.hasSession(session.id);

        if (isNewLimaSession) {
          // Notify UI: syncing files (only for new sessions)
          this.sendToRenderer({
            type: "sandbox.sync",
            payload: {
              sessionId: session.id,
              phase: "syncing_files",
              message: "Syncing files to sandbox...",
              detail: "Copying project files to isolated Lima environment",
            },
          });
        }

        const syncResult = await LimaSync.initSync(workingDir, session.id);

        if (syncResult.success) {
          sandboxPath = syncResult.sandboxPath;
          useSandboxIsolation = true;
          log(`[AgentRunner] Sandbox initialized: ${sandboxPath}`);
          log(
            `[AgentRunner]   Files: ${syncResult.fileCount}, Size: ${syncResult.totalSize} bytes`,
          );

          if (isNewLimaSession) {
            // Update UI with file count (only for new sessions)
            this.sendToRenderer({
              type: "sandbox.sync",
              payload: {
                sessionId: session.id,
                phase: "syncing_skills",
                message: "Configuring skills...",
                detail: "Copying built-in skills to sandbox",
                fileCount: syncResult.fileCount,
                totalSize: syncResult.totalSize,
              },
            });
          }

          // Copy skills to sandbox ~/.deskwand/skills/
          const builtinSkillsPath = this.getBuiltinSkillsPath();
          try {
            const sandboxSkillsPath = `${sandboxPath}/.deskwand/skills`;

            // Create .deskwand/skills directory in sandbox
            execFileSync(
              "limactl",
              [
                "shell",
                "deskwand-sandbox",
                "--",
                "mkdir",
                "-p",
                sandboxSkillsPath,
              ],
              {
                encoding: "utf-8",
                timeout: 10000,
              },
            );

            if (builtinSkillsPath && fs.existsSync(builtinSkillsPath)) {
              // Use rsync via execFileSync with array args to avoid shell injection
              // Lima mounts /Users directly, so paths are the same
              log(
                `[AgentRunner] Copying skills with rsync: ${builtinSkillsPath}/ -> ${sandboxSkillsPath}/`,
              );

              execFileSync(
                "limactl",
                [
                  "shell",
                  "deskwand-sandbox",
                  "--",
                  "rsync",
                  "-av",
                  builtinSkillsPath + "/",
                  sandboxSkillsPath + "/",
                ],
                {
                  encoding: "utf-8",
                  timeout: 120000, // 2 min timeout for large skill directories
                },
              );
            }

            const appSkillsDir = this.getRuntimeSkillsDir();
            if (!fs.existsSync(appSkillsDir)) {
              fs.mkdirSync(appSkillsDir, { recursive: true });
            }
            this.syncUserSkillsToAppDir(appSkillsDir);

            if (fs.existsSync(appSkillsDir)) {
              log(
                `[AgentRunner] Copying app skills with rsync: ${appSkillsDir}/ -> ${sandboxSkillsPath}/`,
              );

              execFileSync(
                "limactl",
                [
                  "shell",
                  "deskwand-sandbox",
                  "--",
                  "rsync",
                  "-avL",
                  appSkillsDir + "/",
                  sandboxSkillsPath + "/",
                ],
                {
                  encoding: "utf-8",
                  timeout: 120000, // 2 min timeout for large skill directories
                },
              );
            }

            // List copied skills for verification
            const copiedSkills = execFileSync(
              "limactl",
              ["shell", "deskwand-sandbox", "--", "ls", sandboxSkillsPath],
              {
                encoding: "utf-8",
                timeout: 10000,
              },
            )
              .trim()
              .split(/\r?\n/)
              .filter(Boolean);

            log(`[AgentRunner] Skills copied to sandbox: ${sandboxSkillsPath}`);
            log(`[AgentRunner]   Skills: ${copiedSkills.join(", ")}`);
          } catch (error) {
            logError("[AgentRunner] Failed to copy skills to sandbox:", error);
          }

          if (isNewLimaSession) {
            // Notify UI: sync complete (only for new sessions)
            this.sendToRenderer({
              type: "sandbox.sync",
              payload: {
                sessionId: session.id,
                phase: "ready",
                message: "Sandbox ready",
                detail: `Synced ${syncResult.fileCount} files`,
                fileCount: syncResult.fileCount,
                totalSize: syncResult.totalSize,
              },
            });
          }
        } else {
          logError("[AgentRunner] Sandbox sync failed:", syncResult.error);
          log("[AgentRunner] Falling back to direct access (less secure)");

          if (isNewLimaSession) {
            // Notify UI: error (only for new sessions)
            this.sendToRenderer({
              type: "sandbox.sync",
              payload: {
                sessionId: session.id,
                phase: "error",
                message:
                  "Sandbox file sync failed, falling back to direct access mode",
                detail: "Falling back to direct access mode (less secure)",
              },
            });
          }
        }
      }

      // Check if current user message includes images
      const lastUserMessage =
        existingMessages.length > 0
          ? existingMessages[existingMessages.length - 1]
          : null;

      logCtx("[AgentRunner] Total messages:", existingMessages.length);

      const hasImages = messageHasImages(
        lastUserMessage?.content ?? [],
        session.cwd || app.getPath("userData"),
      );
      if (hasImages) {
        log("[AgentRunner] User message contains images");
      }

      logTiming("before pi-ai model resolution", runStartTime);

      const resolvedRuntime = await modelResolutionService.resolve({
        sessionProviderProfileKey: session.providerProfileKey,
        sessionModel: session.model,
        appConfig: configStore.getAll(),
      });
      const runtimeConfig = {
        provider: resolvedRuntime.providerType,
        customProtocol: resolvedRuntime.customProtocol,
        apiKey: resolvedRuntime.apiKey,
        baseUrl: resolvedRuntime.baseUrl,
        model: resolvedRuntime.modelId,
        contextWindow: resolvedRuntime.contextWindow,
        maxTokens: resolvedRuntime.maxTokens,
      };
      const provider = resolvedRuntime.providerType || "anthropic";
      const piModel = resolvedRuntime.piModel;

      logCtx(
        "[AgentRunner] Model resolution trace:",
        JSON.stringify(resolvedRuntime.trace),
      );
      if (resolvedRuntime.trace.piModelSource === "synthetic") {
        logCtxWarn(
          "[AgentRunner] Model not in pi-ai registry, using synthetic model:",
          resolvedRuntime.modelId,
          "→",
          piModel.api,
        );
      }
      logCtx(
        "[AgentRunner] Resolved pi-ai model:",
        piModel.provider,
        piModel.id,
      );

      // Send context window info to renderer for UI display
      this.sendToRenderer({
        type: "session.contextInfo",
        payload: {
          sessionId: session.id,
          contextWindow: piModel.contextWindow || 128000,
        },
      });

      const modelRuntime = await getOrCreateSessionRuntime(
        this.sessionModelRuntimes,
        session.id,
        async () => {
          const runtime = await createSessionModelRuntime(getAuthPath());
          registerSessionModelRuntime(runtime);
          return runtime;
        },
      );
      const apiKey = runtimeConfig.apiKey?.trim();
      if (apiKey && provider !== "oauth") {
        const piProvider = provider === "custom" ? piModel.provider : provider;
        await modelRuntime.setRuntimeApiKey(piProvider, apiKey);
        if (piModel.provider !== piProvider) {
          await modelRuntime.setRuntimeApiKey(piModel.provider, apiKey);
          log(
            "[AgentRunner] Set runtime API key for model provider:",
            piModel.provider,
          );
        }
        log(
          "[AgentRunner] Set runtime API key for config provider:",
          piProvider,
        );
      } else if (provider === "oauth") {
        log("[AgentRunner] OAuth authentication delegated to ModelRuntime");
      } else if (provider === "ollama") {
        log(
          "[AgentRunner] Ollama configured without explicit API key; relying on OpenAI-compatible placeholder/env auth path",
          safeStringify({
            provider,
            modelProvider: piModel.provider,
            modelId: piModel.id,
            baseUrl: piModel.baseUrl || runtimeConfig.baseUrl || "",
          }),
        );
      } else {
        logWarn("[AgentRunner] No API key configured for provider:", provider);
      }

      // baseUrl is now embedded in the model object via resolvePiModel()
      logCtx(
        "[AgentRunner] Model baseUrl:",
        piModel.baseUrl,
        "api:",
        piModel.api,
      );

      logTiming("after pi-ai model resolution", runStartTime);

      // pi-coding-agent handles path sandboxing via its own tools
      // session.cwd is always set (createSession), so workingDir is always
      // a valid path; fall back to userData as a safe default instead of
      // process.cwd() which can be '/' in packaged macOS builds.
      const effectiveCwd =
        useSandboxIsolation && sandboxPath
          ? sandboxPath
          : workingDir || app.getPath("userData");

      // Use app-specific DeskWand config directory to avoid conflicts with user settings
      // SDK uses DeskWand_CONFIG_DIR to locate skills
      const userDeskWandDir = this.getAppDeskWandDir();

      // Skills directory setup: only run on the first query per runner instance.
      // Symlinks and directories are stable across queries; re-running every time
      // wastes ~10-30 syscalls per query for no benefit. Call invalidateSkillsSetup()
      // to force a re-run after the user installs or removes a skill.
      if (!this._skillsSetupDone && !this._skillsSetupInProgress) {
        this._skillsSetupInProgress = true;
        try {
          // Ensure app DeskWand config directory exists
          if (!fs.existsSync(userDeskWandDir)) {
            fs.mkdirSync(userDeskWandDir, { recursive: true });
          }

          // Ensure app DeskWand skills directory exists
          const appSkillsDir = this.getRuntimeSkillsDir();
          if (!fs.existsSync(appSkillsDir)) {
            fs.mkdirSync(appSkillsDir, { recursive: true });
          }

          // Copy built-in skills to app DeskWand skills directory if they don't exist
          const builtinSkillsPath = this.getBuiltinSkillsPath();

          // Retire skills that earlier releases shipped. Runs before the sync
          // loop below so a stale link never reaches skills-manager. Needs the
          // built-in dir to tell our own symlinks from the user's.
          if (builtinSkillsPath && fs.existsSync(builtinSkillsPath)) {
            try {
              const report = cleanupRetiredSkillLinks({
                skillsDir: appSkillsDir,
                builtinSkillsDir: builtinSkillsPath,
                retiredNames: RETIRED_SKILL_NAMES,
              });
              if (report.removed.length > 0) {
                log(
                  `[AgentRunner] Removed retired built-in skills: ${report.removed.join(", ")}`,
                );
              }
              for (const kept of report.kept) {
                logWarn(
                  `[AgentRunner] Retired skill not removed (user-owned, left alone): ${kept}`,
                );
              }
            } catch (err: unknown) {
              const message = err instanceof Error ? err.message : String(err);
              logWarn(`[AgentRunner] Retired skill cleanup failed: ${message}`);
            }
          }

          if (builtinSkillsPath && fs.existsSync(builtinSkillsPath)) {
            // Symlinks into .asar archives don't work at the OS level (ENOTDIR),
            // so always copy when the source is inside an asar archive.
            // Use regex to match .asar/ but NOT .asar.unpacked/ (which is a real directory).
            const sourceInsideAsar = /\.asar[/\\]/.test(builtinSkillsPath);
            const builtinSkills = fs.readdirSync(builtinSkillsPath);
            for (const skillName of builtinSkills) {
              const builtinSkillPath = path.join(builtinSkillsPath, skillName);
              const userSkillPath = path.join(appSkillsDir, skillName);

              // Clean up broken symlinks pointing into .asar from previous versions
              try {
                const lstat = fs.lstatSync(userSkillPath);
                if (lstat.isSymbolicLink()) {
                  const linkTarget = fs.readlinkSync(userSkillPath);
                  if (/\.asar[/\\]/.test(linkTarget)) {
                    fs.unlinkSync(userSkillPath);
                    log(
                      `[AgentRunner] Removed broken asar symlink: ${userSkillPath}`,
                    );
                  }
                }
              } catch {
                // Path doesn't exist — fine, we'll create it below
              }

              // Only set up if it's a directory and doesn't exist in app directory
              if (
                fs.statSync(builtinSkillPath).isDirectory() &&
                !fs.existsSync(userSkillPath)
              ) {
                try {
                  if (sourceInsideAsar) {
                    // Source is inside .asar — must copy (symlinks to asar paths fail at OS level)
                    this.copyDirectorySync(builtinSkillPath, userSkillPath);
                    log(
                      `[AgentRunner] Copied built-in skill from asar: ${skillName}`,
                    );
                  } else {
                    // Source is a real directory — symlink for space efficiency
                    try {
                      fs.symlinkSync(builtinSkillPath, userSkillPath, "dir");
                      log(`[AgentRunner] Linked built-in skill: ${skillName}`);
                    } catch (symErr) {
                      logWarn(
                        `[AgentRunner] Failed to symlink ${skillName}, copying instead:`,
                        (symErr as NodeJS.ErrnoException).code,
                      );
                      // Ensure the target path is clear before copying
                      try {
                        const lst = fs.lstatSync(userSkillPath);
                        if (lst.isDirectory()) {
                          fs.rmSync(userSkillPath, {
                            recursive: true,
                            force: true,
                          });
                        } else {
                          fs.unlinkSync(userSkillPath);
                        }
                      } catch {
                        // Target did not exist or was already gone
                      }
                      this.copyDirectorySync(builtinSkillPath, userSkillPath);
                    }
                  }
                } catch (skillErr) {
                  logWarn(
                    `[AgentRunner] Failed to set up built-in skill ${skillName}:`,
                    (skillErr as NodeJS.ErrnoException).code,
                  );
                  // Clean up partial target to allow retry on next start
                  try {
                    fs.rmSync(userSkillPath, { recursive: true, force: true });
                  } catch {
                    // best-effort cleanup
                  }
                }
              }
            }
          }

          this.syncUserSkillsToAppDir(appSkillsDir);

          // Only mark setup done after successful completion — if we failed,
          // the next query will retry.
          this._skillsSetupDone = true;
          log("[AgentRunner] Skills setup complete");

          // Deploy built-in agent Markdown files to global agent dir
          // so the subagent plugin discovers them on next load.
          deployBuiltinAgents();
          try {
            migrateAgentModelSpecs(
              new Set(Object.keys(configStore.getAll().providers ?? {})),
            );
          } catch (err) {
            // Migration is best-effort; failure must not abort the query
            // nor permanently skip it (retried on next run).
            logWarn("[AgentRunner] Agent model migration failed:", err);
          }
        } finally {
          this._skillsSetupInProgress = false;
        }
      }

      // Build available skills section dynamically — now handled by pi's DefaultResourceLoader
      // via additionalSkillPaths. No custom prompt building needed.

      log("[AgentRunner] App deskwand dir:", userDeskWandDir);
      log("[AgentRunner] User working directory:", workingDir);

      logTiming("before building conversation context", runStartTime);

      // pi-ai handles auth and model routing natively — no proxy, no env overrides needed.
      logCtx(
        "[AgentRunner] Using pi-ai native routing for:",
        piModel.provider,
        piModel.id,
      );

      // Resolve thinking level from session preference — needed for session reuse check below
      type PiThinkingLevel =
        | "off"
        | "minimal"
        | "low"
        | "medium"
        | "high"
        | "xhigh";
      // 本轮档案。名字不认识就是文字轮（undefined），不会抛错。
      const profile = resolveSessionTurnPolicy(
        session,
        turnProfile,
        [],
      ).profile;
      const sessionThinkingLevel: PiThinkingLevel =
        (session.thinkingLevel as PiThinkingLevel | undefined) || "medium";
      // 本轮生效的等级。语音档案要求关掉思考：思考不朗读也不上字幕，只贡献延迟。
      // 不做显式恢复 —— cachedSession.thinkingLevel 存的是“SDK 当前档位”，
      // 下一条文字轮算出的值与会话等级不等，会自动切回来。
      const thinkingLevel = resolveTurnThinkingLevel(
        profile,
        sessionThinkingLevel,
      );
      logCtx(
        "[AgentRunner] Session thinking level:",
        sessionThinkingLevel,
        "this turn:",
        thinkingLevel,
      );
      const sessionRuntimeSignature = buildPiSessionRuntimeSignature({
        configProvider: provider,
        customProtocol: runtimeConfig.customProtocol,
        modelProvider: piModel.provider,
        modelApi: piModel.api,
        modelBaseUrl: piModel.baseUrl,
        contextWindow: piModel.contextWindow,
        maxTokens: piModel.maxTokens,
        effectiveCwd,
        apiKey,
      });
      const { skillPaths } = await this.resolveSkillPaths();
      // 签名=技能路径 + 已启用的第三方技能名：第三方不进 skillPaths，
      // 少了一半就出现"技能页开关切了、当前会话却没变"。
      const skillsSignature = buildSkillsSignature(
        skillPaths,
        this._skillsAdapter?.getSkillPolicy().enabledExternalSkillNames() ?? [],
      );
      log("[AgentRunner] Skill paths for pi ResourceLoader:", skillPaths);

      // Build contextual prompt — if reusing an existing SDK session, the SDK
      // already has conversation history so we only pass the new prompt.
      // For cold starts (new SDK session with existing DB history), we inject
      // a token-budgeted summary of recent history as a preamble.
      let cachedSession = this.piSessions.get(session.id);
      if (
        cachedSession &&
        cachedSession.runtimeSignature !== sessionRuntimeSignature
      ) {
        logCtx(
          "[AgentRunner] Runtime changed, recreating cached pi session:",
          session.id,
        );
        this.disposeCachedPiSession(cachedSession);
        this.piSessions.delete(session.id);
        this.releaseSubagentSession(session.id);
        cachedSession = undefined;
      }
      if (cachedSession && cachedSession.skillsSignature !== skillsSignature) {
        logCtx(
          "[AgentRunner] Skills changed, recreating cached pi session:",
          session.id,
        );
        this.disposeCachedPiSession(cachedSession);
        this.piSessions.delete(session.id);
        this.releaseSubagentSession(session.id);
        cachedSession = undefined;
      }

      const extensionResult = this.extensionManager
        ? await this.extensionManager.beforeSessionRun({
            session,
            prompt,
            existingMessages,
            isColdStart: !cachedSession,
          })
        : {
            promptPrefix: undefined,
            systemPromptSuffix: undefined,
            customTools: [],
          };
      if (extensionResult.toolCallGuard) {
        this.toolCallGuards.set(session.id, extensionResult.toolCallGuard);
      } else {
        this.toolCallGuards.delete(session.id);
      }
      const systemPromptSuffix =
        extensionResult.systemPromptSuffix?.trim() || "";
      const extensionSignature = JSON.stringify({
        policyVersion: systemPromptSuffix.includes("<memory-policy>")
          ? MEMORY_POLICY_SCHEMA_VERSION
          : "",
        systemPromptSuffix,
        tools: (extensionResult.customTools || [])
          .map((tool) => tool.name)
          .sort(),
      });
      if (
        cachedSession &&
        cachedSession.extensionSignature !== extensionSignature
      ) {
        logCtx(
          "[AgentRunner] Extension policy changed, recreating cached pi session:",
          session.id,
        );
        this.disposeCachedPiSession(cachedSession);
        this.piSessions.delete(session.id);
        this.releaseSubagentSession(session.id);
        cachedSession = undefined;
      }

      let sessionFileForRun = piSessionFile;
      if (
        !cachedSession &&
        piSessionFileContainsLegacyMemoryContext(sessionFileForRun)
      ) {
        logWarn(
          "[AgentRunner] Ignoring pi session file with legacy memory context; rebuilding from database messages:",
          { sessionId: session.id, filePath: sessionFileForRun },
        );
        sessionFileForRun = null;
      }

      let contextualPrompt = prompt;
      let historyWasInjected = false;

      // Shared helper: build a token-budgeted conversation history preamble
      // and prepend it to contextualPrompt. Returns true if history was injected.
      const injectHistoryPreamble = (
        basePrompt: string,
        logTag: string,
      ): boolean => {
        const conversationMessages = existingMessages.filter(
          (msg) => msg.role === "user" || msg.role === "assistant",
        );
        const textOnlyMessages = conversationMessages.filter(
          (msg) =>
            !msg.content.some((c) => (c as { type?: string }).type === "image"),
        );
        const historyMessages =
          textOnlyMessages.length > 0 &&
          textOnlyMessages[textOnlyMessages.length - 1]?.role === "user"
            ? textOnlyMessages.slice(0, -1)
            : textOnlyMessages;

        if (historyMessages.length === 0) return false;

        const contextWindow = piModel.contextWindow || 128000;
        const historyBudgetRatio =
          provider === "ollama" && contextWindow < 16384 ? 0.15 : 0.3;
        const historyTokenBudget = Math.floor(
          contextWindow * historyBudgetRatio,
        );

        const sampleText = historyMessages
          .slice(-3)
          .flatMap((m) =>
            m.content
              .filter((c) => c.type === "text")
              .map((c) => (c as { text: string }).text),
          )
          .join("");
        const charsPerToken = estimateCharsPerToken(sampleText);
        const historyCharBudget = Math.floor(
          historyTokenBudget * charsPerToken,
        );

        const historyItems: string[] = [];
        let charCount = 0;
        for (let i = historyMessages.length - 1; i >= 0; i--) {
          const msg = historyMessages[i];
          const textContent = msg.content
            .filter((c) => c.type === "text")
            .map((c) => (c as { text: string }).text)
            .join("\n");
          const roleTag = msg.role === "user" ? "user" : "assistant";
          const entry = `<turn role="${roleTag}">${textContent}</turn>`;
          if (charCount + entry.length > historyCharBudget) break;
          charCount += entry.length;
          historyItems.unshift(entry);
        }

        if (historyItems.length === 0) return false;

        const trimmedCount = historyMessages.length - historyItems.length;
        const historyNote =
          trimmedCount > 0 ? `[${trimmedCount} older messages omitted]\n` : "";
        const preamble = `<conversation_history>\n${historyNote}${historyItems.join("\n")}\n</conversation_history>`;
        contextualPrompt = `${preamble}\n\n${basePrompt}`;
        log(
          `[AgentRunner] ${logTag}: injecting`,
          historyItems.length,
          "of",
          historyMessages.length,
          "history messages (budget:",
          historyCharBudget,
          "chars, used:",
          charCount,
          ", charsPerToken:",
          charsPerToken.toFixed(2),
          ")",
        );
        return true;
      };

      if (!cachedSession) {
        if (sessionFileForRun) {
          // pi session file provides structured history via buildSessionContext(),
          // no text preamble needed.
          logCtx(
            "[AgentRunner] Cold start with pi session file:",
            sessionFileForRun,
          );
        } else {
          historyWasInjected = injectHistoryPreamble(prompt, "Cold start");
        }
      } else {
        // Reusing session — SDK already has the full conversation context
        logCtx("[AgentRunner] Reusing existing SDK session for:", session.id);
      }
      if (extensionResult.promptPrefix?.trim()) {
        contextualPrompt = `${extensionResult.promptPrefix.trim()}\n\n${contextualPrompt}`;
      }

      const workspaceInfoPrompt =
        useSandboxIsolation && sandboxPath
          ? `<workspace_info>
Your current workspace is located at: ${VIRTUAL_WORKSPACE_PATH}
This is an isolated sandbox environment. Use ${VIRTUAL_WORKSPACE_PATH} as the root path for file operations.
</workspace_info>`
          : workingDir
            ? `<workspace_info>Your current workspace is: ${workingDir}</workspace_info>`
            : "";

      const coworkAppendPrompt = [
        "You are an DeskWand assistant. Be concise, accurate, and tool-capable.",
        `CRITICAL RULES:\n
1. Default to chat: reply in text; write or edit files only when the user asks.\n
2. If a request is actionable, act on reasonable assumptions; ask briefly if clarification is needed.\n
3. "Within N days" in browsing or research means the most recent N publication days, unless the user defines the range.\n
4. Treat bracketed placeholders ([Agent], [Topic]) as the literal search keyword unless the user says otherwise.\n
5. Start the task: do not restate it, list a plan, or ask for confirmation.`,
        workspaceInfoPrompt,
        `\u003ccitation_requirements>\n
If your answer uses linkable content from Web Access or MCP tools, include a "Sources:" section and otherwise use standard Markdown links: [Title](https://deskwand.ai/chat/URL).\n
\u003c/citation_requirements>`,
        `\u003ctool_behavior\u003e\n
Tool routing:\n
- web_search and fetch_content: call them directly for quick research and readable pages; use get_search_content when a result was truncated.\n
- Browser, document (office_read_*), vision, OCR, TTS and idea (idea_search / idea_read / idea_add) tools come through codemode: await tools.<name>({...}). Use searchTools("<what you need>") to find the tool, then describeTool(name) for its arguments. Links and local files open in the in-app browser by default; its panel opens on its own, and the globe icon in the top toolbar reopens it if the user closed it. Ideas are the user's notes; never act on them on your own. ${codemodeIntentPrefix}\n
\u003c/tool_behavior\u003e`,
        `<file_references>
引用工作区内的文件时，给出相对工作区的路径或完整路径，不要只给文件名（例如写 \u0060test_docs/report.docx\u0060 而不是 \u0060report.docx\u0060）。这条对表格单元格、代码块、列表里的文件名同样适用——最容易漏的正是表格：上文已经写了目录、表格里却只填裸名，用户点不到。
</file_references>`,
        `<subagent_naming>
调用 Agent 工具时，用一个历史人物名作为它的 name 参数（拉丁字母或拼音，例如 turing、curie、lovelace），每次尽量换一个不同的人。这个名字会成为该子代理的标识，之后可以用 @名字 找到它。
</subagent_naming>`,
        `<artifacts>
用户会看、会点的 HTML/SVG 产物，加一个 artifact 块并带 "render":"inline"，它就会在对话里当场渲染成可交互内容：
\u0060\u0060\u0060artifact
{"path":"out/report.html","render":"inline"}
\u0060\u0060\u0060
产物必须自包含：不引外部 CDN、不发网络请求；CSS 内联，同目录图片可以引用。报告、笔记、代码、数据文件不要标 inline。
</artifacts>`,
      ].filter((section): section is string =>
        Boolean(section && section.trim()),
      );
      // 语音会话不下发桌面区块（citation / file_references / artifacts / subagent_naming /
      // tool_behavior）：语音里没有文件、没有产物、没有子代理，citation 那条与语音直接冲突。
      // 文字会话逐字节不变。整个数组一个字不动（`addendum-size.test.ts` 按这段源码切片），
      // 只把结果过一道按会话类型过滤。
      const sessionAppendPrompt = filterAppendPromptForSessionKind(
        coworkAppendPrompt,
        session.kind,
      );
      const appendSystemPrompt = systemPromptSuffix
        ? [...sessionAppendPrompt, systemPromptSuffix]
        : sessionAppendPrompt;

      logTiming("before pi-coding-agent session creation", runStartTime);

      // Create or reuse pi-coding-agent session
      // MCP 工具不再走这里：内置 MCP 扩展会把 mcp__* 工具直接注册进会话。

      const internalBrowserTools = this.buildInternalBrowserTools();
      const webTools = createWebAccessTools({
        workspaceDir: effectiveCwd,
        sessionId: session.id,
        getConfig: () => configStore.get("webAccess"),
        resolveProviderAuth: (providerName, credential) =>
          resolveWebAccessProviderAuth(
            providerName,
            credential,
            configStore.getAll(),
          ),
        cache: webAccessCache,
        // 语音会话：工具结果不带可照抄的来源列表（见 formatSearch）。
        spoken: isVoiceSession(session),
      });

      const extensionCustomTools = extensionResult.customTools || [];
      const customTools = [
        ...internalBrowserTools,
        ...webTools,
        ...extensionCustomTools,
      ];
      if (extensionCustomTools.length > 0) {
        log(
          `[AgentRunner] Registered ${extensionCustomTools.length} extension tools as customTools:`,
          extensionCustomTools.map((t) => t.name).join(", "),
        );
      }
      if (webTools.length > 0) {
        log(
          `[AgentRunner] Registered ${webTools.length} web tools as customTools:`,
          webTools.map((t) => t.name).join(", "),
        );
      }

      // Enrich process.env.PATH for build mode — ensures Skill commands (python3, node)
      // executed via Pi SDK's Bash tool can find bundled and user-installed executables.
      await enrichProcessPathForBuild();

      let bashOptions: BashToolOptions | undefined;
      if (process.platform === "win32") {
        bashOptions = { shellPath: getDefaultShell() };
      }

      const codingTools = createCodingTools(effectiveCwd, {
        bash: bashOptions,
      });

      // Inject a default 120s timeout for bash commands when the model omits one
      const withTimeout = AgentRunner.wrapBashToolWithDefaultTimeout(
        codingTools as ToolDefinition[],
      );

      // 给 bash 加可选 description（模型写的一句话意图），界面拿它当行标题
      const withIntent = withBashIntentParam(withTimeout);

      // Wrap the bash tool to intercept sudo commands and request passwords
      // wrappedTools = all 4 tools with bash wrapped; we extract bash for customTools override below
      const wrappedTools = this.wrapBashToolForSudo(
        withIntent,
        session.id,
        effectiveCwd,
      );

      // 0.78.0 SDK: tools is string[] (tool name filter), customTools overrides built-in tools.
      // bash 仍走上面那条链；本层只负责「可以被甩到后台」。
      const shellHub =
        this.shellDetachHubs.get(session.id) ?? createShellDetachHub();
      this.shellDetachHubs.set(session.id, shellHub);
      // powershell 不在 createCodingToolDefinitions 里（默认走内置）：要接管它的执行
      // 必须先自己构造，再作为 customTools 覆盖内置。只在 Windows 上存在。
      const powershellTool: ToolDefinition | undefined =
        process.platform === "win32"
          ? (createPowerShellToolDefinition(effectiveCwd) as ToolDefinition)
          : undefined;
      const backgroundTools = withShellBackground(
        [
          ...(wrappedTools as ToolDefinition[]),
          ...(powershellTool ? [powershellTool] : []),
        ],
        {
          manager: this.shellTasks,
          hub: shellHub,
          sessionId: session.id,
          cwd: effectiveCwd,
          strings: {
            detachedNotice: (taskId, command) =>
              t("agent.backgroundShellStarted", { taskId, command }),
          },
          onSettled: (task) => this.onShellTaskSettled?.(session.id, task),
        },
      );

      // Extract the wrapped bash tool to inject our sudo/timeout interceptors
      const wrappedBashTool = backgroundTools.find((t) => t.name === "bash");
      const wrappedPowerShellTool = backgroundTools.find(
        (t) => t.name === "powershell",
      );

      // Register vision_describe tool if a vision model is configured and enabled.
      // Config is read once at session initialization to keep the tool list stable
      // (tool list changes would invalidate the prompt cache).
      const visionModelConfig: VisionModelConfig | undefined = configStore.get(
        "visionModel",
      ) as VisionModelConfig | undefined;
      let visionTool: ToolDefinition | undefined;
      if (visionModelConfig?.enabled && visionModelConfig.model?.trim()) {
        try {
          visionTool = createVisionDescribeTool(
            visionModelConfig,
            effectiveCwd,
            session.id,
          );
          log(
            "[AgentRunner] Vision model configured:",
            visionModelConfig.provider,
            visionModelConfig.model,
          );
        } catch (err) {
          logWarn("[AgentRunner] Failed to create vision tool:", err);
        }
      } else {
        // 云模式兜底：登录 deskwand 云（config.json 有 custom:deskwand 的云 token）则走服务端视觉
        const providers = configStore.getAll().providers ?? {};
        const deskwand = providers["custom:deskwand"] as
          | { apiKey?: string; baseUrl?: string }
          | undefined;
        if (deskwand?.apiKey) {
          visionTool = createDeskWandVisionTool(
            deskwand.baseUrl || DESKWAND_API_URL,
            deskwand.apiKey,
            effectiveCwd,
          );
        }
      }

      // 本地 OCR 工具：与视觉模型无关，装了就有。工具列表随配置变、不随会话变
      // （提示词缓存要求），所以这里读一次配置就定下来。
      const ocrConfig = configStore.get("ocr") as
        | { enabled?: boolean }
        | undefined;
      let ocrTool: ToolDefinition | undefined;
      if (
        shouldRegisterOcrTool({
          enabled: ocrConfig?.enabled,
          installed: isOcrInstalled(app.getPath("userData")),
        })
      ) {
        ocrTool = createOcrTool({
          workspaceDir: effectiveCwd,
          getEngine: () =>
            getOcrEngine({
              runtimeDir: ocrRuntimeDir(app.getPath("userData")),
              modelDir: ocrModelDir(app.getPath("userData")),
            }),
        });
        log("[AgentRunner] Local OCR tool registered");
      }

      // 朗读工具：与界面朗读共用同一个引擎实例（getTtsService 自带单例缓存，
      // 不要再包一层）。模型未安装时只返回指向设置的文案，不在工具里触发下载。
      const ttsTool = createTtsTool({
        workspaceDir: effectiveCwd,
        voiceModeSource: () => resolveTtsSource(configStore.getAll().voiceMode),
        // 来源=云端时走云端整句入口（与 ipc 的 tts.speak 共用同一个函数）——
        // 否则工具会静默用本机模型出声，而用户以为自己选的是云端。
        speak: async (text) => {
          const voiceMode = configStore.getAll().voiceMode;
          if (resolveTtsSource(voiceMode) !== "cloud") {
            return getTtsService({
              userDataPath: app.getPath("userData"),
            }).speak(text);
          }
          return speakCloudOnce(
            { getVoiceMode: () => configStore.getAll().voiceMode },
            text,
            voiceMode?.tone ?? "balanced",
            {
              speed: voiceMode?.voiceSpeed,
              instructions: voiceMode?.voiceStyle,
            },
          );
        },
      });

      // 语音会话专属：让模型改声音（音色/语速/风格）。只在语音会话可见 ——
      // 白名单在 turn-profiles 的 VOICE_TURN，门控在 resolveSessionTurnPolicy。
      // 它只写配置：不写工作区文件、不触发下载（与 ttsTool 同一条原则）。
      /** 当前生效的云端 provider（本机来源时为 null）。 */
      const cloudProvider = () => {
        const voiceMode = configStore.getAll().voiceMode;
        if (resolveTtsSource(voiceMode) !== "cloud") return null;
        return voiceMode?.cloud?.provider
          ? getCloudProvider(voiceMode.cloud.provider)
          : null;
      };
      const setVoiceTool = createSetVoiceTool({
        readVoiceMode: () => configStore.getAll().voiceMode,
        saveVoiceMode: async (patch) => {
          const current = configStore.getAll().voiceMode ?? DEFAULT_VOICE_MODE;
          configStore.update({ voiceMode: { ...current, ...patch } });
          // **必须通知渲染侧**：不通知的话，界面还按旧值显示，而且设置页下一次
          // 整体写入（voiceMode 是整体替换）会把这些字段抹掉。
          for (const win of BrowserWindow.getAllWindows()) {
            win.webContents.send("server-event", {
              type: "config.status",
              payload: {
                isConfigured: configStore.isConfigured(),
                config: configStore.getAll(),
              },
            });
          }
        },
        // 用 available() 而不是 installed()：引擎在 failed 状态时合成会回退均衡，
        // 那时若回报"音色/风格已生效"就是对用户撒谎（评审 Minor 6）。
        isBestTierAvailable: () =>
          getEngineHost(app.getPath("userData")).available(),
        // 云端能力**只读 provider 的声明**（声明与实现一致是适配器的责任），
        // 本机交给 isBestTierAvailable 判。别再在这里写死某家的模型名。
        instructionsSupported: () =>
          cloudProvider()?.capabilities.instructions ?? true,
        speedSupported: () => cloudProvider()?.capabilities.speed !== false,
      });

      // Register built-in office document read tools (zero-dependency, pure JS)
      const officeTools = createOfficeTools(effectiveCwd);
      log(
        `[AgentRunner] Registered ${officeTools.length} office read tools: ${officeTools.map((t) => t.name).join(", ")}`,
      );

      const allCustomTools = [
        ...customTools,
        ...this._customTools, // background review tools
        ...(wrappedBashTool ? [wrappedBashTool] : []),
        ...(wrappedPowerShellTool ? [wrappedPowerShellTool] : []),
        ...(visionTool ? [visionTool] : []),
        ...(ocrTool ? [ocrTool] : []),
        ttsTool,
        setVoiceTool,
        // Add office tools (always registered, no config required)
        ...officeTools,
        ...createTodoTools(),
        ...(this._listWorkspacePeers
          ? [
              createWorkspacePeersTool({
                selfSessionId: session.id,
                // 沙盒会话的 effectiveCwd 是 Guest 路径（~/.deskwand/sandbox/<id>），
                // 而 peers 的 cwd 是宿主路径 —— 用它比对永远不等，工具会 100% 假阴性。
                selfCwd: session.cwd || effectiveCwd,
                listPeers: this._listWorkspacePeers,
              }),
            ]
          : []),
        // ask_user：仅主对话可用（有回调才注册；子代理在 extension 中过滤）
        ...(this.requestAskUser
          ? createAskUserTools(session.id, this.requestAskUser)
          : []),
      ];

      // Diagnostic: log tools being passed to SDK (helps debug Ollama tool use)
      logCtx(`[AgentRunner] Session reuse check: cached=${!!cachedSession}`);
      logCtx(
        `[AgentRunner] Model=${piModel.id}, thinkingLevel=${thinkingLevel}`,
      );
      log(
        `[AgentRunner] Coding tools are direct; occasional tools (browser/office/vision/ocr/tts) are reached through codemode`,
      );
      log(
        `[AgentRunner] Custom tools (${allCustomTools.length}): ${allCustomTools.map((t) => t.name).join(", ")}`,
      );

      // Compute subagent config once for both toolsSignature and session creation.
      const subagentEnabled = true;

      // Detect MCP tool changes so newly enabled/disabled MCP servers take effect
      const subagentSignature = subagentEnabled ? "1" : "";
      const toolsSignature =
        JSON.stringify(allCustomTools.map((t) => t.name).sort()) +
        subagentSignature;
      let cacheInvalidatedByTools = false;
      if (cachedSession && cachedSession.toolsSignature !== toolsSignature) {
        logCtx(
          "[AgentRunner] Custom tools changed, recreating cached pi session:",
          session.id,
        );
        this.disposeCachedPiSession(cachedSession);
        this.piSessions.delete(session.id);
        this.releaseSubagentSession(session.id);
        cachedSession = undefined;
        cacheInvalidatedByTools = true;
      }

      if (
        cacheInvalidatedByTools &&
        !cachedSession &&
        sessionFileForRun &&
        piSessionFileContainsLegacyMemoryContext(sessionFileForRun)
      ) {
        logWarn(
          "[AgentRunner] Ignoring pi session file with legacy memory context after tool change:",
          { sessionId: session.id, filePath: sessionFileForRun },
        );
        sessionFileForRun = null;
      }

      // If toolsSignature just invalidated the cached session, re-inject
      // conversation history that was skipped above.
      if (!cachedSession && !historyWasInjected && !sessionFileForRun) {
        injectHistoryPreamble(contextualPrompt, "Tools change cold-start");
      }

      let piSession: PiAgentSession;
      if (cachedSession) {
        // Reuse existing session — SDK retains full conversation history and handles compaction
        piSession = cachedSession.session;

        // Hot-swap model/thinking if changed — SDK supports this natively
        if (cachedSession.modelId !== piModel.id) {
          logCtx(
            "[AgentRunner] Model changed, hot-swapping:",
            cachedSession.modelId,
            "→",
            piModel.id,
          );
          await piSession.setModel(piModel);
          cachedSession.modelId = piModel.id;
          // Update Ollama num_ctx ref if present
          if (cachedSession.ollamaNumCtx) {
            cachedSession.ollamaNumCtx.value = piModel.contextWindow || 128000;
            log(
              "[AgentRunner] Updated Ollama num_ctx on hot-swap:",
              cachedSession.ollamaNumCtx.value,
            );
          }
        }
        if (cachedSession.thinkingLevel !== thinkingLevel) {
          logCtx(
            "[AgentRunner] Thinking level changed, hot-swapping:",
            cachedSession.thinkingLevel,
            "→",
            thinkingLevel,
          );
          piSession.setThinkingLevel(thinkingLevel);
          cachedSession.thinkingLevel = thinkingLevel;
        }

        logCtx("[AgentRunner] Reusing cached pi session for:", session.id);
        logTiming("pi-coding-agent session reused", runStartTime);
      } else {
        // First query in this session — create new pi-coding-agent session
        // ResourceLoader is only needed for session creation — skip on reuse
        const extensionFactories: InlineExtension[] = [];

        // 注入子 Agent 插件
        if (subagentEnabled) {
          const subagentsModule =
            await import("@tintinweb/pi-subagents/dist/index.js");
          const subagentsInner = subagentsModule.default as InlineExtension;
          // Wrap factory to intercept subagent lifecycle events via ExtensionAPI's pi.events
          const sessionId = session.id;
          const innerFactory: ExtensionFactory =
            typeof subagentsInner === "function"
              ? subagentsInner
              : (subagentsInner as { name: string; factory: ExtensionFactory })
                  .factory;
          const wrappedFactory: InlineExtension = {
            name: "pi-subagents-wrapped",
            factory: (pi) => {
              // 先把当前列表快照下来，factory 跑完的差集就是本次激活登记的那条 ——
              // 它是我们唯一能摘下自己的机会（宿主不发 session_shutdown）。
              const registryBefore = new Set(readManagerRegistry() ?? []);
              innerFactory(pi);
              registerAgentNameHook(pi);
              const registryEntry = diffRegistryEntries(registryBefore);
              if (registryEntry) {
                this.subagentRegistryEntries.set(sessionId, registryEntry);
              }
              pi.events?.on?.("subagents:created", (data: any) => {
                // 0.26.2 起嵌套与 workflow 子代理也会发这些事件，桌面只展示顶层
                if (data.parentAgentId || data.workflowId) return;
                if (data.isBackground) {
                  this._backgroundAgentIds.add(data.id);
                  // Send lifecycle event immediately on creation so the renderer
                  // tracks the agent before the parent session can transition to idle.
                  this.sendToRenderer({
                    type: "subagent.lifecycle",
                    payload: {
                      sessionId,
                      agentId: data.id,
                      agentType: data.type,
                      description: data.description,
                      parentToolCallId: data.parentToolCallId,
                      status: "running",
                    },
                  });
                }
              });
              pi.events?.on?.("subagents:completed", (data: any) => {
                if (data.parentAgentId || data.workflowId) return;
                const isBackground = this._backgroundAgentIds.delete(data.id);
                this.subagentTaps
                  .get(sessionId)
                  ?.finishAgent(data.id, "completed");
                this.sendToRenderer({
                  type: "subagent.lifecycle",
                  payload: {
                    sessionId,
                    agentId: data.id,
                    agentType: data.type,
                    description: data.description,
                    parentToolCallId: data.parentToolCallId,
                    status: "completed",
                    toolUses: data.toolUses,
                    tokens: data.tokens,
                    durationMs: data.durationMs,
                  },
                });
                if (isBackground && this.onBackgroundAgentComplete) {
                  this.onBackgroundAgentComplete(sessionId, data.id);
                }
              });
              pi.events?.on?.("subagents:failed", (data: any) => {
                if (data.parentAgentId || data.workflowId) return;
                this._backgroundAgentIds.delete(data.id);
                this.subagentTaps.get(sessionId)?.finishAgent(data.id, "error");
                this.sendToRenderer({
                  type: "subagent.lifecycle",
                  payload: {
                    sessionId,
                    agentId: data.id,
                    agentType: data.type,
                    description: data.description,
                    parentToolCallId: data.parentToolCallId,
                    status: "error",
                    error: data.error,
                  },
                });
              });
            },
          };
          extensionFactories.push(wrappedFactory);
          log(
            "[AgentRunner] Subagent extension factory injected (wrapped for lifecycle events)",
          );
        }

        // 注入 DeskWand Tools Extension
        const deskwandToolExt = createDeskwandToolsExtension(
          effectiveCwd,
          session.id,
          allCustomTools,
          codingTools as ToolDefinition[],
        );
        if (deskwandToolExt) {
          extensionFactories.push(deskwandToolExt);
        }

        // 注入内置 MCP 扩展（替换自研客户端）。传输层交还 SDK —— 我们不传 createTransport，
        // 只在配置投影里改写 node/npx 路径并注入 PATH，见 src/main/mcp/mcp-client-extension.ts
        extensionFactories.push(createDeskwandMcpExtension());

        // codemode —— 实际只注册、不主动激活：激活由上游按 MCP 的 exposure 派生，
        // 见 src/main/agent/codemode-extension.ts
        extensionFactories.push(createDeskwandCodemodeExtension());

        // 本轮档案的提示词段。只注册一次，读取时用 getter 取当轮值。
        extensionFactories.push(
          createTurnProfileExtension(
            () => this.piSessions.get(session.id)?.turnProfile,
          ),
        );

        extensionFactories.push(
          createToolCallGuardExtension(
            () => this.toolCallGuards.get(session.id),
            this.requestAskUser
              ? (cardId, questions) =>
                  this.requestAskUser!(session.id, cardId, questions)
              : undefined,
          ),
        );

        // ── Pi Extension Host（按 cwd 复用）──────────────────────────────
        // 负责扩展/包/设置/信任的加载与生命周期。agentDir 固定为 ~/.pi/agent
        // （与 Pi CLI 共用同一套配置/扩展/信任，spec 决策 A）。首次使用时
        // 强制加载并解析项目信任；reload 内部幂等。
        const piAgentDir = path.join(os.homedir(), ".pi", "agent");
        // 注意：getOrCreate 是 per-cwd 缓存，构造参数（含 skillPaths/appendSystemPrompt）
        // 仅在首次创建 host 时生效；会话级派生 loader 通过下方 overrides 显式传当前值。
        const piHost = PiExtensionHost.getOrCreate({
          cwd: effectiveCwd,
          agentDir: piAgentDir,
          additionalSkillPaths: skillPaths,
          appendSystemPrompt,
        });
        if (
          piHost.getExtensionsResult().extensions.length === 0 &&
          piHost.getExtensionErrors().length === 0
        ) {
          await piHost.reloadResources({ resolveProjectTrust: true });
        }
        // 会话级 resourceLoader：复用 host 的磁盘扩展/信任/设置，
        // 追加本会话 inline 工厂（pi-subagents、deskwand-tools）。
        // 不进入 PiExtensionHost 进程级缓存，避免跨会话工厂闭包串路由。
        // skillPaths/appendSystemPrompt 显式传当前值（host 缓存后不再更新）。
        const resourceLoader =
          extensionFactories.length > 0
            ? await piHost.createSessionResourceLoader(extensionFactories, {
                additionalSkillPaths: skillPaths,
                appendSystemPrompt,
              })
            : piHost.getResourceLoader();

        // 将 DeskWand Provider Profiles 注册为独立命名空间，供子 Agent 使用。
        if (subagentEnabled) {
          await registerDeskWandProviders(modelRuntime);
          log("[AgentRunner] Subagent providers registered");
        }

        // Context-aware compaction tuning based on window size.
        // Tiers: < 16K disabled, 16K-64K (25% reserve), 64K-256K (20%),
        // >= 256K (15%). Boundaries are exclusive (e.g. 65536 → 20% tier).
        // Research (Claude Code @ 80%, Anthropic compaction @ 150K default,
        // Harbor Support 60-75% utilization target) recommends triggering at
        // 75-85% rather than at 100%, so one compaction pass has enough
        // headroom to bring context back under the limit.
        const contextWindow = piModel.contextWindow || 128000;
        let compactionSettings: {
          enabled: boolean;
          reserveTokens?: number;
          keepRecentTokens?: number;
        };
        if (contextWindow < 16384) {
          // Tiny window: disable auto-compaction (weak models produce
          // unreliable summaries and may not have enough capacity for the
          // summarization call itself).
          compactionSettings = { enabled: false };
          log(
            "[AgentRunner] Context window < 16K (provider:",
            piModel.provider,
            "model:",
            piModel.id,
            "), disabling auto-compaction",
          );
        } else if (contextWindow < 65536) {
          // Small window: reserve 25% as headroom, keep 30% of recent
          // history. Higher keepRecent because small-window models need
          // more verbatim context to stay coherent.
          compactionSettings = {
            enabled: true,
            reserveTokens: Math.floor(contextWindow * 0.25),
            keepRecentTokens: Math.floor(contextWindow * 0.3),
          };
          log(
            "[AgentRunner] Small context, scaled compaction:",
            JSON.stringify(compactionSettings),
          );
        } else if (contextWindow < 262144) {
          // Medium window (64K-256K, e.g. GPT-4o, Claude Sonnet/Opus,
          // Codex): reserve 20%, keep 25% recent history.
          compactionSettings = {
            enabled: true,
            reserveTokens: Math.floor(contextWindow * 0.2),
            keepRecentTokens: Math.floor(contextWindow * 0.25),
          };
          log(
            "[AgentRunner] Medium context, 20% compaction reserve:",
            JSON.stringify(compactionSettings),
          );
        } else {
          // Large window (256K+, e.g. GPT-5, Claude Fable/Opus 4.5+):
          // reserve 15% (still 38K+ headroom), keep 20% recent history.
          compactionSettings = {
            enabled: true,
            reserveTokens: Math.floor(contextWindow * 0.15),
            keepRecentTokens: Math.floor(contextWindow * 0.2),
          };
          log(
            "[AgentRunner] Large context, 15% compaction reserve:",
            JSON.stringify(compactionSettings),
          );
        }

        const sessionDir = path.join(
          userDeskWandDir,
          "pi-sessions",
          session.id,
        );
        const piSessionManager = sessionFileForRun
          ? PiSessionManager.open(sessionFileForRun, sessionDir)
          : PiSessionManager.create(effectiveCwd, sessionDir);

        const settingsManager = PiSettingsManager.inMemory({
          compaction: compactionSettings,
          retry: {
            enabled: true,
            // 压缩 / 分支摘要仍用 2 次预算（见 design-docs/2026-09-22-network-retry-policy.md §4.3）
            maxRetries: 2,
            baseDelayMs: 2000,
            // 退避封顶 60s：0.86.0 起由 pi-ai 的 retryDelayMs() 原生承担
            maxAgentDelayMs: 60000,
            // 只有 agent 回合循环无视次数预算
            unbounded: true,
          },
        });

        const { session: newPiSession, extensionsResult } =
          await createAgentSession({
            model: piModel,
            thinkingLevel,
            modelRuntime,
            // tools intentionally left as default — customTools (including MCP)
            // provide their own activation through includeAllExtensionTools.
            customTools: allCustomTools,
            sessionManager: piSessionManager,
            settingsManager,
            resourceLoader,
            cwd: effectiveCwd,
          });
        piSession = newPiSession;

        // 收尾要发 session_shutdown，只有 AgentSessionRuntime 会发；DeskBend 不用它的
        // 会话替换流程（/new、/resume、/fork 都走自己的桥接），所以只借它的 dispose()。
        const piSessionRuntime = new AgentSessionRuntime(
          piSession,
          {
            cwd: effectiveCwd,
            agentDir: piAgentDir,
            modelRuntime,
            settingsManager,
            resourceLoader,
            diagnostics: [],
          },
          () => {
            throw new Error(
              "DeskWand does not use AgentSessionRuntime session replacement",
            );
          },
        );

        // Persist the pi session file path so cold restarts can recover
        // the full structured conversation history from JSONL.
        const newPiSessionFile = piSession.sessionFile;
        if (newPiSessionFile && !sessionFileForRun) {
          this.onSessionFileCreated?.(session.id, newPiSessionFile);
        }

        // Bind extension UI context（P1：mode "tui"；P2：commandContextActions 会话控制）
        const piUiBridge = getPiUiBridge();
        if (piUiBridge) {
          this.piSessionBridge = new PiSessionBridge(
            piSession,
            {
              onSessionShutdownCleanup: () => {
                resetUiState();
              },
              createDeskWandSession: async ({ cwd, title, piSessionFile }) => {
                return this.createDeskWandSessionForExtension(
                  cwd,
                  title,
                  piSessionFile,
                );
              },
              materializeMessages: (sessionId, entries) =>
                this.materializeMessagesForExtension(sessionId, entries),
              findDeskWandSessionByPiFile: (piFile) => {
                const s = this.findSessionByPiFile?.(piFile);
                return s ? s.id : null;
              },
              activateSession: (sessionId) => this.activateSession?.(sessionId),
              uiAdapter: {
                setEditorText: (text) => {
                  getPiUiBridge()?.setEditorText(text);
                },
                notify: (message, type) => {
                  getPiUiBridge()?.notify(message, type ?? "info");
                },
              },
              enqueuePrompt: (sessionId, prompt) =>
                this.enqueuePromptForSession?.(sessionId, prompt),
            },
            effectiveCwd,
          );
          await piSession.bindExtensions({
            uiContext: piUiBridge,
            mode: "tui",
            commandContextActions:
              this.piSessionBridge.buildCommandContextActions(),
            onError: (error) => {
              logError(
                `[AgentRunner] Extension error (${error.extensionPath}):`,
                error.error,
              );
              // Command handler errors propagate here: the SDK catches handler
              // throws in _tryExecuteExtensionCommand and emits them with
              // event: "command" (prompt() itself does not throw), so this is
              // the only path that sees them. Surface as an error toast.
              if (error.event === "command") {
                getPiUiBridge()?.notify(error.error, "error");
              }
            },
          });
        }

        // Extract extension commands (registered via pi.registerCommand during load)
        const extCmds: { name: string; description: string }[] = [];
        for (const ext of extensionsResult.extensions) {
          for (const [name, cmd] of ext.commands) {
            extCmds.push({ name, description: cmd.description || "" });
          }
        }
        if (
          Array.isArray(extensionsResult.errors) &&
          extensionsResult.errors.length > 0
        ) {
          log(
            "[AgentRunner] createAgentSession: extension load errors:",
            extensionsResult.errors.map(
              (e: Record<string, unknown>) =>
                `[${e.path || "?"}] ${e.error || String(e)}`,
            ),
          );
        }

        // Wire subagent lifecycle events to renderer
        // Store session for reuse — evict oldest if cache is full
        if (this.piSessions.size >= AgentRunner.MAX_CACHED_SESSIONS) {
          const oldestKey = this.piSessions.keys().next().value;
          if (oldestKey) {
            const oldest = this.piSessions.get(oldestKey);
            if (oldest) {
              this.disposeCachedPiSession(oldest);
              resetUiState();
            }
            const evictedRuntime = this.sessionModelRuntimes.get(oldestKey);
            if (evictedRuntime) {
              unregisterSessionModelRuntime(evictedRuntime);
            }
            this.piSessions.delete(oldestKey);
            this.sessionModelRuntimes.delete(oldestKey);
            this.releaseSubagentSession(oldestKey);
            log("[AgentRunner] Evicted oldest cached session:", oldestKey);
          }
        }
        this.piSessions.set(session.id, {
          session: piSession,
          runtime: piSessionRuntime,
          modelId: piModel.id,
          thinkingLevel,
          runtimeSignature: sessionRuntimeSignature,
          skillsSignature,
          toolsSignature,
          extensionSignature,
          extensionCommands: extCmds,
          piSessionFile: newPiSessionFile || undefined,
        });

        // Ollama: wrap _onPayload to inject num_ctx into every request
        if (provider === "ollama") {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const agent = piSession.agent as any;
          // Guard: only patch if the SDK exposes _onPayload (private API)
          if (!("_onPayload" in agent)) {
            logWarn(
              "[AgentRunner] SDK agent does not expose _onPayload — skipping Ollama num_ctx patch",
            );
          } else {
            const originalOnPayload = agent._onPayload as
              | ((
                  payload: Record<string, unknown>,
                  modelArg: unknown,
                ) => Promise<Record<string, unknown>>)
              | undefined;
            const ollamaNumCtx = {
              value: piModel.contextWindow || 128000,
            };
            agent._onPayload = async (
              payload: Record<string, unknown>,
              modelArg: unknown,
            ) => {
              let result = originalOnPayload
                ? await originalOnPayload.call(agent, payload, modelArg)
                : payload;
              if (result === undefined) result = payload;
              return { ...result, num_ctx: ollamaNumCtx.value };
            };
            this.piSessions.get(session.id)!.ollamaNumCtx = ollamaNumCtx;
            log(
              "[AgentRunner] Ollama _onPayload wrapper installed, num_ctx:",
              ollamaNumCtx.value,
            );
          } // end else (_onPayload exists)
        }

        logTiming("pi-coding-agent session created", runStartTime);
      }

      // Set up event handler to bridge pi-coding-agent events → our ServerEvent protocol

      // Accumulate streamed text deltas in case message_end.content is empty (pi SDK streaming behaviour)
      let streamedText = "";
      // 生成速度：按消息计时，流式期间节流发估算，message_end 发精确值。
      const speed = new TokenSpeedReporter({
        emit: (sample) =>
          this.sendToRenderer({
            type: "stream.speed",
            payload: { sessionId: session.id, ...sample },
          }),
      });
      let compactionStepId: string | undefined;
      let hasEmittedError = false;
      let terminalErrorText: string | undefined;
      // 重试行是否正在显示：用于 finally 只在真的挂过行时才发清理事件，
      // 避免每个正常回合都多一次 store 写入与重渲染。
      let retryRowActive = false;
      const thinkParser = new ThinkTagStreamParser();
      const promptStartedAt = Date.now();
      const streamEventCounts = new Map<string, number>();

      // Ollama cold-start feedback: if provider is 'ollama' and no stream event arrives
      // within 10 seconds, show a "model loading" trace update so users know what's happening.
      let ollamaColdStartTimerId: ReturnType<typeof setTimeout> | undefined;
      let receivedFirstStreamEvent = false;
      let firstStreamEventAt: number | undefined;
      if (provider === "ollama") {
        ollamaColdStartTimerId = setTimeout(() => {
          if (!receivedFirstStreamEvent && !controller.signal.aborted) {
            this.sendTraceUpdate(session.id, thinkingStepId, {
              title: "Waiting for model to load into memory...",
            });
          }
        }, 10000);
      }

      const markFirstStreamEvent = (eventType: string) => {
        if (receivedFirstStreamEvent) {
          return;
        }
        receivedFirstStreamEvent = true;
        firstStreamEventAt = Date.now();
        if (ollamaColdStartTimerId) {
          clearTimeout(ollamaColdStartTimerId);
        }
        this.sendTraceUpdate(session.id, thinkingStepId, {
          title: "Processing request...",
        });
        if (provider === "ollama") {
          log(
            "[AgentRunner] Ollama first stream event received",
            safeStringify({
              sessionId: session.id,
              eventType,
              modelId: piModel.id,
              modelProvider: piModel.provider,
              baseUrl: piModel.baseUrl || runtimeConfig.baseUrl || "",
              latencyMs: firstStreamEventAt - promptStartedAt,
            }),
          );
        }
      };

      const recordStreamEvent = (eventType: string) => {
        streamEventCounts.set(
          eventType,
          (streamEventCounts.get(eventType) ?? 0) + 1,
        );
      };

      const getStreamEventSummary = () =>
        Object.fromEntries(
          Array.from(streamEventCounts.entries()).sort(([left], [right]) =>
            left.localeCompare(right),
          ),
        );

      const nestedTracker = createNestedToolCallTracker();
      const publishNested = (parentId: string) => {
        const runtime = nestedTracker.get(parentId);
        if (runtime)
          this.sendToRenderer({
            type: "stream.nestedToolCalls",
            payload: { sessionId: session.id, runtime },
          });
      };
      const handleSessionEvent = (event: AgentSessionEvent) => {
        try {
          if (controller.signal.aborted) return;

          if (event.type === "message_update") {
            const updateType = event.assistantMessageEvent.type;
            recordStreamEvent(updateType);
            if (
              updateType !== "text_delta" &&
              updateType !== "thinking_delta" &&
              updateType !== "toolcall_delta"
            ) {
              log(`[AgentRunner] Event: ${event.type} → ${updateType}`);
            }
          } else if (event.type === "message_start") {
            if (event.message?.role === "assistant") speed.startMessage();
            log(
              "[AgentRunner] Event: message_start",
              safeStringify(summarizeMessageForLog(event.message), 2),
            );
          } else if (event.type === "message_end") {
            log(
              "[AgentRunner] Event: message_end",
              safeStringify(
                {
                  message: summarizeMessageForLog(event.message),
                  messageUpdateCounts: getStreamEventSummary(),
                },
                2,
              ),
            );
          } else if (event.type === "turn_end") {
            log(`[AgentRunner] Event: ${event.type}`);
          } else {
            log(`[AgentRunner] Event: ${event.type}`);
          }

          outcomeTracker.observeEvent(event);

          switch (event.type) {
            case "queue_update": {
              // harness 事件形状为 { steer: [...] }，session mirror 为 { steering: [...] }；
              // session 会把 harness 事件原样 re-emit，因此两种都可能收到，需归一化。
              const steering = this.resolveQueueUpdateSteering(event);
              log(
                "[AgentRunner] queue_update steering=%d followUp=%d",
                steering.length,
                event.followUp?.length ?? 0,
              );
              this.handleQueueUpdate(session.id, steering);
              break;
            }
            case "message_update": {
              if (controller.signal.aborted) break;
              const ame = event.assistantMessageEvent;
              if (ame.type === "text_delta") {
                markFirstStreamEvent(ame.type);
                speed.observeDelta(ame.delta);
                const parsed = thinkParser.push(ame.delta);
                if (parsed.thinking) {
                  this.sendToRenderer({
                    type: "stream.thinking",
                    payload: {
                      sessionId: session.id,
                      delta: parsed.thinking,
                      turnId,
                    },
                  });
                }
                if (parsed.text) {
                  streamedText += parsed.text;
                  this.sendPartial(session.id, parsed.text, turnId);
                }
              } else if (ame.type === "thinking_delta") {
                markFirstStreamEvent(ame.type);
                speed.observeDelta(ame.delta);
                // Forward thinking delta to renderer for real-time display
                this.sendToRenderer({
                  type: "stream.thinking",
                  payload: { sessionId: session.id, delta: ame.delta, turnId },
                });
              } else if (ame.type === "toolcall_start") {
                markFirstStreamEvent(ame.type);
                const partial = ame.partial;
                const toolContent = partial?.content?.[ame.contentIndex];
                const toolName =
                  toolContent?.type === "toolCall"
                    ? toolContent.name
                    : "unknown";
                const toolCallId =
                  toolContent?.type === "toolCall" ? toolContent.id : uuidv4();
                this.sendTraceStep(session.id, {
                  id: toolCallId,
                  type: "tool_call",
                  status: "running",
                  title: toolName,
                  toolName,
                  toolInput:
                    toolContent?.type === "toolCall"
                      ? (toolContent.arguments as Record<string, unknown>) || {}
                      : undefined,
                  timestamp: Date.now(),
                });
              } else if (ame.type === "toolcall_delta") {
                // 工具参数的 JSON 也计入 output tokens，估算与精确值同口径
                speed.observeDelta(ame.delta);
              } else if (ame.type === "done") {
                // Some providers emit 'done' via message_update — we handle it
                // in message_end below as a unified path for all providers.
                log(
                  "[AgentRunner] message_update done event (handled in message_end)",
                );
              } else if (ame.type === "error") {
                const errorDetail = JSON.stringify(
                  ame.error?.content || "no content",
                );
                logCtxError(
                  "[AgentRunner] pi-ai stream error:",
                  ame.reason,
                  errorDetail,
                );
              }
              break;
            }

            case "message_end": {
              // Unified handler: send the final assistant message to the renderer.
              // Works for all providers (some emit 'done' via message_update, others don't).
              if (controller.signal.aborted) break;

              // Skip non-assistant messages (toolResult, custom notifications, etc.)
              if (event.message?.role && event.message.role !== "assistant")
                break;

              // Flush any buffered content from the think-tag parser
              const flushed = thinkParser.flush();
              if (flushed.thinking) {
                this.sendToRenderer({
                  type: "stream.thinking",
                  payload: {
                    sessionId: session.id,
                    delta: flushed.thinking,
                    turnId,
                  },
                });
              }
              if (flushed.text) {
                streamedText += flushed.text;
                this.sendPartial(session.id, flushed.text, turnId);
              }

              const msg = event.message;
              if (process.env.COWORK_LOG_SDK_MESSAGES_FULL === "1") {
                log(
                  "[AgentRunner] message_end raw message:",
                  safeStringify(msg, 2),
                );
              }
              const resolvedPayload = resolveMessageEndPayload({
                message: msg as Parameters<
                  typeof resolveMessageEndPayload
                >[0]["message"],
                streamedText,
              });
              streamedText = resolvedPayload.nextStreamedText;
              if (provider === "ollama") {
                log(
                  "[AgentRunner] Ollama message_end diagnostics",
                  safeStringify({
                    sessionId: session.id,
                    modelId: piModel.id,
                    modelProvider: piModel.provider,
                    usedSyntheticModel:
                      resolvedRuntime.trace.piModelSource === "synthetic",
                    receivedFirstStreamEvent,
                    firstStreamLatencyMs: firstStreamEventAt
                      ? firstStreamEventAt - promptStartedAt
                      : null,
                    stopReason:
                      (msg as { stopReason?: unknown })?.stopReason ?? null,
                    contentBlocks: Array.isArray(
                      (msg as { content?: unknown[] })?.content,
                    )
                      ? ((msg as { content?: unknown[] }).content?.length ?? 0)
                      : 0,
                    emittedError: Boolean(resolvedPayload.errorText),
                  }),
                );
              }
              if (resolvedPayload.errorCategory !== undefined) {
                const errorText = resolvedPayload.errorText;
                terminalErrorText = errorText;
                outcomeTracker.setTerminalError(resolvedPayload.errorCategory);
                // 落不落错误气泡推迟到 agent_end：只有 willRetry === false 才是终局。
                // 重试期间落红气泡会让“其实已经自愈”的回合看起来像失败了。
                break;
              }
              if (resolvedPayload.shouldEmitMessage) {
                // 本回合已经恢复：之前那次失败的 errorText 不再是终局错误，
                // 否则 agent_end 会为一次自愈的回合补落红色 Error 气泡、
                // trace 标成 Request failed，并跳过 turn finalizer。
                terminalErrorText = undefined;
                outcomeTracker.setTerminalError(undefined);
                const contentBlocks: ContentBlock[] = [];
                for (const block of resolvedPayload.effectiveContent) {
                  if (block.type === "text") {
                    // 围栏保留在正文里：渲染层要按它在原文中的位置拆成产物块。
                    // 这里仍然解析一次，只为给右侧产物面板发 trace step。
                    // 注意：sanitizeOutputPaths 在沙箱模式下会把容器路径改写成 `/workspace/...`，
                    // 而渲染层的 resolvePathAgainstWorkspace 正好认这个前缀——不要“顺手修”它。
                    const { artifacts } = extractArtifactsFromText(block.text);
                    if (block.text) {
                      contentBlocks.push({
                        type: "text",
                        text: sanitizeOutputPaths(block.text),
                      });
                    }
                    if (artifacts.length > 0) {
                      for (const step of buildArtifactTraceSteps(artifacts)) {
                        this.sendTraceStep(session.id, step);
                      }
                    }
                  } else if (block.type === "toolCall") {
                    contentBlocks.push({
                      type: "tool_use",
                      id: block.id,
                      name: block.name,
                      input: block.arguments,
                    });
                  } else if (block.type === "thinking") {
                    contentBlocks.push({
                      type: "thinking",
                      thinking: block.thinking,
                    });
                  } else {
                    // Unknown block type — pass through as text so content isn't silently lost
                    const unknownBlock = block as {
                      type?: string;
                      text?: string;
                    };
                    log(
                      `[AgentRunner] Unknown content block type: ${unknownBlock.type}`,
                    );
                    const text = unknownBlock.text || JSON.stringify(block);
                    if (text) contentBlocks.push({ type: "text", text });
                  }
                }
                // Always clear partial text; send message even if only artifacts were extracted
                this.sendToRenderer({
                  type: "stream.partial",
                  payload: { sessionId: session.id, delta: "", turnId },
                });
                // Usage is normalized (and recorded) outside the render guard:
                // a message with usage but no displayable block was still billed.
                const msgWithUsage = msg as { usage?: unknown };
                const tokenUsage = normalizeTokenUsage(
                  msgWithUsage.usage,
                  piModel.provider,
                );
                if (msgWithUsage.usage) {
                  log(
                    "[AgentRunner] normalized usage:",
                    safeStringify(
                      {
                        raw: msgWithUsage.usage,
                        normalized: tokenUsage,
                      },
                      2,
                    ),
                  );
                }
                if (tokenUsage) {
                  try {
                    recordUsage(
                      getDatabase().raw,
                      buildChatUsageRecord(
                        session.id,
                        msg,
                        { provider: piModel.provider, model: session.model },
                        tokenUsage,
                        Date.now(),
                      ),
                    );
                  } catch (error) {
                    // A failed insert must never break the chat stream.
                    logWarn("[AgentRunner] usage record failed:", error);
                  }
                }
                speed.finish(tokenUsage?.output ?? 0);
                if (contentBlocks.length > 0) {
                  const assistantMsg: Message = {
                    id: uuidv4(),
                    sessionId: session.id,
                    role: "assistant",
                    content: contentBlocks,
                    timestamp: Date.now(),
                    turnId,
                    tokenUsage,
                    executionTimeMs: Date.now() - runStartTime,
                  };
                  this.sendMessage(session.id, assistantMsg);
                }
              }
              break;
            }

            case "tool_execution_start": {
              logCtx(`[AgentRunner] Tool execution start: ${event.toolName}`);
              if (event.toolName === AGENT_TOOL_NAME) {
                subagentTap.observeAgentToolCall(session.id, event.toolCallId);
              }
              // 入参这一刻已完整（trace_steps 里同样的调用还在 `{}`），并行探测靠它。
              this._recordToolActivity?.(
                session.id,
                event.toolName,
                event.args,
              );
              // Layer 2: the agent acting on the user's behalf. This fires when a
              // call actually starts executing — not when the model merely emits
              // one, so a call cancelled before execution is never counted.
              const toolFeature = featureForTool(event.toolName);
              if (toolFeature) {
                void trackEvent("feature_use", { feature: toolFeature });
              }
              break;
            }

            case "tool_execution_update": {
              if (controller.signal.aborted) break;
              const partialResult = event.partialResult as
                | {
                    content?: Array<{ type: string; text?: string }>;
                    details?: {
                      diff?: string;
                      openCoworkImages?: Array<{
                        mimeType: string;
                        data: string;
                      }>;
                    };
                  }
                | undefined;
              if (!partialResult) break;
              if (isMetadataOnlyCodemodeUpdate(event.toolName, partialResult))
                break;

              const textContent = Array.isArray(partialResult.content)
                ? partialResult.content.find(
                    (c): c is { type: "text"; text: string } =>
                      c.type === "text",
                  )
                : null;
              const outputText = textContent?.text || "";

              this.sendToRenderer({
                type: "stream.toolResultPartial",
                payload: {
                  sessionId: session.id,
                  toolCallId: event.toolCallId,
                  content: sanitizeOutputPaths(outputText),
                  isError: false,
                  ...(typeof partialResult.details?.diff === "string"
                    ? { diff: partialResult.details.diff }
                    : {}),
                  ...(partialResult.details?.openCoworkImages?.length
                    ? { images: partialResult.details.openCoworkImages }
                    : {}),
                },
              });
              break;
            }

            case "tool_execution_end": {
              if (controller.signal.aborted) break;
              const toolCallId = event.toolCallId;
              const resultDetails =
                event.result && typeof event.result === "object"
                  ? (event.result as { details?: Record<string, unknown> })
                      .details
                  : undefined;
              const errorCode =
                typeof resultDetails?.errorCode === "string"
                  ? (resultDetails.errorCode as WebAccessErrorCode)
                  : undefined;
              const isError = event.isError || Boolean(errorCode);

              // Subagent usage is NOT recorded here any more. pi-subagents'
              // tool_result.usage is a pooled, model-less aggregate drained by
              // whichever wrapped tool finishes first; it is now imported per
              // assistant message from the child session file instead — see
              // src/main/usage/usage-subagent-backfill.ts.

              // Clear partial streaming output before sending final result
              this.sendToRenderer({
                type: "stream.toolResultPartial",
                payload: {
                  sessionId: session.id,
                  toolCallId,
                  content: "",
                  isError: false,
                },
              });
              const normalizedToolResult = normalizeToolExecutionResultForUi(
                event.result,
              );
              const outputText = normalizedToolResult.content;
              this.sendTraceUpdate(session.id, toolCallId, {
                status: isError ? "error" : "completed",
                toolName: event.toolName,
                toolOutput: sanitizeOutputPaths(outputText).slice(0, 800),
              });

              if (
                event.parentToolCallId &&
                nestedTracker.get(event.parentToolCallId)
              ) {
                nestedTracker.finish(event.parentToolCallId, toolCallId, {
                  content: sanitizeOutputPaths(outputText),
                  isError,
                  ...(typeof resultDetails?.diff === "string"
                    ? { diff: resultDetails.diff }
                    : {}),
                  ...(normalizedToolResult.images.length
                    ? { images: normalizedToolResult.images }
                    : {}),
                });
                publishNested(event.parentToolCallId);
                break; // Trace and partial cleanup ran; do not create an orphan result message.
              }

              // Send tool result message
              const toolResultMsg: Message = {
                id: uuidv4(),
                sessionId: session.id,
                role: "assistant",
                turnId,
                content: [
                  {
                    type: "tool_result",
                    toolUseId: toolCallId,
                    content: sanitizeOutputPaths(outputText),
                    isError,
                    ...(errorCode ? { errorCode } : {}),
                    ...(typeof (
                      event.result as { details?: Record<string, unknown> }
                    )?.details?.diff === "string"
                      ? {
                          diff: (event.result as { details: { diff: string } })
                            .details.diff,
                        }
                      : {}),
                    ...(normalizedToolResult.images.length > 0
                      ? { images: normalizedToolResult.images }
                      : {}),
                  },
                ],
                timestamp: Date.now(),
              };
              this.sendMessage(session.id, toolResultMsg);
              break;
            }

            case "agent_end": {
              logCtx(
                "[AgentRunner] Agent finished",
                "willRetry:",
                event.willRetry,
              );
              if (event.willRetry) {
                // SDK 会重跑本回合：不落错误气泡，等 auto_retry_start 出重试行。
                break;
              }
              if (!hasEmittedError && terminalErrorText) {
                hasEmittedError = true;
                const errorText = terminalErrorText;
                this.sendMessage(session.id, {
                  id: uuidv4(),
                  sessionId: session.id,
                  role: "assistant",
                  turnId,
                  content: [
                    {
                      type: "text",
                      text: `**Error**: ${errorText}\n\n${getErrorSuffix(errorText)}`,
                    },
                  ],
                  timestamp: Date.now(),
                  executionTimeMs: Date.now() - runStartTime,
                  code: detectInsufficientCredits(errorText)
                    ? "INSUFFICIENT_BALANCE"
                    : undefined,
                });
              }
              // 回合自然结束且无重试：flush 未送达的 steer（failed(session-stopped)
              // 标红 + 回填输入框），并清掉 harness 残留队列，防下个回合 runLoop
              // drain 旧 steer 造成双注入。willRetry 存在时不清——重试时 runLoop
              // 仍会 drain，steer 还有机会注入。
              if (!event.willRetry) {
                this.flushUndeliveredSteers(session.id);
              }
              break;
            }

            case "auto_retry_start":
            case "auto_retry_end": {
              retryRowActive = event.type === "auto_retry_start";
              this.sendToRenderer({
                type: "session.retry",
                payload: resolveRetryLifecyclePayload(session.id, event),
              });
              break;
            }

            case "compaction_start": {
              this.sendToRenderer({
                type: "session.compaction",
                payload: resolveCompactionLifecyclePayload(session.id, event),
              });
              log(
                "[AgentRunner] Auto-compaction started, reason:",
                event.reason,
              );
              compactionStepId = `compaction-${Date.now()}`;
              this.sendTraceStep(session.id, {
                id: compactionStepId,
                type: "thinking",
                status: "running",
                title: `Compacting context (${event.reason})...`,
                timestamp: Date.now(),
              });
              break;
            }

            case "compaction_end": {
              this.sendToRenderer({
                type: "session.compaction",
                payload: resolveCompactionLifecyclePayload(session.id, event),
              });
              const status = event.aborted
                ? "error"
                : event.errorMessage
                  ? "error"
                  : "completed";
              const title = event.aborted
                ? "Context compaction aborted"
                : event.errorMessage
                  ? `Context compaction failed: ${event.errorMessage}`
                  : "Context compaction completed";
              log(
                "[AgentRunner] Auto-compaction ended:",
                title,
                "willRetry:",
                event.willRetry,
              );
              if (compactionStepId) {
                this.sendTraceUpdate(session.id, compactionStepId, {
                  status,
                  title,
                });
                compactionStepId = undefined;
              } else {
                // Fallback: no matching start event, send as new step
                this.sendTraceStep(session.id, {
                  id: `compaction-end-${Date.now()}`,
                  type: "thinking",
                  status,
                  title,
                  timestamp: Date.now(),
                });
              }
              break;
            }
          }
        } catch (subscribeErr) {
          logError("[AgentRunner] Error in subscribe callback:", subscribeErr);
          if (compactionStepId) {
            this.sendTraceUpdate(session.id, compactionStepId, {
              status: "error",
              title: "Error during context compaction",
            });
            compactionStepId = undefined;
          }
          if (!hasEmittedError) {
            hasEmittedError = true;
            const errorText = toUserFacingErrorText(toErrorText(subscribeErr));
            this.sendMessage(session.id, {
              id: uuidv4(),
              sessionId: session.id,
              role: "assistant",
              turnId,
              content: [{ type: "text", text: `**Error**: ${errorText}` }],
              timestamp: Date.now(),
              executionTimeMs: Date.now() - runStartTime,
              code: detectInsufficientCredits(errorText)
                ? "INSUFFICIENT_BALANCE"
                : undefined,
            });
          }
        }
      };
      const handleNestedEvent = createNestedToolSessionEventHandler({
        tracker: nestedTracker,
        isAborted: () => controller.signal.aborted,
        publish: publishNested,
        handleEvent: handleSessionEvent,
      });
      const unsubscribe = piSession.subscribe((event) => {
        try {
          handleNestedEvent(event);
        } catch (error) {
          // Metadata publication must not escape the SDK event callback.
          logCtxError("[AgentRunner] Nested event handling failed:", error);
        }
      });

      // Execute the prompt — unsubscribe in finally to prevent event listener leak
      try {
        if (provider === "ollama") {
          log(
            "[AgentRunner] Starting Ollama prompt",
            safeStringify({
              sessionId: session.id,
              modelId: piModel.id,
              modelProvider: piModel.provider,
              baseUrl: piModel.baseUrl || runtimeConfig.baseUrl || "",
              usedSyntheticModel:
                resolvedRuntime.trace.piModelSource === "synthetic",
              hasExplicitApiKey: Boolean(apiKey),
              thinkingLevel,
            }),
          );
        }
        // Check if the resolved model supports images
        const modelSupportsImages = piModel.input.includes("image");

        // Extract images from last user message and convert to pi-ai ImageContent
        // format. Inline image blocks (pasted) pass through; image files attached
        // via file_attachment (select/drag) are read and base64-encoded so a
        // vision-capable main model receives them directly.
        const lastUserMsg = existingMessages[existingMessages.length - 1];
        const promptImages: Array<{
          type: "image";
          data: string;
          mimeType: string;
        }> =
          modelSupportsImages &&
          lastUserMsg?.role === "user" &&
          Array.isArray(lastUserMsg.content)
            ? collectPromptImagesFromBlocks(
                lastUserMsg.content,
                session.cwd || app.getPath("userData"),
              )
            : [];

        // 内存 content 通道不等于 SDK JSONL；另行提取并用 custom message 持久化。
        const syntheticContextText =
          lastUserMsg?.role === "user"
            ? collectSyntheticContextText(lastUserMsg.content)
            : "";

        // 元素引用（展示用）就在同一条 lastUserMsg 上，与图片取值同一个模式。
        // 它会被写进 SDK 隐藏消息的 details，供重开会话后气泡回显。
        const elementRefs =
          lastUserMsg?.role === "user" ? lastUserMsg.elSelections : undefined;

        // When the main model cannot view images but the user pasted images,
        // save them to disk under the session working directory so the
        // vision_describe tool can access them. Files persist across rounds.
        let imageGuidancePrefix = "";
        if (!modelSupportsImages && hasImages && lastUserMsg?.role === "user") {
          const userBlocks = lastUserMsg.content as ContentBlock[];
          const workingDir = session.cwd || app.getPath("userData");
          const userImages = userBlocks.filter(
            (c) => c.type === "image",
          ) as Array<{
            type: "image";
            source: { data: string; media_type: string };
          }>;
          const attachmentPaths = collectImageAttachmentPaths(
            userBlocks,
            workingDir,
          );

          if (userImages.length > 0 || attachmentPaths.length > 0) {
            const visionConfigured =
              visionModelConfig?.enabled &&
              Boolean(visionModelConfig.model?.trim());
            const imageCount = userImages.length + attachmentPaths.length;

            if (visionConfigured) {
              try {
                const imagesDir = this.getUserVisionImagesDir();
                const paths: string[] = [...attachmentPaths];

                if (attachmentPaths.length > 0) {
                  log(
                    `[AgentRunner] ${attachmentPaths.length} attached image(s) kept in place for vision_describe`,
                  );
                }

                if (userImages.length > 0) {
                  fs.mkdirSync(imagesDir, { recursive: true });
                  for (let i = 0; i < userImages.length; i++) {
                    const mimeParts =
                      userImages[i].source.media_type.split("/");
                    const ext =
                      mimeParts[1] === "jpeg" ? "jpg" : mimeParts[1] || "jpg";
                    const hash = crypto
                      .createHash("sha256")
                      .update(userImages[i].source.data)
                      .digest("hex")
                      .slice(0, 12);
                    const filename = `user_image_${hash}.${ext}`;
                    const absPath = path.join(imagesDir, filename);
                    fs.writeFileSync(
                      absPath,
                      Buffer.from(userImages[i].source.data, "base64"),
                    );
                    paths.push(absPath);
                  }
                  log(
                    `[AgentRunner] Saved ${userImages.length} image(s) to ${imagesDir}`,
                  );
                }

                const samples =
                  paths.length <= 3
                    ? paths
                        .map((p) => `  vision_describe(path="${p}")`)
                        .join("\n")
                    : `  vision_describe(path="${paths[0]}")\n  ... and ${paths.length - 1} more`;

                imageGuidancePrefix =
                  `[User sent ${imageCount} image(s). ` +
                  `This model cannot view images directly. ` +
                  `Call vision_describe to examine each one:\n${samples}]\n\n`;
              } catch (err) {
                logError(
                  `[AgentRunner] Failed to save user images to disk:`,
                  err,
                );
                imageGuidancePrefix =
                  `[User sent ${imageCount} image(s). ` +
                  `Failed to save them for viewing: ${err instanceof Error ? err.message : String(err)}]\n\n`;
              }
            } else {
              imageGuidancePrefix =
                `[User sent ${imageCount} image(s), but this model cannot ` +
                `view images and no vision model is configured. ` +
                `Suggest the user configure one in Settings > Vision Model.]\n\n`;
            }
          }
        }

        // Try extension command interception with the raw user prompt.
        // The pi SDK's _tryExecuteExtensionCommand checks text.startsWith("/"),
        // but deskwand wraps the prompt with history/preamble (contextualPrompt),
        // which would prevent the SDK from recognizing slash commands.
        // So we detect extension commands here and pass the raw prompt.
        //
        // Extension commands (e.g. /subagents-doctor) are self-contained:
        // they execute a handler registered via pi.registerCommand() and return
        // without invoking the LLM. Passing the raw prompt is safe because the
        // handler doesn't need conversation history or preamble. If a handler
        // needs LLM access, it calls context.prompt() which goes through the
        // full SDK pipeline with system prompts already embedded in the agent.
        //
        // If the raw prompt starts with "/" but does NOT match any extension
        // command, we fall through to the normal contextualPrompt path. The
        // contextualPrompt starts with preamble (not "/"), so the SDK won't
        // attempt double-intercept. The "/..." text appears in the context and
        // the LLM will interpret it naturally as a user instruction.
        let finalPrompt = contextualPrompt;
        // 拦截结果提升到外层作用域（imageGuidancePrefix 拼接处需判断）
        let mapped: { hit: string; finalPrompt: string } | null = null;
        if (prompt.startsWith("/")) {
          const spaceIdx = prompt.indexOf(" ");
          const cmdName =
            spaceIdx > 0 ? prompt.slice(1, spaceIdx) : prompt.slice(1);
          const cached = this.piSessions.get(session.id);
          // 单一真相来源：cached.extensionCommands（会话创建时从 createAgentSession
          // 的 extensionsResult 提取——与 SDK runner 同源）。命中 = SDK 必执行。
          const extCmds = cached?.extensionCommands ?? [];
          mapped = buildInterceptedPrompt(extCmds, prompt);
          if (mapped) {
            finalPrompt = mapped.finalPrompt;
            this.sendToRenderer({
              type: "pi.command-executing",
              payload: { sessionId: session.id, command: mapped.hit },
            });
            log(
              "[AgentRunner] Extension command detected, passing raw prompt:",
              prompt,
              "→",
              mapped.finalPrompt,
            );
          } else {
            log(
              "[AgentRunner] Unknown '/' command, passing through to LLM: cmd=",
              cmdName,
              "knownCmds=",
              extCmds.map((c) => c.name),
            );
          }
        }

        // Prepend image guidance to the final prompt if user sent images
        // to a non-multimodal model. 拦截命中的扩展命令是自包含的（不经 LLM），
        // 前缀拼接会破坏 SDK 的 startsWith("/") 检测——跳过前缀保证命令必执行。
        if (imageGuidancePrefix && !mapped) {
          finalPrompt = imageGuidancePrefix + finalPrompt;
        }

        // 语音情感：同样是「prompt() 之前」的隐藏上下文（spec §5）。
        // 与元素上下文分开判断：它不依赖 synthetic 块，也不给扩展命令附加。
        if (!mapped && !autoGenerated) {
          controller.signal.throwIfAborted();
          await appendSpeakerTone(piSession, turnEmotion);
          controller.signal.throwIfAborted();
        }

        // 元素上下文：**绝不拼进 prompt / contextualPrompt / finalPrompt**。
        // SDK 的 `/skill:` 识别与模板展开依赖原始输入开头，而 `mapped` 只识别
        // 扩展命令，不能代替技能识别——拼前缀会把技能展开搞坏。
        // 改为追加一条 SDK 隐藏 custom message：它同时进入模型上下文与 JSONL，
        // 且 display:false 不污染展示。必须在 prompt() 之前追加：prompt() 会触发
        // 回合，写到它后面 SDK 会把上下文 append 到下一个回合（静默分家）。
        // 扩展命令是自包含处理器，不给它附加模型上下文；自动消息也不复用用户附件。
        if (!mapped && !autoGenerated && syntheticContextText) {
          controller.signal.throwIfAborted();
          await appendElementContext(
            piSession,
            syntheticContextText,
            elementRefs,
          );
          controller.signal.throwIfAborted();
        }

        // pony: Promise.race against abort signal so cancel() can interrupt a stuck prompt()
        const abortPromise = new Promise<never>((_, reject) => {
          const onAbort = () =>
            reject(new DOMException("Aborted", "AbortError"));
          controller.signal.addEventListener("abort", onAbort, { once: true });
        });

        // 语音模式的本轮工具白名单（设计 §2.5）。**每轮都算一次**：上一个 prompt
        // 可能不是语音发的，不恢复就会把只读名单一直留下去。
        // 名单由 applySessionTurnPolicyToSdk 自己从会话注册表推导 —— 这里不再传手写清单
        // （拿 allCustomTools + codingTools 当"全部工具"正是 "Tool X not found" 的成因）。
        applySessionTurnPolicyToSdk(
          session,
          turnProfile,
          piSession,
          this.piSessions.get(session.id),
        );
        // 上下文分类要把「系统提示词 / 工具定义 / 技能」分开，而这三样文本只在 SDK
        // 手里（渲染层只有总量与消息估算）。**必须等工具策略落定后再量**：语音轮会
        // 收窄 active 集合，早一步量到的是上一轮的工具集。语音段同理 —— SDK 的
        // `systemPrompt` 在两次 run 之间回到 base，forced prompt 不在里面，只能用
        // 本轮档案的段落补上。只读 getter，不改提示词文本，所以不动提示词缓存。
        this.reportPromptParts(session.id, piSession, profile);
        // 本轮生效的档案与工具集。与上面那行 "Session thinking level" 同类：
        // 提示词/工具没生效时，这一行能直接判出是 kind 没传到、还是档案没选中。
        const activeToolsThisTurn = piSession.getActiveToolNames();
        logCtx(
          "[AgentRunner] Turn policy: kind=",
          session.kind,
          "requested=",
          turnProfile ?? "none",
          "resolved=",
          profile ? "voice" : "none",
          "activeTools=",
          activeToolsThisTurn.length,
          activeToolsThisTurn.slice(0, 8).join(","),
        );

        const promptResult = autoGenerated
          ? await Promise.race([
              piSession.sendCustomMessage(
                {
                  customType: "auto_generated",
                  content: finalPrompt,
                  display: false,
                },
                { triggerTurn: true },
              ),
              abortPromise,
            ])
          : promptImages.length > 0
            ? await Promise.race([
                piSession.prompt(finalPrompt, {
                  images: promptImages,
                  streamingBehavior: "steer",
                }),
                abortPromise,
              ])
            : await Promise.race([
                piSession.prompt(finalPrompt, {
                  streamingBehavior: "steer",
                }),
                abortPromise,
              ]);
        log(
          "[AgentRunner] prompt() returned:",
          JSON.stringify(promptResult ?? "void").substring(0, 1000),
        );
      } finally {
        try {
          unsubscribe();
        } catch (e) {
          logWarn("[AgentRunner] unsubscribe error:", e);
        }
        for (const runtime of nestedTracker.interrupt()) {
          if (
            runtime.snapshot.source === "live" &&
            runtime.snapshot.parentStatus === "unfinished"
          ) {
            publishNested(runtime.snapshot.parentToolCallId);
          }
        }
        // 重试行是临时状态，任何异常路径都不能让它卡在界面上。
        if (retryRowActive) {
          this.sendToRenderer({
            type: "session.retry",
            payload: { sessionId: session.id, active: false, attempt: 0 },
          });
        }
        if (ollamaColdStartTimerId) clearTimeout(ollamaColdStartTimerId);
      }

      logTiming("pi-coding-agent prompt completed", runStartTime);

      // Complete - update the initial thinking step
      this.sendTraceUpdate(session.id, thinkingStepId, {
        status: terminalErrorText ? "error" : "completed",
        title: terminalErrorText ? "Request failed" : "Task completed",
      });
      if (!terminalErrorText) {
        turnCompletedNormally = true;
      }
    } catch (error) {
      outcomeTracker.markThrown(error);
      if (error instanceof Error && error.name === "AbortError") {
        logCtx("[AgentRunner] Aborted");
        this.sendTraceUpdate(session.id, thinkingStepId, {
          status: "completed",
          title: "Cancelled",
        });
      } else {
        logCtxError("[AgentRunner] Error:", error);

        const rawErrorText = toErrorText(error);
        const errorText = toUserFacingErrorText(rawErrorText);
        // Bucket from the raw provider text — it is language-independent, unlike
        // the localised string above. The raw text itself is never sent.
        outcomeTracker.setTerminalError(categorizeErrorText(rawErrorText));
        const errorMsg: Message = {
          id: uuidv4(),
          sessionId: session.id,
          role: "assistant",
          turnId,
          content: [{ type: "text", text: `**Error**: ${errorText}` }],
          timestamp: Date.now(),
          executionTimeMs: Date.now() - runStartTime,
          code: detectInsufficientCredits(errorText)
            ? "INSUFFICIENT_BALANCE"
            : undefined,
        };
        this.sendMessage(session.id, errorMsg);

        this.sendTraceStep(session.id, {
          id: uuidv4(),
          type: "thinking",
          status: "error",
          title: "Error occurred",
          timestamp: Date.now(),
        });

        // Mark so session-manager doesn't report again
        if (error instanceof Error) {
          (
            error as Error & { alreadyReportedToUser?: boolean }
          ).alreadyReportedToUser = true;
        }
      }
    } finally {
      this.activeControllers.delete(session.id);
      this.pathResolver.unregisterSession(session.id);

      // pony: user-aborted → dispose cached piSession so next request starts fresh
      if (controller.signal.aborted) {
        const cached = this.piSessions.get(session.id);
        if (cached) {
          this.piSessions.delete(session.id);
          this.releaseSubagentSession(session.id);
          this.disposeCachedPiSession(cached);
        }
      }

      // Sync changes from sandbox back to host OS (but don't cleanup - sandbox persists)
      if (useSandboxIsolation && sandboxPath) {
        try {
          const sandbox = getSandboxAdapter();

          if (sandbox.isWSL) {
            log("[AgentRunner] Syncing sandbox changes to Windows...");
            const syncResult = await SandboxSync.syncToWindows(session.id);
            if (syncResult.success) {
              log("[AgentRunner] Sync completed successfully");
            } else {
              logError("[AgentRunner] Sync failed:", syncResult.error);
            }
          } else if (sandbox.isLima) {
            log("[AgentRunner] Syncing sandbox changes to macOS...");
            const { LimaSync } = await import("../sandbox/lima-sync");
            const syncResult = await LimaSync.syncToMac(session.id);
            if (syncResult.success) {
              log("[AgentRunner] Sync completed successfully");
            } else {
              logError("[AgentRunner] Sync failed:", syncResult.error);
            }
          }
        } catch (syncErr) {
          logError("[AgentRunner] Sandbox sync error:", syncErr);
          this.sendMessage(session.id, {
            id: uuidv4(),
            sessionId: session.id,
            role: "assistant",
            turnId,
            content: [
              {
                type: "text",
                text: `**Warning**: Sandbox sync failed: ${syncErr instanceof Error ? syncErr.message : String(syncErr)}`,
              },
            ],
            timestamp: Date.now(),
            executionTimeMs: Date.now() - runStartTime,
          });
        }
      }

      // ---- Background review (skill + memory) ----
      if (this._turnFinalizer && turnCompletedNormally) {
        try {
          this._turnFinalizer.onTurnComplete({
            sessionId: session.id,
            messages: existingMessages,
            hasFinalResponse: true,
            interrupted: false,
            isProjectMode: session.isProjectMode,
          });
        } catch (reviewErr) {
          logError("[AgentRunner] TurnFinalizer error:", reviewErr);
        }
      }
    }

    // 放在 try/catch/finally 之后：只有清理（含 finally 的收尾）跑完，本轮结果才成立。
    const outcome = outcomeTracker.resolve(controller.signal.aborted);
    if (outcome === "success") {
      void trackEvent("reply_ok");
    } else if (outcome === "failure") {
      void trackEvent("error", {
        code: outcomeTracker.getTerminalErrorCategory() ?? "other",
      });
    }
    return outcome;
  }

  cancel(sessionId: string): void {
    const controller = this.activeControllers.get(sessionId);
    if (controller) controller.abort();

    // Abort the underlying pi-ai SDK session so in-flight HTTP requests
    // are interrupted. Without this, piSession.prompt() may block indefinitely.
    const cached = this.piSessions.get(sessionId);
    if (cached) {
      cached.session.abort().catch((e) => {
        logWarn("[AgentRunner] pi session abort rejected:", e);
      });
    }
  }

  /** 把正在跑的终端工具调用转后台。返回 false = 该调用不在跑。 */
  detachShellTask(sessionId: string, toolCallId: string): boolean {
    const hub = this.shellDetachHubs.get(sessionId);
    if (!hub) return false;
    // 名额先查：超限要明确失败，而不是把调用摘出去之后再退化成前台
    if (!this.shellTasks.canPromote(sessionId)) return false;
    return hub.request(toolCallId);
  }

  cancelShellTask(sessionId: string, taskId: string): boolean {
    return this.shellTasks.cancel(sessionId, taskId);
  }

  listShellTasks(sessionId: string): ShellTask[] {
    return this.shellTasks.list(sessionId);
  }

  /** 会话被删除时收尾：kill 在跑的任务并丢掉 detach hub。stop 不走这条。 */
  disposeShellTasks(sessionId: string): void {
    this.shellTasks.disposeSession(sessionId);
    this.shellDetachHubs.delete(sessionId);
  }

  killAllShellTasks(): void {
    this.shellTasks.killAll();
    this.shellDetachHubs.clear();
  }

  /**
   * Inject a steering message during agent execution (SDK native steer).
   *
   * @returns true = 已确认进 SDK 引导队列；false = 没能入队（调用方不该
   *   再假装送达，例如解掉挂起的 ask_user）。
   */
  async steer(
    sessionId: string,
    text: string,
    requestId: string,
    images?: ImageContent[],
  ): Promise<boolean> {
    const cached = this.piSessions.get(sessionId);
    if (!cached) {
      logWarn("[AgentRunner] steer: no active piSession for", sessionId);
      this.sendToRenderer({
        type: "session.steer.result",
        payload: {
          sessionId,
          status: "failed",
          text,
          requestId,
          reason: "no-active-session",
        },
      });
      return false;
    }
    // 转换 renderer ImageContent（source 嵌套）→ pi-ai ImageContent（data/mimeType 平铺）
    const piImages = (images ?? []).map((img) => ({
      type: "image" as const,
      data: img.source.data,
      mimeType: img.source.media_type,
    }));
    try {
      await cached.session.steer(text, piImages);
      log("[AgentRunner] steer queued:", text.substring(0, 80));
      // 建立送达基线：resolve 后消息已在队列，读取当前长度。
      // 若读数为 0（极快消费场景，消息入队即被注入）→ 直接 delivered，
      // 避免基线缺失导致记录永久卡在 injecting。
      const queueLen =
        typeof cached.session.getSteeringMessages === "function"
          ? cached.session.getSteeringMessages().length
          : 0;
      if (queueLen === 0) {
        this.sendToRenderer({
          type: "session.steer.delivered",
          payload: { sessionId, text, requestId },
        });
      } else {
        const pending = this.pendingSteerDeliveries.get(sessionId) ?? [];
        pending.push({ requestId, text });
        this.pendingSteerDeliveries.set(sessionId, pending);
      }
      this.lastSteeringLengths.set(sessionId, queueLen);
      this.sendToRenderer({
        type: "session.steer.result",
        payload: { sessionId, status: "accepted", text, requestId },
      });
      return true;
    } catch (e) {
      logError("[AgentRunner] steer failed:", e);
      this.sendToRenderer({
        type: "session.steer.result",
        payload: {
          sessionId,
          status: "failed",
          text,
          requestId,
          reason: "sdk-error",
        },
      });
      return false;
    }
  }

  /** queue_update 送达判定：队列长度较上次快照减少 n → 按 FIFO 把最早的
   *  n 条 pending steer 标记为 delivered（不做文本匹配，规避 SDK 文本规范化）。
   *  用箭头函数属性保证被测试/订阅方直接调用时 this 绑定正确。 */
  private handleQueueUpdate = (
    sessionId: string,
    steering: readonly string[],
  ): void => {
    const prevLen = this.lastSteeringLengths.get(sessionId);
    const newLen = steering.length;
    if (prevLen !== undefined && newLen < prevLen) {
      const pending = this.pendingSteerDeliveries.get(sessionId);
      const consumed = pending ? pending.splice(0, prevLen - newLen) : [];
      for (const item of consumed) {
        this.sendToRenderer({
          type: "session.steer.delivered",
          payload: {
            sessionId,
            text: item.text,
            requestId: item.requestId,
          },
        });
      }
    }
    this.lastSteeringLengths.set(sessionId, newLen);
  };

  /** queue_update 事件两种形状归一化：harness 事件用 steer key，session mirror
   *  用 steering key（session 会把 harness 事件原样 re-emit，两种都可能收到）。
   *  用箭头函数属性保证被测试/订阅方直接调用时 this 绑定正确。 */
  private resolveQueueUpdateSteering = (event: {
    steering?: readonly string[];
    steer?: readonly string[];
  }): readonly string[] => event.steer ?? event.steering ?? [];

  /** agent 回合结束（无重试）时 flush 未送达的 steer：对每条 pending 发
   *  failed(session-stopped) 事件（渲染层标红、回填输入框），并调用
   *  session.clearQueue() 清掉 harness 残留队列，防下个回合 runLoop drain
   *  旧 steer 造成双注入。用箭头函数属性保证被测试/订阅方直接调用时 this
   *  绑定正确。 */
  private flushUndeliveredSteers = (sessionId: string): void => {
    const pending = this.pendingSteerDeliveries.get(sessionId);
    if (!pending || pending.length === 0) return;
    for (const item of pending) {
      this.sendToRenderer({
        type: "session.steer.result",
        payload: {
          sessionId,
          status: "failed",
          text: item.text,
          requestId: item.requestId,
          reason: "session-stopped",
        },
      });
    }
    this.pendingSteerDeliveries.delete(sessionId);
    const cached = this.piSessions.get(sessionId);
    if (cached) {
      cached.session.clearQueue();
    }
  };

  /** Manually compact the conversation for a session. */
  async compact(
    sessionId: string,
    instructions?: string,
  ): Promise<"compacted" | "already-compacted" | "skipped"> {
    // Guard against double-trigger before the renderer's running-event
    // round-trip (e.g. two rapid /compact invocations).
    if (this.compactInFlight.has(sessionId)) {
      log("[AgentRunner] Compaction already in flight for session:", sessionId);
      return "already-compacted";
    }
    this.compactInFlight.add(sessionId);
    let cached: CachedPiSession | null = this.piSessions.get(sessionId) ?? null;
    try {
      // No in-memory pi session (app restart, aborted run, cache eviction):
      // restore a minimal session from the persisted JSONL so manual
      // compaction still works for long conversations — the most common
      // /compact scenario.
      if (!cached) {
        const session = this.getSessionInfo?.(sessionId);
        const piSessionFile = session?.piSessionFile;
        if (!session || !piSessionFile || !fs.existsSync(piSessionFile)) {
          // No persisted conversation — nothing in memory or on disk to compact.
          logWarn(
            "[AgentRunner] No pi session or session file to compact for:",
            sessionId,
          );
          return "skipped";
        }
        if (piSessionFileContainsLegacyMemoryContext(piSessionFile)) {
          // Legacy memory-context files are ignored by the runner (rebuilds
          // from DB); compacting them would summarize stale content.
          logWarn(
            "[AgentRunner] Skipping compact for legacy memory-context session file:",
            sessionId,
          );
          return "skipped";
        }
        try {
          cached = await this.createColdStartSessionForCompaction(
            sessionId,
            session,
            piSessionFile,
          );
        } catch (error) {
          logError(
            "[AgentRunner] Failed to restore pi session for compaction:",
            error,
          );
          this.sendToRenderer({
            type: "session.compaction",
            payload: { sessionId, status: "failed" },
          });
          throw error;
        }
        if (!cached) {
          // Compaction disabled for this session's context window (< 16K).
          logWarn(
            "[AgentRunner] Compaction disabled for small context window:",
            sessionId,
          );
          return "skipped";
        }
        this.coldStartCompactionSessions.set(sessionId, cached.session);
      }

      this.sendToRenderer({
        type: "session.compaction",
        payload: { sessionId, status: "running" },
      });
      try {
        const result = await cached.session.compact(instructions);
        this.sendToRenderer({
          type: "session.compaction",
          payload: {
            sessionId,
            status: "success",
            ...(typeof result.estimatedTokensAfter === "number"
              ? { estimatedTokens: result.estimatedTokensAfter }
              : {}),
          },
        });
        log("[AgentRunner] Compaction completed for session:", sessionId);
        return "compacted";
      } catch (error: unknown) {
        const errorName =
          error instanceof Error ? error.name : "UnknownCompactionError";
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        if (errorMessage.includes("Already compacted")) {
          this.sendToRenderer({
            type: "session.compaction",
            payload: { sessionId, status: "success" },
          });
          log("[AgentRunner] Session already compacted:", sessionId);
          return "already-compacted";
        }
        // Below the compaction threshold — inform the user instead of
        // surfacing it as a failure.
        if (errorMessage.includes("Nothing to compact")) {
          log("[AgentRunner] Nothing to compact for session:", sessionId);
          return "skipped";
        }
        // Treat intentional abort as a normal completion
        if (
          errorMessage.toLowerCase().includes("abort") ||
          errorName === "AbortError"
        ) {
          this.sendToRenderer({
            type: "session.compaction",
            payload: { sessionId, status: "aborted" },
          });
          log("[AgentRunner] Compaction aborted for session:", sessionId);
          return "compacted";
        }
        this.sendToRenderer({
          type: "session.compaction",
          payload: { sessionId, status: "failed" },
        });
        throw error;
      }
    } finally {
      this.compactInFlight.delete(sessionId);
      // Dispose the cold-restored session — it lacks the full tool/extension
      // setup a real run needs; the next run rebuilds it properly. Identity
      // check via the map: the cached path never enters it.
      const tempSession = this.coldStartCompactionSessions.get(sessionId);
      if (cached && tempSession === cached.session) {
        this.coldStartCompactionSessions.delete(sessionId);
        this.disposeCachedPiSession(cached);
        // Release the ModelRuntime this cold-start created (if any) so
        // repeated cold compacts across many sessions don't accumulate.
        if (cached.createdRuntime) {
          unregisterSessionModelRuntime(cached.createdRuntime);
          this.sessionModelRuntimes.delete(sessionId);
        }
      }
    }
  }

  /**
   * Build a minimal pi session from the persisted JSONL so manual compaction
   * works after restart/abort/eviction when no in-memory session exists.
   * The session is intentionally light (no tools/extensions): compaction
   * only needs model + auth + session history for the summarization call.
   */
  private async createColdStartSessionForCompaction(
    sessionId: string,
    session: Session,
    restoreFile: string,
  ): Promise<CachedPiSession | null> {
    const resolvedRuntime = await modelResolutionService.resolve({
      sessionProviderProfileKey: session.providerProfileKey,
      sessionModel: session.model,
      appConfig: configStore.getAll(),
    });
    const provider = resolvedRuntime.providerType || "anthropic";
    const piModel = resolvedRuntime.piModel;
    const apiKey = resolvedRuntime.apiKey?.trim();

    // Compaction is deliberately disabled for tiny windows (< 16K): weak
    // models produce unreliable summaries. prepareCompaction() ignores the
    // enabled flag, so short-circuit here instead of reporting
    // "Nothing to compact" for a large session.
    const compactionSettings = resolveCompactionSettingsForWindow(
      piModel.contextWindow || 128000,
    );
    if (!compactionSettings.enabled) {
      return null;
    }

    let createdRuntime: ModelRuntime | undefined;
    const modelRuntime = await getOrCreateSessionRuntime(
      this.sessionModelRuntimes,
      sessionId,
      async () => {
        const runtime = await createSessionModelRuntime(getAuthPath());
        registerSessionModelRuntime(runtime);
        createdRuntime = runtime;
        return runtime;
      },
    );
    // Custom profiles resolve to deskwand:<profileKey> providers (see
    // modelResolutionService) — register them on this runtime so auth
    // resolution for the compaction summarization call can find them.
    await registerDeskWandProviders(modelRuntime);
    if (apiKey && provider !== "oauth") {
      const piProvider = provider === "custom" ? piModel.provider : provider;
      await modelRuntime.setRuntimeApiKey(piProvider, apiKey);
      if (piModel.provider !== piProvider) {
        await modelRuntime.setRuntimeApiKey(piModel.provider, apiKey);
      }
    }

    const thinkingLevel = session.thinkingLevel ?? "medium";
    const effectiveCwd = session.cwd || app.getPath("userData");
    let piSession: PiAgentSession;
    try {
      const created = await createAgentSession({
        model: piModel,
        thinkingLevel,
        modelRuntime,
        sessionManager: PiSessionManager.open(
          restoreFile,
          path.dirname(restoreFile),
        ),
        settingsManager: PiSettingsManager.inMemory({
          compaction: compactionSettings,
          retry: {
            enabled: true,
            // 见 design-docs/2026-09-22-network-retry-policy.md §4.2 / §4.3
            maxRetries: 2,
            baseDelayMs: 2000,
            maxAgentDelayMs: 60000,
            unbounded: true,
          },
        }),
        cwd: effectiveCwd,
        noTools: "all",
      });
      piSession = created.session;
    } catch (error) {
      // Session creation failed after the runtime was registered — release it.
      if (createdRuntime) {
        unregisterSessionModelRuntime(createdRuntime);
        this.sessionModelRuntimes.delete(sessionId);
      }
      throw error;
    }
    log(
      "[AgentRunner] Cold-start compact: restored pi session from:",
      restoreFile,
    );
    return {
      session: piSession,
      modelId: piModel.id,
      thinkingLevel,
      runtimeSignature: "",
      extensionSignature: "",
      createdRuntime,
      piSessionFile: restoreFile,
    };
  }

  /** Abort an in-progress manual compaction for a session. */
  abortCompaction(sessionId: string): void {
    const cached = this.piSessions.get(sessionId);
    const coldStart = this.coldStartCompactionSessions.get(sessionId);
    const target = cached?.session ?? coldStart;
    if (!target) return;
    log("[AgentRunner] Aborting compaction for session:", sessionId);
    target.abortCompaction();
  }

  private sendTraceStep(sessionId: string, step: TraceStep): void {
    log(`[Trace] ${step.type}: ${step.title}`);
    this.sendToRenderer({ type: "trace.step", payload: { sessionId, step } });
  }

  private sendTraceUpdate(
    sessionId: string,
    stepId: string,
    updates: Partial<TraceStep>,
  ): void {
    this.sendToRenderer({
      type: "trace.update",
      payload: { sessionId, stepId, updates },
    });
  }

  private sendMessage(sessionId: string, message: Message): void {
    // Save message to database for persistence
    if (this.saveMessage) {
      this.saveMessage(message);
    }
    // Send to renderer for UI update
    this.sendToRenderer({
      type: "stream.message",
      payload: { sessionId, message, turnId: message.turnId },
    });
  }

  private sendPartial(sessionId: string, delta: string, turnId?: string): void {
    this.sendToRenderer({
      type: "stream.partial",
      payload: { sessionId, delta, turnId },
    });
  }

  /**
   * 把「系统提示词 / 工具定义 / 技能」三块的量级发给渲染层。
   *
   * 渲染层拿它当权重，把「总量 − 消息侧」的残差分成三行。量失败就不发：
   * 那边会退回一行「系统提示词与工具」，比发一堆 0 让三行凭空消失好。
   *
   * **值没变就不发**：稳态下每轮量出来的一模一样，而每次发都是一个新对象，
   * 会让渲染层的 useMemo / effect 白跑一遍。缓存挂在会话记录上，随会话淘汰一起走。
   */
  private reportPromptParts(
    sessionId: string,
    piSession: PiAgentSession,
    profile?: TurnProfile,
  ): void {
    const record = this.piSessions.get(sessionId);
    try {
      const parts = measureSessionPromptParts(
        piSession,
        profile?.systemPromptSection,
      );
      const last = record?.promptParts;
      if (
        last &&
        last.promptTokens === parts.promptTokens &&
        last.toolTokens === parts.toolTokens &&
        last.skillTokens === parts.skillTokens
      ) {
        return;
      }
      if (record) record.promptParts = parts;
      this.sendToRenderer({
        type: "session.promptParts",
        payload: { sessionId, ...parts },
      });
    } catch (error) {
      logWarn("[AgentRunner] Failed to measure prompt parts:", error);
    }
  }
}

type CompactionLifecycleEvent =
  | { type: "compaction_start" }
  | {
      type: "compaction_end";
      aborted: boolean;
      errorMessage?: string;
      result?: { estimatedTokensAfter?: number };
    };

type CompactionLifecyclePayload = Extract<
  ServerEvent,
  { type: "session.compaction" }
>["payload"];

export function resolveCompactionLifecyclePayload(
  sessionId: string,
  event: CompactionLifecycleEvent,
): CompactionLifecyclePayload {
  if (event.type === "compaction_start") {
    return { sessionId, status: "running" };
  }

  const status = event.aborted
    ? "aborted"
    : event.errorMessage
      ? "failed"
      : "success";
  return {
    sessionId,
    status,
    ...(status === "success" &&
    typeof event.result?.estimatedTokensAfter === "number"
      ? { estimatedTokens: event.result.estimatedTokensAfter }
      : {}),
  };
}

export type RetryLifecycleEvent =
  | { type: "auto_retry_start"; attempt: number }
  | { type: "auto_retry_end"; attempt: number };

export interface RetryLifecyclePayload {
  sessionId: string;
  active: boolean;
  attempt: number;
}

/**
 * 把 SDK 的重试生命周期事件归一化成渲染层的临时状态。
 * 刻意不区分错误类型（网络 / 上游 / 限流）：多一个映射就多一处会漂移的真相，
 * 而用户只需要知道“它还在试、这是第几次”。
 */
export function resolveRetryLifecyclePayload(
  sessionId: string,
  event: RetryLifecycleEvent,
): RetryLifecyclePayload {
  return {
    sessionId,
    active: event.type === "auto_retry_start",
    attempt: event.attempt,
  };
}

/** 一轮任务对桌宠而言的最终结果。 */
export type AgentTurnOutcome = "success" | "failure" | "cancelled" | "unknown";

/**
 * 把 SDK 事件流与取消信号归约成一轮任务的最终结果。
 *
 * `agent_end` 带 `willRetry` 时本回合还会被重跑，此时既不算成功也不算失败；
 * 只有非重试的 `agent_end` 才让结果成立。信号不可用时返回 `unknown`，调用方
 * 必须当作“没有结论”处理——把未抛错当成功会让桌宠对失败任务闪亮。
 */
export class TurnOutcomeTracker {
  private settled = false;
  private terminalError: ErrorCategory | undefined;
  private thrown = false;

  observeEvent(event: { type?: string; willRetry?: boolean }): void {
    if (event?.type !== "agent_end") return;
    this.settled = !event.willRetry;
  }

  /** Records the coarse bucket of a terminal error — never the raw text. */
  setTerminalError(category: ErrorCategory | undefined): void {
    this.terminalError = category;
  }

  getTerminalErrorCategory(): ErrorCategory | undefined {
    return this.terminalError;
  }

  markThrown(_error: unknown): void {
    this.thrown = true;
  }

  resolve(aborted: boolean): AgentTurnOutcome {
    if (aborted) return "cancelled";
    if (this.thrown) return "failure";
    if (!this.settled) return "unknown";
    return this.terminalError !== undefined ? "failure" : "success";
  }
}

/** Reset SDK capabilities and cached output format before each prompt. */
/**
 * 每轮的 active 集合 = 策略算出的名单，**按 exposure 过滤**后交给 SDK。
 *
 * 为什么要过滤：`setActiveToolsByName()` 是按名字声明工具、**绕过 exposure** 的
 * （SDK 的 `_applyToolLoadout` 只过滤 `hidden`）。降到 codemode 层的工具
 * （A1：浏览器 / office / 视觉 / OCR / TTS）一旦被这样重新声明，就又回到了提示里，
 * 降级收益当场归零 —— 实测：`setActiveToolsByName([...所有名字])` 之后，
 * `getActiveToolNames()` 里又出现了 codemode 暴露的工具。
 *
 * 为什么还要保证 `codemode` 活跃：它是这些工具唯一的入口（模型在脚本里
 * `tools.<name>({...})` 调用）。pi 的 codemode 激活原本是「派生」的（有 codemode 暴露的
 * MCP server 连上时由上游激活），`mode: "on"` 并不会自己激活它；A1 之后 codemode
 * 成为常驻网关，这里显式加进 active，否则浏览器 / 文档 / 看图 / OCR / TTS 会集体失联。
 */
export function applySessionTurnPolicyToSdk(
  session: Session,
  requestedProfile: TurnProfileName | undefined,
  piSession: Pick<
    PiAgentSession,
    "setActiveToolsByName" | "getActiveToolNames"
  > & {
    getAllTools: () => readonly { name: string; exposure: ToolExposure }[];
  },
  sessionRecord?: { turnProfile?: TurnProfile },
): void {
  const registry = piSession.getAllTools();
  // DeskBand 代码里唯一的 per-turn active 集合写入点：该收窄的只有语音轮；非语音轮只是把集合
  // 恢复成注册表的默认（= pi 建会话时的那一份）。别在这里再写"策略清单"。
  // （注册事件与 MCP 扩展仍会自己写 active —— 那是 pi 的正常路径，与本函数无关。）
  //
  // 输入必须来自**会话注册表**：用 DeskBand 自有清单（allCustomTools + codingTools）时，
  // 扩展注册的工具（pi-subagents 的 Agent / SubagentWorkflow / get_subagent_result /
  // steer_subagent）与 SDK 基础工具（grep / find / ls / powershell）不在名单里，而
  // setActiveToolsByName() 是替换语义 ⇒ 每轮策略一跑就把它们摘掉，模型得到
  // 「Tool X not found」（证据见 design-docs/2026-10-09-turn-loadout-*）。
  const availableTools = registry
    .filter(
      (tool) => tool.exposure === "direct" || tool.exposure === "model-only",
    )
    .map((tool) => tool.name);
  const { activeToolNames, profile } = resolveSessionTurnPolicy(
    session,
    requestedProfile,
    availableTools,
  );
  const exposureByName = new Map(
    registry.map((tool) => [tool.name, tool.exposure]),
  );
  const next = activeToolNames.filter((name) => {
    const exposure = exposureByName.get(name);
    return exposure === "direct" || exposure === "model-only";
  });
  const hasCodemodeOnlyTools = [...exposureByName.values()].some(
    (exposure) => exposure === "codemode" || exposure === "deferred",
  );
  if (
    hasCodemodeOnlyTools &&
    exposureByName.has("codemode") &&
    !next.includes("codemode")
  ) {
    next.push("codemode");
  }
  // setActiveToolsByName() 会无条件重建系统提示词（SDK 的 _rebuildSystemPrompt 没有短路；
  // pi-subagents 的 renarrow() 为此也加了同款守卫）。名单没变就别写 —— 不然稳态每轮白付
  // 一次重建，而"前缀字节稳定"才是 prompt cache 能命中的前提。
  // 比较按集合，不按顺序：1.6.0 起 SDK 保留既有工具的顺序、只把新激活的追加到末尾
  // （`_applyToolLoadout`），所以写一次之后 current 的次序不再等于注册表次序 ——
  // 按顺序比会让稳态每轮都判成"变了"，把提示词缓存打掉。
  const current = piSession.getActiveToolNames();
  const currentSet = new Set(current);
  const unchanged =
    current.length === next.length &&
    next.every((name) => currentSet.has(name));
  if (!unchanged) piSession.setActiveToolsByName(next);
  if (sessionRecord) sessionRecord.turnProfile = profile;
}

/** 释放常驻 pi 会话的等待上限：超过就拒绝回滚（此时文件还没被碰过）。 */
export const REWIND_DISPOSE_TIMEOUT_MS = 10_000;

/** 只保留本会话文件最新的那一份回滚快照。 */
function pruneRewindBackups(file: string, keepPath: string): void {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.rewind-`;
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(prefix) || !name.endsWith(".bak")) continue;
    const full = path.join(dir, name);
    if (full === keepPath) continue;
    fs.rmSync(full, { force: true });
  }
}

/** rename 覆盖：Windows 上被 Defender/索引器短暂占用会 EPERM，重试 3 次。 */
async function renameSessionFile(tmp: string, file: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 2 || (code !== "EPERM" && code !== "EBUSY")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

/**
 * 把 JSONL 重写成 root→keepEntryId 这条路径（原地、原子）。
 *
 * 保留区含**全部** entry 类型：compaction 摘要、model/thinking 变更、
 * branch_summary、custom_message 都在上下文里，只留 message 会让上下文变形。
 */
export async function rewriteSessionFileTo(
  file: string,
  keepEntryId: string,
): Promise<{ backupPath: string; keptEntries: number }> {
  // 备份必须发生在 open 之前：pi 打开缺 version 的旧文件时会迁移并重写它，
  // 之后再复制就只剩迁移后的内容，原始字节就没了
  const backupPath = `${file}.rewind-${Date.now()}.bak`;
  fs.copyFileSync(file, backupPath);
  pruneRewindBackups(file, backupPath);

  const source = PiSessionManager.open(file);
  const header = source.getHeader();
  if (!header) throw new Error(t("errors.rewindFailed"));
  const branch = source.getBranch(keepEntryId);
  if (branch.length === 0 || branch[branch.length - 1].id !== keepEntryId) {
    throw new Error(t("errors.rewindPointNotAllowed"));
  }
  const keptIds = new Set(branch.map((entry) => entry.id));
  for (const entry of branch) {
    if (entry.type === "compaction" && !keptIds.has(entry.firstKeptEntryId)) {
      // 摘要指向保留区之外的条目：树不线性或文件损坏，不写任何东西
      throw new Error(t("errors.rewindPointNotAllowed"));
    }
  }

  const tmp = `${file}.rewind-tmp-${process.pid}`;
  try {
    const fd = fs.openSync(tmp, "w");
    try {
      fs.writeFileSync(fd, `${JSON.stringify(header)}\n`);
      for (const entry of branch) {
        // 每行必须以 \n 结尾：loadEntriesFromFile 会在缺终止符时补一个换行
        fs.writeFileSync(fd, `${JSON.stringify(entry)}\n`);
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    await renameSessionFile(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }

  // 复核：重开必须正好停在这个点，否则说明写入/树结构有问题
  let verified = false;
  try {
    const reopened = PiSessionManager.open(file);
    verified =
      reopened.getLeafId() === keepEntryId &&
      reopened.getEntryCount() === branch.length;
  } catch {
    verified = false;
  }
  if (!verified) {
    fs.copyFileSync(backupPath, file);
    throw new Error(t("errors.rewindFailed"));
  }
  return { backupPath, keptEntries: branch.length };
}

/**
 * codemode 脚本的意图约定。脚本首行写一句 `// 意图`，界面拿它当脚本行的标题
 * （读取见 src/renderer/utils/codemode-script-label.ts）——不占用工具参数，
 * 所以不需要改 codemode 的 schema。
 */
const codemodeIntentPrefix =
  "Start every codemode script with one `// …` line naming what the script does, " +
  "in the user's language, 5–12 words (after any `// @options` line). " +
  "It is shown to the user as the script's title.";
