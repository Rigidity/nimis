import type { NimisApi, Settings } from "./types";

/** Linked computers with this take the thread page's own calls (see PAIRED_CALLS). */
export const PAIRED_CALLS_FEATURE = "threads/2";

/**
 * How each call about a thread works when the thread is on a linked computer. A new call is a type error
 * until it's decided here. The page (renderer/src/pairedApi.ts) goes by this to send a call to the thread's
 * computer, and that computer (main/pairedCalls.ts) goes by it to allow one.
 *
 * - "view": only reads the thread, for any linked computer that may see it.
 * - "read": only reads, and needs control: it can reach past the conversation, or is only used to act.
 * - "act": changes something or costs something. Needs control and happens once.
 * - "page": answered on the asking computer, from the conversation it reads or by an older kind of request.
 * - "here": about the computer in front of the user even for such a thread, like its microphone.
 * - false: refused. It isn't about one thread, or stays with the thread's own computer.
 *
 * The second word is where the call names what it's about, as a call that's misread would run here instead:
 * its "first" argument or its "last", the threadId or projectId of an "input", or a "part" of the thread that
 * comes first and has the thread's id in it (see pairedPart). "none" names nothing, so it's only asked of
 * another computer by fetchThere. What else a call takes is checked by ARGS in main/pairedCalls.ts.
 */
type Way = "view" | "read" | "act" | "page";
export type PairedWhere = "first" | "last" | "input" | "part" | "none";
export type PairedAccess = Way | "here" | false;

export const PAIRED_CALLS = {
  // The thread's conversation.
  getEvents: "page first",
  getQueue: "page first",
  turnChanges: "page first",
  getBrowser: "page first",
  markThreadSeen: "page first",
  // Decided through the thread's Owner (see decisionOwner.ts), as an approval's id doesn't say whose it is.
  resolveApproval: false,
  answerQuestion: false,
  onEvent: "page none",
  sendMessage: "act first",
  resendMessage: "act first",
  startUpload: "act last",
  uploadChunk: "act part",
  cancelUpload: "act part",
  toolImage: "view first",
  readAttachment: "view first",
  previewAttachment: "view first",
  previewLocalImage: "read last",
  previewLocalFile: "read last",
  composerCommands: "read first",

  // The queue and the running turn.
  updateQueuedMessage: "act part",
  removeQueuedMessage: "act part",
  reorderQueue: "act first",
  sendQueuedMessage: "act part",
  pauseQueue: "act first",
  resumeQueue: "act first",
  interruptThread: "act first",
  stopTask: "act first",
  backgroundTask: "act first",

  // How the thread runs.
  setPermissionMode: "act first",
  setEffort: "act first",
  setModel: "act first",
  previewProviderSwitch: "read first",
  switchProvider: "act first",
  previewRollback: "read first",
  rollBack: "act first",
  startNewSession: "act first",
  providerStatus: "read none",

  // The thread's row, links and folder.
  createThread: "act input",
  renameThread: "act first",
  regenerateTitle: "act first",
  settleThread: "act first",
  unsettleThread: "act first",
  setAutoSettle: "act first",
  snoozeThread: "act first",
  unsnoozeThread: "act first",
  deleteThread: "act first",
  addLink: "act first",
  removeLink: "act first",
  setLinkRole: "act first",
  setAutoReview: "act first",
  setConflictResolution: "act first",
  getStorage: "read input",
  removeDiskWorktree: "act last",
  openThreadIn: "act first",
  listTemplates: "read none",
  // Only COMPUTER_SETTINGS.
  getSettings: "read none",
  buildQueue: "view none",
  controlBuild: "act none",
  getUsage: "read none",

  // What it changed.
  getChanges: "view first",
  getFileDiff: "view first",
  reviewCommits: "view first",
  reviewList: "view first",
  reviewFile: "view first",
  viewedPaths: "view first",
  setViewed: "act first",
  draftCommitPr: "act first",
  commitAndPr: "act first",

  // Its panels.
  sideChat: "read first",
  askSideChat: "act first",
  stopSideChat: "act first",
  closeSideChat: "act first",
  navigateBrowser: "act first",
  closeBrowser: "act first",
  setBrowserViewport: "act first",
  // The page is drawn in a window of the thread's computer.
  placeBrowser: "page first",
  spokenBrief: "act first",

  // Speech uses this computer's microphone, speakers and models.
  speechState: "here",
  prepareSpeech: "here",
  transcribe: "here",
  readAloudState: "here",
  prepareReadAloud: "here",
  readAloud: "here",

  // It would open on the other screen. The page saves a copy here instead.
  openAttachment: false,
  // The conversation comes with all of its output.
  toolOutput: false,
  // Hiding it from here would lose it here, with no way back.
  setHideFromComputers: false,
  // The dashboard travels in the control directory. Question settings stay local.
  setQuestionMode: false,
  dashboardReply: "act first",
  dashboardDescription: "read input",
  latestReply: "read first",
  // What an assistant remembers and follows stays with it, and its proposals are reviewed there.
  inspectReplyMemory: false,
  getAssistantTracking: false,
  getAssistantInstructions: false,
  getAssistantPresetUpdate: false,
  keepAssistantInstructions: false,
  getAssistantMemory: false,
  changeAssistantMemory: false,
  getAssistantPreferences: false,
  changeAssistantPreference: false,
  getAssistantBrowserProfile: false,
  setAssistantBrowserProfile: false,
  manageAssistant: false,
  createAssistant: false,
  assistantFolder: false,
  // Proposal ids are routed by the human decision owner, like resolveApproval.
  reviewAssistantSettings: false,
  cancelAssistantSettings: false,
  approveAssistantSettings: false,
  approveWorkerRole: false,
  // The sessions list shows work done outside Nimis, which isn't shared.
  listSessions: false,
  importSession: false,
  listPrivateThreads: false,
  keepPrivateThread: false,
  clearBuildOutput: false,

  // Not about one thread.
  listProjects: false,
  addProject: false,
  projectIssues: false,
  projectIssue: false,
  updateProject: false,
  removeProject: false,
  toggleProjectCollapsed: false,
  reorderProjects: false,
  listThreads: false,
  reorderThreads: false,
  getDashboard: false,
  readyConflicts: "read none",
  answerDashboardItem: "act part",
  resendDashboardAnswer: "act part",
  dismissDashboardItem: "act part",
  organizeOutcome: "act part",
  reopenDashboardItem: "act part",
  startDashboardItem: "act part",
  dashboardLive: false,
  testNotification: false,
  regenerateOpenTitles: false,
  titlingThreads: false,
  compactingThreads: false,
  searchThreads: false,
  pendingApprovals: false,
  liveTasks: false,
  hostPlatform: false,
  listTerminals: false,
  changeTotals: false,
  listDiskWorktrees: false,
  measureWorktree: false,
  getBuildOutput: false,
  getComputerStats: false,
  getDiskSpace: false,
  dismissDiskWarning: false,
  pruneMissingWorktrees: false,
  getUsageHistory: false,
  getCodexHistory: false,
  getPrOutcomes: false,
  respondDecision: false,
  listPrAssignments: false,
  updateSettings: false,
  // Accounts stay with their own computer, which doesn't name them to others.
  addAccount: false,
  updateAccount: false,
  removeAccount: false,
  accountSignIn: false,
  checkAccount: false,
  themeState: false,
  chooseTheme: false,
  deleteTheme: false,
  themeImage: false,
  setThemeImage: false,
  listSchedules: false,
  createSchedule: false,
  updateSchedule: false,
  setSchedulePaused: false,
  deleteSchedule: false,
  runScheduleNow: false,
  createTemplate: false,
  updateTemplate: false,
  deleteTemplate: false,
  removedFeatures: false,
  dismissRemovedFeatures: false,
  relaunchInfo: false,
  buildForRelaunch: false,
  relaunch: false,
  perfStats: false,
  recordPerfTrace: false,
  desktop: false,
  getRemoteAccess: false,
  updateRemoteAccess: false,
  startRemotePairing: false,
  revokeRemoteDevice: false,
  createVoiceToken: false,
  revokeVoiceToken: false,
  createGlassesToken: false,
  revokeGlassesToken: false,
  createHubToken: false,
  revokeHubToken: false,
} as const satisfies Record<keyof NimisApi, `${Way} ${PairedWhere}` | "here" | false>;

type CallsWith<A extends Way> = { [K in keyof typeof PAIRED_CALLS]: (typeof PAIRED_CALLS)[K] extends `${A} ${string}` ? K : never }[keyof typeof PAIRED_CALLS];
/** Calls that go to the thread's computer: `fetch` requests, and `call` requests for the ones that act. */
export type PairedFetch = CallsWith<"view" | "read">;
export type PairedCall = CallsWith<"act">;

/** What PAIRED_CALLS says of a call. One it doesn't know is refused. */
export function pairedRule(name: string): { access: PairedAccess; where?: PairedWhere } {
  const rule = Object.hasOwn(PAIRED_CALLS, name) ? PAIRED_CALLS[name as keyof typeof PAIRED_CALLS] : false;
  if (!rule || rule === "here") return { access: rule };
  const [access, where] = rule.split(" ") as [Way, PairedWhere];
  return { access, where };
}
export const pairedAccess = (name: string): PairedAccess => pairedRule(name).access;

/**
 * The most bytes of a file one request carries. Sealed base64 of base64 is 16/9 as long, and a linked
 * computer reads requests up to 512 KiB (see MAX_REQUEST_BYTES in main/desktops.ts).
 */
export const PAIRED_CHUNK_BYTES = 192 * 1024;

/** The most bytes a call's arguments can be when they come ahead in pieces, like a whole file marked as viewed. */
export const PAIRED_ARGUMENTS_BYTES = 32 * 1024 * 1024;

/** The biggest file that downloads from a linked computer: sealed, it has to fit the 32 MiB an answer can be, and arrive before the request gives up. */
export const PAIRED_DOWNLOAD_BYTES = 12 * 1024 * 1024;

/** How a call that was sent stands on the thread's computer. "unknown" means it never arrived, and won't be taken if it still does. */
export type CallOutcome =
  | { state: "done"; value?: unknown }
  | { state: "failed"; error: string }
  | { state: "running" }
  | { state: "unknown" };

/**
 * The settings of a thread's computer that its page goes by. A computer with an older version doesn't send one added later, nor
 * does one that only shows its threads (see VIEW_SETTINGS), and the page then sees this computer's. So give one whose value matters
 * a feature of its own to check for (see PAIRED_CALLS_FEATURE).
 */
export const COMPUTER_SETTINGS = ["providers", "usageStopPercent", "assistantHandoff", "autoSettleMerged", "cleanUpAfterHours", "bypassAsks",
  "jiraSite", "editor", "terminal", "branchPrefix", "defaultModel", "defaultEffort", "defaultPermissionMode"] as const satisfies readonly (keyof Settings)[];
export type ComputerSettings = Pick<Settings, (typeof COMPUTER_SETTINGS)[number]>;
/** The rest: how things look and sound is up to the computer showing them, and the page has no use for the others. */
type OwnSettings = "collapseToolCalls" | "intermediateText" | "loadRemoteImages" | "snoozeMinutes" | "voiceModel" | "voiceVocabulary" | "readAloud"
  | "alertPreview" | "alertSound" | "alertNotify" | "wakeAlarms" | "routineUpdates" | "ntfyTopic" | "ntfyToken" | "phoneQuietHours" | "glassesPhoneReplies"
  | "worktreesDir" | "clonesDir" | "utilityModel" | "relaunchPolicy" | "autoTitle" | "clearBuildAfterHours" | "resumeOnLaunch" | "autoLink" | "questionModes"
  | "assistantAction" | "workerAction" | "suggestReplies" | "hideFromComputers" | "notifyPrActivity" | "resolveConflicts" | "editorCommand" | "terminalCommand" | "commitInstructions" | "buildSlots"
  | "workerModels" | "assistantProfiles";
/**
 * Fails to compile while a setting is in neither list. A page still sees this computer's value of the ones in `OwnSettings`,
 * so move one to the list above before a thread's page goes by it. `accounts` is in neither (see withOwnerSettings).
 */
export const EVERY_SETTING_DECIDED: [Exclude<keyof Settings, keyof ComputerSettings | OwnSettings | "accounts">] extends [never] ? true : never = true;
/** What a page about another computer's thread goes by: its settings over this computer's, and neither's accounts, as they're never shared and this one's don't apply. */
export const withOwnerSettings = (here: Settings, owner: Partial<ComputerSettings>): Settings => ({ ...here, ...owner, accounts: undefined });
/** The ones a page that only shows the thread has a use for. */
export const VIEW_SETTINGS = ["autoSettleMerged", "cleanUpAfterHours"] as const satisfies readonly (keyof ComputerSettings)[];
