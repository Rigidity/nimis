// The pages of Settings, every setting on them, and finding one by everyday words. Settings and the
// command palette both search this list. Kept free of React so it can be tested.

import { Bell, Gauge, GitPullRequest, HardDrive, type LucideIcon, Mic, Palette, SlidersHorizontal, Smartphone, Sparkles } from "lucide-react";
import type { Settings, Thread } from "@shared/types";
import { reReviewRules } from "./linkView";

/** What some settings need before they show, what to say until then, and where to go to set that up. */
const NEEDS = {
  assistant: { met: (c: Context) => c.threads.some((t) => t.assistant), hint: "Set up an assistant first", section: "assistant", row: undefined },
  dictation: { met: (c: Context) => c.settings.voiceModel !== "off", hint: "Turn on dictation first", section: "voice", row: "Dictation" },
  "read aloud": { met: (c: Context) => c.settings.readAloud, hint: "Turn on read aloud first", section: "voice", row: "Enable read aloud" },
  address: { met: (c: Context) => !!(c.settings.ntfyTopic || c.settings.ntfyToken), hint: "Add a notification address first", section: "notifications", row: "Phone notification address (ntfy)" },
  "re-reviews": { met: (c: Context) => reReviewRules(c.threads).length > 0, hint: "No PRs have it on", section: "github", row: undefined },
} as const;

interface Context {
  settings: Settings;
  threads: Thread[];
}

interface Setting {
  /** The row's name on its page (see SettingRow). */
  row: string;
  /** Everyday words, and older names, that find it. */
  words: string;
  /** What results call it, where its name says too little away from its page. */
  label?: string;
  needs?: keyof typeof NEEDS;
}

interface Page {
  id: string;
  label: string;
  icon: LucideIcon;
  description: string;
  words: string;
  settings: readonly Setting[];
}

/** The pages of Settings, in the order its side menu lists them. */
export const SETTINGS_SECTIONS = [
  {
    id: "general", label: "General", icon: SlidersHorizontal, words: "defaults basics",
    description: "Providers, new threads, questions, apps, startup, names and folders.",
    settings: [
      { row: "Claude Code", words: "provider agent anthropic subscription account" },
      { row: "Codex", words: "provider agent openai chatgpt gpt subscription account" },
      { row: "Model", label: "Model for new threads", words: "default ai opus sonnet haiku fable gpt" },
      { row: "Reasoning effort", label: "Reasoning effort for new threads", words: "default thinking intelligence speed smarter faster" },
      { row: "Permissions", label: "Permissions for new threads", words: "default permission mode bypass plan auto approve allow ask yolo safety" },
      { row: "Assistant, agents and schedules", label: "Questions from the assistant, agents and schedules", words: "ask me dashboard decide interrupt" },
      { row: "Threads you start", label: "Questions in threads you start", words: "ask me dashboard decide interrupt" },
      { row: "Editor", words: "open in app vscode cursor zed ide code folder" },
      { row: "Terminal", words: "open in app shell iterm ghostty command line console folder" },
      { row: "Resume interrupted threads", words: "startup launch restart reopen quit continue crash" },
      { row: "Name threads automatically", words: "title rename auto naming" },
      { row: "Model for names and summaries", words: "utility small cheap title headline ai commit messages" },
      { row: "Branch prefix", words: "git name" },
      { row: "Worktrees folder", words: "directory path location git" },
      { row: "Clones folder", words: "directory path location git repository repo github download projects" },
    ],
  },
  {
    id: "appearance", label: "Appearance", icon: Palette, words: "look display style",
    description: "Themes, tool calls, progress messages and web images.",
    settings: [
      { row: "Theme", words: "dark mode light mode night colors colours system look appearance palette different device" },
      { row: "Background image", words: "wallpaper picture photo theme" },
      { row: "Tool calls", words: "collapse expand fold steps timeline hide commands output" },
      { row: "Intermediate text", words: "progress messages updates timeline hide show thinking reasoning" },
      { row: "Load web images automatically", words: "remote pictures privacy tracking ip address" },
    ],
  },
  {
    id: "notifications", label: "Notifications", icon: Bell, words: "alerts",
    description: "Desktop alerts, phone notifications, quiet hours and alarms.",
    settings: [
      { row: "Show desktop notifications", words: "alerts banner popup dock badge bounce" },
      { row: "Play a sound", words: "alerts notifications noise audio mute silent ding chime volume" },
      { row: "Show alert previews", words: "notifications privacy hide details lock screen sharing recap" },
      { row: "Phone notification address (ntfy)", words: "topic push mobile iphone android alerts url" },
      { row: "Access token", label: "Phone notification access token", words: "ntfy password secret key", needs: "address" },
      { row: "Phone quiet hours", words: "do not disturb dnd night sleep mute silence notifications schedule time" },
      { row: "Allow wake-up alarms", words: "alarm clock ring wake loud test" },
    ],
  },
  {
    id: "assistant", label: "Assistant", icon: Sparkles, words: "jarvis set up",
    description: "Instructions, memory, new sessions, handoffs and updates.",
    settings: [
      { row: "Enable assistant", words: "turn pause disable jarvis", needs: "assistant" },
      { row: "Instructions", label: "Assistant instructions", words: "prompt personality briefing preset coding customize claude.md home folder" },
      { row: "Memory", label: "Assistant memory", words: "personal preferences notes remember files", needs: "assistant" },
      { row: "New session", label: "New assistant session", words: "restart clear fresh switch model context", needs: "assistant" },
      { row: "Embedded browser", label: "Assistant's browser", words: "embedded web profile logins cookies", needs: "assistant" },
      { row: "Automatic handoff", words: "context full compact fresh session rotate assistant" },
      { row: "Routine updates", words: "assistant finishes notifications alert highlight silent quiet", needs: "assistant" },
      { row: "Reset or delete", label: "Reset or delete the assistant", words: "remove erase wipe start over", needs: "assistant" },
    ],
  },
  {
    id: "github", label: "Pull requests", icon: GitPullRequest, words: "prs github jira",
    description: "Links, settling, PR problems, re-reviews, PR writing and Jira.",
    settings: [
      { row: "Link issues and PRs automatically", words: "github pull requests jira tickets auto" },
      { row: "Settle threads when their PRs are done", words: "auto merged closed archive finish pull requests" },
      { row: "PR problems", words: "merge conflicts resolve fix failed checks ci reviews comments pull requests github" },
      { row: "Re-review on push", words: "reviewer automatic code review pull requests github", needs: "re-reviews" },
      { row: "Commit and PR writing", words: "commit messages description style instructions template pull requests git" },
      { row: "Jira site", words: "atlassian tickets url" },
    ],
  },
  {
    id: "usage", label: "Limits and approvals", icon: Gauge, words: "usage",
    description: "Weekly limits, usage history, workers' models, builds, risky actions and relaunches.",
    settings: [
      { row: "Stop a provider's work near its weekly limit", words: "usage cap budget spending cost plan quota tokens" },
      { row: "Usage history", words: "cost spending money tokens chart statistics plan" },
      { row: "Choose workers' models by task", words: "subagents delegate simple complex allowed roles routing effort" },
      { row: "Take turns at heavy builds and tests", words: "slots cpu slow memory performance queue parallel" },
      { row: "Risky actions in Bypass", words: "permissions sandbox dangerous delete safety approve reject ask" },
      { row: "Automatic relaunches", words: "restart update approve permissions" },
    ],
  },
  {
    id: "voice", label: "Voice", icon: Mic, words: "audio speech",
    description: "Dictation and read aloud.",
    settings: [
      { row: "Dictation", words: "microphone mic speech to text transcription transcribe whisper voice input talk record speak" },
      { row: "Words to listen for", words: "vocabulary dictation spelling names terms microphone voice", needs: "dictation" },
      { row: "Enable read aloud", words: "text to speech tts speak voice audio listen replies kokoro" },
      { row: "Voice", label: "Voice for read aloud", words: "speaker accent sound tts", needs: "read aloud" },
      { row: "Summarize long hands-free replies", words: "read aloud brief short voice conversation", needs: "read aloud" },
      { row: "Read new replies aloud", words: "automatic auto play speak voice hands-free", needs: "read aloud" },
    ],
  },
  {
    id: "storage", label: "Storage and updates", icon: HardDrive, words: "disk version",
    description: "Cleanup, disk usage and running from a branch.",
    settings: [
      { row: "Clean up settled threads", words: "delete remove old automatic worktrees disk space cleanup" },
      { row: "Clear idle build output", words: "cargo rust target cache delete disk space cleanup" },
      { row: "Disk usage", words: "storage space free up worktrees size hard drive full cache cleanup" },
      { row: "Run from a branch", words: "update upgrade version relaunch restart install build nimis" },
    ],
  },
  {
    id: "remote-access", label: "Devices", icon: Smartphone, words: "computers",
    description: "Phone access, linked computers, Siri and Even G2 glasses.",
    settings: [
      { row: "Remote access", words: "phone mobile iphone android pair qr code browser tailscale web device" },
      { row: "Listen on", label: "Where remote access listens", words: "phone network tailscale localhost address bind" },
      { row: "Port", label: "Remote access port", words: "phone network number" },
      { row: "Linked computers", words: "link desktops pair another mac laptop sync lan bonjour network code" },
      { row: "Hide threads from other computers", words: "private privacy linked desktops visibility share" },
      { row: "Voice shortcut", label: "Siri voice shortcut", words: "iphone phone hands-free airpods token", needs: "assistant" },
      { row: "Even G2 glasses", words: "smart ar token wearable", needs: "assistant" },
      { row: "Copy glasses replies to your phone", words: "even g2 ntfy notifications airpods", needs: "assistant" },
    ],
  },
] as const satisfies readonly Page[];

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]["id"];

/** A setting, or a whole page of them, that a search found. */
export interface FoundSetting {
  id: string;
  label: string;
  /** The page it's on, and what it needs first. */
  hint: string;
  icon: LucideIcon;
  section: SettingsSection;
  /** The row to show there; none shows the page from its top. */
  row?: string;
}

/** Words that say nothing about which setting is meant, as in "how do I turn off the sound". */
const FILLER = new Set("a an the my to of in on off up for and or is it i do how can where what when with turn change set setting settings stop disable enable use".split(" "));

const wordsOf = (text: string) => text.toLowerCase().replace(/['’]/g, "").split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** How well `word`, typed in full or in part, names one of `words`: the whole word, its start, or not at all. */
function wordScore(word: string, words: readonly string[]): number {
  if (words.includes(word)) return 2;
  // A plural finds the singular too.
  return words.some((w) => w.startsWith(word) || (w.length > 2 && word === `${w}s`)) ? 1 : 0;
}

/**
 * How well what's typed fits something called `label` that `words` find too, or 0 when any typed word
 * fits neither. Unlike the palette's fuzzy match, letters must follow each other: with this many words to
 * find a setting by, nearly anything would match some of them.
 */
function score(query: string, label: string, words = ""): number {
  const typed = wordsOf(query);
  const telling = typed.filter((w) => !FILLER.has(w));
  const inLabel = wordsOf(label);
  const others = wordsOf(words);
  let sum = 0;
  for (const word of telling.length ? telling : typed) {
    const found = wordScore(word, inLabel) * 2 || wordScore(word, others);
    if (!found) return 0;
    sum += found;
  }
  return sum;
}

/** Whether `text` has every word typed, or the start of it. */
export const saysWords = (query: string, text: string) => score(query, text) > 0;

/** The pages and settings that everyday words find, best first. */
export function findSettings(query: string, context: Context): FoundSetting[] {
  const found: { score: number; setting: FoundSetting }[] = [];
  for (const { id: section, label: page, icon, words, settings } of SETTINGS_SECTIONS as readonly (Page & { id: SettingsSection })[]) {
    const base = { icon, section };
    found.push({ score: score(query, page, words), setting: { ...base, id: section, label: page, hint: "Page" } });
    for (const { row, label = row, words, needs } of settings) {
      const missing = needs && !NEEDS[needs].met(context) ? NEEDS[needs] : undefined;
      const place = missing ? { section: missing.section, row: missing.row } : { section, row };
      found.push({ score: score(query, label, words), setting: { ...base, ...place, id: `${section}:${row}`, label, hint: missing?.hint ?? page } });
    }
  }
  return found.filter((f) => f.score > 0).sort((a, b) => b.score - a.score).map((f) => f.setting);
}
