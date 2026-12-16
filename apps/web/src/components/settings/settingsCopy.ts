import { mFallback, msg, type Msg } from "gt-react";
import { sourceControlInstallHintText } from "@t3tools/client-runtime/contract-labels";
import { m } from "../../i18n/messages";
import type { ScheduledTask, SourceControlProviderAuth } from "@t3tools/contracts";

// App-owned text arriving from the server. UI labels are translated where they are rendered.
const settingsMessages = [
  msg("Access token"),
  msg("Token"),
  msg("API key"),
  msg("Optional"),
  msg("When you return"),
  msg("Before the cache expires (beta)"),
  msg("CLAUDE_CONFIG_DIR path"),
  msg(
    "The default account uses the Claude Code config directory. New additional accounts get a folder in Liverary's server data directory.",
  ),
  msg("e.g. --chrome"),
  msg("Auto-compact after"),
  msg("Compact after 100,000 to 1,000,000 tokens. Leave empty to use Claude's default."),
  msg("e.g. 300000"),
  msg(
    "When to compact an idle thread over 200,000 tokens: after you return, just before its prompt cache expires, or never. Overrides the default in Providers > Advanced.",
  ),
  msg("Use default"),
  msg("Google account"),
  msg("Gemini API key"),
  msg("Gemini or Vertex AI express key. Stored separately on the host."),
  msg("GCP project"),
  msg("Required for Gemini Enterprise. Agent Platform uses it when no API key is set."),
  msg("GCP location"),
  msg("Region for Gemini Enterprise or Agent Platform."),
  msg("Custom ACP executable. Leave empty to select automatically."),
  msg("Stored separately on the host."),
  msg("Executable"),
  msg(
    "The default account uses the Codex CLI home. New additional accounts get a folder in Liverary's server data directory.",
  ),
  msg("Account-specific Codex home. Keeps auth.json separate while sharing state from CODEX_HOME."),
  msg("Launch arguments"),
  msg("Additional CLI arguments passed to codex app-server on session start."),
  msg("Additional CLI arguments passed on session start."),
  msg("Compact idle threads"),
  msg("Shadow home path"),

  msg("Unknown"),
  msg("Connection failed"),
  msg("Signed in"),
  msg("Checking"),
  msg("Failed"),
  msg("Connected"),
  msg("Starting"),
  msg("Error"),
  msg("Warning"),
  msg("Authenticated"),
  msg({ context: "settingsCopy.ts" })`Disabled`,
  msg("Incompatible"),
  msg("Not installed"),
  msg("Ready"),
  msg("Unavailable"),

  msg("Best all-around choice for English dictation"),
  msg("Fast and accurate transcription in many European languages"),
  msg("Tiny, fast, and runs well on any hardware"),
  msg("Consistently strong in many languages, best for Greek and Polish"),
  msg("Broadest language support, but may run a bit slow"),
  msg("Multilingual, very accurate in Italian and Spanish. Best on Apple Silicon or discrete GPUs"),
  msg("Best accuracy across 25 European languages"),
  msg("Fast and accurate, great overall multilingual pick"),
  msg("Excellent English only model, runs on any hardware"),
  msg("Best for Chinese, Cantonese, and Asian languages with English"),
  msg("Best for Japanese, good at Thai, Indonesian, Malay"),
  msg("Most accurate small model for European languages"),
  msg("Very accurate English. Slow without a GPU."),
  msg("Best for Arabic and Arabic/English speakers"),
  msg("Good for Mandarin, English, Japanese"),
  msg("Russian only."),
  msg("Best for Russian dictation. English may be unreliable."),
  msg("Extremely fast English transcription, best on GPU"),
  msg("Accurate with translation support. Best with GPU"),
  msg("For clinicians dictating notes. Poor on general speech"),
  msg("Tiny English model, virtually instant even on CPU"),
  msg("For overlapping speakers in meetings, not for solo dictation"),
  msg("Top accuracy across languages. Best on Apple Silicon or a GPU"),
  msg("Instant Mandarin, Japanese, Korean on any machine. Weak Cantonese"),
  msg("Accurate with translation support. Best on Apple Silicon or a GPU."),
  msg("Wide language support in a relatively small model."),
  msg("Accurate in many languages. Slow without a GPU"),
  msg("Taiwan Mandarin with English mixed in. Traditional script, no punctuation"),
  msg("Most languages at usable accuracy. Best on Apple Silicon or a GPU."),
];

export function localizeSettingsText(text: string): string {
  const known = settingsMessages.find((entry) => mFallback(entry) === text);
  if (known !== undefined) return m(known);
  const speechModelDescription = /^(.+) speech-to-text\.$/.exec(text);
  if (speechModelDescription)
    return m(msg`${{ value0: String(speechModelDescription[1]) }} speech-to-text.`);
  return text;
}

const signInLabels = [
  msg("Claude subscription"),
  msg("Single sign-on"),
  msg("ChatGPT account"),
  msg("API key"),
  msg("OpenAI API key"),
  msg("Code from the Antigravity page"),
];

/** Sign-in methods and fields that Liverary names itself; a provider's own names stay as sent. */
export function localizeSignInLabel(text: string): string {
  const known = signInLabels.find((entry) => mFallback(entry) === text);
  return known === undefined ? text : m(known);
}

export function localizeUnsupportedSpeechReason(text: string): string {
  const speechPlatform = /^voice transcription is not available on (.+)$/.exec(text);
  if (speechPlatform)
    return m(msg`Voice transcription is not available on ${{ value0: String(speechPlatform[1]) }}`);
  return text;
}

const sourceControlGuidance = [
  msg("Every GitHub host gh is signed in to is turned off in Settings → Source Control."),
  msg("Run `gh auth login` to authenticate GitHub CLI with an active account."),
  msg(
    "GitHub CLI is too old to report sign-in status. Update `gh` to 2.81.0 or newer (for example `brew upgrade gh`) and rescan.",
  ),
  msg("Run `gh auth login` to authenticate GitHub CLI."),
  msg("GitHub CLI auth status could not be parsed."),
  msg("Run `glab auth login` to authenticate GitLab CLI."),
  msg("GitLab CLI auth status could not be parsed."),
  msg("The hosting service did not answer in time. Refresh to try again."),
  msg("Every GitHub host gh is signed in to is turned off in Settings → Source control & issues."),
  msg("Using the token saved in Settings; it overrides GH_TOKEN and the gh login."),
  msg(
    "GitHub refused the token saved in Settings. Replace or remove it in Settings → Source control & issues.",
  ),
];

export function localizeSourceControlGuidance(
  text: string,
  source: SourceControlProviderAuth["detailSource"],
): string {
  if (source !== "app") return text;
  const known = sourceControlGuidance.find((entry) => mFallback(entry) === text);
  if (known !== undefined) return m(known);
  const signedIn = /^Signed in with (.+)\.$/.exec(text);
  if (signedIn) return m(msg`Signed in with ${{ appName: signedIn[1]! }}.`);
  const signInRefused =
    /^GitHub refused the (.+) sign-in\. Sign in again in Settings → Source control & issues\.$/.exec(
      text,
    );
  if (signInRefused)
    return m(
      msg`GitHub refused the ${{ appName: signInRefused[1]! }} sign-in. Sign in again in Settings → Source control & issues.`,
    );
  const tokenRefused =
    /^GitHub refused the token in (.+)\. Replace it, or unset it to use `gh auth login`\.$/.exec(
      text,
    );
  if (tokenRefused)
    return m(
      msg`GitHub refused the token in ${{ variable: tokenRefused[1]! }}. Replace it, or unset it to use \`gh auth login\`.`,
    );
  const environmentToken =
    /^Using (.+) from the server environment; it overrides the account chosen in Settings\.$/.exec(
      text,
    );
  if (environmentToken)
    return m(
      msg`Using ${{ value0: String(environmentToken[1]) }} from the server environment; it overrides the account chosen in Settings.`,
    );
  const architecture =
    /^`(.+)` is built for another CPU architecture, so this (.+) machine cannot run it\. Remove or replace it\. (.+)$/.exec(
      text,
    );
  if (architecture)
    return m(
      msg`\`${{ value0: String(architecture[1]) }}\` is built for another CPU architecture, so this ${{ value1: String(architecture[2]) }} machine cannot run it. Remove or replace it. ${{ value2: String(sourceControlInstallHintText(architecture[3]!, m)) }}`,
    );
  return sourceControlInstallHintText(text, m);
}

const storageCleanupReasons: Readonly<Record<string, string | Msg>> = {
  "no thread uses this worktree": msg("no thread uses this worktree"),
  "no thread uses this folder, and it isn't a git worktree": msg(
    "no thread uses this folder, and it isn't a git worktree",
  ),
  "no thread uses this folder": msg("no thread uses this folder"),
  "thread has no branch": msg("thread has no branch"),
  "thread has a scheduled task": msg("thread has a scheduled task"),
  "settle script is queued": msg("settle script is queued"),
  "folder is a symbolic link": msg("folder is a symbolic link"),
  "contains a nested Git repository": msg("contains a nested Git repository"),
  "worktree could not be fully inspected": msg("worktree could not be fully inspected"),
  "hidden tracked files exceed the inspection limit": msg(
    "hidden tracked files exceed the inspection limit",
  ),
  "work is on the default branch": msg("work is on the default branch"),
  "parent's pull request was merged": msg("parent's pull request was merged"),
  "deleted git metadata an earlier cleanup left behind": msg(
    "deleted git metadata an earlier cleanup left behind",
  ),
  "no rules apply": msg("no rules apply"),
  "project is unavailable": msg("project is unavailable"),
  "thread is running or has pending work": msg("thread is running or has pending work"),
  "a subagent thread's branch differs from this worktree's branch": msg(
    "a subagent thread's branch differs from this worktree's branch",
  ),
  "open terminal": msg("open terminal"),
  "worktree is a symbolic link": msg("worktree is a symbolic link"),
  "outside the managed worktree folder": msg("outside the managed worktree folder"),
  "contains a project checkout": msg("contains a project checkout"),
  "not a linked worktree": msg("not a linked worktree"),
  "repository or branch changed": msg("repository or branch changed"),
  "settled moments ago": msg("settled moments ago"),
  "thread was deleted": msg("thread was deleted"),
  "no remote is configured for merged-worktree cleanup": msg(
    "no remote is configured for merged-worktree cleanup",
  ),
  "project branch is unavailable": msg("project branch is unavailable"),
  "default branch is unavailable": msg("default branch is unavailable"),
  "no commits beyond the project branch": msg("no commits beyond the project branch"),
  "no commits beyond the default branch": msg("no commits beyond the default branch"),
  "pull request was merged": msg("pull request was merged"),
  "has commits beyond the project branch": msg("has commits beyond the project branch"),
  "has commits beyond the default branch": msg("has commits beyond the default branch"),
  "not settled": msg("not settled"),
  "not merged": msg("not merged"),
  "thread or cleanup settings changed since check": msg(
    "thread or cleanup settings changed since check",
  ),
  "thread deletion is still pending": msg("thread deletion is still pending"),
  "thread activity or shared worktree changed since check": msg(
    "thread activity or shared worktree changed since check",
  ),
  "parent settlement changed since check": msg("parent settlement changed since check"),
  "provider session is still open": msg("provider session is still open"),
  "repository or branch changed since check": msg("repository or branch changed since check"),
  "commit changed since check": msg("commit changed since check"),
  "settings changed since check": msg("settings changed since check"),
  "local changes exceed the inspection limit": msg("local changes exceed the inspection limit"),
  "ignored files exceed the inspection limit": msg("ignored files exceed the inspection limit"),
  "submodule inspection exceeded the limit": msg("submodule inspection exceeded the limit"),
  "submodule repository could not be inspected": msg("submodule repository could not be inspected"),
  "submodule has commits not on a remote-tracking ref": msg(
    "submodule has commits not on a remote-tracking ref",
  ),
  "submodules could not be inspected": msg("submodules could not be inspected"),
  "submodule has local files": msg("submodule has local files"),
  "no expired files": msg("no expired files"),
};

export function localizeStorageCleanupReason(reason: string): string {
  const normalized = reason.replace(/^./, (character) => character.toLowerCase());
  if (Object.hasOwn(storageCleanupReasons, normalized))
    return m(storageCleanupReasons[normalized]!);
  const shared = /^shared by (\d+) threads$/.exec(normalized);
  if (shared) return m(msg`Shared by ${{ value0: String(shared[1]) }} threads`);
  const age = /^(inactive|settled) for (\d+)(?: of (\d+))? days?$/.exec(normalized);
  if (age) {
    const elapsed = age[3]
      ? m(msg`${{ value1: String(age[2]) }} of ${{ value0: String(age[3]) }} days`)
      : m(msg`${{ value0: String(age[2]) }} days`);
    return age[1] === "inactive"
      ? m(msg`Inactive for ${{ elapsed: String(elapsed) }}`)
      : m(msg`Settled for ${{ elapsed: String(elapsed) }}`);
  }
  const changes = /^(submodule )?has uncommitted changes \((\d+) files?\)$/.exec(normalized);
  if (changes)
    return m(
      msg`${{ value0: String(changes[1] ? m(msg("Submodule ")) : "") }}has uncommitted changes (${{ value1: String(changes[2]) }} files)`,
    );
  const hidden = /^(submodule )?has uncommitted changes hidden from git status \((.+)\)$/.exec(
    normalized,
  );
  if (hidden)
    return m(
      msg`${{ value0: String(hidden[1] ? m(msg("Submodule ")) : "") }}has uncommitted changes hidden from git status (${{ file: String(hidden[2]) }})`,
    );
  const local = /^has local files \((.+)\)$/.exec(normalized);
  if (local) return m(msg`Has local files (${{ file: String(local[1]) }})`);
  const leftover = /^could not read the record of leftover git metadata: (.+)$/s.exec(normalized);
  if (leftover)
    return m(
      msg`Could not read the record of leftover Git metadata: ${{ detail: String(leftover[1]) }}`,
    );
  const metadata = /^git metadata at (.+?) could not be deleted: (.+)$/s.exec(normalized);
  if (metadata)
    return m(
      msg`Git metadata at ${{ path: String(metadata[1]) }} could not be deleted: ${{ detail: String(metadata[2]) }}`,
    );
  const ignored = /^(submodule )?has ignored files \((.+)\)$/.exec(normalized);
  if (ignored)
    return m(
      msg`${{ value0: String(ignored[1] ? m(msg("Submodule ")) : "") }}has ignored files (${{ value1: String(ignored[2]) }})`,
    );
  const removed = /^removed (\d+) (browser artifact|rotated log)s?$/.exec(normalized);
  if (removed)
    return m(
      msg`Removed ${{ value1: String(removed[1]) }} ${{
        value0: String(
          removed[2] === "browser artifact" ? m(msg("Browser artifacts")) : m(msg("Rotated logs")),
        ),
      }}`,
    );
  return reason;
}
export const scheduledTaskStatus = (status: ScheduledTask["lastRunStatus"]) =>
  ({
    never: m(msg("Never requested")),
    running: m(msg("Sending")),
    succeeded: m(msg("Request delivered")),
    failed: m(msg("Send failed")),
  })[status];
export const resourceSourceStatus = (status: string) =>
  ({
    starting: m(msg("Starting")),
    healthy: m(msg("Healthy")),
    degraded: m(msg("Degraded")),
    unavailable: m(msg("not available")),
    stopped: m(msg("Stopped")),
  })[status as "starting" | "healthy" | "degraded" | "unavailable" | "stopped"] ?? status;
