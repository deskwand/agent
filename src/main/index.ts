/**
 * @module main/index
 *
 * Electron main-process entry point (2181 lines).
 *
 * Responsibilities:
 * - App lifecycle: ready, activate, before-quit, window-will-close
 * - Central IPC hub: ~60 handlers namespaced as config.*, mcp.*, session.*,
 *   sandbox.*, logs.*, remote.*, schedule.*, etc.
 * - BrowserWindow creation and deep-link / protocol handling
 *
 * Dependencies: session-manager, config-store, mcp-manager, sandbox-adapter,
 *               skills-manager, scheduled-task-manager, nav-server, remote-manager
 */
import "./setup-userdata";
import {
  VALID_THEME_ACCENTS,
  VALID_THEME_PRESETS,
  type ThemeAccent,
} from "../shared/theme";
import { isChatWidth } from "../shared/chat-width";
import { renderOfficePreview } from "./office/office-preview";
import { findFileByName } from "./utils/find-file-by-name";
import { resolveFileReference } from "./files/resolve-reference";
import {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  screen,
  shell,
  Menu,
  nativeTheme,
  session,
  Tray,
} from "electron";
import { randomUUID } from "node:crypto";
import { join, resolve, dirname, isAbsolute, basename, extname } from "path";
import * as fs from "fs";
import { writeFile, mkdir, readFile, unlink, rm } from "fs/promises";
import { tmpdir, homedir } from "os";
import JSZip from "jszip";
import { createHash } from "crypto";
import { execFileSync } from "child_process";
import { config } from "dotenv";
import { initDatabase, closeDatabase, getDatabase } from "./db/database";
import { registerVaultIpc } from "./vault/ipc";
import { scanWorkspaceFiles } from "./workspace-file-scan";
import { scanRemoteWorkspace } from "./sandbox/ssh-remote-query";
import { SessionManager } from "./session/session-manager";
import {
  createPetWindowController,
  type PetWindowController,
} from "./desktop-pet/pet-window";
import { createPetImageStore } from "./desktop-pet/pet-image";
import { createPetImageActions } from "./desktop-pet/pet-image-actions";
import { PET_IMAGE_ERROR_KEYS } from "./desktop-pet/pet-image";
import { SkillsManager, validateSkillName } from "./skills/skills-manager";
import { MemoryService } from "./memory/memory-service";
import { TeammateMemoryRegistry } from "./memory/teammate-memory-registry";
import { IdeaService } from "./ideas/idea-service";
import { IdeasExtension } from "./ideas/ideas-extension";
import { PersistentAgentExtension } from "./agents/persistent-agent-extension";
import type { PersistentAgentManager } from "./agents/persistent-agent-manager";
import {
  createPersistentAgentRuntime,
  notifyApprovalNeeded,
} from "./agents/persistent-agent-runtime";
import { createTeammateStorage } from "./agents/teammate-storage";
import { SessionWakeupExtension } from "./agents/session-wakeup-extension";
import type { SessionWakeupManager } from "./agents/session-wakeup-manager";
import { registerSessionWakeupIpc } from "./agents/session-wakeup-ipc";
import { createSessionWakeupRuntime } from "./agents/session-wakeup-runtime";
import { registerPersistentAgentIpc } from "./agents/persistent-agent-ipc";
import type {
  IdeaCreateInput,
  IdeaStatus,
  IdeaUpdatePatch,
} from "../shared/ideas";
import { MemoryExtension } from "./memory/memory-extension";
import { GoalExtension } from "./extensions/goal-extension";
import {
  BrowserViewManager,
  BROWSER_CDP_PORT,
  installFileDownloadFallback,
} from "./browser/browser-view-manager";
import { renderElementSelectionBlocks } from "./browser/element-selection-block";
import {
  toElementSelectionRefs,
  type ElementSelectionRef,
} from "../shared/element-selection-ref";
import { AgentRuntimeExtensionManager } from "./extensions/agent-runtime-extension-manager";
import {
  PiExtensionHost,
  setSkillsPolicyProvider,
  warmUpExternalSkillScan,
} from "./extensions/pi-extension-host";
import { mergeCommandEntries } from "./extensions/pi-command-registry";
import {
  deletePromptCommand,
  promptCommandFilePath,
  readPromptCommand,
  savePromptCommand,
  toPromptCommandEntries,
} from "./prompts/prompt-command-store";
import { validatePromptCommandName } from "../shared/prompt-command-name";
import {
  DEFAULT_PET_CHARACTER,
  type PetCharacter,
} from "../shared/pet-characters";
import { PiTrustResolver } from "./extensions/pi-trust-resolver";
import { ensureSubagentUsageReporting } from "./usage/subagent-usage-setting";
import {
  initPiUiRuntime,
  resolveUiDialog,
  pendingDialogs,
  injectTuiInput,
  notifyTerminalInput,
  resizeTuiModal,
} from "./extensions/ui/pi-ui-runtime";
import { PiPackageService } from "./extensions/pi-package-service";
import { PiMarketService } from "./extensions/pi-market-service";
import { applyPiPackageDirFix } from "./extensions/pi-sdk-path";
import { VERSION, getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  buildLegacyEnvBridgeSnapshot,
  configStore,
  getPiAiModelPresets,
  PROVIDER_PRESETS,
  type AppConfig,
  type AppTheme,
  type ThemePreset,
  type SaveProviderPayload,
  type ProviderProfileKey,
  enrichProviderModelsFromRegistry,
  setOnConfiguredHook,
} from "./config/config-store";
import { runConfigApiTest } from "./config/config-test-routing";
import {
  readGlobalAgentsMd,
  writeGlobalAgentsMd,
} from "./config/global-agents-md";
import {
  normalizeWebAccessConfig,
  type WebAccessConfig,
} from "../shared/web-access";
import { removeAllWebAccessTempDirs } from "./agent/tools/web-access/session-temp";
import { listOllamaModels } from "./config/ollama-api";
import {
  activateDeskwandMcpServer,
  openExternalUrl,
  setMcpAgentDir,
} from "./mcp/mcp-client-extension";
import { registerConnectorsIpc } from "./connectors";
import { registerMailIpc } from "./mail/ipc";
import { connectAndTest } from "./mail/connect";
import { removeServer, upsertServer } from "./connectors/mcp-config-file";
import { resolveMcpServerPath } from "./connectors/builtin-presets";
import { registerCapabilitiesIpc } from "./capabilities";
import { initStatusStore } from "./connectors/status-store";
import { registerVoiceIpc } from "./voice/ipc";
import { allowPermissionRequest } from "./media-permission";
import { registerEmotionIpc } from "./voice/emotion/ipc";
import type { EmotionIpcHandle } from "./voice/emotion/ipc";
import type { VoiceIpcHandle } from "./voice/ipc";
import { registerTtsIpc } from "./tts/ipc";
import { disposeEngineHost } from "./engine/engine-host";
import type { OcrIpcHandle } from "./ocr/ipc";
import { registerOcrIpc } from "./ocr/ipc";
import type { TtsIpcHandle } from "./tts/ipc";
import { FEED_LISTEN_MAX_ITEMS } from "../shared/feed";
import { mcpToolsSnapshotStatusSource } from "./mcp/mcp-status-source";
import { getSandboxAdapter, shutdownSandbox } from "./sandbox/sandbox-adapter";
import { SandboxSync } from "./sandbox/sandbox-sync";
import { WSLBridge } from "./sandbox/wsl-bridge";
import { LimaBridge } from "./sandbox/lima-bridge";
import { getSandboxBootstrap } from "./sandbox/sandbox-bootstrap";
import { SshConfigService } from "./sandbox/ssh-config-service";
import { getKnownHosts } from "./sandbox/ssh-known-hosts";
import { testSshConnection } from "./sandbox/ssh-test-connection";
import { browseRemote } from "./sandbox/ssh-browser";
import { SshError, type SshHostConfig } from "./sandbox/types";
import { parseWorkspaceCwd } from "../shared/workspace-cwd";
import type {
  ClientEvent,
  ServerEvent,
  ApiTestInput,
  ApiTestResult,
  DiagnosticInput,
  ProviderModelInfo,
  ContentBlock,
} from "../renderer/types";
import type { ElementSelection } from "../shared/ipc-types";
import { remoteManager, type AgentExecutor } from "./remote/remote-manager";
import { remoteRuntimeBootstrap } from "./remote/runtime/remote-runtime-bootstrap";
import { routeRuntimeAssistantEvent } from "./remote/runtime/runtime-session-event-router";
import { remoteConfigStore } from "./remote/remote-config-store";
import type {
  ChannelInstanceConfig,
  ChannelInstanceLog,
  ChannelInstanceStatus,
  PromptCommandSaveInput,
} from "../shared/ipc-types";
import { startNavServer, stopNavServer } from "./nav-server";
import {
  ScheduledTaskManager,
  type ScheduledTaskCreateInput,
  type ScheduledTaskUpdateInput,
} from "./schedule/scheduled-task-manager";
import { createScheduledTaskStore } from "./schedule/scheduled-task-store";
import {
  buildScheduledTaskFallbackTitle,
  buildScheduledTaskTitle,
} from "../shared/schedule/task-title";
import {
  isUncPath,
  isWindowsDrivePath,
  localPathFromAppUrlPathname,
  localPathFromFileUrl,
  decodePathSafely,
} from "../shared/local-file-path";
import { eventRequiresSessionManager } from "./client-event-utils";
import { backfillUsageFromSessions } from "./usage/usage-backfill";
import { getExchangeRates, warmExchangeRateCache } from "./usage/exchange-rate";
import { backfillSubagentUsageFromSessions } from "./usage/usage-subagent-backfill";
import {
  ROLLUP_VERSION,
  isRollupFresh,
  queryUsage,
  rebuildUsageRollup,
  removePooledSubagentRows,
  rollupIntegrityOk,
} from "./usage/usage-store";
import { loadPriceIndex } from "./usage/usage-cost";
import { DEFAULT_USAGE_RANGE, type UsageRange } from "../shared/usage";
import { getUnsupportedWorkspacePathReason } from "./workspace-path-constraints";
import {
  getDefaultWorkingDirPath,
  toWorkspaceKey,
} from "../shared/workspace-path";
import { startTelemetryHeartbeat } from "./telemetry";
import { trackEvent } from "./telemetry-events";
import {
  log,
  logWarn,
  logError,
  getLogFilePath,
  getLogsDirectory,
  getAllLogFiles,
  closeLogFile,
  setDevLogsEnabled,
  isDevLogsEnabled,
} from "./utils/logger";
import { buildDiagnosticsSummary } from "./utils/diagnostics-summary";
import { getLocale, setLocale, t } from "./i18n";
import { autoUpdater } from "electron-updater";
import { initUpdater } from "./updater";
import { initOAuthService } from "./auth/oauth-service";
import { initQuotaIpc } from "./quota";
import { startGoogleAuth } from "./oauth/google-auth-handler";
import { openRouterPkceService } from "./auth/openrouter-pkce-service";
import { shouldDisableHardwareAcceleration } from "./gpu-policy";
import { fetchOpenRouterModels } from "./config/openrouter-models";
import {
  countChangedFilesFromPorcelain,
  countUntrackedFilesFromPorcelain,
  partitionArtifactPaths,
  toRepoRelativePath,
} from "./git-artifact-utils";
import {
  EMPTY_REPO_SUMMARY,
  isNotAGitRepositoryError,
  parseBranchName,
  parseNumstatTotals,
} from "../shared/repo-summary";
import {
  createVideoSourceUrl,
  installVideoProtocol,
  registerVideoProtocolScheme,
} from "./video-protocol";
import {
  installFeedImageProtocol,
  registerFeedImageProtocolScheme,
} from "./feed/feed-image-protocol";
import { FeedService } from "./feed/feed-service";
import { FeedScheduler } from "./feed/feed-scheduler";
import { fetchWebContent, searchWeb } from "./agent/tools/web-access/web-tools";
import { resolveWebAccessProviderAuth } from "./agent/tools/web-access/config-adapter";
import { fetchRemoteUrl } from "./agent/tools/web-access/ssrf-protection";
import { RESULTS_PER_QUERY } from "./feed/feed-collect";
import {
  createTextFetcher,
  fetchSourceBuckets,
  SOURCE_MAX_BYTES,
  SOURCE_TIMEOUT_MS,
} from "./feed/sources/index";
import { runPiAiOneShot, recordAuxUsage } from "./agent/agent-sdk-one-shot";
import {
  buildUtilityAppConfig,
  resolveUtilityModelConfig,
} from "./memory/memory-llm-client";
import { getFeedConfig } from "./config/config-store";
import { ensureModelsDevCatalog } from "./config/models-dev-catalog";
import {
  installArtifactProtocol,
  registerArtifactProtocolScheme,
  resolveArtifactRenderUrl,
} from "./artifact-protocol";

registerVideoProtocolScheme();
registerArtifactProtocolScheme();
registerFeedImageProtocolScheme();

// Current working directory (persisted between sessions)
let currentWorkingDir: string | null = null;

// Diff buffer for review panel (pushed by editor tools)
interface PushedDiff {
  title: string;
  source: "editor";
  content: string; // unified diff text
  createdAt: number;
}
let pushedDiff: PushedDiff | null = null;

// Load .env file from project root (for development)
const envPath = resolve(__dirname, "../../.env");
log("[dotenv] Loading from:", envPath);
const dotenvResult = config({ path: envPath });
if (dotenvResult.error) {
  logWarn("[dotenv] Failed to load .env:", dotenvResult.error.message);
} else {
  log("[dotenv] Loaded successfully");
}

// Saved config is read directly by runtime services; legacy MCP env is injected per subprocess.
if (configStore.isConfigured()) {
  log(
    "[Config] Saved configuration detected. Runtime services will read config directly.",
  );
}

const hardwareAccelerationDisabled = shouldDisableHardwareAcceleration(
  process.platform,
  process.env,
);

if (hardwareAccelerationDisabled) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch("disable-gpu");
  log(
    "[App] Hardware acceleration disabled",
    process.env.DESKWAND_DISABLE_GPU === "1"
      ? "by DESKWAND_DISABLE_GPU=1"
      : "by Linux compatibility policy",
  );
} else {
  log("[App] Hardware acceleration enabled");
}

let mainWindow: BrowserWindow | null = null;
let browserViewManager: BrowserViewManager | null = null;
let sessionManager: SessionManager | null = null;
let skillsManager: SkillsManager | null = null;
let memoryService: MemoryService | null = null;
let ideaService: IdeaService | null = null;
let feedService: FeedService | null = null;
let feedScheduler: FeedScheduler | null = null;
let scheduledTaskManager: ScheduledTaskManager | null = null;
let persistentAgentManager: PersistentAgentManager | null = null;
let sessionWakeupManager: SessionWakeupManager | null = null;
let petWindowController: PetWindowController | null = null;
let voiceIpc: VoiceIpcHandle | null = null;
let ttsIpc: TtsIpcHandle | null = null;
let ocrIpc: OcrIpcHandle | null = null;

function sanitizeDiagnosticBaseUrl(value: string | undefined): string | null {
  if (!value) {
    return null;
  }

  try {
    const parsed = new URL(value);
    const pathname = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.origin}${pathname}`;
  } catch {
    return value.replace(/[?#].*$/, "");
  }
}

async function resolveScheduledTaskTitle(
  prompt: string,
  _cwd?: string,
  fallbackTitle?: string,
): Promise<string> {
  const normalizedPrompt = prompt.trim();
  const fallback = fallbackTitle
    ? buildScheduledTaskTitle(fallbackTitle, getLocale())
    : buildScheduledTaskFallbackTitle(normalizedPrompt, getLocale());
  if (!sessionManager) {
    return fallback;
  }
  try {
    return await sessionManager.generateScheduledTaskTitle(normalizedPrompt);
  } catch (error) {
    logWarn(
      "[Schedule] Failed to generate title via session title flow, using fallback",
      error,
    );
    return fallback;
  }
}

async function waitForDevServer(
  url: string,
  maxAttempts = 30,
  intervalMs = 500,
): Promise<boolean> {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(url, { method: "GET" });
      if (response.ok) {
        if (attempt > 1) {
          log(`[App] Dev server ready after ${attempt} attempt(s): ${url}`);
        }
        return true;
      }
    } catch {
      // Ignore and retry until timeout
    }

    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }

  logWarn(`[App] Dev server did not become ready within timeout: ${url}`);
  return false;
}

// Single-instance lock: skip in dev mode so vite-plugin-electron can restart freely
// without the old process blocking the new one during async cleanup.
const isDev = !!process.env.VITE_DEV_SERVER_URL;
const ELECTRON_DEVTOOLS_DEBUG_PORT = BROWSER_CDP_PORT;

// Enable Chrome DevTools Protocol so the renderer and internal browser can be
// inspected and controlled via CDP (e.g. by chrome-devtools-mcp).
// External Chrome MCP uses 9222 → keep a separate port.
app.commandLine.appendSwitch(
  "remote-debugging-port",
  ELECTRON_DEVTOOLS_DEBUG_PORT,
);
app.commandLine.appendSwitch(
  "remote-allow-origins",
  `http://localhost:${ELECTRON_DEVTOOLS_DEBUG_PORT}`,
);

// Linux sandbox workaround.
//
// AppImage mounts are nosuid → SUID chrome-sandbox helper cannot work.
// deb installs have chrome-sandbox with root:root 4755 (set by postinst script).
// Detect at runtime: only add --no-sandbox when SUID sandbox is not available.
if (process.platform === "linux") {
  // Check whether SUID sandbox is properly configured.
  let suidSandboxOk = false;
  try {
    const sandboxPath = join(dirname(process.execPath), "chrome-sandbox");
    const stats = fs.statSync(sandboxPath);
    // SUID bit (0o4000) + owned by root (uid 0)
    suidSandboxOk = (stats.mode & 0o4000) !== 0 && stats.uid === 0;
  } catch {
    // chrome-sandbox not found — no SUID sandbox available.
  }

  if (!suidSandboxOk) {
    app.commandLine.appendSwitch("no-sandbox");
    log("[App] Linux — SUID sandbox not available, --no-sandbox");
  } else {
    log("[App] Linux — SUID sandbox properly configured, keeping sandbox");
  }
}

const hasSingleInstanceLock = isDev || app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  logWarn("[App] Another instance is already running, quitting this instance");
  app.quit();
} else if (!isDev) {
  app.on("second-instance", () => {
    const existingWindow =
      mainWindow && !mainWindow.isDestroyed()
        ? mainWindow
        : BrowserWindow.getAllWindows().find((window) => !window.isDestroyed());

    if (!existingWindow) {
      log("[App] No existing window found, creating new one");
      createWindow();
      return;
    }

    if (!mainWindow || mainWindow.isDestroyed()) {
      mainWindow = existingWindow;
    }
    if (existingWindow.isMinimized()) {
      existingWindow.restore();
    }
    existingWindow.show();
    existingWindow.focus();
    log("[App] Blocked second instance and focused existing window");
  });
}

// Tray instance (kept alive to prevent GC)
let tray: Tray | null = null;

/**
 * 各套底色的 `--background`，值 = 官方 oklch 的 sRGB 等值（hex）；zinc 暗色例外，
 * 它是本仓登记式改写后的 `#191919`（见 shared/theme-overrides.ts）。
 *
 * 为什么不直接用 globals.css 的值：这里是**主进程**，Electron 的
 * `setBackgroundColor` / `titleBarOverlay` 只吃常规色值，`oklch()` 不在其列。
 * 回归测试 src/tests/main/theme-preset-bg.test.ts 用仓库自己的解析器复算（官方快照 +
 * 登记式改写），防止手抄漂移。
 *
 * ⚠️ 2026-10-10：这张表曾是自造调色板的 7 个 id（graphite/paper/…），而三处查找已改成
 * `|| "zinc"` ⇒ 永远落到 fallback 的旧 hex，原生窗口底色与所选底色脱钩。keyed 成官方 id 修好。
 */
const THEME_PRESET_BG: Record<ThemePreset, { dark: string; light: string }> = {
  // 默认深色是本仓登记式改写过的（暖灰），必须写成字面量：theme-preset-bg.test.ts 用正则
  // 从源码里读这张表，`dark: ZINC_DARK_OVERRIDES.background` 这种写法解析不到（写成字面量
  // 与那份登记的一致性，正是那条测试在守）。
  zinc: { dark: "#191919", light: "#ffffff" },
  neutral: { dark: "#0a0a0a", light: "#ffffff" },
  stone: { dark: "#0c0a09", light: "#ffffff" },
  mauve: { dark: "#0c090c", light: "#ffffff" },
  olive: { dark: "#0c0c09", light: "#ffffff" },
  mist: { dark: "#090b0c", light: "#ffffff" },
  taupe: { dark: "#0c0a09", light: "#ffffff" },
};

function buildMacMenu() {
  if (process.platform !== "darwin") return;

  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: "about" },
        { type: "separator" },
        {
          label: "Preferences…",
          accelerator: "CmdOrCtrl+,",
          click: () =>
            mainWindow?.webContents.send("server-event", {
              type: "navigate",
              payload: "settings",
            }),
        },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "togglefullscreen" },
        { type: "separator" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { role: "resetZoom" },
      ],
    },
    {
      label: "Window",
      submenu: [
        { role: "minimize" },
        { role: "close" },
        { type: "separator" },
        { role: "front" },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function setupTray() {
  if (tray) return;

  // Use .ico on Windows for proper multi-resolution tray support; fall back to .png if absent
  const iconName =
    process.platform === "darwin"
      ? "tray-iconTemplate.png"
      : process.platform === "win32"
        ? "tray-icon.ico"
        : "tray-icon.png";
  // TODO: create resources/tray-icon.ico from tray-icon.png for full Windows tray fidelity
  const iconPath = app.isPackaged
    ? join(process.resourcesPath, iconName)
    : join(__dirname, "../../resources", iconName);

  // On Windows, fall back to .png if the .ico file has not been created yet
  const resolvedIconPath =
    process.platform === "win32" && !fs.existsSync(iconPath)
      ? app.isPackaged
        ? join(process.resourcesPath, "tray-icon.png")
        : join(__dirname, "../../resources", "tray-icon.png")
      : iconPath;

  // Gracefully skip tray if icon is missing (e.g. dev environment)
  if (!fs.existsSync(resolvedIconPath)) {
    log("[Tray] Icon not found at", resolvedIconPath, "— skipping tray setup");
    return;
  }

  tray = new Tray(resolvedIconPath);
  tray.setToolTip("DeskWand");

  const contextMenu = Menu.buildFromTemplate([
    {
      label: "Show / Hide Window",
      click: () => {
        if (!mainWindow || mainWindow.isDestroyed()) {
          createWindow();
        } else if (mainWindow.isVisible()) {
          mainWindow.hide();
        } else {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    {
      label: "New Session",
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.show();
          mainWindow.focus();
          mainWindow.webContents.send("server-event", { type: "new-session" });
        }
      },
    },
    {
      label: "Settings",
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.show();
          mainWindow.focus();
          mainWindow.webContents.send("server-event", {
            type: "navigate",
            payload: "settings",
          });
        }
      },
    },
    { type: "separator" },
    { label: "Quit", role: "quit" },
  ]);
  tray.setContextMenu(contextMenu);

  tray.on("click", () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow();
    } else if (mainWindow.isVisible()) {
      mainWindow.hide();
    } else {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function getSavedThemePreference(): AppTheme {
  const theme = configStore.get("theme");
  return theme === "dark" || theme === "system" ? theme : "light";
}

function resolveEffectiveTheme(theme: AppTheme): "dark" | "light" {
  if (theme === "system") {
    return nativeTheme.shouldUseDarkColors ? "dark" : "light";
  }
  return theme;
}

function createWindow() {
  const savedTheme = getSavedThemePreference();
  // Leave nativeTheme.themeSource at its default ("system") so OS theme
  // changes always trigger the "updated" event and are forwarded to the
  // renderer as native-theme.changed. The visual theme is independently
  // controlled by CSS and the window background color.
  const effectiveTheme = resolveEffectiveTheme(savedTheme);
  const themePreset = (configStore.get("themePreset") as string) || "zinc";
  const presetBg =
    THEME_PRESET_BG[themePreset as ThemePreset] || THEME_PRESET_BG.zinc;
  const THEME =
    effectiveTheme === "dark"
      ? {
          background: presetBg.dark,
          titleBar: presetBg.dark,
          titleBarSymbol: "#f4f4f5",
        }
      : {
          background: presetBg.light,
          titleBar: presetBg.light,
          titleBarSymbol: "#09090b",
        };

  // Platform-specific window configuration
  const isMac = process.platform === "darwin";
  const isWindows = process.platform === "win32";

  // Base window options — constrained to workArea to avoid extending behind Dock/menu bar
  const { width: workWidth, height: workHeight } =
    screen.getPrimaryDisplay().workAreaSize;
  const windowOptions: Electron.BrowserWindowConstructorOptions = {
    width: Math.min(1400, workWidth),
    height: Math.min(900, workHeight),
    minWidth: 800,
    minHeight: 600,
    backgroundColor: THEME.background,
    icon: (() => {
      const windowIconName = isMac
        ? "icon.icns"
        : isWindows
          ? "icon.ico"
          : "icon.png";
      return app.isPackaged
        ? join(process.resourcesPath, windowIconName)
        : join(__dirname, `../../resources/${windowIconName}`);
    })(),
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  };

  if (isMac) {
    // macOS: Use hiddenInset for native traffic light buttons
    windowOptions.titleBarStyle = "hiddenInset";
    windowOptions.trafficLightPosition = { x: 16, y: 12 };
  } else if (isWindows) {
    // Windows: Use frameless window with custom titlebar
    // Note: frame: false removes native frame, allowing custom titlebar
    windowOptions.frame = false;
  } else {
    // Linux: Use frameless window
    windowOptions.frame = false;
  }

  mainWindow = new BrowserWindow(windowOptions);

  const allowedOrigins = new Set<string>();
  if (process.env.VITE_DEV_SERVER_URL) {
    try {
      allowedOrigins.add(new URL(process.env.VITE_DEV_SERVER_URL).origin);
    } catch {
      // 忽略无效的开发服务地址
    }
  }
  const allowedProtocols = new Set<string>(["file:", "devtools:"]);

  const isExternalUrl = (url: string) => {
    try {
      const parsed = new URL(url);
      if (allowedProtocols.has(parsed.protocol)) {
        return false;
      }
      if (allowedOrigins.has(parsed.origin)) {
        return false;
      }
      return true;
    } catch {
      return true;
    }
  };

  const extractLocalPathFromNavigationUrl = (url: string): string | null => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "file:") {
        return localPathFromFileUrl(url);
      }
      if (!allowedOrigins.has(parsed.origin)) {
        return null;
      }
      return localPathFromAppUrlPathname(parsed.pathname || "");
    } catch {
      return null;
    }
  };

  async function revealNavigationTarget(url: string): Promise<boolean> {
    const localPath = extractLocalPathFromNavigationUrl(url);
    if (!localPath) {
      return false;
    }
    return revealFileInFolder(localPath);
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const localPath = extractLocalPathFromNavigationUrl(url);
    if (localPath) {
      void revealNavigationTarget(url);
      return { action: "deny" };
    }
    if (isExternalUrl(url)) {
      void shell.openExternal(url);
      return { action: "deny" };
    }
    return { action: "allow" };
  });

  mainWindow.webContents.on("will-navigate", (event, url) => {
    const localPath = extractLocalPathFromNavigationUrl(url);
    if (localPath) {
      event.preventDefault();
      void revealNavigationTarget(url);
      return;
    }
    if (isExternalUrl(url)) {
      event.preventDefault();
      void shell.openExternal(url);
    }
  });

  // Load the app
  if (process.env.VITE_DEV_SERVER_URL) {
    const devServerUrl = process.env.VITE_DEV_SERVER_URL;
    void (async () => {
      await waitForDevServer(devServerUrl, 40, 500);
      if (!mainWindow || mainWindow.isDestroyed()) return;

      try {
        await mainWindow.loadURL(devServerUrl);
      } catch (error) {
        logError("[App] Failed to load dev server URL:", error);
      }
    })();
    mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadFile(join(__dirname, "../../dist/index.html"));
  }

  mainWindow.on("closed", () => {
    mainWindow = null;
    // 释放挂起的 Pi 扩展对话框（renderer 已销毁，无法响应）
    for (const [id] of pendingDialogs) {
      resolveUiDialog(id, undefined);
    }
    // Windows/Linux 上关闭主窗口就是退出：桌宠窗口若还开着，`window-all-closed`
    // 永远不会触发，应用会变成一个只剩桌宠的僵尸进程。
    if (process.platform !== "darwin" || process.env.VITE_DEV_SERVER_URL) {
      petWindowController?.dispose();
      petWindowController = null;
    }
    voiceIpc?.dispose();
    voiceIpc = null;
    ttsIpc?.dispose();
    ttsIpc = null;
    ocrIpc?.dispose();
    ocrIpc = null;
  });

  // Notify renderer of fullscreen state changes (for macOS titlebar spacer)
  mainWindow.on("enter-full-screen", () => {
    log("[Window] enter-full-screen");
    mainWindow?.webContents.send("window.fullscreen-changed", true);
  });
  mainWindow.on("leave-full-screen", () => {
    log("[Window] leave-full-screen");
    mainWindow?.webContents.send("window.fullscreen-changed", false);
  });

  // Notify renderer about config status after window is ready
  mainWindow.webContents.on("did-finish-load", () => {
    // A reloaded renderer lost its pending ask cards; replay them.
    sessionManager?.resendPendingAskUsers();
    const isConfigured = configStore.isConfigured();
    log("[Config] Notifying renderer, isConfigured:", isConfigured);
    sendToRenderer({
      type: "config.status",
      payload: {
        isConfigured,
        config: configStore.getAll(),
      },
    });

    // Send current working directory to renderer
    sendToRenderer({
      type: "workdir.changed",
      payload: { path: currentWorkingDir || "" },
    });

    // Start sandbox bootstrap after window is loaded
    startSandboxBootstrap();
  });
}

/**
 * Initialize default working directory
 * This is always the app's default_working_dir in userData - it never changes
 * Each session can have its own cwd that differs from this default
 */
function initializeDefaultWorkingDir(): string {
  // Create default working directory in user data path (this is the permanent global default)
  const userDataPath = app.getPath("userData");
  const defaultDir = getDefaultWorkingDirPath(userDataPath);

  if (!fs.existsSync(defaultDir)) {
    fs.mkdirSync(defaultDir, { recursive: true });
    log("[App] Created default working directory:", defaultDir);
  }

  currentWorkingDir = defaultDir;

  log("[App] Global default working directory:", currentWorkingDir);
  return currentWorkingDir;
}

/**
 * Get current working directory
 */
function getWorkingDir(): string | null {
  return currentWorkingDir;
}

/**
 * 按文件名兜底搜索的根目录。`showItemInFolder` 与 `file.resolveReference` 共用，
 * 避免两处漂移。
 *
 * 第一个根是渲染层传来的会话工作区，**不是 `process.cwd()`** —— 打包后
 * `process.cwd()` 往往是 "/" 或应用目录，拿它当搜索根既无用又有害。
 */
function fileSearchRoots(workingDirFromRenderer?: string | null): string[] {
  return [
    workingDirFromRenderer ?? "",
    getWorkingDir() || "",
    getDefaultWorkingDirPath(app.getPath("userData")),
  ];
}

function createProjectDirectory(name: string): {
  success: boolean;
  path: string;
  error?: string;
} {
  const normalizedName = name.trim();
  if (!normalizedName) {
    return { success: false, path: "", error: "Project name is required" };
  }

  if (/[\\/:*?"<>|]/.test(normalizedName)) {
    return {
      success: false,
      path: "",
      error: "Project name contains invalid characters",
    };
  }

  const baseDir = join(
    currentWorkingDir || initializeDefaultWorkingDir(),
    "projects",
  );
  const projectDir = join(baseDir, normalizedName);
  const unsupportedReason = getWorkspacePathUnsupportedReason(projectDir);
  if (unsupportedReason) {
    return { success: false, path: projectDir, error: unsupportedReason };
  }

  if (!fs.existsSync(baseDir)) {
    fs.mkdirSync(baseDir, { recursive: true });
  }

  if (fs.existsSync(projectDir)) {
    return {
      success: false,
      path: projectDir,
      error: "Project already exists",
    };
  }

  fs.mkdirSync(projectDir, { recursive: true });
  return { success: true, path: projectDir };
}

function normalizeWorkspacePath(
  workspacePath: string | null | undefined,
): string {
  return workspacePath?.trim().replace(/[/]+$/, "") || "";
}

function getWorkspacePathUnsupportedReason(
  workspacePath?: string,
): string | null {
  return getUnsupportedWorkspacePathReason({
    platform: process.platform,
    sandboxEnabled: configStore.get("sandboxEnabled") !== false,
    workspacePath,
  });
}

/**
 * Set working directory
 * - If sessionId is provided: update only that session's cwd (for switching directories within a chat)
 * - If no sessionId: update UI display only (for WelcomeView - will be used when creating new session)
 *
 * Note: The global default (currentWorkingDir) is NEVER changed after initialization.
 * It is always app.getPath('userData')/default_working_dir
 */
async function setWorkingDir(
  newDir: string,
  sessionId?: string,
): Promise<{ success: boolean; path: string; error?: string }> {
  const parsedRemote = parseWorkspaceCwd(newDir);
  if (parsedRemote.kind === "ssh") {
    const host = configStore
      .get("sshHosts")
      ?.find((item) => item.id === parsedRemote.hostId);
    if (!host) {
      return { success: false, path: newDir, error: "Unknown server" };
    }
    try {
      await getSandboxAdapter().resolveExecutor(newDir);
    } catch (error) {
      return {
        success: false,
        path: newDir,
        error:
          error instanceof Error ? error.message : "Failed to open the project",
      };
    }
    if (sessionId && sessionManager) {
      sessionManager.updateSessionCwd(sessionId, newDir);
    }
    sendToRenderer({ type: "workdir.changed", payload: { path: newDir } });
    return { success: true, path: newDir };
  }

  const unsupportedReason = getWorkspacePathUnsupportedReason(newDir);
  if (unsupportedReason) {
    return { success: false, path: newDir, error: unsupportedReason };
  }

  if (!fs.existsSync(newDir)) {
    return { success: false, path: newDir, error: "Directory does not exist" };
  }

  if (sessionId && sessionManager) {
    // Update only this session's cwd - don't change the global default
    log("[App] Updating session cwd:", sessionId, "->", newDir);
    sessionManager.updateSessionCwd(sessionId, newDir);

    // Clear this session's sandbox mapping so next query uses the new directory
    SandboxSync.clearSession(sessionId);
    const { LimaSync } = await import("./sandbox/lima-sync");
    LimaSync.clearSession(sessionId);
  }

  // Notify renderer of workdir change (for UI display)
  // This updates what the user sees, and will be passed to startSession for new sessions
  sendToRenderer({
    type: "workdir.changed",
    payload: { path: newDir },
  });

  log(
    "[App] Working directory for UI updated:",
    newDir,
    sessionId ? `(session: ${sessionId})` : "(pending new session)",
  );

  return { success: true, path: newDir };
}

/**
 * Start sandbox bootstrap in the background
 * This pre-initializes WSL/Lima environment at app startup
 */
async function startSandboxBootstrap(): Promise<void> {
  // Skip sandbox bootstrap if disabled - use native mode directly
  const sandboxEnabled = configStore.get("sandboxEnabled");
  if (sandboxEnabled === false) {
    log("[App] Sandbox disabled, skipping bootstrap (using native mode)");
    return;
  }

  const bootstrap = getSandboxBootstrap();

  // Skip if already complete
  if (bootstrap.isComplete()) {
    log("[App] Sandbox bootstrap already complete");
    return;
  }

  // Set up progress callback to notify renderer
  bootstrap.setProgressCallback((progress) => {
    sendToRenderer({
      type: "sandbox.progress",
      payload: progress,
    });
  });

  // Start bootstrap (non-blocking)
  log("[App] Starting sandbox bootstrap...");
  try {
    const result = await bootstrap.bootstrap();
    log("[App] Sandbox bootstrap complete:", result.mode);
  } catch (error) {
    logError("[App] Sandbox bootstrap error:", error);
  }
}

// 发送事件到渲染进程（含远程会话路由）
function sendToRenderer(event: ServerEvent) {
  const payload =
    "payload" in event
      ? (event.payload as { sessionId?: string; [key: string]: unknown })
      : undefined;
  const sessionId = payload?.sessionId;

  // 判断是否为远程运行时会话，路由助理事件到远程通道
  if (sessionId && remoteRuntimeBootstrap.isAgentSession(sessionId)) {
    if (event.type === "stream.message") {
      routeRuntimeAssistantEvent(event, remoteRuntimeBootstrap, () =>
        logError("[RemoteRuntime] Agent response delivery failed"),
      );
    }
  }

  // 发送到本地 UI
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("server-event", event);
  }
}

// Initialize app
app
  .whenReady()
  .then(async () => {
    await installVideoProtocol();
    await installFeedImageProtocol(
      join(app.getPath("userData"), "feed-images"),
    );
    await installArtifactProtocol();
    installFileDownloadFallback();

    // 这个 handler 一旦存在就替代了 Electron 的默认策略：不显式放行等于全部拒绝。
    // 只放行自身窗口的「纯音频」和剪贴板请求 —— 摄像头一律拒。
    session.defaultSession.setPermissionRequestHandler(
      (webContents, permission, callback, details) => {
        // 判定抽到 ./media-permission 是为了能测 —— 这段原本内联在这里，
        // 而 index.ts import 就会启动应用，单测够不到（见该模块的注释）。
        callback(
          allowPermissionRequest({
            isOwnWindow:
              mainWindow !== null && webContents === mainWindow.webContents,
            permission,
            mediaTypes: (details as { mediaTypes?: string[] }).mediaTypes,
          }),
        );
      },
    );

    // Smoke test mode: verify the app can start, then exit cleanly
    if (process.argv.includes("--smoke-test")) {
      log("[SmokeTest] App launched successfully in smoke test mode");
      log("[SmokeTest] Platform:", process.platform, "Arch:", process.arch);
      log(
        "[SmokeTest] Electron:",
        process.versions.electron,
        "Node:",
        process.versions.node,
      );
      try {
        // Verify critical native modules load
        require("node:sqlite");
        log("[SmokeTest] node:sqlite: OK");
      } catch (e) {
        log("[SmokeTest] FAIL: node:sqlite failed to load:", e);
        process.exit(1);
      }
      log("[SmokeTest] PASSED");
      process.exit(0);
    }

    await configStore.syncOAuthProviderModelsFromRegistry();

    // 预热目录：只用于补注册表滞后的模型上下文（opencode 端点独有模型）。
    // 不阻塞启动，失败由 ensureModelsDevCatalog 内部的退避兜住。
    void ensureModelsDevCatalog();

    // Apply dev logs setting from config
    const enableDevLogs = configStore.get("enableDevLogs");
    setDevLogsEnabled(enableDevLogs);

    // Log environment variables for debugging
    log("=== DeskWand Starting ===");
    log("Config file:", configStore.getPath());
    log("Is configured:", configStore.isConfigured());
    log("[Runtime] Using pi-coding-agent SDK for all providers");
    log("Developer logs:", enableDevLogs ? "Enabled" : "Disabled");
    const legacyEnvSnapshot = buildLegacyEnvBridgeSnapshot(
      configStore.getAll(),
    );
    log("Legacy MCP env snapshot:");
    log(
      "  ANTHROPIC_AUTH_TOKEN:",
      legacyEnvSnapshot.ANTHROPIC_AUTH_TOKEN ? "✓ Set" : "✗ Not set",
    );
    log(
      "  ANTHROPIC_BASE_URL:",
      legacyEnvSnapshot.ANTHROPIC_BASE_URL || "(not set)",
    );
    log("  DESKWAND_MODEL:", legacyEnvSnapshot.DESKWAND_MODEL || "(not set)");
    log("  DESKWAND_CODE_PATH:", process.env.DESKWAND_CODE_PATH || "(not set)");
    log(
      "  OPENAI_API_KEY:",
      legacyEnvSnapshot.OPENAI_API_KEY ? "✓ Set" : "✗ Not set",
    );
    log("  OPENAI_BASE_URL:", legacyEnvSnapshot.OPENAI_BASE_URL || "(not set)");
    log("  OPENAI_MODEL:", legacyEnvSnapshot.OPENAI_MODEL || "(not set)");
    log("  OPENAI_API_MODE:", legacyEnvSnapshot.OPENAI_API_MODE || "(default)");

    log("===========================");

    startTelemetryHeartbeat();
    // Report the funnel's first step once the user's config becomes usable.
    const reportConfigDone = () => {
      void trackEvent("config_done");
    };
    setOnConfiguredHook(reportConfigDone);
    // Devices configured before this shipped never see a transition, so they would
    // report session_start/reply_ok but never the funnel's first step — leaving the
    // funnel inconsistent for the existing install base. Report them once per
    // launch; the server derives first-use from MIN(received_at).
    if (configStore.isConfigured()) {
      reportConfigDone();
    }
    warmExchangeRateCache(EXCHANGE_RATE_CACHE_PATH);

    // Initialize default working directory
    initializeDefaultWorkingDir();
    log("Working directory:", currentWorkingDir);
    // 远程会话默认使用全局工作目录
    remoteManager.setDefaultWorkingDirectory(currentWorkingDir || undefined);

    // Initialize database
    const db = initDatabase();

    memoryService = new MemoryService(db);
    const teammateMemory = new TeammateMemoryRegistry(
      db,
      app.getPath("userData"),
    );
    ideaService = new IdeaService();
    const extensionManager = new AgentRuntimeExtensionManager([
      new MemoryExtension(memoryService, {
        registry: teammateMemory,
        resolveAgentId: (sessionId) =>
          persistentAgentManager?.findBySessionId(sessionId)?.id ?? null,
        isProjectAgent: (agentId) =>
          Boolean(persistentAgentManager?.get(agentId)?.projectKey),
      }),
      new GoalExtension(db),
      new IdeasExtension(ideaService),
      new PersistentAgentExtension(
        () => persistentAgentManager,
        (agentName) =>
          notifyApprovalNeeded(agentName, () => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            mainWindow.show();
            mainWindow.focus();
          }),
      ),
      new SessionWakeupExtension(() => sessionWakeupManager),
    ]);

    // Initialize session manager before creating an interactive window.
    // This avoids session.start racing the startup path and hitting a null manager.
    sessionManager = new SessionManager(db, sendToRenderer, extensionManager);

    // 上个进程被强杀时会话状态没人收尾；先归零再恢复 goal（后者会把会话真跑起来）。
    sessionManager.resetStaleRunningStatuses();

    // Recover goals that were active before last shutdown
    sessionManager.recoverGoals();
    skillsManager = new SkillsManager(db);
    const skillsManagerForScan = skillsManager;
    // 技能开关要对模型生效：pi 拿到的是「每个已启用技能自己的目录」。
    sessionManager.setSkillsAdapter(skillsManager);
    // 技能策略走模块级 provider：host 按 cwd 缓存，构造参数只在首次生效，
    // 插件页/信任弹窗那条路会先建 host 并把策略吞掉。
    setSkillsPolicyProvider(() => skillsManagerForScan.getSkillPolicy());
    // 第三方技能名单来自 loader 的 override（首个会话才构造），这里空跑一次，
    // 让技能页在首个会话之前就能列出它们；await 掉，省得刚重启就打开技能页时
    // 撞上竞态。失败不影响启动。
    await warmUpExternalSkillScan({
      cwd: getDefaultWorkingDirPath(app.getPath("userData")),
      agentDir: piAgentDir,
    });
    // 技能密库是一个独立的只读技能来源：目录不存在时 loadVaultSkills 直接返回 []，
    // 因此这里不必判断存在性。加载失败也不该拦住启动 —— 但要留下线索。
    try {
      await skillsManager.loadVaultSkills();
      sessionManager.invalidateSkillsSetup();
    } catch (error: unknown) {
      logError("[Vault] failed to load vault skills:", error);
    }
    // pi-ai handles model routing natively — no proxy warmup needed

    // macOS: application menu, dock menu, tray icon
    buildMacMenu();
    setupTray();

    // Show window after core managers are ready so first-load actions can be handled.
    createWindow();

    // 桌宠：默认关闭，用户从头像菜单开关。窗口独立于主窗口，位置由控制器保存。
    if (sessionManager) {
      const petImageStore = createPetImageStore({
        dir: join(app.getPath("userData"), "desktop-pet"),
      });

      const petImageActions = createPetImageActions({
        store: petImageStore,
        getCustomImage: () => configStore.get("petCustomImage") ?? null,
        setCustomImage: (value) =>
          configStore.update({ petCustomImage: value }),
        refreshAppearance: () => {
          void petWindowController?.refreshAppearance();
        },
        showError: async (code) => {
          await dialog.showMessageBox({
            type: "warning",
            message: t(PET_IMAGE_ERROR_KEYS[code]),
          });
        },
        logError,
      });

      const selectCharacter = (character: PetCharacter) => {
        const current = configStore.get("petCustomImage") ?? null;
        configStore.update({
          petCharacter: character,
          petCustomImage: current ? { ...current, enabled: false } : null,
        });
        void petWindowController?.refreshAppearance();
      };

      petWindowController = createPetWindowController({
        // 主窗口可能已被关掉：这时点击桌宠要重新把它开出来，而不是静默无反应。
        getMainWindow: () => {
          if (!mainWindow || mainWindow.isDestroyed()) {
            createWindow();
          }
          return mainWindow;
        },
        tracker: sessionManager.getPetStateTracker(),
        getAppearanceState: () => ({
          character: configStore.get("petCharacter") ?? DEFAULT_PET_CHARACTER,
          customImage: configStore.get("petCustomImage") ?? null,
        }),
        readCustomImage: (fileName) => petImageStore.read(fileName),
        hasCustomImage: (fileName) => petImageStore.has(fileName),
        onSelectCharacter: selectCharacter,
        onSelectCustomImage: () => {
          const current = configStore.get("petCustomImage");
          if (!current) return;
          configStore.update({ petCustomImage: { ...current, enabled: true } });
          void petWindowController?.refreshAppearance();
        },
        onChooseCustomImage: async () => {
          const picked = await dialog.showOpenDialog({
            properties: ["openFile"],
            filters: [
              {
                name: t("pet.imageFilter"),
                extensions: ["png", "jpg", "jpeg", "webp", "gif"],
              },
            ],
          });
          if (picked.canceled || !picked.filePaths[0]) return;
          await petImageActions.choose(picked.filePaths[0]);
        },
        onRemoveCustomImage: () => petImageActions.remove(),
      });
      petWindowController.setEnabled(configStore.get("petEnabled") ?? false);
    }

    // Warm the usage backfill off the first usage-page open. The pass is
    // incremental, so this is ~50ms — except once per install, right after an
    // upgrade adds the per-file fingerprint table, when it re-imports the whole
    // corpus. `usage.query` still awaits this same promise, so opening the page
    // shows complete numbers either way; only the start time moves.
    //
    // Must stay inside this ready callback: `ensureUsageBackfilled` reads the
    // module-level `USAGE_SESSIONS_ROOT` const, which is in its TDZ until module
    // evaluation finishes.
    void ensureUsageBackfilled();

    // 聚合表：新鲜时只花一次 state 读 + 两次小表聚合，否则就地重建一次。
    //
    // 刻意**不 await 回填完成**（上面那句是 void）：两者并发是安全的 —— 回填逐块写入
    // 时若 state 行已存在就走增量 upsert，重建则清空后按 id 分页重来、末尾用 `id >
    // maxId` 的尾巴补齐（见 design §6.2）。串起来反而会把重建推迟到一个几秒级的全量
    // 重扫之后。
    void ensureUsageRollup();

    // Initialize internal browser panel (WebContentsView embedded in main window)
    if (mainWindow) {
      browserViewManager = new BrowserViewManager();
      browserViewManager.create(mainWindow);

      // Push browser state changes to renderer
      browserViewManager.setStatusChangeHandler((status) => {
        mainWindow?.webContents.send("browser.state-changed", status);
      });

      // 元素拾取（Design Mode v1）：状态与选中结果走通用 server-event 总线，
      // 因为这两个事件不属于 browser.state-changed 的那套面板状态。
      browserViewManager.setPickerHandlers({
        onStateChange: (active) =>
          sendToRenderer({
            type: "browser.picker.state-changed",
            payload: { active },
          }),
        onSelected: (selection) =>
          sendToRenderer({
            type: "browser.picker.selected",
            payload: selection,
          }),
      });

      // Inject into session manager so AgentRunner can build internal browser tools
      sessionManager?.setBrowserViewManager(browserViewManager);
    }

    // macOS: dock menu
    if (process.platform === "darwin") {
      const dockMenu = Menu.buildFromTemplate([
        {
          label: "New Session",
          click: () =>
            mainWindow?.webContents.send("server-event", {
              type: "new-session",
            }),
        },
        {
          label: "Settings",
          click: () =>
            mainWindow?.webContents.send("server-event", {
              type: "navigate",
              payload: "settings",
            }),
        },
      ]);
      app.dock?.setMenu(dockMenu);
    }

    // macOS: send initial system theme to renderer
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.on("did-finish-load", () => {
        sendToRenderer({
          type: "native-theme.changed",
          payload: { shouldUseDarkColors: nativeTheme.shouldUseDarkColors },
        });
      });
    }

    // Listen for system theme changes
    nativeTheme.on("updated", () => {
      sendToRenderer({
        type: "native-theme.changed",
        payload: { shouldUseDarkColors: nativeTheme.shouldUseDarkColors },
      });
      if (
        getSavedThemePreference() === "system" &&
        mainWindow &&
        !mainWindow.isDestroyed()
      ) {
        const tp = (configStore.get("themePreset") as string) || "zinc";
        const presetBg =
          THEME_PRESET_BG[tp as ThemePreset] || THEME_PRESET_BG.zinc;
        mainWindow.setBackgroundColor(
          nativeTheme.shouldUseDarkColors ? presetBg.dark : presetBg.light,
        );
      }
    });

    // Auto-updater (delegated to updater.ts)
    initUpdater(sendToRenderer);

    startNavServer(() => mainWindow);

    const scheduledTaskStore = createScheduledTaskStore(db);
    scheduledTaskManager = new ScheduledTaskManager({
      store: scheduledTaskStore,
      executeTask: async (task) => {
        if (!sessionManager) {
          throw new Error("Session manager not initialized");
        }
        const unsupportedReason = getWorkspacePathUnsupportedReason(task.cwd);
        if (unsupportedReason) {
          throw new Error(unsupportedReason);
        }
        const fallbackTitle = buildScheduledTaskFallbackTitle(
          task.prompt,
          getLocale(),
        );
        const needsRegeneratedTitle =
          !task.title?.trim() || task.title === fallbackTitle;
        const title = needsRegeneratedTitle
          ? await resolveScheduledTaskTitle(task.prompt, task.cwd, task.title)
          : buildScheduledTaskTitle(task.title, getLocale());
        if (title !== task.title) {
          scheduledTaskStore.update(task.id, { title });
        }
        const started = await sessionManager.startSession(
          title,
          task.prompt,
          task.cwd,
        );
        // 定时任务创建的新会话需要主动同步到前端会话列表
        sendToRenderer({
          type: "session.update",
          payload: { sessionId: started.id, updates: started },
        });
        return { sessionId: started.id };
      },
      onTaskError: (taskId, error) => {
        sendToRenderer({
          type: "scheduled-task.error",
          payload: { taskId, error },
        });
      },
      now: () => Date.now(),
    });
    scheduledTaskManager.start();

    // 常驻智能体：一个智能体绑定一个永久会话，按周期 + 自主预约唤醒
    persistentAgentManager = createPersistentAgentRuntime({
      db,
      sessionManager,
      sendToRenderer,
      checkWorkspace: getWorkspacePathUnsupportedReason,
      storage: createTeammateStorage(app.getPath("userData"), teammateMemory),
    });
    persistentAgentManager.start();

    // 普通会话的自我唤醒：没有兜底心跳，只有模型显式预约的那几次。
    // 内部会占用 SessionManager 的单槽 userPromptListener：不要在其他地方再设第二次。
    sessionWakeupManager = createSessionWakeupRuntime({
      db,
      sessionManager,
      sendToRenderer,
    });
    sessionWakeupManager.start();

    // ---- 动态（feed）：后台生成 + 未读计数，默认关闭 ----
    const feedImagesDir = join(app.getPath("userData"), "feed-images");
    const feedTempDir = join(app.getPath("temp"), "deskwand-feed");
    feedService = new FeedService({
      db,
      getConfig: () => getFeedConfig(),
      setFeedConfig: (patch) => {
        const current = getFeedConfig();
        configStore.update({ feed: { ...current, ...patch } });
      },
      fetchSignalsSources: () => ({
        readCoreMemory: () => memoryService?.getCoreMemoryRaw() ?? {},
        listRecentSessions: (since) =>
          (sessionManager?.listSessions().sessions ?? [])
            .filter((session) => (session.updatedAt ?? 0) >= since)
            .map((session) => ({
              id: session.id,
              title: session.title,
              updatedAt: session.updatedAt ?? 0,
            })),
        readUserMessages: (sessionId) =>
          (sessionManager?.getMessages(sessionId) ?? []).map((message) => ({
            role: message.role,
            text: (message.content ?? [])
              .map((block) => (block.type === "text" ? block.text : ""))
              .join("\n"),
          })),
      }),
      locale: () => getLocale(),
      complete: async ({ systemPrompt, userPrompt }) => {
        const appConfig = configStore.getAll();
        const utility = resolveUtilityModelConfig(
          appConfig,
          appConfig.model || "",
        );
        const result = await runPiAiOneShot(
          userPrompt,
          systemPrompt,
          buildUtilityAppConfig(appConfig, utility),
          { temperature: 0, maxTokens: 4000 },
        );
        recordAuxUsage(
          result.usage,
          "feed",
          utility.model,
          utility.provider,
          null,
        );
        return result.text;
      },
      searchWeb: ({ queries }) =>
        searchWeb(queries, {
          getConfig: () => configStore.getAll().webAccess,
          resolveProviderAuth: (providerName, credential) =>
            resolveWebAccessProviderAuth(
              providerName,
              credential,
              configStore.getAll(),
            ),
          numResults: RESULTS_PER_QUERY,
          recencyFilter: "week",
        }),
      fetchSources: () =>
        fetchSourceBuckets({
          // fetchRemoteUrl(url, init, options)：超时只能靠 signal，没有 timeoutMs
          fetchText: createTextFetcher(fetchRemoteUrl, {
            timeoutMs: SOURCE_TIMEOUT_MS,
            maxBytes: SOURCE_MAX_BYTES,
          }),
        }),
      fetchPages: (urls) =>
        fetchWebContent(urls, {
          getConfig: () => configStore.getAll().webAccess,
          resolveProviderAuth: (providerName, credential) =>
            resolveWebAccessProviderAuth(
              providerName,
              credential,
              configStore.getAll(),
            ),
          workspaceDir: app.getPath("userData"),
          tempDir: feedTempDir,
        }),
      downloadImage: async (url) => {
        // fetchRemoteUrl(url, init, options)：超时只能靠 signal，没有 timeoutMs
        const response = await fetchRemoteUrl(url, {
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) return null;
        const bytes = new Uint8Array(await response.arrayBuffer());
        return {
          bytes,
          contentType: response.headers.get("content-type") ?? "",
        };
      },
      imagesDir: feedImagesDir,
      now: () => Date.now(),
      id: () => randomUUID(),
      onPhase: (phase) =>
        sendToRenderer({
          type: "feed.updated",
          payload: {
            unreadCount: db.feedItems.unreadCount(),
            runId: db.feedRuns.latest()?.id ?? null,
            status: db.feedRuns.latest()?.status ?? "running",
            phase,
          },
        }),
      onUpdated: (payload) => sendToRenderer({ type: "feed.updated", payload }),
    });

    await feedService.recover();

    feedScheduler = new FeedScheduler({
      isEnabled: () => getFeedConfig().enabled === true,
      isBusy: () =>
        db.sessions.getAll().some((row) => row.status === "running"),
      lastSuccessAt: () => db.feedRuns.lastSuccessAt(),
      lastAttemptAt: () => feedService?.lastAttemptAt() ?? null,
      exceedsFailureBudget: () =>
        feedService?.hasExceededFailureBudget() ?? false,
      refresh: (trigger) => feedService!.refresh(trigger),
      now: () => Date.now(),
    });
    feedScheduler.start();

    // 初始化远程管理器
    remoteManager.setRendererCallback(sendToRenderer);
    const agentExecutor: AgentExecutor = {
      startSession: async (title, prompt, cwd, content, turnId) => {
        if (!sessionManager) throw new Error("Session manager not initialized");
        const unsupportedReason = getWorkspacePathUnsupportedReason(cwd);
        if (unsupportedReason) {
          throw new Error(unsupportedReason);
        }
        return sessionManager.startSession(
          title,
          prompt,
          cwd,
          undefined,
          content,
          undefined,
          undefined,
          undefined,
          undefined,
          turnId,
        );
      },
      continueSession: async (sessionId, prompt, content, cwd, turnId) => {
        if (!sessionManager) throw new Error("Session manager not initialized");
        if (cwd) {
          const result = await setWorkingDir(cwd, sessionId);
          if (!result.success) {
            throw new Error(
              result.error || "Failed to update working directory",
            );
          }
        }
        await sessionManager.continueSession(
          sessionId,
          prompt,
          content,
          undefined,
          undefined,
          turnId,
        );
      },
      stopSession: async (sessionId) => {
        if (!sessionManager) throw new Error("Session manager not initialized");
        await sessionManager.stopSession(sessionId);
      },
      validateWorkingDirectory: async (cwd) => {
        const unsupportedReason = getWorkspacePathUnsupportedReason(cwd);
        if (unsupportedReason) {
          return unsupportedReason;
        }
        if (!fs.existsSync(cwd)) {
          return "Directory does not exist";
        }
        return null;
      },
    };
    remoteManager.setAgentExecutor(agentExecutor);

    // Start remote manager unconditionally. The runtime bootstrap is a safe
    // no-op when no channel instances are configured.
    remoteManager.start().catch((error) => {
      logError("[App] Failed to start remote control:", error);
    });

    app.on("activate", () => {
      // 只看主窗口：开着桌宠不算“已有窗口”，否则 macOS 上关掉主窗口后
      // 点 Dock 图标再也叫不回主窗口。
      if (!mainWindow || mainWindow.isDestroyed()) {
        createWindow();
      }
    });
  })
  .catch((error) => {
    logError("[App] Startup failed:", error);
    const message =
      error instanceof Error ? error.message : "Unknown startup error";
    dialog.showErrorBox(
      t("errors.startupFailedTitle"),
      t("errors.startupFailedDetail", { message }),
    );
    app.quit();
  });

// Flags coordinating asynchronous cleanup with Electron's synchronous quit event
let isCleaningUp = false;
let isCleanupComplete = false;
// Flag to skip async cleanup when quitting for auto-update
// Squirrel.Mac's ShipIt process needs a clean, fast quit to replace the app bundle
let isQuittingForUpdate = false;

function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });

  return Promise.race([operation, timeoutPromise]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  }) as Promise<T>;
}

/**
 * Cleanup all sandbox resources
 * Called on app quit (both Windows and macOS)
 */
async function cleanupSandboxResources(): Promise<void> {
  if (isCleaningUp) {
    log("[App] Cleanup already in progress, skipping...");
    return;
  }
  isCleaningUp = true;

  stopNavServer();
  scheduledTaskManager?.stop();
  persistentAgentManager?.stop();
  tray?.destroy();
  tray = null;
  petWindowController?.dispose();
  petWindowController = null;

  // 停止远程控制
  try {
    log("[App] Stopping remote control...");
    await withTimeout(remoteManager.stop(), 5000, "Remote control shutdown");
    log("[App] Remote control stopped");
  } catch (error) {
    logError("[App] Error stopping remote control:", error);
  }

  // Cleanup all sandbox sessions (sync changes back to host OS first)
  try {
    log("[App] Cleaning up all sandbox sessions...");

    // Cleanup WSL sessions
    await withTimeout(
      SandboxSync.cleanupAllSessions(),
      30000,
      "WSL session cleanup",
    );

    // Cleanup Lima sessions
    const { LimaSync } = await import("./sandbox/lima-sync");
    await withTimeout(
      LimaSync.cleanupAllSessions(),
      30000,
      "Lima session cleanup",
    );

    log("[App] Sandbox sessions cleanup complete");
  } catch (error) {
    logError("[App] Error cleaning up sandbox sessions:", error);
  }

  // Shutdown sandbox adapter
  try {
    await withTimeout(shutdownSandbox(), 8000, "Sandbox shutdown");
    log("[App] Sandbox shutdown complete");
  } catch (error) {
    logError("[App] Error shutting down sandbox:", error);
  }

  try {
    await removeAllWebAccessTempDirs();
  } catch (error) {
    logError("[App] Error cleaning Web Access temp files:", error);
  }

  try {
    closeDatabase();
  } catch (error) {
    logError("[App] Error closing database:", error);
  }

  closeLogFile();
  isCleanupComplete = true;

  // pi-ai doesn't need proxy shutdown
}

// Handle app quit - window-all-closed (primary for Windows/Linux)
app.on("window-all-closed", async () => {
  if (process.platform !== "darwin" || process.env.VITE_DEV_SERVER_URL) {
    // On Windows/Linux, closing all windows means quit.
    // On macOS dev mode, also quit — so vite-plugin-electron can restart cleanly
    // without the old process holding the single-instance lock.
    await cleanupSandboxResources();
    app.quit();
  }
  // On macOS production, keep app alive — cleanup happens in before-quit
});

// Handle SIGTERM/SIGINT (e.g. pkill) — route through app.quit() for clean shutdown
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => app.quit());
}

// Handle app quit - before-quit (for macOS Cmd+Q and other quit methods)
app.on("before-quit", async (event) => {
  // best-effort：让会话走一次正常收尾（MCP 子进程关闭连接后自行退出）。
  // 必须在 isCleaningUp 守卫**之前**：window-all-closed → cleanupSandboxResources()
  // 已经置位它，否则 Windows/Linux 关窗与 dev 退出路径会直接 return 而跳过收尾。
  // 收尾是异步的，应用可能在它完成前就退出 —— 兜底是 pi-mcp 的进程退出钩子与
  // 内置 server 认 stdin EOF。
  sessionManager?.clearAllCachedAgentSessions();
  sessionManager?.killAllShellTasks();

  if (isCleaningUp) {
    if (!isCleanupComplete && !isQuittingForUpdate) {
      event.preventDefault();
    }
    return;
  }

  if (!isCleaningUp) {
    // Quitting for auto-update: let quit flow naturally, Squirrel.Mac needs it fast
    if (isQuittingForUpdate) {
      stopNavServer();
      scheduledTaskManager?.stop();
      persistentAgentManager?.stop();
      tray?.destroy();
      tray = null;
      try {
        closeDatabase();
      } catch {
        /* best-effort */
      }
      closeLogFile();
      return;
    }
    // In dev mode, exit quickly — no need for async sandbox cleanup
    if (process.env.VITE_DEV_SERVER_URL) {
      stopNavServer();
      // 引擎是常驻 3.8GB 的子进程：退出前必须杀掉，否则它会活过应用
      disposeEngineHost();
      try {
        closeDatabase();
      } catch {
        /* best-effort */
      }
      closeLogFile();
      tray?.destroy();
      tray = null;
      return;
    }
    event.preventDefault();
    disposeEngineHost();
    try {
      await cleanupSandboxResources();
      browserViewManager?.destroy();
    } catch (error) {
      logError("[App] before-quit cleanup failed, forcing quit:", error);
    }
    isCleanupComplete = true;
    app.quit();
  }
});

// IPC Handlers
ipcMain.on("client-event", async (_event, data: ClientEvent) => {
  try {
    await handleClientEvent(data);
  } catch (error) {
    logError("Error handling client event:", error);
    sendToRenderer({
      type: "error",
      payload: {
        message: error instanceof Error ? error.message : "Unknown error",
      },
    });
  }
});

// ── OAuth IPC handlers ──
initOAuthService();
// ── Quota IPC handler ──
initQuotaIpc();
registerVaultIpc({
  // 密库技能变更后让会话重新装配技能路径：agent-runner 的路径列表按会话缓存，
  // 且以 existsSync(密库目录) 过滤 —— 启动时目录可能还不存在。
  onSkillsChanged: () => sessionManager?.invalidateSkillsSetup(),
});
// ── 后台终端任务 ──────────────────────────────────────────────
ipcMain.handle(
  "session.shellTask.detach",
  (_e, payload: { sessionId?: unknown; toolCallId?: unknown }) => ({
    success:
      typeof payload?.sessionId === "string" &&
      typeof payload?.toolCallId === "string"
        ? (sessionManager?.detachShellTask(
            payload.sessionId,
            payload.toolCallId,
          ) ?? false)
        : false,
  }),
);

ipcMain.handle(
  "session.shellTask.cancel",
  (_e, payload: { sessionId?: unknown; taskId?: unknown }) => ({
    success:
      typeof payload?.sessionId === "string" &&
      typeof payload?.taskId === "string"
        ? (sessionManager?.cancelShellTask(payload.sessionId, payload.taskId) ??
          false)
        : false,
  }),
);

ipcMain.handle(
  "session.shellTask.list",
  (_e, payload: { sessionId?: unknown }) =>
    typeof payload?.sessionId === "string"
      ? (sessionManager?.listShellTasks(payload.sessionId) ?? [])
      : [],
);

ipcMain.handle("openrouterAuth.login", async () => {
  return openRouterPkceService.login();
});
ipcMain.handle("openrouterAuth.logout", async () => {
  return openRouterPkceService.logout();
});
ipcMain.handle("openrouterAuth.status", async () => {
  return openRouterPkceService.status();
});
ipcMain.handle("cloudAuth.googleLogin", async () => {
  return startGoogleAuth();
});

// ── Pi Extension IPC handlers ──
// 信任解析：复用共享 ~/.pi/agent/trust.json，询问时经 server-event 弹 renderer Modal。
const piAgentDir = join(homedir(), ".pi", "agent");
const piTrustResolver = new PiTrustResolver(piAgentDir);
// Subagent token usage only lands in the parent session when pi-subagents'
// reportUsage flag is on; turn it on once at startup. pi-subagents resolves its
// settings through pi-coding-agent's getAgentDir(), which honours
// PI_CODING_AGENT_DIR — write the flag where it will actually read it.
ensureSubagentUsageReporting(getAgentDir());

// Usage history lives in deskwand's own pi session files. userData is
// redirected to ~/.deskwand by setup-userdata.ts.
const USAGE_SESSIONS_ROOT = join(app.getPath("userData"), "pi-sessions");
/**
 * pi 的子会话根：pi-subagents 把子代理会话落在这里，每个 projectSlug 一个目录。
 * 它们的头部带 `parentSession` 指回上面那个根里的父会话文件 —— 子代理用量按它筛选。
 */
const SUBAGENT_SESSIONS_ROOT = join(getAgentDir(), "sessions");
/** 汇率缓存文件。frankfurter 每天发布一次，24h TTL 见 exchange-rate.ts。 */
const EXCHANGE_RATE_CACHE_PATH = join(
  app.getPath("userData"),
  "exchange-rate.json",
);
let usageBackfillPromise: Promise<void> | null = null;

/**
 * Runs the idempotent chat backfill once per app run: warmed at startup, and still
 * awaited by the first usage query so opening the page never shows partial data.
 * (Subagent usage is refreshed per query instead — see refreshSubagentUsage.)
 * The promise is the guard so concurrent queries share one pass; a failure
 * clears it so the next query retries instead of caching the error.
 */
function ensureUsageBackfilled(): Promise<void> {
  if (!usageBackfillPromise) {
    const db = getDatabase().raw;
    usageBackfillPromise = (async () => {
      // 旧的池化子代理行先清掉：它和新的 submsg: 行是同一笔花费的两种记法
      const removed = removePooledSubagentRows(db);
      if (removed > 0) log(`[Usage] removed ${removed} pooled subagent rows`);

      const chat = await backfillUsageFromSessions(db, USAGE_SESSIONS_ROOT);
      log(
        `[Usage] backfill files=${chat.filesChanged} scanned=${chat.scanned} inserted=${chat.inserted} skipped=${chat.skipped}`,
      );

      const sub = await refreshSubagentUsage();

      // A pass that never reached the corpus is not a completed pass. Warming
      // at startup makes this reachable (the root may not exist yet, or a
      // transient readdir failure may hit the busiest moment of the process),
      // and caching it would silently disable the backfill for the whole run.
      if (chat.rootUnreadable || sub.rootUnreadable)
        usageBackfillPromise = null;
    })().catch((error) => {
      logWarn("[Usage] backfill failed:", error);
      usageBackfillPromise = null;
    });
  }
  return usageBackfillPromise;
}

/**
 * 子代理用量没有实时写入点（池化那条路已删），所以**每次查询都要重跑这个 pass**：
 * 指纹命中时它只 walk + 读指纹（实测 ~2ms）。把它塞进"每次 app 运行只跑一次"的缓存里，
 * 会让本次运行新产生的子代理花费一直等到下次启动才出现 —— 静默少报。
 */
function refreshSubagentUsage() {
  return backfillSubagentUsageFromSessions(
    getDatabase().raw,
    SUBAGENT_SESSIONS_ROOT,
    USAGE_SESSIONS_ROOT,
  ).then((sub) => {
    // 无变化的轮次不刷日志：这个 pass 每次查询都跑
    if (sub.filesChanged > 0 || sub.malformed > 0) {
      log(
        `[Usage] subagent backfill files=${sub.filesChanged} unchanged=${sub.filesUnchanged} scanned=${sub.scanned} inserted=${sub.inserted} skipped=${sub.skipped} malformed=${sub.malformed}`,
      );
    }
    return sub;
  });
}

let usageRollupPromise: Promise<void> | null = null;

/**
 * 聚合表的新鲜度闸门：新鲜就什么都不做，否则就地重建。
 *
 * 挂在启动预热里（在两次回填之后 —— 先把语料灌进 usage_records 再归并），同时也被
 * `usage.query` 在发现陈旧时触发；但**查询本身不 await 它**：那次查询走原始路径，
 * 结果正确只是慢，重建在后台跑完，下一次打开就是毫秒级。
 *
 * promise 是守卫：并发触发共享同一轮；失败清空以便下次重试（而不是缓存错误）。
 */
function ensureUsageRollup(): Promise<void> {
  if (!usageRollupPromise) {
    usageRollupPromise = (async () => {
      const db = getDatabase().raw;
      const index = loadPriceIndex();
      if (isRollupFresh(db, index) && rollupIntegrityOk(db)) return;
      const merged = await rebuildUsageRollup(db, index);
      log(`[Usage] rollup rebuilt rows=${merged} version=${ROLLUP_VERSION}`);
    })()
      .catch((error) => {
        logWarn("[Usage] rollup rebuild failed:", error);
      })
      // 无论成败都在收尾时清空守卫：成功时留着它，会让"运行期才发现的陈旧"（价目表
      // 形状变了、有人手工删了 state 行）永远触发不了第二次重建 —— 页面就静默地一直
      // 走 450ms 的兜底路径。清空后每次陈旧查询都会重试一次（重建本身仍是幂等的）。
      .finally(() => {
        usageRollupPromise = null;
      });
  }
  return usageRollupPromise;
}

const piTrustPending = new Map<string, (decision: boolean | null) => void>();

ipcMain.handle("pi-ext.resolve-trust", async (_event, cwd: string) => {
  try {
    const host = PiExtensionHost.getOrCreate({ cwd, agentDir: piAgentDir });
    const decision = await piTrustResolver.resolve({
      cwd,
      agentDir: piAgentDir,
      settingsManager: host.getSettingsManager(),
      askUser: (targetCwd) =>
        new Promise<boolean | null>((resolve) => {
          piTrustPending.set(targetCwd, resolve);
          mainWindow?.webContents.send("server-event", {
            type: "pi.trust-prompt",
            payload: { cwd: targetCwd },
          });
        }),
    });
    return decision;
  } catch (error) {
    logError("[IPC] pi-ext.resolve-trust failed:", error);
    return "undecided";
  }
});

ipcMain.handle(
  "pi-ext.respond-trust",
  (_event, cwd: string, decision: "trusted" | "untrusted" | "cancel") => {
    const resolve = piTrustPending.get(cwd);
    if (resolve) {
      piTrustPending.delete(cwd);
      resolve(decision === "cancel" ? null : decision === "trusted");
    }
    return true;
  },
);

ipcMain.handle("pi-ext.sdk-version", () => {
  return VERSION;
});

ipcMain.handle("pi-ext.list-extensions", () => {
  const hosts = [...PiExtensionHost.registry.values()];
  return hosts.flatMap((host) =>
    host.getExtensionsResult().extensions.map((ext) => ({
      path: ext.path,
      source: ext.sourceInfo.source ?? "unknown",
      scope: ext.sourceInfo.scope ?? "unknown",
      origin: ext.sourceInfo.origin ?? "top-level",
      error: undefined as string | undefined,
    })),
  );
});

ipcMain.handle("commands.list", async (_e, cwd?: string) => {
  const host = cwd
    ? PiExtensionHost.getOrCreate({ cwd, agentDir: piAgentDir })
    : getPiHostForCwd();
  // 惰性加载：新建/重建的 host extensionsResult 为空（getOrCreate 不触发加载），
  // 与 pi-ext.list-state 的既有模式一致；reload 失败时返回空列表不崩溃。
  if (host.getExtensionsResult().extensions.length === 0) {
    try {
      await host.reloadResources();
    } catch (error) {
      logWarn("[IPC] commands.list reload failed:", error);
    }
  }
  const prompts = toPromptCommandEntries(
    host
      .getResourceLoader()
      .getPrompts()
      .prompts.map((tpl) => ({
        name: tpl.name,
        description: tpl.description,
        filePath: tpl.filePath,
        scope: tpl.sourceInfo.scope,
      })),
  );
  return {
    commands: mergeCommandEntries(
      undefined,
      host
        .getRegisteredCommands()
        .map((c) => ({ ...c, source: "extension" as const })),
      prompts,
    ),
  };
});

/**
 * 提示词模板写入后要重载**所有** host。
 *
 * `~/.pi/agent/prompts` 是全局目录，但 PiExtensionHost 按 `cwd|agentDir` 缓存，
 * `getPrompts()` 读的是各 host 自己 loader 的缓存 —— 只 reload getPiHostForCwd()
 * 的后果是「换个项目，刚建的命令在斜杠菜单里不出现」。
 *
 * 全量重载不会弄丢项目级资源：SDK 的 resource-loader.reload() 里明确写着
 * `reload() preserves SettingsManager.projectTrusted and reloads settings for that trust state`，
 * 且随后的 packageManager.resolve() 用这个信任状态门控项目级 extensions/skills/prompts。
 * （即 pi-ext.install 的 reloadResources() 走的是同一条路径。）
 */
async function reloadAllPiHostsForPrompts(): Promise<void> {
  for (const host of [...PiExtensionHost.registry.values()]) {
    try {
      await host.reloadResources();
    } catch (error) {
      logWarn("[IPC] prompts reload failed:", error);
    }
  }
}

/** 按各 host 自己的 cwd 广播；renderer 的 handler 按 payload.cwd === activeSessionCwd 过滤。 */
function broadcastPromptsChanged(): void {
  const cwds = new Set<string>();
  for (const host of PiExtensionHost.registry.values()) cwds.add(host.cwd);
  cwds.add(getPiHostForCwd().cwd);
  for (const cwd of cwds) sendPiServerEvent("commands.changed", { cwd });
}

ipcMain.handle("prompts.get", (_event, name: string) => {
  try {
    // name 来自 renderer，先过名字校验再接路径 —— 否则 `../../x` 能穿越出 prompts 目录
    // （save/delete 在 store 内部已经校验，这里是唯一漏掉的读路径）。
    if (validatePromptCommandName(name)) return null;
    return readPromptCommand(promptCommandFilePath(piAgentDir, name));
  } catch (error) {
    logError("[IPC] prompts.get failed:", error);
    return null;
  }
});

ipcMain.handle(
  "prompts.save",
  async (_event, input: PromptCommandSaveInput, isCreate: boolean) => {
    try {
      const result = savePromptCommand(piAgentDir, input, { isCreate });
      if (!result.ok) return { ok: false, error: result.error };
      await reloadAllPiHostsForPrompts();
      // 使已缓存会话失效：下条消息重建 runner 与模板快照（同 pi-ext.install）
      sessionManager?.invalidatePiPluginSessions();
      broadcastPromptsChanged();
      return { ok: true };
    } catch (error) {
      logError("[IPC] prompts.save failed:", error);
      return { ok: false, error: "io" };
    }
  },
);

ipcMain.handle("prompts.delete", async (_event, name: string) => {
  try {
    const removed = deletePromptCommand(piAgentDir, name);
    if (!removed) return { ok: false, error: "notFound" };
    await reloadAllPiHostsForPrompts();
    sessionManager?.invalidatePiPluginSessions();
    broadcastPromptsChanged();
    return { ok: true };
  } catch (error) {
    logError("[IPC] prompts.delete failed:", error);
    return { ok: false, error: "io" };
  }
});

// ── Pi Extension UI Bridge + TUI Modal（进程级单例）─────────────────

function sendPiServerEvent(type: string, payload: unknown): void {
  mainWindow?.webContents.send("server-event", { type, payload });
}

// ── Pi SDK 包目录修复 ──────────────────────────────────────────────
// vite 打包后 __dirname 指向 dist-electron/main，SDK 的 getPackageDir()
// 向上找 package.json 会解析到 DeskWand 自身，导致 getThemesDir() 指向
// 不存在的 src/modes/interactive/theme（initTheme 崩溃）。
// 用 SDK 官方支持的 PI_PACKAGE_DIR 覆盖包目录解析（dev 与 asar 均可用）。
try {
  if (!applyPiPackageDirFix(app.getAppPath())) {
    logWarn(
      "[PiSdkPath] pi-coding-agent package dir not found; theme loading may fail in bundled builds",
    );
  }
} catch {
  // 路径解析失败时保持默认行为（node_modules 环境不受影响）
}

initPiUiRuntime({
  sendEvent: sendPiServerEvent,
  setWindowTitle: (title) => {
    try {
      mainWindow?.setTitle(title);
    } catch {
      // 窗口已销毁时忽略
    }
  },
  setEditorText: (text) => sendPiServerEvent("pi.set-editor-text", { text }),
});

ipcMain.handle("pi-ui.response", (_e, id: string, result: unknown) => {
  if (resolveUiDialog(id, result)) {
    return true;
  }
  return false;
});

// 无响应兜底：renderer 关闭/崩溃时释放挂起的 dialog（幂等）。
// 不做定时全局 sweep——那会误杀用户正在思考的活跃对话框；
// 改为窗口 closed 回调统一清理（见 createWindow）。

ipcMain.handle("pi-tui.input", (_e, data: string) => {
  injectTuiInput(data);
  notifyTerminalInput(data);
  return true;
});

ipcMain.handle("pi-tui.resize", (_e, columns: number, rows: number) => {
  resizeTuiModal(columns, rows);
  return true;
});

// ── Pi Package management ────────────────────────────────────────
function getPiHostForCwd(): PiExtensionHost {
  const cwd = currentWorkingDir || process.cwd();
  return PiExtensionHost.getOrCreate({
    cwd,
    agentDir: piAgentDir,
    // 项目信任询问：经 server-event 弹 renderer 信任 Modal（复用上方 pending 机制）
    onTrustPrompt: (targetCwd) =>
      new Promise<boolean | null>((resolve) => {
        piTrustPending.set(targetCwd, resolve);
        mainWindow?.webContents.send("server-event", {
          type: "pi.trust-prompt",
          payload: { cwd: targetCwd },
        });
      }),
  });
}

const piPackageService = new PiPackageService(getPiHostForCwd);
piPackageService.onProgress((event) => {
  sendPiServerEvent("pi.package-progress", event);
});

ipcMain.handle("pi-ext.list-state", async () => {
  const host = getPiHostForCwd();
  if (host.getExtensionsResult().extensions.length === 0) {
    try {
      await host.reloadResources();
    } catch {
      // 诊断信息已由 getExtensionErrors 暴露，这里不阻断列表
    }
  }
  return {
    sdkVersion: host.getCompatibleSdkVersion(),
    packages: piPackageService.list(),
    extensions: host.getExtensionsResult().extensions.map((ext) => ({
      path: ext.path,
      source: ext.sourceInfo.source ?? "unknown",
      scope: ext.sourceInfo.scope ?? "unknown",
      origin: ext.sourceInfo.origin ?? "top-level",
      error: undefined as string | undefined,
    })),
    errors: host.getExtensionErrors(),
  };
});

ipcMain.handle(
  "pi-ext.install",
  async (_e, source: string, local?: boolean) => {
    try {
      await piPackageService.install(source, { local });
      await getPiHostForCwd().reloadResources();
      // 使已缓存会话失效：下条消息重建 runner 与快照（拦截 = 执行 同源保证）
      sessionManager?.invalidatePiPluginSessions();
      // 注：仅对默认 host 的 cwd 发射——其他 cwd 的 host 未 reload（per-cwd 陈旧性，spec 接受）
      sendPiServerEvent("commands.changed", { cwd: getPiHostForCwd().cwd });
      return { success: true };
    } catch (error) {
      logError("[IPC] pi-ext.install failed:", error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  },
);

ipcMain.handle("pi-ext.remove", async (_e, source: string, local?: boolean) => {
  try {
    await piPackageService.remove(source, { local });
    await getPiHostForCwd().reloadResources();
    sessionManager?.invalidatePiPluginSessions();
    sendPiServerEvent("commands.changed", { cwd: getPiHostForCwd().cwd });
    return { success: true };
  } catch (error) {
    logError("[IPC] pi-ext.remove failed:", error);
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

ipcMain.handle("pi-ext.update", async (_e, source?: string) => {
  try {
    await piPackageService.update(source);
    await getPiHostForCwd().reloadResources();
    sessionManager?.invalidatePiPluginSessions();
    sendPiServerEvent("commands.changed", { cwd: getPiHostForCwd().cwd });
    return { success: true };
  } catch (error) {
    logError("[IPC] pi-ext.update failed:", error);
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

// ── Pi Market（npm registry 浏览）─────────────────────────────────
const piMarketService = new PiMarketService();

ipcMain.handle("pi-market.search", async (_e, query: string, page: number) => {
  try {
    return await piMarketService.search(query, page);
  } catch (error) {
    logError("[IPC] pi-market.search failed:", error);
    return { total: 0, objects: [] };
  }
});

ipcMain.handle("pi-market.download", async (_e, name: string) => {
  return piMarketService.download(name);
});

ipcMain.handle("pi-market.detail", async (_e, name: string) => {
  try {
    return await piMarketService.detail(name);
  } catch (error) {
    logError("[IPC] pi-market.detail failed:", error);
    return null;
  }
});

ipcMain.handle("client-invoke", async (_event, data: ClientEvent) => {
  return handleClientEvent(data);
});

ipcMain.handle("get-version", () => {
  try {
    return app.getVersion();
  } catch (error) {
    logError("[IPC] Error getting version:", error);
    return "unknown";
  }
});

ipcMain.handle("system.getTheme", () => {
  try {
    return { shouldUseDarkColors: nativeTheme.shouldUseDarkColors };
  } catch (error) {
    logError("[IPC] Error getting theme:", error);
    return { shouldUseDarkColors: true };
  }
});

ipcMain.handle("shell.openExternal", async (_event, url: string) => {
  if (!url) {
    return false;
  }

  try {
    const parsed = new URL(url);
    if (!["http:", "https:", "mailto:"].includes(parsed.protocol)) {
      logWarn(
        "[shell.openExternal] Blocked URL with disallowed protocol:",
        parsed.protocol,
      );
      return false;
    }
  } catch {
    logWarn("[shell.openExternal] Blocked invalid URL:", url);
    return false;
  }

  return shell.openExternal(url);
});

async function revealFileInFolder(
  filePath: string,
  cwd?: string,
): Promise<boolean> {
  if (!filePath) {
    return false;
  }

  const trimInput = filePath.trim();
  if (!trimInput) {
    return false;
  }

  let normalizedPath = decodePathSafely(trimInput);

  if (normalizedPath.startsWith("file://")) {
    const localPath = localPathFromFileUrl(normalizedPath);
    if (!localPath) {
      logWarn(
        "[shell.showItemInFolder] could not parse file URL:",
        normalizedPath,
      );
      return false;
    }
    normalizedPath = localPath;
  }

  const baseDir =
    cwd && isAbsolute(cwd) ? cwd : getWorkingDir() || app.getPath("home");
  if (
    !isAbsolute(normalizedPath) &&
    !isWindowsDrivePath(normalizedPath) &&
    !isUncPath(normalizedPath)
  ) {
    normalizedPath = resolve(baseDir, normalizedPath);
  }

  if (
    normalizedPath.startsWith("/workspace/") ||
    /^[A-Za-z]:[/\\]workspace[/\\]/i.test(normalizedPath)
  ) {
    const relativePart = normalizedPath.startsWith("/workspace/")
      ? normalizedPath.slice("/workspace/".length)
      : normalizedPath.replace(/^[A-Za-z]:[/\\]workspace[/\\]/i, "");
    normalizedPath = resolve(baseDir, relativePart);
  }

  if (!isUncPath(normalizedPath)) {
    normalizedPath = resolve(normalizedPath);
  }
  log("[shell.showItemInFolder] request:", {
    filePath,
    cwd,
    resolved: normalizedPath,
  });

  try {
    if (fs.existsSync(normalizedPath)) {
      const stat = fs.statSync(normalizedPath);
      if (stat.isDirectory()) {
        const openDirResult = await shell.openPath(normalizedPath);
        if (openDirResult) {
          logWarn(
            "[shell.showItemInFolder] openPath returned warning:",
            openDirResult,
          );
        }
      } else {
        if (process.platform === "darwin") {
          try {
            execFileSync("open", ["-R", normalizedPath]);
          } catch (error) {
            logWarn(
              "[shell.showItemInFolder] open -R failed, fallback to shell.showItemInFolder:",
              error,
            );
            shell.showItemInFolder(normalizedPath);
          }
        } else {
          shell.showItemInFolder(normalizedPath);
        }
      }
      return true;
    }

    const fileName = basename(normalizedPath);
    const discoveredPath = findFileByName(fileName, fileSearchRoots(cwd));

    if (discoveredPath) {
      logWarn(
        "[shell.showItemInFolder] resolved path not found, discovered by filename:",
        {
          requested: normalizedPath,
          discoveredPath,
        },
      );
      if (process.platform === "darwin") {
        try {
          execFileSync("open", ["-R", discoveredPath]);
        } catch (error) {
          logWarn(
            "[shell.showItemInFolder] open -R discovered file failed, fallback to shell.showItemInFolder:",
            error,
          );
          shell.showItemInFolder(discoveredPath);
        }
      } else {
        shell.showItemInFolder(discoveredPath);
      }
      return true;
    }

    const parentDir = dirname(normalizedPath);
    if (parentDir && fs.existsSync(parentDir)) {
      logWarn(
        "[shell.showItemInFolder] file not found, opening parent directory:",
        parentDir,
      );
      const openParentResult = await shell.openPath(parentDir);
      if (openParentResult) {
        logWarn(
          "[shell.showItemInFolder] openPath parent returned warning:",
          openParentResult,
        );
      }
      return true;
    }

    logWarn(
      "[shell.showItemInFolder] path and parent directory do not exist:",
      normalizedPath,
    );
    return false;
  } catch (error) {
    logError("[shell.showItemInFolder] failed:", error);
    return false;
  }
}

ipcMain.handle(
  "shell.showItemInFolder",
  async (_event, filePath: string, cwd?: string) => {
    return revealFileInFolder(filePath, cwd);
  },
);

ipcMain.handle("shell.openPath", async (_event, filePath: string) => {
  if (!filePath) return { error: "no-path" };
  const err = await shell.openPath(filePath);
  if (!err) void trackEvent("feature_use", { feature: "file_op" });
  return { error: err || null };
});

// 内联产物：渲染层拿不到 fs，只能经这里换一个已签名的安全 URL
ipcMain.handle("artifact:get-render-url", async (_event, filePath: string) =>
  resolveArtifactRenderUrl(filePath),
);

// --- Review / Diff IPC handlers ---

ipcMain.handle(
  "review.pushDiff",
  async (_event, title: string, content: string) => {
    pushedDiff = { title, source: "editor", content, createdAt: Date.now() };
    log("[review] Pushed editor diff:", title, `(${content.length} chars)`);
    return { success: true };
  },
);

ipcMain.handle("review.clearDiff", async () => {
  pushedDiff = null;
  return { success: true };
});

async function getGitRoot(dirPath: string): Promise<string> {
  try {
    const { exec } = await import("child_process");
    const { promisify } = await import("util");
    const { stdout } = await promisify(exec)("git rev-parse --show-toplevel", {
      cwd: dirPath,
      timeout: 5000,
    });
    return stdout.trim();
  } catch {
    return dirPath;
  }
}

async function runGitDiffStat(
  dirPath: string,
): Promise<
  Array<{ path: string; additions: number; deletions: number; status: string }>
> {
  const gitRoot = await getGitRoot(dirPath);
  try {
    const { exec } = await import("child_process");
    const { promisify } = await import("util");
    const execAsync = promisify(exec);
    const { stdout } = await execAsync("git diff HEAD --numstat", {
      cwd: gitRoot,
      timeout: 10000,
    });
    const files: Array<{
      path: string;
      additions: number;
      deletions: number;
      status: string;
    }> = [];
    for (const line of stdout.trim().split("\n")) {
      const match = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
      if (match) {
        const additions = parseInt(match[1], 10) || 0;
        const deletions = parseInt(match[2], 10) || 0;
        const gitRelPath = match[3].trim();
        files.push({ path: gitRelPath, additions, deletions, status: "M" });
      }
    }
    return files;
  } catch {
    return [];
  }
}

async function runGitDiffForFile(
  dirPath: string,
  filePath: string,
): Promise<string> {
  const gitRoot = await getGitRoot(dirPath);
  try {
    const { exec } = await import("child_process");
    const { promisify } = await import("util");
    const execAsync = promisify(exec);
    const { stdout } = await execAsync(`git diff -- "${filePath}"`, {
      cwd: gitRoot,
      timeout: 30000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout;
  } catch {
    return "";
  }
}

function extractDiffFilesFromContent(content: string): Array<{
  path: string;
  additions: number;
  deletions: number;
  status: string;
}> {
  const files: Array<{
    path: string;
    additions: number;
    deletions: number;
    status: string;
  }> = [];
  const fileHeaderRegex = /^diff --git a\/(.+) b\/(.+)$/gm;
  let match;
  while ((match = fileHeaderRegex.exec(content)) !== null) {
    const path = match[2]; // b/ path
    // Count additions and deletions in this file's hunk
    const nextDiff = content.indexOf("\ndiff --git", match.index + 1);
    const fileContent = content.slice(
      match.index,
      nextDiff === -1 ? undefined : nextDiff,
    );
    const additions = (fileContent.match(/^\+(?!\+\+)/gm) || []).length;
    const deletions = (fileContent.match(/^-(?!--)/gm) || []).length;
    // Determine status from mode line or new file line
    const hasNew = fileContent.includes("\nnew file");
    const hasDeleted = fileContent.includes("\ndeleted file");
    const hasRename = fileContent.includes("\nrename ");
    const status = hasNew ? "A" : hasDeleted ? "D" : hasRename ? "R" : "M";
    files.push({ path, additions, deletions, status });
  }
  return files;
}

ipcMain.handle("review.getDiffFiles", async (_event, dirPath?: string) => {
  if (dirPath) {
    return await runGitDiffStat(dirPath);
  }
  if (pushedDiff) {
    return extractDiffFilesFromContent(pushedDiff.content);
  }
  return [];
});

ipcMain.handle(
  "review.getFileDiff",
  async (_event, filePath: string, dirPath?: string) => {
    if (dirPath) {
      return await runGitDiffForFile(dirPath, filePath);
    }
    if (pushedDiff) {
      // Extract the file's diff from the unified content
      const escaped = filePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = new RegExp(
        `diff --git a/${escaped} b/${escaped}[\\s\\S]*?(?=\\ndiff --git|$)`,
        "m",
      );
      const match = pushedDiff.content.match(pattern);
      return match ? match[0] : "";
    }
    return "";
  },
);

ipcMain.handle("git.hasChanges", async (_event, dirPath?: string) => {
  if (!dirPath) return { isRepo: false, changeCount: 0 };
  try {
    const { execFile } = await import("child_process");
    const { promisify } = await import("util");
    const { stdout } = await promisify(execFile)(
      "git",
      ["status", "--porcelain"],
      {
        cwd: dirPath,
        timeout: 5000,
      },
    );
    return {
      isRepo: true,
      changeCount: countChangedFilesFromPorcelain(stdout),
    };
  } catch {
    return { isRepo: false, changeCount: 0 };
  }
});

ipcMain.handle("git.getRepoSummary", async (_event, dirPath?: string) => {
  if (!dirPath) return EMPTY_REPO_SUMMARY;
  const { execFile } = await import("child_process");
  const { promisify } = await import("util");
  const run = promisify(execFile);
  const git = (args: string[]) =>
    run("git", args, { cwd: dirPath, timeout: 5000 });

  // 「本来就不是仓库」与「读失败」必须分开：前者返回空快照，后者抛给渲染层
  // 显示「读取失败」。否则大仓库里一次超时会被谎报成「不是 git 仓库」并缓存 60s。
  try {
    await git(["rev-parse", "--is-inside-work-tree"]);
  } catch (error) {
    const stderr = String((error as { stderr?: unknown } | null)?.stderr ?? "");
    if (isNotAGitRepositoryError(stderr)) return EMPTY_REPO_SUMMARY;
    throw error;
  }

  // 空仓库（还没有 commit）读不到 HEAD，分支记为 null，但依然是仓库
  let branch: string | null = null;
  try {
    const { stdout } = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
    branch = parseBranchName(stdout);
  } catch {
    branch = null;
  }

  const [numstat, status] = await Promise.all([
    git(["diff", "HEAD", "--numstat"]),
    git(["status", "--porcelain"]),
  ]);
  const totals = parseNumstatTotals(numstat.stdout);
  return {
    isRepo: true,
    branch,
    additions: totals.additions,
    deletions: totals.deletions,
    changedFiles: countChangedFilesFromPorcelain(status.stdout),
    untracked: countUntrackedFilesFromPorcelain(status.stdout),
  };
});

ipcMain.handle(
  "git.revertFiles",
  async (_event, cwd: string, paths: string[]) => {
    if (!cwd || !paths || paths.length === 0) {
      return { success: false, error: "Missing cwd or paths" };
    }
    try {
      const { execFile } = await import("child_process");
      const { unlink } = await import("fs/promises");
      const { promisify } = await import("util");

      const repoRelativePaths = paths
        .map((path) => toRepoRelativePath(cwd, path))
        .filter((path) => path && path !== ".");

      const trackedStdout =
        repoRelativePaths.length > 0
          ? (
              await promisify(execFile)(
                "git",
                ["ls-files", "--", ...repoRelativePaths],
                {
                  cwd,
                  timeout: 5000,
                },
              )
            ).stdout
          : "";

      const trackedRepoRelativePaths = new Set(
        trackedStdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean),
      );

      const { trackedRelativePaths, untrackedAbsolutePaths } =
        partitionArtifactPaths(cwd, paths, trackedRepoRelativePaths);

      if (trackedRelativePaths.length > 0) {
        await promisify(execFile)(
          "git",
          ["checkout", "--", ...trackedRelativePaths],
          {
            cwd,
            timeout: 10000,
          },
        );
      }

      if (untrackedAbsolutePaths.length > 0) {
        const results = await Promise.allSettled(
          untrackedAbsolutePaths.map((path) => unlink(path)),
        );
        const failed = results.filter((result) => result.status === "rejected");
        if (failed.length > 0) {
          return {
            success: false,
            error: `Failed to delete ${failed.length} file(s)`,
          };
        }
      }

      return { success: true };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, error: message };
    }
  },
);

ipcMain.handle("video.getSourceUrl", (event, filePath: string) => {
  if (
    !mainWindow ||
    mainWindow.isDestroyed() ||
    event.sender.id !== mainWindow.webContents.id
  ) {
    throw new Error("Unauthorized video source request");
  }
  return createVideoSourceUrl(filePath);
});

ipcMain.handle("dialog.selectFiles", async () => {
  const result = await dialog.showOpenDialog({
    properties: ["openFile", "multiSelections"],
    title: "Select Files",
  });

  if (result.canceled) {
    return [];
  }

  return result.filePaths;
});

// File browser: list directory contents
ipcMain.handle("fs.listDirectory", async (_event, dirPath: string) => {
  try {
    const remote = parseWorkspaceCwd(dirPath);
    if (remote.kind === "ssh") {
      const executor = await getSandboxAdapter().resolveExecutor(dirPath);
      const entries = await executor.listDirectory(remote.path);
      return entries
        .filter((entry) => !entry.name.startsWith("."))
        .map((entry) => ({
          name: entry.name,
          isDir: entry.isDirectory,
          size: entry.size ?? 0,
          ext: entry.isDirectory ? "" : extname(entry.name).toLowerCase(),
        }));
    }
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    return entries
      .filter((entry) => !entry.name.startsWith("."))
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory())
          return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .map((entry) => ({
        name: entry.name,
        isDir: entry.isDirectory(),
        size: entry.isFile() ? fs.statSync(join(dirPath, entry.name)).size : 0,
        ext: entry.isFile() ? extname(entry.name).toLowerCase() : "",
      }));
  } catch (error) {
    logError("[fs.listDirectory] failed:", error);
    return [];
  }
});

// Chat input attach picker: flat workspace file scan
ipcMain.handle("fs.scanFiles", async (_event, rootDir: string) => {
  if (typeof rootDir !== "string" || rootDir.length === 0) {
    return { files: [], truncated: false };
  }
  const remote = parseWorkspaceCwd(rootDir);
  if (remote.kind === "ssh") {
    try {
      const executor = await getSandboxAdapter().resolveExecutor(rootDir);
      return await scanRemoteWorkspace(executor, remote.path);
    } catch (error) {
      logError("[fs.scanFiles] remote scan failed:", error);
      return { files: [], truncated: false };
    }
  }
  return scanWorkspaceFiles(rootDir);
});

// Read file content for file browser preview (text/image)

const IMAGE_EXTS = [
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".svg",
  ".avif",
] as const;
const MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
};

const REMOTE_BINARY_EXTS = new Set<string>([
  ...IMAGE_EXTS,
  ".pdf",
  ".docx",
  ".xlsx",
  ".pptx",
]);

ipcMain.handle("fs.readFile", async (_event, filePath: string) => {
  try {
    const remote = parseWorkspaceCwd(filePath);
    if (remote.kind === "ssh") {
      const ext = extname(remote.path).toLowerCase();
      if (REMOTE_BINARY_EXTS.has(ext)) {
        return {
          type: "error",
          message: "Remote projects do not support binary preview",
        };
      }
      const executor = await getSandboxAdapter().resolveExecutor(filePath);
      return {
        type: "text",
        content: await executor.readFile(remote.path),
        ext,
      };
    }
    const resolved = resolve(filePath);
    if (!fs.existsSync(resolved)) {
      return { type: "error", message: "File not found" };
    }
    const stat = fs.statSync(resolved);
    const MAX = 10 * 1024 * 1024; // 10MB
    if (stat.size > MAX) {
      return { type: "error", message: "File too large" };
    }
    const ext = extname(resolved).toLowerCase();

    if ((IMAGE_EXTS as readonly string[]).includes(ext)) {
      const buf = fs.readFileSync(resolved);
      const b64 = buf.toString("base64");
      const mime = MIME_MAP[ext] || "application/octet-stream";
      return {
        type: "image",
        content: `data:${mime};base64,${b64}`,
        mimeType: mime,
      };
    }

    // Read as UTF-8 text
    const buf = fs.readFileSync(resolved);
    const text = buf.toString("utf-8");
    return { type: "text", content: text, ext };
  } catch (error) {
    logError("[fs.readFile] failed:", error);
    return { type: "error", message: String(error) };
  }
});

// Config IPC handlers
ipcMain.handle("config.get", () => {
  try {
    return configStore.getAll();
  } catch (error) {
    logError("[Config] Error getting config:", error);
    return {};
  }
});

ipcMain.handle("config.getPresets", async () => {
  try {
    return await getPiAiModelPresets();
  } catch (error) {
    logError("[Config] Error getting presets:", error);
    return PROVIDER_PRESETS;
  }
});

ipcMain.handle("config.fetchOpenRouterModels", async () => {
  return await fetchOpenRouterModels();
});

const redactWebAccessConfig = (config: WebAccessConfig | undefined) => {
  if (!config) return undefined;
  const normalized = normalizeWebAccessConfig(config);
  return {
    ...normalized,
    openai: {
      ...normalized.openai,
      apiKey: normalized.openai.apiKey ? "***" : "",
    },
    gemini: {
      ...normalized.gemini,
      apiKey: normalized.gemini.apiKey ? "***" : "",
    },
    exaApiKey: normalized.exaApiKey ? "***" : "",
    braveApiKey: normalized.braveApiKey ? "***" : "",
    parallelApiKey: normalized.parallelApiKey ? "***" : "",
    tavilyApiKey: normalized.tavilyApiKey ? "***" : "",
    perplexityApiKey: normalized.perplexityApiKey ? "***" : "",
  };
};

const buildAgentRuntimeSignature = (config: AppConfig): string =>
  JSON.stringify({
    provider: config.provider,
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    customProtocol: config.customProtocol,
    model: config.model,
    memoryEnabled: config.memoryEnabled,
    memoryRuntime: config.memoryRuntime,
  });

const syncConfigAfterMutation = async (previousConfig: AppConfig) => {
  // Mark as configured if any config set has usable credentials
  configStore.set("isConfigured", configStore.hasAnyUsableCredentials());

  const updatedConfig = configStore.getAll();
  const shouldReloadRunner =
    buildAgentRuntimeSignature(previousConfig) !==
    buildAgentRuntimeSignature(updatedConfig);
  const shouldReloadSandbox =
    previousConfig.sandboxEnabled !== updatedConfig.sandboxEnabled;

  if (sessionManager) {
    if (shouldReloadRunner) {
      sessionManager.reloadConfig();
    }
    if (shouldReloadSandbox) {
      await sessionManager
        .reloadSandbox()
        .catch((err) => logError("[Config] Sandbox reload failed:", err));
    }
    if (shouldReloadRunner || shouldReloadSandbox) {
      log(
        "[Config] Session manager config synced:",
        JSON.stringify({
          runnerReloaded: shouldReloadRunner,
          sandboxReloaded: shouldReloadSandbox,
        }),
      );
    }
  }

  // Notify renderer of config update
  const isConfigured = configStore.isConfigured();
  sendToRenderer({
    type: "config.status",
    payload: {
      isConfigured,
      config: updatedConfig,
    },
  });
  log(
    "[Config] Notified renderer of config update, isConfigured:",
    isConfigured,
  );
  return updatedConfig;
};

ipcMain.handle("config.save", async (_event, newConfig: Partial<AppConfig>) => {
  log("[Config] Saving config:", {
    ...newConfig,
    apiKey: newConfig.apiKey ? "***" : "",
    webAccess: redactWebAccessConfig(newConfig.webAccess),
  });

  const previousConfig = configStore.getAll();
  // Update config
  configStore.update(newConfig);
  const updatedConfig = await syncConfigAfterMutation(previousConfig);

  return { success: true, config: updatedConfig };
});

ipcMain.handle(
  "config.saveProvider",
  async (_event, payload: SaveProviderPayload) => {
    log("[Config] Saving provider:", payload.profileKey);
    const previousConfig = configStore.getAll();
    // Enrich provider models from pi-ai built-in registry (authoritative source)
    const enriched = await enrichProviderModelsFromRegistry(payload);
    configStore.saveProvider(enriched);
    const updatedConfig = await syncConfigAfterMutation(previousConfig);
    return { success: true, config: updatedConfig };
  },
);

ipcMain.handle(
  "config.deleteProvider",
  async (_event, payload: { profileKey: ProviderProfileKey }) => {
    log("[Config] Deleting provider:", payload.profileKey);
    const previousConfig = configStore.getAll();
    configStore.deleteProvider(payload);
    const updatedConfig = await syncConfigAfterMutation(previousConfig);
    return { success: true, config: updatedConfig };
  },
);

ipcMain.handle(
  "config.setActiveProvider",
  async (
    _event,
    payload: { profileKey: ProviderProfileKey; defaultModel?: string },
  ) => {
    log(
      "[Config] Setting active provider:",
      payload.profileKey,
      payload.defaultModel || "",
    );
    const previousConfig = configStore.getAll();
    configStore.setActiveProvider(payload);
    const updatedConfig = await syncConfigAfterMutation(previousConfig);
    return { success: true, config: updatedConfig };
  },
);

ipcMain.handle(
  "config.renameSet",
  async (_event, payload: { id: string; name: string }) => {
    log("[Config] Renaming config set (legacy no-op):", payload);
    const previousConfig = configStore.getAll();
    // Keep handler temporarily to avoid hard crashes from stale renderer code during refactor.
    const updatedConfig = await syncConfigAfterMutation(previousConfig);
    return { success: true, config: updatedConfig };
  },
);

ipcMain.handle("config.isConfigured", () => {
  try {
    return configStore.isConfigured();
  } catch (error) {
    logError("[Config] Error checking configured status:", error);
    return false;
  }
});

ipcMain.handle(
  "config.test",
  async (_event, payload: ApiTestInput): Promise<ApiTestResult> => {
    try {
      return await runConfigApiTest(payload, configStore.getAll());
    } catch (error) {
      logError("[Config] API test failed:", error);
      return {
        ok: false,
        errorType: "unknown",
        details: error instanceof Error ? error.message : String(error),
      };
    }
  },
);

ipcMain.handle(
  "config.listModels",
  async (
    _event,
    payload: {
      provider: AppConfig["provider"];
      apiKey: string;
      baseUrl?: string;
    },
  ): Promise<ProviderModelInfo[]> => {
    if (payload.provider !== "ollama") {
      return [];
    }
    return listOllamaModels(payload);
  },
);

ipcMain.handle("config.diagnose", async (_event, payload: DiagnosticInput) => {
  try {
    const { runDiagnostics } = await import("./config/api-diagnostics");
    return await runDiagnostics(payload);
  } catch (error) {
    logError("[Config] Error running diagnostics:", error);
    throw error;
  }
});

ipcMain.handle(
  "config.discover-local",
  async (_event, payload?: { baseUrl?: string }) => {
    try {
      const { discoverLocalOllama } = await import("./config/api-diagnostics");
      return await discoverLocalOllama(payload);
    } catch (error) {
      logError("[Config] Error discovering local services:", error);
      return [];
    }
  },
);

ipcMain.handle(
  "config.probeLocalGateway",
  async (
    _event,
    payload?: { baseUrl?: string; apiKey?: string },
  ): Promise<{ available: boolean; modelCount?: number }> => {
    try {
      const { probeLocalGateway } = await import("./config/local-gateway");
      return await probeLocalGateway(payload);
    } catch (error) {
      logError("[Config] Error probing local gateway:", error);
      return { available: false };
    }
  },
);

// Subagent IPC handlers
ipcMain.handle("subagent.listAgents", async (_event) => {
  const { scanAgents } = await import("./agent/subagent/agent-list");
  try {
    // Use the most recently known working dir; fall back to home for settings-only view
    const cwd = process.env.DESKWAND_LAST_WORKDIR || process.cwd();
    return scanAgents(cwd);
  } catch (err) {
    logError("[Subagent IPC] Failed to scan agents:", err);
    return [];
  }
});

ipcMain.handle(
  "subagent.setAgentModel",
  async (_event, name: string, model: string, thinking?: string) => {
    const { join } = await import("node:path");
    const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
    const { applySubagentModelSpec } =
      await import("./agent/subagent/model-spec");
    const targetDir = join(getAgentDir(), "agents");
    const target = join(targetDir, `${name}.md`);

    try {
      const { mkdirSync } = await import("node:fs");
      mkdirSync(targetDir, { recursive: true });
      applySubagentModelSpec(target, model, thinking);
      return { success: true };
    } catch (err) {
      logError("[Subagent IPC] Failed to set agent model:", err);
      return { success: false, error: String(err) };
    }
  },
);

ipcMain.handle(
  "subagent.createAgent",
  async (_event, name: string, description: string, prompt: string) => {
    const { writeFileSync, mkdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
    const targetDir = join(getAgentDir(), "agents");
    const target = join(targetDir, `${name}.md`);

    try {
      mkdirSync(targetDir, { recursive: true });
      const content = [
        "---",
        `name: ${name}`,
        `description: "${description}"`,
        "model: inherit",
        "prompt_mode: replace",
        "---",
        "",
        prompt,
      ].join("\n");
      writeFileSync(target, content, "utf-8");
      return { success: true, path: target };
    } catch (err) {
      logError("[Subagent IPC] Failed to create agent:", err);
      return { success: false, error: String(err) };
    }
  },
);

ipcMain.handle("subagent.deleteAgent", async (_event, name: string) => {
  const { rmSync, existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  const target = join(getAgentDir(), "agents", `${name}.md`);
  try {
    if (existsSync(target)) {
      rmSync(target);
      return { success: true };
    }
    return { success: false, error: "File not found" };
  } catch (err) {
    logError("[Subagent IPC] Failed to delete agent:", err);
    return { success: false, error: String(err) };
  }
});

// MCP Server IPC handlers
//
// 连接页的 IPC（list / addCatalogServer / removeServer / setEnabled / authorize / addCustomServer）
//
// 状态源必须在注册 IPC 之前接上 —— status-store 只在首次 init 时接受注入。
initStatusStore(mcpToolsSnapshotStatusSource);
setMcpAgentDir(piAgentDir);
registerConnectorsIpc({
  ipcMain,
  agentDir: piAgentDir,
  openUrl: openExternalUrl,
  sendToRenderer: (channel, ...args) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(channel, ...args);
    }
  },
  activateMcpServer: (name, config) => activateDeskwandMcpServer(name, config),
});

registerPersistentAgentIpc({
  ipcMain,
  getManager: () => persistentAgentManager,
  checkWorkspace: getWorkspacePathUnsupportedReason,
});

registerSessionWakeupIpc({
  ipcMain,
  getManager: () => sessionWakeupManager,
});

// 邮箱：账号级 IPC。与连接页共用 `mcp.json`，但删一个邮箱走的是账号通道 ——
// 按 server 名路由会把整个 `Mail` server 一起删掉。
registerMailIpc({
  ipcMain,
  agentDir: piAgentDir,
  activateMcpServer: (name, config) => activateDeskwandMcpServer(name, config),
  connect: connectAndTest,
  upsertServer,
  removeServer,
  resolveServerScript: () => resolveMcpServerPath("mail-server.ts"),
  sendToRenderer: (channel, ...args) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(channel, ...args);
    }
  },
});

// 能力的 IPC：目前只有 Computer Use 的 macOS 权限查询与跳转系统设置。
registerCapabilitiesIpc({ ipcMain, openUrl: openExternalUrl });

// 语音输入：七个 invoke 通道 + 独立的 voice.event 推送通道。
let emotionIpc: EmotionIpcHandle | null = null;

voiceIpc = registerVoiceIpc({
  userDataPath: app.getPath("userData"),
  sendEvent: (event) => {
    // 情感结果只记在主进程内存里：设置页的「最近一次结果」读它（重启即空）。
    if (event.type === "done" && event.emotion)
      emotionIpc?.noteEmotion(event.emotion);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("voice.event", event);
    }
  },
});

// 情感识别：三个 invoke 通道；进度与最近一次结果走同一条 voice.event。
emotionIpc = registerEmotionIpc({
  userDataPath: app.getPath("userData"),
  onBeforeRemove: () => voiceIpc?.releaseEmotion(),
  sendEvent: (event) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("voice.event", event);
    }
  },
});

// 朗读：四个 invoke 通道 + 独立的 tts.event 推送通道。
ttsIpc = registerTtsIpc({
  ipcMain,
  deps: {
    userDataPath: app.getPath("userData"),
    sendEvent: (event) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("tts.event", event);
      }
    },
    // 只发主窗口：音频块不该推给 OAuth 窗口与桌宠窗口。
    sendStream: (event) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("tts.stream", event);
      }
    },
  },
});

// 本地 OCR：三个 invoke 通道 + 独立的 ocr.event 推送通道。
ocrIpc = registerOcrIpc({
  ipcMain,
  userDataPath: app.getPath("userData"),
  sendEvent: (event) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("ocr.event", event);
    }
  },
});

// Skills API handlers
ipcMain.handle("skills.getAll", async () => {
  try {
    if (!skillsManager) {
      throw new Error("Skills manager is still starting");
    }
    return await skillsManager.listSkills();
  } catch (error) {
    logError("[Skills] Error getting skills:", error);
    throw error;
  }
});

/** Recursively add a directory to a JSZip instance. */
async function addDirToZip(
  zip: JSZip,
  dirPath: string,
  basePath: string,
): Promise<void> {
  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dirPath, entry.name);
    const zipPath = basePath ? `${basePath}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      await addDirToZip(zip, fullPath, zipPath);
    } else if (entry.isFile()) {
      const buf = await readFile(fullPath);
      zip.file(zipPath, buf);
    }
  }
}

ipcMain.handle("skills.getGlobalSkillsPath", async () => {
  if (!skillsManager) {
    throw new Error("SkillsManager not initialized");
  }
  return skillsManager.getGlobalSkillsPath();
});

ipcMain.handle("skills.packageToZip", async (_event, skillName: string) => {
  if (!skillsManager) {
    throw new Error("SkillsManager not initialized");
  }
  validateSkillName(skillName);
  const skillsPath = skillsManager.getGlobalSkillsPath();
  const skillDir = join(skillsPath, skillName);
  if (!fs.existsSync(skillDir)) {
    throw new Error(`Skill folder not found: ${skillDir}`);
  }
  const zip = new JSZip();
  await addDirToZip(zip, skillDir, "");
  const zipBuffer = await zip.generateAsync({ type: "arraybuffer" });
  return zipBuffer;
});

ipcMain.handle(
  "skills.computeContentFingerprint",
  async (_event, skillName: string) => {
    if (!skillsManager) {
      throw new Error("SkillsManager not initialized");
    }
    validateSkillName(skillName);
    const skillsPath = skillsManager.getGlobalSkillsPath();
    const skillDir = join(skillsPath, skillName);
    if (!fs.existsSync(skillDir)) {
      throw new Error(`Skill folder not found: ${skillDir}`);
    }

    const entries: Array<{ path: string; hash: string }> = [];
    const excludeDirs = new Set(["node_modules", ".git", "__pycache__"]);

    async function walk(dir: string, base: string): Promise<void> {
      const items = await fs.promises.readdir(dir, { withFileTypes: true });
      for (const item of items) {
        const full = join(dir, item.name);
        const rel = base ? `${base}/${item.name}` : item.name;
        if (item.isDirectory() && !excludeDirs.has(item.name)) {
          await walk(full, rel);
        } else if (item.isFile() && !item.name.startsWith(".")) {
          const buf = await readFile(full);
          const hash = createHash("sha256").update(buf).digest("hex");
          entries.push({ path: rel, hash });
        }
      }
    }

    await walk(skillDir, "");
    entries.sort((a, b) => a.path.localeCompare(b.path));
    const payload = entries.map((e) => `${e.path}\n${e.hash}`).join("\n");
    return createHash("sha256").update(payload).digest("hex");
  },
);

ipcMain.handle(
  "skills.writeFingerprint",
  async (_event, skillName: string, fingerprint: string) => {
    if (!skillsManager) throw new Error("SkillsManager not initialized");
    validateSkillName(skillName);
    const p = join(
      skillsManager.getGlobalSkillsPath(),
      skillName,
      ".deskwand-fingerprint",
    );
    await writeFile(p, fingerprint, "utf-8");
  },
);

ipcMain.handle("skills.readSkillMd", async (_event, skillName: string) => {
  if (!skillsManager) throw new Error("SkillsManager not initialized");
  validateSkillName(skillName);
  const p = join(skillsManager.getGlobalSkillsPath(), skillName, "SKILL.md");
  try {
    return await readFile(p, "utf-8");
  } catch {
    return null;
  }
});

ipcMain.handle(
  "skills.writeInstalledMeta",
  async (
    _event,
    skillName: string,
    meta: { skillId: string; version: number },
  ) => {
    if (!skillsManager) throw new Error("SkillsManager not initialized");
    validateSkillName(skillName);
    const p = join(
      skillsManager.getGlobalSkillsPath(),
      skillName,
      ".deskwand-installed.json",
    );
    await writeFile(p, JSON.stringify(meta), "utf-8");
  },
);

ipcMain.handle(
  "skills.readInstalledMeta",
  async (_event, skillName: string) => {
    if (!skillsManager) throw new Error("SkillsManager not initialized");
    validateSkillName(skillName);
    const p = join(
      skillsManager.getGlobalSkillsPath(),
      skillName,
      ".deskwand-installed.json",
    );
    try {
      return JSON.parse(await readFile(p, "utf-8"));
    } catch {
      return null;
    }
  },
);

ipcMain.handle(
  "skills.deleteFingerprint",
  async (_event, skillName: string) => {
    if (!skillsManager) throw new Error("SkillsManager not initialized");
    validateSkillName(skillName);
    const p = join(
      skillsManager.getGlobalSkillsPath(),
      skillName,
      ".deskwand-fingerprint",
    );
    try {
      await unlink(p);
    } catch {
      /* already gone */
    }
  },
);

ipcMain.handle("skills.readFingerprint", async (_event, skillName: string) => {
  if (!skillsManager) throw new Error("SkillsManager not initialized");
  validateSkillName(skillName);
  const p = join(
    skillsManager.getGlobalSkillsPath(),
    skillName,
    ".deskwand-fingerprint",
  );
  try {
    return await readFile(p, "utf-8");
  } catch {
    return null;
  }
});

ipcMain.handle("skills.install", async (_event, skillPath: string) => {
  try {
    if (!skillsManager) {
      throw new Error("SkillsManager not initialized");
    }
    const skill = await skillsManager.installSkill(skillPath);
    sessionManager?.invalidateSkillsSetup();
    void trackEvent("feature_use", { feature: "skill_install" });
    return { success: true, skill };
  } catch (error) {
    logError("[Skills] Error installing skill:", error);
    throw error;
  }
});

ipcMain.handle(
  "file.saveToTemp",
  async (_event, buffer: ArrayBuffer, filename: string) => {
    try {
      const tmpPath = join(
        tmpdir(),
        `deskwand-skill-${Date.now()}-${filename}`,
      );
      await writeFile(tmpPath, Buffer.from(buffer));
      return tmpPath;
    } catch (error) {
      logError("[File] Error saving temp:", error);
      throw error;
    }
  },
);

ipcMain.handle("file.extractArchive", async (_event, archivePath: string) => {
  try {
    const extractDir = join(tmpdir(), `deskwand-extract-${Date.now()}`);
    await mkdir(extractDir, { recursive: true });

    const zipData = await readFile(archivePath);
    const zip = await JSZip.loadAsync(zipData);

    // Extract all files preserving directory structure
    const entries = Object.entries(zip.files);
    for (const [relativePath, file] of entries) {
      if (file.dir) {
        await mkdir(join(extractDir, relativePath), { recursive: true });
      } else {
        const content = await file.async("nodebuffer");
        const targetPath = join(extractDir, relativePath);
        const targetDir = dirname(targetPath);
        await mkdir(targetDir, { recursive: true });
        await writeFile(targetPath, content);
      }
    }

    return extractDir;
  } catch (error) {
    logError("[File] Error extracting archive:", error);
    throw error;
  } finally {
    // Clean up the temp archive after extraction
    try {
      await unlink(archivePath);
    } catch {
      /* best effort */
    }
  }
});

ipcMain.handle("file.removeTemp", async (_event, tempPath: string) => {
  try {
    await rm(tempPath, { recursive: true, force: true });
  } catch (error) {
    // best effort — path may already be gone
  }
});

ipcMain.handle(
  "file.resolveReference",
  async (_event, token: string, workingDir?: string) => {
    if (typeof token !== "string" || token.length === 0) return "";
    try {
      const resolved = resolveFileReference(
        token,
        workingDir ?? null,
        fileSearchRoots(workingDir),
      );
      if (resolved.via === "by-name") {
        logWarn("[file.resolveReference] resolved by filename:", {
          token,
          path: resolved.path,
        });
      }
      return resolved.path;
    } catch (err: unknown) {
      logError("[file.resolveReference] failed:", err);
      return "";
    }
  },
);

ipcMain.handle("file.renderOfficePreview", async (_event, filePath: string) => {
  if (typeof filePath !== "string" || filePath.length === 0) {
    return { ok: false, reason: "render-failed" as const };
  }
  try {
    const preview = await renderOfficePreview(filePath);
    if (preview.ok) {
      void trackEvent("feature_use", { feature: "office_preview" });
    }
    return preview;
  } catch (err: unknown) {
    logError("[App] renderOfficePreview failed:", err);
    return { ok: false, reason: "render-failed" as const };
  }
});

ipcMain.handle("skills.delete", async (_event, skillId: string) => {
  try {
    if (!skillsManager) {
      throw new Error("SkillsManager not initialized");
    }
    await skillsManager.uninstallSkill(skillId);
    sessionManager?.invalidateSkillsSetup();
    return { success: true };
  } catch (error) {
    logError("[Skills] Error deleting skill:", error);
    throw error;
  }
});

ipcMain.handle(
  "skills.setEnabled",
  async (_event, skillId: string, enabled: boolean) => {
    try {
      if (!skillsManager) {
        throw new Error("SkillsManager not initialized");
      }
      skillsManager.setSkillEnabled(skillId, enabled);
      sessionManager?.invalidateSkillsSetup();
      return { success: true };
    } catch (error) {
      logError("[Skills] Error toggling skill:", error);
      throw error;
    }
  },
);

ipcMain.handle("skills.validate", async (_event, skillPath: string) => {
  try {
    if (!skillsManager) {
      return { valid: false, errors: ["SkillsManager not initialized"] };
    }
    const result = await skillsManager.validateSkillFolder(skillPath);
    return result;
  } catch (error) {
    logError("[Skills] Error validating skill:", error);
    return { valid: false, errors: ["Validation failed"] };
  }
});

// Window control IPC handlers
ipcMain.on("window.minimize", () => {
  try {
    mainWindow?.minimize();
  } catch (error) {
    logError("[Window] Error minimizing:", error);
  }
});

ipcMain.on("window.maximize", () => {
  try {
    if (mainWindow?.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow?.maximize();
    }
  } catch (error) {
    logError("[Window] Error maximizing:", error);
  }
});

ipcMain.on("window.close", () => {
  try {
    mainWindow?.close();
  } catch (error) {
    logError("[Window] Error closing:", error);
  }
});

// Browser fullscreen IPC handlers
ipcMain.handle("browser.enterFullscreen", async () => {
  try {
    mainWindow?.setFullScreen(true);
    return { success: true };
  } catch (error) {
    logError("[Browser] Error entering fullscreen:", error);
    return { success: false, error: String(error) };
  }
});

ipcMain.handle("browser.exitFullscreen", async () => {
  try {
    mainWindow?.setFullScreen(false);
    return { success: true };
  } catch (error) {
    logError("[Browser] Error exiting fullscreen:", error);
    return { success: false, error: String(error) };
  }
});

// Sandbox IPC handlers
ipcMain.handle("sandbox.getStatus", async () => {
  try {
    const adapter = getSandboxAdapter();
    const platform = process.platform;

    if (platform === "win32") {
      const wslStatus = await WSLBridge.checkWSLStatus();
      return {
        platform: "win32",
        mode: adapter.initialized ? adapter.mode : "none",
        initialized: adapter.initialized,
        wsl: wslStatus,
        lima: null,
      };
    } else if (platform === "darwin") {
      const limaStatus = await LimaBridge.checkLimaStatus();
      return {
        platform: "darwin",
        mode: adapter.initialized ? adapter.mode : "native",
        initialized: adapter.initialized,
        wsl: null,
        lima: limaStatus,
      };
    } else {
      return {
        platform,
        mode: adapter.initialized ? adapter.mode : "native",
        initialized: adapter.initialized,
        wsl: null,
        lima: null,
      };
    }
  } catch (error) {
    logError("[Sandbox] Error getting status:", error);
    return {
      platform: process.platform,
      mode: "none",
      initialized: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
});

// WSL IPC handlers (Windows)
ipcMain.handle("sandbox.checkWSL", async () => {
  try {
    return await WSLBridge.checkWSLStatus();
  } catch (error) {
    logError("[Sandbox] Error checking WSL:", error);
    return {
      available: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
});

ipcMain.handle("sandbox.installNodeInWSL", async (_event, distro: string) => {
  try {
    return await WSLBridge.installNodeInWSL(distro);
  } catch (error) {
    logError("[Sandbox] Error installing Node.js:", error);
    return false;
  }
});

ipcMain.handle("sandbox.installPythonInWSL", async (_event, distro: string) => {
  try {
    return await WSLBridge.installPythonInWSL(distro);
  } catch (error) {
    logError("[Sandbox] Error installing Python:", error);
    return false;
  }
});

// Lima IPC handlers (macOS)
ipcMain.handle("sandbox.checkLima", async () => {
  try {
    return await LimaBridge.checkLimaStatus();
  } catch (error) {
    logError("[Sandbox] Error checking Lima:", error);
    return {
      available: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
});

ipcMain.handle("sandbox.createLimaInstance", async () => {
  try {
    return await LimaBridge.createLimaInstance();
  } catch (error) {
    logError("[Sandbox] Error creating Lima instance:", error);
    return false;
  }
});

ipcMain.handle("sandbox.startLimaInstance", async () => {
  try {
    return await LimaBridge.startLimaInstance();
  } catch (error) {
    logError("[Sandbox] Error starting Lima instance:", error);
    return false;
  }
});

ipcMain.handle("sandbox.stopLimaInstance", async () => {
  try {
    return await LimaBridge.stopLimaInstance();
  } catch (error) {
    logError("[Sandbox] Error stopping Lima instance:", error);
    return false;
  }
});

ipcMain.handle("sandbox.installNodeInLima", async () => {
  try {
    return await LimaBridge.installNodeInLima();
  } catch (error) {
    logError("[Sandbox] Error installing Node.js in Lima:", error);
    return false;
  }
});

ipcMain.handle("sandbox.installPythonInLima", async () => {
  try {
    return await LimaBridge.installPythonInLima();
  } catch (error) {
    logError("[Sandbox] Error installing Python in Lima:", error);
    return false;
  }
});

// Logs IPC handlers
ipcMain.handle("logs.getPath", () => {
  try {
    return getLogFilePath();
  } catch (error) {
    logError("[Logs] Error getting log path:", error);
    return null;
  }
});

ipcMain.handle("logs.getDirectory", () => {
  try {
    return getLogsDirectory();
  } catch (error) {
    logError("[Logs] Error getting logs directory:", error);
    return null;
  }
});

ipcMain.handle("logs.getAll", () => {
  try {
    return getAllLogFiles();
  } catch (error) {
    logError("[Logs] Error getting all log files:", error);
    return [];
  }
});

ipcMain.handle("logs.export", async () => {
  try {
    const logFiles = getAllLogFiles();
    const diagnosticsSummary = buildDiagnosticsSummary({
      app: {
        version: app.getVersion(),
        isPackaged: app.isPackaged,
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        electronVersion: process.versions.electron,
        chromeVersion: process.versions.chrome,
      },
      runtime: {
        currentWorkingDir,
        logsDirectory: getLogsDirectory(),
        logFileCount: logFiles.length,
        totalLogSizeBytes: logFiles.reduce(
          (total, file) => total + file.size,
          0,
        ),
        devLogsEnabled: isDevLogsEnabled(),
      },
      config: {
        provider: configStore.get("provider"),
        model: configStore.get("model"),
        baseUrl: sanitizeDiagnosticBaseUrl(
          configStore.get("baseUrl") || undefined,
        ),
        customProtocol: configStore.get("customProtocol") || null,
        sandboxEnabled: !!configStore.get("sandboxEnabled"),
        thinkingEnabled: !!configStore.get("enableThinking"),
        apiKeyConfigured: !!configStore.get("apiKey"),
        deskWandCodePathConfigured: !!configStore.get("deskWandCodePath"),
        defaultWorkdir: configStore.get("defaultWorkdir") || null,
      },
      sandbox: {
        mode: getSandboxAdapter().mode,
        initialized: getSandboxAdapter().initialized,
      },
      sessions: sessionManager ? sessionManager.listSessions().sessions : [],
      logFiles,
      deps: {
        getMessages: (sessionId: string) =>
          sessionManager ? sessionManager.getMessages(sessionId) : [],
        getTraceSteps: (sessionId: string) =>
          sessionManager ? sessionManager.getTraceSteps(sessionId) : [],
      },
    });

    // Show save dialog
    const result = await dialog.showSaveDialog(mainWindow!, {
      title: "Export Logs",
      defaultPath: `deskwand-logs-${new Date().toISOString().split("T")[0]}.zip`,
      filters: [
        { name: "ZIP Archive", extensions: ["zip"] },
        { name: "All Files", extensions: ["*"] },
      ],
    });

    if (result.canceled || !result.filePath) {
      return { success: false, error: "User cancelled" };
    }

    // Dynamic import archiver
    const archiver = await import("archiver");
    const output = fs.createWriteStream(result.filePath);
    const archive = archiver.default("zip", { zlib: { level: 9 } });

    return new Promise((resolve) => {
      let settled = false;
      const settle = (value: {
        success: boolean;
        path?: string;
        size?: number;
        error?: string;
      }) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(value);
      };

      output.on("close", () => {
        log("[Logs] Exported logs to:", result.filePath);
        settle({
          success: true,
          path: result.filePath,
          size: archive.pointer(),
        });
      });

      output.on("error", (err: Error) => {
        logError("[Logs] Error writing exported archive:", err);
        settle({ success: false, error: err.message });
      });

      archive.on("error", (err: Error) => {
        logError("[Logs] Error creating archive:", err);
        settle({ success: false, error: err.message });
      });

      archive.pipe(output);

      // Add all log files
      for (const logFile of logFiles) {
        archive.file(logFile.path, { name: logFile.name });
      }

      // Add system info
      const systemInfo = {
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        electronVersion: process.versions.electron,
        appVersion: app.getVersion(),
        exportDate: new Date().toISOString(),
        logFiles: logFiles.map((f) => ({
          name: f.name,
          size: f.size,
          modified: f.mtime,
        })),
      };
      archive.append(JSON.stringify(systemInfo, null, 2), {
        name: "system-info.json",
      });
      archive.append(JSON.stringify(diagnosticsSummary, null, 2), {
        name: "diagnostics-summary.json",
      });
      archive.append(
        [
          "DeskWand diagnostic bundle",
          `Exported at: ${diagnosticsSummary.exportedAt}`,
          "",
          "Included files:",
          "- Application log files (*.log)",
          "- system-info.json",
          "- diagnostics-summary.json",
          "",
          "diagnostics-summary.json contains a redacted runtime/config snapshot,",
          "plus metadata-only session summaries and recent error traces to speed up debugging.",
        ].join("\n"),
        { name: "README.txt" },
      );

      archive.finalize();
    });
  } catch (error) {
    logError("[Logs] Error exporting logs:", error);
    return {
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
});

ipcMain.handle("logs.open", async () => {
  try {
    const logsDir = getLogsDirectory();
    await shell.openPath(logsDir);
    return { success: true };
  } catch (error) {
    logError("[Logs] Error opening logs directory:", error);
    return {
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
});

ipcMain.handle("logs.clear", async () => {
  try {
    const logFiles = getAllLogFiles();

    // Close current log file
    closeLogFile();

    // Delete all log files
    for (const logFile of logFiles) {
      try {
        fs.unlinkSync(logFile.path);
        log("[Logs] Deleted log file:", logFile.name);
      } catch (err) {
        logError("[Logs] Failed to delete log file:", logFile.name, err);
      }
    }

    // Log will automatically reinitialize on next log call
    log("[Logs] Log files cleared and reinitialized");

    return { success: true, deletedCount: logFiles.length };
  } catch (error) {
    logError("[Logs] Error clearing logs:", error);
    return {
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
});

ipcMain.handle("logs.setEnabled", async (_event, enabled: boolean) => {
  try {
    setDevLogsEnabled(enabled);
    configStore.set("enableDevLogs", enabled);
    log("[Logs] Developer logs", enabled ? "enabled" : "disabled");
    return { success: true, enabled };
  } catch (error) {
    logError("[Logs] Error setting dev logs enabled:", error);
    return {
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
});

ipcMain.handle("logs.isEnabled", () => {
  try {
    return { success: true, enabled: isDevLogsEnabled() };
  } catch (error) {
    logError("[Logs] Error getting dev logs enabled:", error);
    return {
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
});

// ============================================================================
// 远程控制 IPC 处理
// ============================================================================

ipcMain.handle("remote.getConfig", () => {
  try {
    return remoteConfigStore.getAll();
  } catch (error) {
    logError("[Remote] Error getting config:", error);
    return null;
  }
});

ipcMain.handle("remote.listChannels", () => {
  return remoteConfigStore.listChannelInstances();
});

ipcMain.handle(
  "remote.createChannel",
  async (
    _event,
    input: Omit<ChannelInstanceConfig, "id">,
  ): Promise<ChannelInstanceConfig> => {
    const created = remoteConfigStore.createChannelInstance(input);
    await remoteManager.refreshRuntimeChannels();
    return (
      remoteConfigStore
        .listChannelInstances()
        .find((item) => item.id === created.id) ?? created
    );
  },
);

ipcMain.handle(
  "remote.updateChannel",
  async (
    _event,
    id: string,
    patch: Partial<Pick<ChannelInstanceConfig, "name" | "enabled" | "config">>,
  ): Promise<ChannelInstanceConfig | null> => {
    const updated = remoteConfigStore.updateChannelInstance(id, patch);
    if (!updated) return null;
    await remoteManager.refreshRuntimeChannels();
    return (
      remoteConfigStore
        .listChannelInstances()
        .find((item) => item.id === updated.id) ?? updated
    );
  },
);

ipcMain.handle(
  "remote.deleteChannel",
  async (_event, id: string): Promise<boolean> => {
    const deleted = remoteConfigStore.deleteChannelInstance(id);
    if (deleted) {
      await remoteManager.refreshRuntimeChannels();
    }
    return deleted;
  },
);

ipcMain.handle("remote.getChannelStatus", (): ChannelInstanceStatus[] => {
  const runtimeStatus = new Map(
    remoteManager
      .getRuntimeStatus()
      .map((status) => [status.channelInstanceId, status]),
  );
  return remoteConfigStore.listChannelInstances().map((instance) => {
    const status = runtimeStatus.get(instance.id);
    return {
      ...instance,
      connected: status?.state === "connected",
      state: status?.state ?? "stopped",
      error: status?.errorCode,
      lastActiveAt: status?.timestamp,
    };
  });
});

ipcMain.handle("remote.getChannelPairings", () => {
  return remoteRuntimeBootstrap.getPairingSnapshots();
});

ipcMain.handle(
  "remote.getChannelLogs",
  (_event, instanceId: string): ChannelInstanceLog[] => {
    return [
      {
        instanceId,
        timestamp: Date.now(),
        level: "info",
        message: "Channel log collection is not enabled.",
      },
    ];
  },
);

ipcMain.handle("feed.list", () => feedService?.list() ?? null);
ipcMain.handle(
  "feed.getBody",
  (_e, id: string) => feedService?.getBody(id) ?? null,
);
ipcMain.handle("feed.getScripts", (_e, ids: string[]) => {
  // IPC 是安全边界：渲染层有 20 条上限，这里再兜一道，不让一次调用拉上千条。
  const safe = Array.isArray(ids) ? ids.slice(0, FEED_LISTEN_MAX_ITEMS) : [];
  return feedService?.getScripts(safe) ?? {};
});
ipcMain.handle("feed.setEnabled", async (_e, enabled: boolean) => {
  await feedService?.setEnabled(enabled === true);
  return {
    enabled: getFeedConfig().enabled === true,
    started: true,
  };
});
ipcMain.handle(
  "feed.markRead",
  (_e, id: string) => feedService?.markRead(id) ?? 0,
);
ipcMain.handle("feed.markAllRead", () => feedService?.markAllRead() ?? 0);
ipcMain.handle(
  "feed.dismiss",
  (_e, id: string) => feedService?.dismiss(id) ?? 0,
);
ipcMain.handle("feed.clearAll", async () => ({
  unreadCount: (await feedService?.clearAll()) ?? 0,
}));
ipcMain.handle("feed.refreshNow", async () => {
  const result = await feedService?.refresh("manual");
  // Only a refresh that actually started counts; "running" / "tooSoon" / "skipped"
  // are rejections of the click, not a use of the feature.
  if (result?.started === true)
    void trackEvent("feature_use", { feature: "feeds" });
  return result ?? { started: false };
});
ipcMain.handle("feed.setBlockedTopics", (_e, topics: string[]) => {
  feedService?.setBlockedTopics(Array.isArray(topics) ? topics : []);
  return { blockedTopics: getFeedConfig().blockedTopics };
});

ipcMain.handle("schedule.list", () => {
  try {
    if (!scheduledTaskManager) return [];
    return scheduledTaskManager.list();
  } catch (error) {
    logError("[Schedule] Error listing tasks:", error);
    return [];
  }
});

ipcMain.handle(
  "schedule.create",
  async (_event, payload: ScheduledTaskCreateInput) => {
    if (!scheduledTaskManager) {
      throw new Error("Scheduled task manager not initialized");
    }
    const unsupportedReason = getWorkspacePathUnsupportedReason(payload.cwd);
    if (unsupportedReason) {
      throw new Error(unsupportedReason);
    }
    const normalizedPrompt = payload.prompt.trim();
    const title = await resolveScheduledTaskTitle(
      normalizedPrompt,
      payload.cwd,
      payload.title,
    );
    const created = await scheduledTaskManager.create({
      ...payload,
      prompt: normalizedPrompt,
      title,
    });
    void trackEvent("feature_use", { feature: "schedule" });
    return created;
  },
);

ipcMain.handle(
  "schedule.update",
  async (_event, id: string, updates: ScheduledTaskUpdateInput) => {
    if (!scheduledTaskManager) {
      throw new Error("Scheduled task manager not initialized");
    }
    const existing = scheduledTaskManager.get(id);
    if (!existing) return null;
    const nextCwd = updates.cwd ?? existing.cwd;
    const unsupportedReason = getWorkspacePathUnsupportedReason(nextCwd);
    if (unsupportedReason) {
      throw new Error(unsupportedReason);
    }
    const normalizedPrompt =
      updates.prompt === undefined ? existing.prompt : updates.prompt.trim();
    const normalizedUpdates: ScheduledTaskUpdateInput = {
      ...updates,
      prompt: normalizedPrompt,
    };

    if (updates.prompt !== undefined) {
      normalizedUpdates.title = await resolveScheduledTaskTitle(
        normalizedPrompt,
        updates.cwd ?? existing.cwd,
        updates.title ?? existing.title,
      );
    } else if (updates.title !== undefined) {
      normalizedUpdates.title = buildScheduledTaskTitle(
        updates.title,
        getLocale(),
      );
    }

    return scheduledTaskManager.update(id, normalizedUpdates);
  },
);

ipcMain.handle("schedule.delete", (_event, id: string) => {
  if (!scheduledTaskManager) {
    throw new Error("Scheduled task manager not initialized");
  }
  return { success: scheduledTaskManager.delete(id) };
});

ipcMain.handle("schedule.toggle", (_event, id: string, enabled: boolean) => {
  if (!scheduledTaskManager) {
    throw new Error("Scheduled task manager not initialized");
  }
  return scheduledTaskManager.toggle(id, enabled);
});

ipcMain.handle("schedule.runNow", async (_event, id: string) => {
  if (!scheduledTaskManager) {
    throw new Error("Scheduled task manager not initialized");
  }
  return scheduledTaskManager.runNow(id);
});

ipcMain.handle(
  "memory.search",
  (
    _event,
    payload: {
      query: string;
      cwd?: string;
      sourceWorkspace?: string | null;
      scope?: "workspace" | "global" | "all";
      limit?: number;
    },
  ) => {
    if (!memoryService) {
      throw new Error("Memory service not initialized");
    }
    return memoryService.search(payload);
  },
);

ipcMain.handle("memory.read", (_event, id: string) => {
  if (!memoryService) {
    throw new Error("Memory service not initialized");
  }
  return memoryService.read(id);
});

ipcMain.handle("memory.setEnabled", (_event, enabled: boolean) => {
  if (!memoryService) {
    throw new Error("Memory service not initialized");
  }
  const result = memoryService.setEnabled(enabled);
  sessionManager?.clearAllCachedAgentSessions();
  sendToRenderer({
    type: "config.status",
    payload: {
      isConfigured: configStore.isConfigured(),
      config: configStore.getAll(),
    },
  });
  return result;
});

ipcMain.handle("memory.clearAll", async () => {
  if (!memoryService) {
    throw new Error("Memory service not initialized");
  }
  return memoryService.clearAll();
});

ipcMain.handle("global-agents-md:read", () => {
  const file = readGlobalAgentsMd();
  return file
    ? { exists: true, content: file.content }
    : { exists: false, content: "" };
});

ipcMain.handle("global-agents-md:write", (_event, content: string) => {
  return writeGlobalAgentsMd(content);
});

ipcMain.handle(
  "logs.write",
  (_event, level: "info" | "warn" | "error", args: unknown[]) => {
    try {
      if (level === "warn") {
        logWarn(...args);
      } else if (level === "error") {
        logError(...args);
      } else {
        log(...args);
      }
      return { success: true };
    } catch (error) {
      console.error("[Logs] Error writing log:", error);
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  },
);

ipcMain.handle("sandbox.retryLimaSetup", async () => {
  if (process.platform !== "darwin") {
    return { success: false, error: "Lima is only available on macOS" };
  }

  try {
    const bootstrap = getSandboxBootstrap();
    bootstrap.setProgressCallback((progress) => {
      sendToRenderer({
        type: "sandbox.progress",
        payload: progress,
      });
    });

    try {
      await LimaBridge.stopLimaInstance();
    } catch (error) {
      logError("[Sandbox] Error stopping Lima before retry:", error);
    }

    bootstrap.reset();
    const result = await bootstrap.bootstrap();
    const success = !result.error;
    return { success, result, error: result.error };
  } catch (error) {
    logError("[Sandbox] Error retrying Lima setup:", error);
    return {
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
});

// Generic retry setup for both WSL and Lima
ipcMain.handle("sandbox.retrySetup", async () => {
  try {
    const bootstrap = getSandboxBootstrap();
    bootstrap.setProgressCallback((progress) => {
      sendToRenderer({
        type: "sandbox.progress",
        payload: progress,
      });
    });

    // Reset and re-run bootstrap
    bootstrap.reset();
    const result = await bootstrap.bootstrap();
    const success = !result.error;
    return { success, result, error: result.error };
  } catch (error) {
    logError("[Sandbox] Error retrying setup:", error);
    return {
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
});

// ── SSH servers ────────────────────────────────────────────────

const sshConfigService = new SshConfigService();
const sshKeyDir = join(app.getPath("userData"), "ssh");
const sshKnownHosts = getKnownHosts(join(sshKeyDir, "known-hosts.json"));

ipcMain.handle("sandbox.ssh.listHosts", () => sshConfigService.listHosts());

ipcMain.handle("sandbox.ssh.saveHost", (_event, input: SshHostConfig) =>
  sshConfigService.saveHost(input),
);

ipcMain.handle("sandbox.ssh.deleteHost", (_event, id: string) => {
  const referenced = sessionManager
    ? sessionManager
        .listSessions()
        .sessions.map((s) => s.cwd)
        .filter(
          (cwd): cwd is string => typeof cwd === "string" && cwd.length > 0,
        )
    : [];
  sshConfigService.deleteHost(id, referenced);
  return { ok: true };
});

ipcMain.handle(
  "sandbox.ssh.trustHostKey",
  (_event, args: { hostId: string; fingerprint: string }) => {
    const host = sshConfigService.getHost(args.hostId);
    if (!host) throw new Error("Unknown server");
    // 已记录不同指纹时不允许直接覆盖 —— 只能删掉服务器后重新信任
    if (
      sshKnownHosts.check(host.host, host.port, args.fingerprint) === "mismatch"
    ) {
      throw new SshError(
        "SSH_HOST_KEY_MISMATCH",
        "The server key changed. Delete this server and add it again to re-trust.",
      );
    }
    sshKnownHosts.trust(host.host, host.port, args.fingerprint);
    return { ok: true };
  },
);

ipcMain.handle("sandbox.ssh.status", () => ({
  activeHostIds: getSandboxAdapter().activeSshHostIds,
  mode: getSandboxAdapter().mode,
}));

ipcMain.handle(
  "sandbox.ssh.testConnection",
  async (_event, args: { hostId: string; password?: string }) => {
    const host = sshConfigService.getHost(args.hostId);
    if (!host) throw new Error("Unknown server");
    const stages: string[] = [];
    try {
      const result = await testSshConnection({
        host,
        password: args.password,
        knownHosts: sshKnownHosts,
        keyDir: sshKeyDir,
        onStage: (stage) => stages.push(stage),
      });
      return { ok: true, stages, status: result };
    } catch (error) {
      return {
        ok: false,
        stages,
        error:
          error instanceof SshError
            ? {
                code: error.code,
                message: error.message,
                fingerprint: (error as SshError & { fingerprint?: string })
                  .fingerprint,
              }
            : { code: "SSH_UNKNOWN", message: String(error) },
      };
    }
  },
);

ipcMain.handle(
  "sandbox.ssh.browse",
  async (_event, args: { hostId: string; path?: string }) => {
    const host = sshConfigService.getHost(args.hostId);
    if (!host) throw new Error("Unknown server");
    const connection = await getSandboxAdapter().getSshConnection(host.id);
    return browseRemote(connection, args.path ?? host.defaultPath);
  },
);

/**
 * 展示投影（可能没有）：没有选中元素时必须给 `undefined` 而不是 `[]`。
 * `toElementSelectionRefs` 永远返回数组，而 `[]` 会被原样写进宿主消息与 SDK `details`，
 * 等于给每条普通消息都添一个空字段。
 */
function elementRefsOf(
  elSelections: ElementSelection[] | undefined,
): ElementSelectionRef[] | undefined {
  const refs = toElementSelectionRefs(elSelections ?? []);
  return refs.length > 0 ? refs : undefined;
}

/**
 * 把元素上下文作为合成块附到 content 尾部（宿主内存通道，仅负责传输）。
 *
 * **content 缺省时必须先补回用户正文**：`session-manager.ts` 的 fallback 是
 * `content.length > 0 ? content : [{type:"text", text: prompt}]`，只塞一个合成块
 * 会让 content 变成非空，从而**抑制**那个 fallback——用户那句话就永远不进 content；
 * 而展示层又会过滤合成块，气泡就成了空的。没有元素时原样返回，不碰既有行为。
 */
function withElementContext(
  content: ContentBlock[] | undefined,
  prompt: string,
  elSelections: ElementSelection[] | undefined,
): ContentBlock[] | undefined {
  const elementBlock = renderElementSelectionBlocks(elSelections ?? []);
  if (!elementBlock) return content;
  const base = content?.length
    ? content
    : prompt
      ? [{ type: "text" as const, text: prompt }]
      : (content ?? []);
  return [
    ...base,
    { type: "text" as const, text: elementBlock, synthetic: true },
  ];
}

// --- Browser IPC handlers ---

function safeBrowserCall<T>(action: () => T, fallback: T): T {
  try {
    return action();
  } catch (error) {
    logError("[Browser] IPC handler error:", error);
    return fallback;
  }
}

ipcMain.handle("browser.toggle", () =>
  safeBrowserCall(() => {
    browserViewManager?.toggle();
    return browserViewManager?.getStatus() ?? null;
  }, null),
);

ipcMain.handle("browser.show", () =>
  safeBrowserCall(() => {
    browserViewManager?.show();
    return browserViewManager?.getStatus() ?? null;
  }, null),
);

ipcMain.handle("browser.hide", () =>
  safeBrowserCall(() => {
    browserViewManager?.hide();
    return browserViewManager?.getStatus() ?? null;
  }, null),
);

ipcMain.handle("browser.navigate", (_event, url: string) =>
  safeBrowserCall(() => {
    if (!browserViewManager) return null;
    browserViewManager.navigate(url);
    void trackEvent("feature_use", { feature: "browser" });
    return browserViewManager.getStatus() ?? null;
  }, null),
);

ipcMain.handle("browser.getStatus", () =>
  safeBrowserCall(() => browserViewManager?.getStatus() ?? null, null),
);

ipcMain.handle(
  "browser.showStatusPage",
  (_event, text: string, kind?: "loading" | "error") =>
    safeBrowserCall(() => {
      if (typeof text === "string" && text.length > 0) {
        browserViewManager?.showStatusPage(
          text.slice(0, 300),
          kind === "error" ? "error" : "loading",
        );
      }
      return browserViewManager?.getStatus() ?? null;
    }, null),
);

ipcMain.handle("browser.restorePreviousPage", () =>
  safeBrowserCall(
    () => browserViewManager?.restorePreviousPage() ?? "no-previous",
    "no-previous" as const,
  ),
);

ipcMain.handle("browser.goBack", () =>
  safeBrowserCall(() => {
    browserViewManager?.goBack();
    return browserViewManager?.getStatus() ?? null;
  }, null),
);

ipcMain.handle("browser.goForward", () =>
  safeBrowserCall(() => {
    browserViewManager?.goForward();
    return browserViewManager?.getStatus() ?? null;
  }, null),
);

ipcMain.handle("browser.reload", () =>
  safeBrowserCall(() => {
    browserViewManager?.reload();
    return browserViewManager?.getStatus() ?? null;
  }, null),
);

ipcMain.handle("browser.stop", () =>
  safeBrowserCall(() => {
    browserViewManager?.stop();
    return browserViewManager?.getStatus() ?? null;
  }, null),
);

ipcMain.handle(
  "browser.setBounds",
  (_event, x: number, y: number, width: number, height: number) =>
    safeBrowserCall(() => {
      browserViewManager?.setBounds(x, y, width, height);
    }, undefined),
);

ipcMain.handle(
  "browser.setTheme",
  (_event, theme: string, blankPageBg: string) =>
    safeBrowserCall(() => {
      browserViewManager?.setTheme(theme as "dark" | "light", blankPageBg);
    }, undefined),
);

// 元素拾取（Design Mode v1）。异步方法必须把 Promise 返回给渲染层，
// 不能 fire-and-forget：toggle 要靠 start 的结果决定回不回弹。
ipcMain.handle("browser.picker.start", () =>
  safeBrowserCall(
    () =>
      browserViewManager?.startPicker() ??
      Promise.resolve({ ok: false as const, reason: "not-available" as const }),
    Promise.resolve({ ok: false as const, reason: "not-available" as const }),
  ),
);

ipcMain.handle("browser.picker.stop", () =>
  safeBrowserCall(
    () => browserViewManager?.stopPicker() ?? Promise.resolve(),
    Promise.resolve(),
  ),
);

ipcMain.handle("browser.picker.highlight", (_event, selector: string) =>
  safeBrowserCall(
    () => browserViewManager?.highlight(selector) ?? Promise.resolve(false),
    Promise.resolve(false),
  ),
);

// 渲染层用它把自己的按钮状态与主进程对齐：事件可能错过（面板重挂、订阅晚于
// 第一次状态变化），而"按钮显示关、页面其实还开着"这种各说各话必须能自愈。
ipcMain.handle("browser.picker.getState", () =>
  safeBrowserCall(
    () => ({ active: browserViewManager?.isPickerActive() ?? false }),
    { active: false },
  ),
);

ipcMain.handle("browser.picker.clearHighlight", () =>
  safeBrowserCall(
    () => browserViewManager?.clearHighlight() ?? Promise.resolve(),
    Promise.resolve(),
  ),
);

// ---- 灵感（随手记）----
// 一条想法 = 一个 md 文件，落在密库的 ideas/ 模块下；这里只做转发与滞后初始化。
const requireIdeaService = (): IdeaService => {
  if (!ideaService) throw new Error("IDEA_SERVICE_UNAVAILABLE");
  return ideaService;
};

ipcMain.handle("ideas.list", () => requireIdeaService().list());

ipcMain.handle("ideas.read", (_e, name: string) =>
  requireIdeaService().read(name),
);

ipcMain.handle("ideas.create", async (_e, input: IdeaCreateInput) => {
  const created = await requireIdeaService().create(input);
  void trackEvent("feature_use", { feature: "ideas" });
  return created;
});

ipcMain.handle("ideas.update", (_e, name: string, patch: IdeaUpdatePatch) =>
  requireIdeaService().update(name, patch.content, patch.mtimeMs),
);

ipcMain.handle("ideas.setStatus", (_e, name: string, status: IdeaStatus) =>
  requireIdeaService().setStatus(name, status),
);

ipcMain.handle("ideas.remove", (_e, name: string) =>
  requireIdeaService().remove(name),
);

// ---

async function handleClientEvent(event: ClientEvent): Promise<unknown> {
  if (event.type === "i18n.setLocale") {
    setLocale(event.payload.locale);
    return null;
  }

  // Check if configured before starting sessions
  if (
    (event.type === "session.start" ||
      event.type === "session.createVoiceRecord") &&
    !configStore.hasAnyUsableCredentials()
  ) {
    sendToRenderer({
      type: "error",
      payload: {
        message: t("errors.configRequiredActiveSet"),
        code: "CONFIG_REQUIRED_ACTIVE_SET",
        action: "open_api_settings",
      },
    });
    return null;
  }

  if (eventRequiresSessionManager(event) && !sessionManager) {
    throw new Error("Session manager not initialized");
  }
  // After the guard above, sessionManager is guaranteed non-null for session.* events.
  // Use a local alias to satisfy TypeScript's control-flow narrowing.
  const sm = sessionManager!;

  switch (event.type) {
    case "session.createVoiceRecord": {
      return sm.createVoiceSessionRecord();
    }
    case "session.start": {
      if (getWorkspacePathUnsupportedReason(event.payload.cwd)) {
        sendToRenderer({
          type: "error",
          payload: {
            message: getWorkspacePathUnsupportedReason(event.payload.cwd)!,
          },
        });
        return null;
      }
      const startContent = withElementContext(
        event.payload.content,
        event.payload.prompt,
        event.payload.elSelections,
      );
      const startedSession = await sm.startSession(
        event.payload.title,
        event.payload.prompt,
        event.payload.cwd,
        event.payload.allowedTools,
        startContent,
        event.payload.memoryEnabled,
        event.payload.thinkingLevel,
        event.payload.providerProfileKey,
        event.payload.model,
        event.payload.turnId,
        elementRefsOf(event.payload.elSelections),
        event.payload.turnProfile,
      );
      void trackEvent("session_start");
      return startedSession;
    }

    case "session.continue": {
      const continueContent = withElementContext(
        event.payload.content,
        event.payload.prompt,
        event.payload.elSelections,
      );
      return sm.continueSession(
        event.payload.sessionId,
        event.payload.prompt,
        continueContent,
        event.payload.providerProfileKey,
        event.payload.model,
        event.payload.turnId,
        elementRefsOf(event.payload.elSelections),
        event.payload.turnProfile,
        event.payload.emotion,
      );
    }

    case "session.fork":
      return sm.forkSession(
        event.payload.sessionId,
        event.payload.messageId,
        event.payload.titleSuffix,
        event.payload.anchor,
        event.payload.anchorAt,
      );

    case "session.rewind":
      return sm.rewindSession(
        event.payload.sessionId,
        event.payload.messageId,
        event.payload.anchor,
        event.payload.anchorAt,
      );

    case "session.command":
      return sm.handleGoalCommand(
        event.payload.sessionId,
        event.payload.action,
      );

    case "session.setThinkingLevel":
      return sm.setSessionThinkingLevel(
        event.payload.sessionId,
        event.payload.thinkingLevel,
      );
    case "session.setProviderModel":
      return sm.setSessionProviderModel(
        event.payload.sessionId,
        event.payload.providerProfileKey,
        event.payload.model,
      );

    case "session.stop":
      return sm.stopSession(event.payload.sessionId);

    case "session.compact": {
      const status = await sm.compactSession(
        event.payload.sessionId,
        event.payload.instructions,
      );
      return { success: true, status };
    }

    case "session.abortCompaction":
      sm.abortCompactionSession(event.payload.sessionId);
      return { success: true };

    case "session.steer":
      // 解掉挂起的 ask_user 发生在 steerSession 内部，必须等它走完
      await sm.steerSession(
        event.payload.sessionId,
        event.payload.prompt,
        event.payload.requestId,
        event.payload.images,
      );
      return { success: true };

    case "session.rename":
      return sm.renameSession(event.payload.sessionId, event.payload.title);

    case "session.delete":
      return sm.deleteSession(event.payload.sessionId);

    case "session.batchDelete":
      return sm.batchDeleteSessions(event.payload.sessionIds);

    case "session.archive":
      return sm.archiveSession(event.payload.sessionId);

    case "session.unarchive":
      return sm.unarchiveSession(event.payload.sessionId);

    case "session.batchArchive":
      return sm.batchArchiveSessions(event.payload.sessionIds);

    case "session.batchUnarchive":
      return sm.batchUnarchiveSessions(event.payload.sessionIds);

    case "session.archiveDelete":
      return sm.permanentDeleteArchivedSession(event.payload.sessionId);

    // 刻意不做两件事（与 session.archive 同族一致）：① 不 sendToRenderer 回显
    // （渲染层乐观更新，代价见 setSessionCompleted 的注释）；② 不把它收进
    // client-event-utils 的 eventRequiresSessionManager（该事件在 sessionManager
    // 为 null 时不可达，真发生也会被上面的 try/catch 转成一条 error 事件）。
    case "session.setCompleted":
      return sm.setSessionCompleted(
        event.payload.sessionId,
        event.payload.completed,
      );

    case "session.list": {
      const result = sm.listSessions();
      sendToRenderer({
        type: "session.list",
        payload: {
          sessions: result.sessions,
          contextWindows: result.contextWindows,
          goalStatuses: result.goalStatuses,
        },
      });
      return result.sessions;
    }

    case "session.getMessages":
      return sm.getMessages(event.payload.sessionId);

    case "session.getMessagesPage":
      return sm.getMessagesPage(
        event.payload.sessionId,
        event.payload.beforeId,
        event.payload.limit,
      );

    case "session.getTraceSteps":
      return sm.getTraceSteps(event.payload.sessionId);

    case "usage.exchange-rate":
      // 静默：null = 取不到，渲染层回退美元显示，无任何提示
      return {
        rates: await getExchangeRates(EXCHANGE_RATE_CACHE_PATH, Date.now()),
      };

    case "usage.query": {
      await ensureUsageBackfilled();
      // 子代理没有实时写入点：每次查询重扫一次，指纹命中时是毫秒级
      await refreshSubagentUsage();
      // The renderer sends a widened string over IPC; anything unexpected falls
      // back to the default range instead of producing a NaN cutoff (all-zero page).
      const requested = event.payload.range as string;
      const range: UsageRange =
        requested === "1d" ||
        requested === "7d" ||
        requested === "30d" ||
        requested === "90d" ||
        requested === "all"
          ? requested
          : DEFAULT_USAGE_RANGE;
      // 聚合表陈旧时：本次查询走原始路径（正确但 ~450ms），重建在后台跑，不阻塞这次 IPC
      const snapshot = queryUsage(
        getDatabase().raw,
        range,
        Date.now(),
        loadPriceIndex(),
        () => void ensureUsageRollup(),
      );
      // 未定价的模型：页面只展示计数，明细只有日志能告诉我们该往覆盖表补哪一条
      // （src/main/usage/model-price-overrides.ts）。
      // 故意不做去重缓存：切一次区间就重打一遍同一批模型。噪声可接受，
      // 而去重要引入模块级状态，不值得（这些行只在排查“要不要补表”时被看）。
      // 只列 model 非空的行：子代理桶（model IS NULL）永远无法通过覆盖表定价，
      // 列出来只会稀释这行日志的可操作性
      const unpriced = snapshot.byModel
        .filter((row) => row.cost === null && row.model !== null)
        .map((row) => `${row.provider ?? "?"}/${row.model}`);
      if (unpriced.length > 0) {
        log("[Usage] unpriced models:", unpriced.join(", "));
      }
      return snapshot;
    }

    case "permission.response":
      return sm.handlePermissionResponse(
        event.payload.toolUseId,
        event.payload.result,
      );

    case "sudo.password.response":
      return sm.handleSudoPasswordResponse(
        event.payload.toolUseId,
        event.payload.password,
      );

    case "askUser.response":
      return sm.handleAskUserResponse(
        event.payload.sessionId,
        event.payload.toolCallId,
        event.payload.answers,
      );

    case "folder.select": {
      const folderResult = await dialog.showOpenDialog(mainWindow!, {
        properties: ["openDirectory"],
      });
      if (!folderResult.canceled && folderResult.filePaths.length > 0) {
        sendToRenderer({
          type: "folder.selected",
          payload: { path: folderResult.filePaths[0] },
        });
        return folderResult.filePaths[0];
      }
      return null;
    }

    case "workdir.get":
      return getWorkingDir();

    case "workdir.set":
      return setWorkingDir(event.payload.path, event.payload.sessionId);

    case "workdir.select": {
      if (parseWorkspaceCwd(getWorkingDir() ?? "").kind === "ssh") {
        return {
          success: false,
          path: "",
          error: "Remote workspace picker is handled in the renderer",
        };
      }
      const dialogDefaultPath =
        event.payload.currentPath && isAbsolute(event.payload.currentPath)
          ? event.payload.currentPath
          : currentWorkingDir || undefined;
      const workdirResult = await dialog.showOpenDialog(mainWindow!, {
        properties: ["openDirectory"],
        title: "Select Working Directory",
        defaultPath: dialogDefaultPath,
      });
      if (!workdirResult.canceled && workdirResult.filePaths.length > 0) {
        const selectedPath = workdirResult.filePaths[0];
        return setWorkingDir(selectedPath, event.payload.sessionId);
      }
      return { success: false, path: "", error: "User cancelled" };
    }

    case "project.create": {
      const result = createProjectDirectory(event.payload.name);
      if (!result.success) {
        return result;
      }
      return setWorkingDir(result.path);
    }

    case "project.delete": {
      const normalizedCwd = normalizeWorkspacePath(event.payload.cwd);
      if (!normalizedCwd) {
        return {
          success: false,
          path: "",
          deletedSessionIds: [],
          error: "Project path is required",
        };
      }

      // 项目 Bot 跟着项目一起删：否则会话被批量删掉、agent 记录变孤儿
      const botSessionIds: string[] = [];
      const deletedKey = toWorkspaceKey(normalizedCwd);
      for (const bot of persistentAgentManager?.listByProjectKey(deletedKey) ??
        []) {
        botSessionIds.push(bot.sessionId);
        try {
          await persistentAgentManager!.delete(bot.id, { deleteSession: true });
        } catch (error) {
          // 一个 Bot 删失败不该拦住整个项目：留着它会显示成目录失效的红点
          void logError("[project.delete] bot delete failed:", error);
        }
      }
      const deletedSessionIds = sessionManager
        ? await sessionManager.deleteProjectByCwd(normalizedCwd)
        : [];
      // 机器人会话也要报给渲染层：否则「正在看的会话被删了」时侧栏不回欢迎页
      deletedSessionIds.push(...botSessionIds);
      const currentWorkspaceKey = toWorkspaceKey(getWorkingDir() ?? "");
      if (
        currentWorkspaceKey &&
        currentWorkspaceKey === toWorkspaceKey(normalizedCwd)
      ) {
        const defaultDir = initializeDefaultWorkingDir();
        await setWorkingDir(defaultDir);
      }
      return { success: true, path: normalizedCwd, deletedSessionIds };
    }

    case "settings.update":
      if (
        event.payload.theme === "dark" ||
        event.payload.theme === "light" ||
        event.payload.theme === "system"
      ) {
        const nextTheme = event.payload.theme as AppTheme;
        configStore.update({ theme: nextTheme });
        sendToRenderer({
          type: "native-theme.changed",
          payload: { shouldUseDarkColors: nativeTheme.shouldUseDarkColors },
        });
        if (mainWindow && !mainWindow.isDestroyed()) {
          const effectiveTheme = resolveEffectiveTheme(nextTheme);
          const tp = (configStore.get("themePreset") as string) || "zinc";
          const presetBg =
            THEME_PRESET_BG[tp as ThemePreset] || THEME_PRESET_BG.zinc;
          mainWindow.setBackgroundColor(
            effectiveTheme === "dark" ? presetBg.dark : presetBg.light,
          );
        }
        sendToRenderer({
          type: "config.status",
          payload: {
            isConfigured: configStore.isConfigured(),
            config: configStore.getAll(),
          },
        });
      }
      // ⚠️ 名单必须来自 shared/theme：2026-10-10 之前这里是硬编码的**旧** 7 个 id
      //（paper/void/…），于是新底色（stone/mauve/…）一律校验不过、静默不落盘。
      if (
        VALID_THEME_PRESETS.includes(event.payload.themePreset as ThemePreset)
      ) {
        configStore.update({
          themePreset: event.payload.themePreset as ThemePreset,
        });
        if (mainWindow && !mainWindow.isDestroyed()) {
          const tp = event.payload.themePreset;
          const presetBg =
            THEME_PRESET_BG[tp as ThemePreset] || THEME_PRESET_BG.zinc;
          const effectiveTheme = resolveEffectiveTheme(
            getSavedThemePreference(),
          );
          mainWindow.setBackgroundColor(
            effectiveTheme === "dark" ? presetBg.dark : presetBg.light,
          );
        }
        sendToRenderer({
          type: "config.status",
          payload: {
            isConfigured: configStore.isConfigured(),
            config: configStore.getAll(),
          },
        });
      }
      // 强调色：与底色同构，但它不影响原生窗口底色，所以没有 setBackgroundColor 那一段。
      if (
        VALID_THEME_ACCENTS.includes(event.payload.themeAccent as ThemeAccent)
      ) {
        configStore.update({
          themeAccent: event.payload.themeAccent as ThemeAccent,
        });
        sendToRenderer({
          type: "config.status",
          payload: {
            isConfigured: configStore.isConfigured(),
            config: configStore.getAll(),
          },
        });
      }
      if (typeof event.payload.autoSkillLearning === "boolean") {
        configStore.update({
          autoSkillLearning: event.payload.autoSkillLearning,
        });
        sendToRenderer({
          type: "config.status",
          payload: {
            isConfigured: configStore.isConfigured(),
            config: configStore.getAll(),
          },
        });
      }
      if (typeof event.payload.telemetryEnabled === "boolean") {
        configStore.update({
          telemetryEnabled: event.payload.telemetryEnabled,
        });
        sendToRenderer({
          type: "config.status",
          payload: {
            isConfigured: configStore.isConfigured(),
            config: configStore.getAll(),
          },
        });
      }
      if (typeof event.payload.uiFontSize === "number") {
        configStore.update({ uiFontSize: event.payload.uiFontSize });
        sendToRenderer({
          type: "config.status",
          payload: {
            isConfigured: configStore.isConfigured(),
            config: configStore.getAll(),
          },
        });
      }
      // 消息区宽度：与 uiFontSize 同构。这个 case 是**逐字段白名单**、没有 catch-all，
      // 少这一段就是「界面上点得动、磁盘上落不了盘」。
      if (isChatWidth(event.payload.chatWidth)) {
        configStore.update({ chatWidth: event.payload.chatWidth });
        sendToRenderer({
          type: "config.status",
          payload: {
            isConfigured: configStore.isConfigured(),
            config: configStore.getAll(),
          },
        });
      }
      if (typeof event.payload.petEnabled === "boolean") {
        configStore.update({ petEnabled: event.payload.petEnabled });
        petWindowController?.setEnabled(event.payload.petEnabled);
        sendToRenderer({
          type: "config.status",
          payload: {
            isConfigured: configStore.isConfigured(),
            config: configStore.getAll(),
          },
        });
      }
      return null;

    case "update.check":
      autoUpdater.checkForUpdates().catch((err: unknown) => {
        logWarn("[Update] Manual check failed:", err);
      });
      return null;

    case "update.install":
      isQuittingForUpdate = true;
      autoUpdater.quitAndInstall();
      return null;

    default:
      logWarn("Unknown event type:", event);
      return null;
  }
}

/**
 * Validate and convert a ChannelInstancePolicy (from renderer IPC) into a
 * ChannelPolicyConfig-compatible blob stored as ChannelInstanceRecord.policy.
 * Returns undefined when the input is malformed — fail closed.
 */
